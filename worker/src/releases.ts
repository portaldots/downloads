import { fullVersion, parseVersion, spaceship, versionCompare } from './version';

const PER_PAGE = 100;
const MAX_PAGES = 10;
const ZIP_ASSET_NAME = 'PortalDots.zip';
// キャッシュの有効期間(秒)。KV + ETag(304) により未認証 GitHub API でもレート制限に掛からない
const FRESH_SECONDS = 120;
// GitHub 取得に失敗したあと、次に再取得を試すまでの秒数
const RETRY_SECONDS = 30;
// KV への 304 メタデータ書き込み間隔(秒)。無料枠 1,000 writes/日を余裕で下回るよう抑制する
const KV_TOUCH_MIN_SECONDS = 300;
// 期限切れでも GitHub 障害時に返せるよう、Cache API 側には長めに残す
const RETAIN_SECONDS = 7 * 24 * 60 * 60;
const CACHE_KEY = 'https://portaldots-releases.invalid/candidates/v2';
const KV_KEY = 'candidates:v2';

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
  etag?: string;
  singlePage?: boolean;
}

interface GithubAsset {
  name?: string;
  size: number;
  browser_download_url: string;
}

interface GithubRelease {
  tag_name: string;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
  body: string | null;
  assets?: GithubAsset[];
}

export function findZipAsset(assets: GithubAsset[]): GithubAsset | null {
  const named = assets.find((a) => a.name === ZIP_ASSET_NAME);
  if (named) return named;
  // PortalDots_v1.2.2.zip のように別名の成果物を1つだけ持つ旧リリースは、その成果物を使う
  if (assets.length === 1) return assets[0];
  return null;
}

// Carbon の toIso8601String() と同じ形式 (2026-01-01T00:00:00+00:00)
function toIso8601(value: string | null, now: number): string {
  const date = value === null ? new Date(now) : new Date(value);
  return date.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

interface FetchResult {
  candidates: Candidate[];
  etag?: string;
  singlePage: boolean;
  notModified: boolean;
}

async function fetchCandidates(deps: Deps, stale: CachedRecord | null): Promise<FetchResult> {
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
    // 1ページ完結の直前キャッシュに ETag があれば条件付きリクエストを送る(304 は GitHub レート制限を消費しない)
    if (page === 1 && stale?.singlePage && stale.etag) {
      headers['If-None-Match'] = stale.etag;
    }

    const res = await deps.fetchFn(url, { headers });
    if (page === 1 && res.status === 304 && stale) {
      return {
        candidates: stale.candidates,
        etag: res.headers.get('ETag') ?? stale.etag,
        singlePage: true,
        notModified: true,
      };
    }
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);

    if (page === 1) {
      firstPageEtag = res.headers.get('ETag') ?? undefined;
    }
    pagesFetched += 1;

    const releases = (await res.json()) as unknown;
    if (!Array.isArray(releases)) throw new Error('GitHub API returned a non-array');

    for (const r of releases as GithubRelease[]) {
      const version = parseVersion(r.tag_name);
      if (!version) continue;
      const asset = findZipAsset(r.assets ?? []);
      if (!asset) continue;
      result.push({
        prerelease: Boolean(r.prerelease),
        release: {
          version: fullVersion(version),
          published_at: toIso8601(r.published_at, (deps.now ?? Date.now)()),
          html_url: r.html_url,
          browser_download_url: asset.browser_download_url,
          size: asset.size,
          body: r.body ?? '',
        },
      });
    }
    if (releases.length < PER_PAGE) break;
  }

  const singlePage = pagesFetched === 1;
  return {
    candidates: result,
    etag: singlePage ? firstPageEtag : undefined,
    singlePage,
    notModified: false,
  };
}

function parseCachedRecord(raw: unknown): CachedRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Partial<CachedRecord>;
  if (!Array.isArray(rec.candidates) || typeof rec.fetchedAt !== 'number') return null;
  return {
    candidates: rec.candidates,
    fetchedAt: rec.fetchedAt,
    etag: typeof rec.etag === 'string' ? rec.etag : undefined,
    singlePage: Boolean(rec.singlePage),
  };
}

async function readCacheApi(deps: Deps): Promise<CachedRecord | null> {
  try {
    const cached = await deps.cache.match(new Request(CACHE_KEY));
    if (!cached) return null;
    return parseCachedRecord(await cached.json());
  } catch {
    return null;
  }
}

async function readKv(deps: Deps): Promise<CachedRecord | null> {
  if (!deps.kv) return null;
  try {
    const text = await deps.kv.get(KV_KEY, 'text');
    if (!text) return null;
    return parseCachedRecord(JSON.parse(text));
  } catch (e) {
    console.error('failed to read releases from KV', e);
    return null;
  }
}

function schedule(deps: Deps, p: Promise<unknown>): Promise<void> | void {
  if (deps.waitUntil) {
    deps.waitUntil(p);
    return;
  }
  return p.then(() => undefined);
}

async function writeCacheApi(deps: Deps, record: CachedRecord): Promise<void> {
  const put = deps.cache.put(
    new Request(CACHE_KEY),
    new Response(JSON.stringify(record), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${RETAIN_SECONDS}`,
        'X-Fetched-At': String(record.fetchedAt),
      },
    }),
  );
  await schedule(deps, put);
}

async function writeKv(deps: Deps, record: CachedRecord): Promise<void> {
  if (!deps.kv) return;
  const put = deps.kv.put(KV_KEY, JSON.stringify(record)).catch((e) => {
    console.error('failed to write releases to KV', e);
  });
  await schedule(deps, put);
}

export async function refreshCandidates(deps: Deps): Promise<Candidate[]> {
  const now = (deps.now ?? Date.now)();
  const [edgeRec, kvRec] = await Promise.all([readCacheApi(deps), readKv(deps)]);
  const stale =
    edgeRec && kvRec ? (edgeRec.fetchedAt >= kvRec.fetchedAt ? edgeRec : kvRec) : (edgeRec ?? kvRec);

  try {
    const fresh = await fetchCandidates(deps, stale);
    const record: CachedRecord = {
      candidates: fresh.candidates,
      fetchedAt: now,
      etag: fresh.etag,
      singlePage: fresh.singlePage,
    };
    await writeCacheApi(deps, record);
    const kvShouldWrite =
      !fresh.notModified || !kvRec || now - kvRec.fetchedAt >= KV_TOUCH_MIN_SECONDS * 1000;
    if (kvShouldWrite) {
      await writeKv(deps, record);
    }
    return fresh.candidates;
  } catch (e) {
    console.error('failed to fetch releases from GitHub', e);
    if (stale) {
      const backoffRecord: CachedRecord = {
        ...stale,
        fetchedAt: now - (FRESH_SECONDS - RETRY_SECONDS) * 1000,
      };
      await writeCacheApi(deps, backoffRecord);
      return stale.candidates;
    }
    return [];
  }
}

async function loadCandidates(deps: Deps): Promise<Candidate[]> {
  const now = (deps.now ?? Date.now)();
  const edgeRec = await readCacheApi(deps);
  if (edgeRec && now - edgeRec.fetchedAt < FRESH_SECONDS * 1000) {
    return edgeRec.candidates;
  }

  const kvRec = await readKv(deps);
  if (kvRec && now - kvRec.fetchedAt < FRESH_SECONDS * 1000) {
    await writeCacheApi(deps, kvRec);
    return kvRec.candidates;
  }

  const stale =
    edgeRec && kvRec ? (edgeRec.fetchedAt >= kvRec.fetchedAt ? edgeRec : kvRec) : (edgeRec ?? kvRec);

  try {
    const fresh = await fetchCandidates(deps, stale);
    const record: CachedRecord = {
      candidates: fresh.candidates,
      fetchedAt: now,
      etag: fresh.etag,
      singlePage: fresh.singlePage,
    };
    await writeCacheApi(deps, record);
    const kvShouldWrite =
      !fresh.notModified || !kvRec || now - kvRec.fetchedAt >= KV_TOUCH_MIN_SECONDS * 1000;
    if (kvShouldWrite) {
      await writeKv(deps, record);
    }
    return fresh.candidates;
  } catch (e) {
    console.error('failed to fetch releases from GitHub', e);
    if (stale) {
      // 障害中に毎リクエスト GitHub を叩かないよう、RETRY_SECONDS 後まで再取得を待つ
      await writeCacheApi(deps, {
        ...stale,
        fetchedAt: now - (FRESH_SECONDS - RETRY_SECONDS) * 1000,
      });
      return stale.candidates;
    }
    return [];
  }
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
