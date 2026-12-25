import { fullVersion, parseVersion, spaceship, versionCompare } from './version';

const PER_PAGE = 100;
const MAX_PAGES = 10;
const ZIP_ASSET_NAME = 'PortalDots.zip';
const ALLOWED_DOWNLOAD_PREFIX = 'https://github.com/portaldots/PortalDots/releases/download/';
// エッジ Cache API の鮮度(秒)。KV からの読み出し回数を抑える(edgeCachedAt 基準)
const EDGE_FRESH_SECONDS = 120;
// 通常リクエストで KV キャッシュをそのまま信頼する最大経過時間(秒)。
// 5分間隔の Cron が 9分30秒ごとに KV を更新するため、通常運用で利用者リクエストは GitHub API を叩かない。
const KV_MAX_STALE_SECONDS = 30 * 60;
// KV 未接続時(テスト・ローカル等)の鮮度(秒)
const NO_KV_FRESH_SECONDS = 120;
// GitHub 取得に失敗したときのデフォルト再試行待機秒数(403/429 でヘッダーが無い場合は最低 60 秒)
const DEFAULT_RETRY_SECONDS = 30;
const RATE_LIMIT_DEFAULT_RETRY_SECONDS = 60;
// KV にバックオフを共有する最小待機秒数(KV 伝播より短い 5 分以下は拠点内 Cache API のみに留める)
const KV_BACKOFF_MIN_SECONDS = 5 * 60;
// バックオフの最大許容時間(ms: 1時間 + 時計ズレ)
const MAX_BACKOFF_MS = 3600 * 1000 + 60_000;
// 内容が同じときに KV の fetchedAt を更新する最小間隔(秒)。
// 5分 Cron の数秒のズレを見込んで 9分30秒にし、30分上限に達する前に必ず更新されるようにする(約 144 writes/日)
const KV_TOUCH_MIN_SECONDS = 9 * 60 + 30;
// 期限切れでも GitHub 障害時に返せるよう、Cache API 側には長めに残す
const RETAIN_SECONDS = 7 * 24 * 60 * 60;
// GitHub API 1リクエストのタイムアウト(ms)
const GITHUB_TIMEOUT_MS = 8000;
// 時計ズレ許容(ms)
const MAX_FUTURE_SKEW_MS = 60_000;

const CACHE_KEY = 'https://portaldots-releases.invalid/candidates/v3';
const BACKOFF_CACHE_KEY = 'https://portaldots-releases.invalid/backoff/v3';
const KV_KEY = 'candidates:v3';
const KV_BACKOFF_KEY = 'backoff:v3';

export interface Release {
  version: string;
  published_at: string;
  html_url: string;
  browser_download_url: string;
  size: number;
  body: string;
}

// 全メジャーバージョン分の、PortalDots.zip を持つリリース
export interface Candidate {
  release: Release;
  prerelease: boolean;
}

export interface KvStore {
  get(key: string, type: 'text'): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface Deps {
  fetchFn: typeof fetch;
  cache: Cache;
  kv?: KvStore;
  githubToken?: string;
  waitUntil?: (p: Promise<unknown>) => void;
  now?: () => number;
}

interface CachedRecord {
  candidates: Candidate[];
  fetchedAt: number;
  edgeCachedAt?: number;
  etag?: string;
  singlePage?: boolean;
  retryAfter?: number;
}

interface GithubAsset {
  name?: string;
  size: number;
  browser_download_url: string;
}

interface GithubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
  body: string | null;
  assets?: GithubAsset[];
}

class GithubFetchError extends Error {
  status?: number;
  retryAfterMs?: number;
  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = 'GithubFetchError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function findZipAsset(assets: GithubAsset[]): GithubAsset | null {
  const named = assets.find(
    (a) =>
      a.name === ZIP_ASSET_NAME &&
      typeof a.browser_download_url === 'string' &&
      a.browser_download_url.startsWith(ALLOWED_DOWNLOAD_PREFIX),
  );
  if (named) return named;

  // PortalDots_v1.2.2.zip のように別名の成果物を1つだけ持つ旧リリースは、
  // 名前が PortalDots*.zip かつ正規ダウンロード URL 配下のものだけ採用する
  if (assets.length === 1) {
    const only = assets[0];
    const name = only.name ?? '';
    const url = only.browser_download_url ?? '';
    if (
      name.startsWith('PortalDots') &&
      name.endsWith('.zip') &&
      url.startsWith(ALLOWED_DOWNLOAD_PREFIX)
    ) {
      return only;
    }
  }
  return null;
}

// Carbon の toIso8601String() と同じ形式 (2026-01-01T00:00:00+00:00)
function toIso8601(value: string | null, now: number): string {
  const date = value === null ? new Date(now) : new Date(value);
  return date.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

function parseRetryAfterMs(res: Response, now: number): number | undefined {
  const retryAfterHeader = res.headers.get('retry-after');
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      return now + Math.min(seconds, 3600) * 1000;
    }
    const dateMs = Date.parse(retryAfterHeader);
    if (Number.isFinite(dateMs) && dateMs > now) {
      return Math.min(dateMs, now + 3600 * 1000);
    }
  }
  const remaining = res.headers.get('x-ratelimit-remaining');
  const resetHeader = res.headers.get('x-ratelimit-reset');
  if ((res.status === 403 || res.status === 429) && remaining === '0' && resetHeader) {
    const resetSec = Number(resetHeader);
    if (Number.isFinite(resetSec) && resetSec * 1000 > now) {
      return Math.min(resetSec * 1000 + 1000, now + 3600 * 1000);
    }
  }
  if (res.status === 403 || res.status === 429) {
    return now + RATE_LIMIT_DEFAULT_RETRY_SECONDS * 1000;
  }
  return undefined;
}

interface FetchResult {
  candidates: Candidate[];
  etag?: string;
  singlePage: boolean;
  notModified: boolean;
}

async function fetchCandidates(
  deps: Deps,
  stale: CachedRecord | null,
  now: number,
): Promise<FetchResult> {
  const result: Candidate[] = [];
  const baseHeaders: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'portaldots-releases-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (deps.githubToken) baseHeaders.Authorization = `Bearer ${deps.githubToken}`;

  let firstPageEtag: string | undefined;
  let pagesFetched = 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://api.github.com/repos/portaldots/PortalDots/releases?per_page=${PER_PAGE}&page=${page}`;
    const headers: Record<string, string> = { ...baseHeaders };
    if (page === 1 && stale?.singlePage && stale.etag) {
      headers['If-None-Match'] = stale.etag;
    }

    const res = await deps.fetchFn(url, {
      headers,
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (page === 1 && res.status === 304 && stale) {
      return {
        candidates: stale.candidates,
        etag: res.headers.get('ETag') ?? stale.etag,
        singlePage: true,
        notModified: true,
      };
    }
    if (!res.ok) {
      throw new GithubFetchError(
        `GitHub API returned ${res.status}`,
        res.status,
        parseRetryAfterMs(res, now),
      );
    }

    if (page === 1) {
      firstPageEtag = res.headers.get('ETag') ?? undefined;
    }
    pagesFetched += 1;

    const releases = (await res.json()) as unknown;
    if (!Array.isArray(releases)) throw new GithubFetchError('GitHub API returned a non-array');

    for (const r of releases as GithubRelease[]) {
      if (r.draft) continue;
      const version = parseVersion(r.tag_name);
      if (!version) continue;
      const asset = findZipAsset(r.assets ?? []);
      if (!asset) continue;
      result.push({
        prerelease: Boolean(r.prerelease),
        release: {
          version: fullVersion(version),
          published_at: toIso8601(r.published_at, now),
          html_url: r.html_url,
          browser_download_url: asset.browser_download_url,
          size: asset.size,
          body: r.body ?? '',
        },
      });
    }
    if (releases.length < PER_PAGE) break;
  }

  // 前回 1 件以上あったのに今回 0 件なら異常とみなし、既存の予備データを保護する
  if (result.length === 0 && stale && stale.candidates.length > 0) {
    throw new GithubFetchError('GitHub API returned 0 valid releases while stale cache was non-empty');
  }

  const singlePage = pagesFetched === 1;
  return {
    candidates: result,
    etag: singlePage ? firstPageEtag : undefined,
    singlePage,
    notModified: false,
  };
}

function isValidCandidate(item: unknown): item is Candidate {
  if (!item || typeof item !== 'object') return false;
  const c = item as Partial<Candidate>;
  if (typeof c.prerelease !== 'boolean' || !c.release || typeof c.release !== 'object') {
    return false;
  }
  const r = c.release as Partial<Release>;
  return (
    typeof r.version === 'string' &&
    parseVersion(r.version) !== null &&
    typeof r.published_at === 'string' &&
    typeof r.html_url === 'string' &&
    typeof r.browser_download_url === 'string' &&
    typeof r.size === 'number' &&
    Number.isFinite(r.size) &&
    typeof r.body === 'string'
  );
}

function parseCachedRecord(raw: unknown, now: number): CachedRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Partial<CachedRecord>;
  if (
    !Array.isArray(rec.candidates) ||
    typeof rec.fetchedAt !== 'number' ||
    !Number.isFinite(rec.fetchedAt) ||
    rec.fetchedAt > now + MAX_FUTURE_SKEW_MS
  ) {
    return null;
  }
  for (const item of rec.candidates) {
    if (!isValidCandidate(item)) return null;
  }
  return {
    candidates: rec.candidates,
    fetchedAt: rec.fetchedAt,
    edgeCachedAt:
      typeof rec.edgeCachedAt === 'number' &&
      Number.isFinite(rec.edgeCachedAt) &&
      rec.edgeCachedAt <= now + MAX_FUTURE_SKEW_MS
        ? rec.edgeCachedAt
        : undefined,
    etag: typeof rec.etag === 'string' ? rec.etag : undefined,
    singlePage: Boolean(rec.singlePage),
    retryAfter:
      typeof rec.retryAfter === 'number' &&
      Number.isFinite(rec.retryAfter) &&
      rec.retryAfter <= now + MAX_BACKOFF_MS
        ? rec.retryAfter
        : undefined,
  };
}

async function readCacheApi(deps: Deps, now: number): Promise<CachedRecord | null> {
  try {
    const cached = await deps.cache.match(new Request(CACHE_KEY));
    if (!cached) return null;
    return parseCachedRecord(await cached.json(), now);
  } catch {
    return null;
  }
}

async function readKv(deps: Deps, now: number): Promise<CachedRecord | null> {
  if (!deps.kv) return null;
  try {
    const text = await deps.kv.get(KV_KEY, 'text');
    if (!text) return null;
    return parseCachedRecord(JSON.parse(text), now);
  } catch (e) {
    console.error('failed to read releases from KV', e);
    return null;
  }
}

function extractValidBackoff(raw: unknown, expectedAuth: boolean, now: number): number | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const parsed = raw as { retryAfter?: unknown; authenticated?: unknown };
  if (typeof parsed.authenticated === 'boolean' && parsed.authenticated !== expectedAuth) {
    return undefined;
  }
  if (
    typeof parsed.retryAfter === 'number' &&
    Number.isFinite(parsed.retryAfter) &&
    parsed.retryAfter <= now + MAX_BACKOFF_MS
  ) {
    return parsed.retryAfter;
  }
  return undefined;
}

async function readBackoffUntil(
  deps: Deps,
  edgeRec: CachedRecord | null,
  now: number,
): Promise<number | undefined> {
  const isAuth = Boolean(deps.githubToken);
  let until = edgeRec?.retryAfter;
  try {
    const cached = await deps.cache.match(new Request(BACKOFF_CACHE_KEY));
    if (cached) {
      const val = extractValidBackoff(await cached.json(), isAuth, now);
      if (val) until = Math.max(until ?? 0, val);
    }
  } catch {
    // ignore
  }
  // 認証あり(トークン単位で全拠点共有)のときだけ KV 共有バックオフを参照する。
  // 認証なしの上限は送信元 IP ごとのため、別 IP の拠点・Cron まで止めない。
  if (isAuth && deps.kv) {
    try {
      const raw = await deps.kv.get(KV_BACKOFF_KEY, 'text');
      if (raw) {
        const val = extractValidBackoff(JSON.parse(raw), isAuth, now);
        if (val) until = Math.max(until ?? 0, val);
      }
    } catch {
      // ignore
    }
  }
  return until;
}

function schedule(deps: Deps, p: Promise<unknown>): Promise<void> | void {
  if (deps.waitUntil) {
    deps.waitUntil(p);
    return;
  }
  return p.then(() => undefined);
}

async function writeCacheApi(deps: Deps, record: CachedRecord, now: number): Promise<void> {
  const withEdgeTs: CachedRecord = { ...record, edgeCachedAt: now };
  const put = deps.cache.put(
    new Request(CACHE_KEY),
    new Response(JSON.stringify(withEdgeTs), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${RETAIN_SECONDS}`,
        'X-Fetched-At': String(record.fetchedAt),
      },
    }),
  );
  await schedule(deps, put);
}

async function writeBackoff(
  deps: Deps,
  retryAfter: number,
  now: number,
  shareAcrossPops: boolean,
): Promise<void> {
  const isAuth = Boolean(deps.githubToken);
  const payload = JSON.stringify({ retryAfter, authenticated: isAuth });
  const putEdge = deps.cache.put(
    new Request(BACKOFF_CACHE_KEY),
    new Response(payload, {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600',
      },
    }),
  );
  await schedule(deps, putEdge);
  // 認証ありかつ 5 分超の待機だけ KV に共有する(未認証は IP 単位、5 分以下は KV 伝播より短いため)
  if (shareAcrossPops && isAuth && deps.kv && retryAfter - now > KV_BACKOFF_MIN_SECONDS * 1000) {
    const putKv = deps.kv.put(KV_BACKOFF_KEY, payload).catch((e) => {
      console.error('failed to write backoff to KV', e);
    });
    await schedule(deps, putKv);
  }
}

async function writeKv(deps: Deps, record: CachedRecord, throwOnError: boolean): Promise<void> {
  if (!deps.kv) return;
  const clean: CachedRecord = {
    candidates: record.candidates,
    fetchedAt: record.fetchedAt,
    etag: record.etag,
    singlePage: record.singlePage,
  };
  if (throwOnError) {
    try {
      await deps.kv.put(KV_KEY, JSON.stringify(clean));
    } catch (e) {
      console.error('failed to write releases to KV', e);
      throw e;
    }
    return;
  }
  const put = deps.kv.put(KV_KEY, JSON.stringify(clean)).catch((e) => {
    console.error('failed to write releases to KV', e);
  });
  await schedule(deps, put);
}

function pickFresher(a: CachedRecord | null, b: CachedRecord | null): CachedRecord | null {
  if (a && b) return a.fetchedAt >= b.fetchedAt ? a : b;
  return a ?? b;
}

function candidatesEqual(a: Candidate[], b: Candidate[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function fetchAndStore(
  deps: Deps,
  edgeRec: CachedRecord | null,
  kvRec: CachedRecord | null,
  now: number,
  throwOnError: boolean,
): Promise<Candidate[]> {
  const stale = pickFresher(edgeRec, kvRec);
  const backoffUntil = await readBackoffUntil(deps, edgeRec, now);
  if (backoffUntil && now < backoffUntil) {
    if (throwOnError) {
      console.warn('GitHub API refresh deferred due to rate-limit backoff until', new Date(backoffUntil).toISOString());
      if (!stale || now - stale.fetchedAt > 60 * 60 * 1000) {
        throw new GithubFetchError('GitHub API refresh deferred due to active rate-limit backoff');
      }
      return stale.candidates;
    }
    // 待機中の利用者リクエストで KV を毎回読まないよう Cache API の edgeCachedAt を更新しておく
    if (stale) {
      await writeCacheApi(deps, { ...stale, retryAfter: backoffUntil }, now);
    }
    return stale ? stale.candidates : [];
  }

  let fresh: FetchResult;
  try {
    fresh = await fetchCandidates(deps, stale, now);
  } catch (e) {
    console.error('failed to fetch releases from GitHub', e);
    const isRateLimit = e instanceof GithubFetchError && (e.status === 403 || e.status === 429);
    const retryAfter =
      e instanceof GithubFetchError && e.retryAfterMs
        ? e.retryAfterMs
        : now + DEFAULT_RETRY_SECONDS * 1000;
    if (stale) {
      await writeCacheApi(deps, { ...stale, retryAfter }, now);
    }
    if (isRateLimit) {
      await writeBackoff(deps, retryAfter, now, true);
    } else if (!stale) {
      await writeBackoff(deps, retryAfter, now, false);
    }
    if (throwOnError) throw e;
    return stale ? stale.candidates : [];
  }

  const record: CachedRecord = {
    candidates: fresh.candidates,
    fetchedAt: now,
    etag: fresh.etag,
    singlePage: fresh.singlePage,
  };
  await writeCacheApi(deps, record, now);

  // 内容が変わっていれば 304 判定に関係なく KV へ必ず書く(前回の KV 書き込み失敗からの回復)
  const changed = !kvRec || !candidatesEqual(fresh.candidates, kvRec.candidates);
  const touchDue = !kvRec || now - kvRec.fetchedAt >= KV_TOUCH_MIN_SECONDS * 1000;
  if (changed || touchDue) {
    await writeKv(deps, record, throwOnError);
  }
  return fresh.candidates;
}

export async function refreshCandidates(deps: Deps, options?: { throwOnError?: boolean }): Promise<Candidate[]> {
  const now = (deps.now ?? Date.now)();
  const [edgeRec, kvRec] = await Promise.all([readCacheApi(deps, now), readKv(deps, now)]);
  return fetchAndStore(deps, edgeRec, kvRec, now, Boolean(options?.throwOnError));
}

async function loadCandidates(deps: Deps): Promise<Candidate[]> {
  const now = (deps.now ?? Date.now)();
  const edgeRec = await readCacheApi(deps, now);
  const edgeFreshSeconds = deps.kv ? EDGE_FRESH_SECONDS : NO_KV_FRESH_SECONDS;
  const edgeAgeBase = deps.kv ? (edgeRec?.edgeCachedAt ?? edgeRec?.fetchedAt ?? 0) : (edgeRec?.fetchedAt ?? 0);

  if (edgeRec && now - edgeAgeBase < edgeFreshSeconds * 1000) {
    return edgeRec.candidates;
  }

  const kvRec = await readKv(deps, now);
  if (kvRec && now - kvRec.fetchedAt < KV_MAX_STALE_SECONDS * 1000) {
    await writeCacheApi(deps, kvRec, now);
    return kvRec.candidates;
  }

  return fetchAndStore(deps, edgeRec, kvRec, now, false);
}

// 指定メジャーバージョンのリリースを、バージョン降順で返す
export async function getAllReleases(
  deps: Deps,
  majorVersion: number,
  includesPrerelease = false,
): Promise<Release[]> {
  const candidates = await loadCandidates(deps);
  const filtered = candidates.filter((c) => {
    const v = parseVersion(c.release.version);
    if (!v || v.major !== majorVersion) return false;
    if (c.prerelease && !includesPrerelease) return false;
    return true;
  });

  return filtered
    .map((c) => c.release)
    .sort((a, b) => {
      const result = versionCompare(b.version, a.version);
      if (result !== 0) return result;
      // プレリリースバージョンで比較する
      return spaceship(parseVersion(b.version)!.prerelease, parseVersion(a.version)!.prerelease);
    });
}
