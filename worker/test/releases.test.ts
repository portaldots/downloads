import { describe, expect, it } from 'vitest';
import { getAllReleases, refreshCandidates, type KvStore } from '../src/releases';
import { ghAsset, ghRelease, harness } from './helpers';

describe('getAllReleases (ReleaseInfoServiceTest 相当)', () => {
  it('複数の成果物があるリリースでもPortalDots.zipを選ぶ', async () => {
    const h = harness([[ghRelease('v6.0.0', [ghAsset('PortalDots-update.zip'), ghAsset('PortalDots.zip')])]]);
    const releases = await getAllReleases(h.deps, 6);
    expect(releases).toHaveLength(1);
    expect(releases[0].browser_download_url.endsWith('/PortalDots.zip')).toBe(true);
  });

  it('PortalDots.zipがないリリースは除外する', async () => {
    const h = harness([
      [
        ghRelease('v6.0.1', [ghAsset('a.zip'), ghAsset('b.json')]),
        ghRelease('v6.0.0', []),
        ghRelease('v5.0.2', [ghAsset('PortalDots.zip')]),
      ],
    ]);
    expect(await getAllReleases(h.deps, 6)).toEqual([]);
  });

  it('成果物が1つだけの旧リリースはその成果物を使う', async () => {
    const h = harness([[ghRelease('v1.2.2', [ghAsset('PortalDots_v1.2.2.zip')])]]);
    const releases = await getAllReleases(h.deps, 1);
    expect(releases).toHaveLength(1);
    expect(releases[0].browser_download_url.endsWith('/PortalDots_v1.2.2.zip')).toBe(true);
  });

  it('100件を超えるリリースは次のページも取得する', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ghRelease(`v4.0.${i}`, [ghAsset('PortalDots.zip')]));
    const second = [ghRelease('v6.0.0', [ghAsset('PortalDots.zip')])];
    const h = harness([first, second]);
    const releases = await getAllReleases(h.deps, 6);
    expect(releases.map((r) => r.version)).toEqual(['6.0.0']);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].url).toContain('per_page=100&page=1');
  });

  it('最大10ページで取得を打ち切る', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ghRelease(`v4.0.${i}`, [ghAsset('PortalDots.zip')]));
    const h = harness(Array.from({ length: 12 }, () => full));
    await getAllReleases(h.deps, 4);
    expect(h.calls).toHaveLength(10);
  });
});

describe('絞り込みとソート', () => {
  const pages = [
    [
      ghRelease('v6.0.0-beta.1', [ghAsset('PortalDots.zip')], true),
      ghRelease('v6.0.0', [ghAsset('PortalDots.zip')]),
      ghRelease('v6.0.0-rc.1', [ghAsset('PortalDots.zip')], true),
      ghRelease('v5.10.0', [ghAsset('PortalDots.zip')]),
      ghRelease('v5.9.1', [ghAsset('PortalDots.zip')]),
      ghRelease('v5.2.0', [ghAsset('PortalDots.zip')]),
      ghRelease('not-semver', [ghAsset('PortalDots.zip')]),
      ghRelease('v01.0.0', [ghAsset('PortalDots.zip')]),
    ],
  ];

  it('メジャーバージョンで絞り込み、バージョン降順に並べる', async () => {
    const h = harness(pages);
    expect((await getAllReleases(h.deps, 5)).map((r) => r.version)).toEqual(['5.10.0', '5.9.1', '5.2.0']);
  });

  it('プレリリースは既定で除外する', async () => {
    const h = harness(pages);
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('プレリリースを含める場合、正式版 > rc > beta の順になる', async () => {
    const h = harness(pages);
    expect((await getAllReleases(h.deps, 6, true)).map((r) => r.version)).toEqual([
      '6.0.0',
      '6.0.0-rc.1',
      '6.0.0-beta.1',
    ]);
  });

  it('該当するメジャーバージョンがなければ空', async () => {
    const h = harness(pages);
    expect(await getAllReleases(h.deps, 99)).toEqual([]);
  });

  it('JSON の形式(キーと published_at)が PHP 版と同じ', async () => {
    const h = harness(pages);
    const [r] = await getAllReleases(h.deps, 5);
    expect(Object.keys(r)).toEqual(['version', 'published_at', 'html_url', 'browser_download_url', 'size', 'body']);
    expect(r.published_at).toBe('2026-01-01T00:00:00+00:00');
    expect(r.size).toBe(100);
  });
});

describe('キャッシュと GitHub 障害時の挙動', () => {
  const pages = [[ghRelease('v6.0.0', [ghAsset('PortalDots.zip')])]];

  it('120秒以内は GitHub を再取得しない', async () => {
    const h = harness(pages);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 119_000);
    await getAllReleases(h.deps, 5);
    expect(h.calls).toHaveLength(1);
  });

  it('120秒を過ぎたら再取得する', async () => {
    const h = harness(pages);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 121_000);
    await getAllReleases(h.deps, 6);
    expect(h.calls).toHaveLength(2);
  });

  it('GitHub が失敗したとき、期限切れでもキャッシュがあれば返す', async () => {
    const h = harness(pages);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 10 * 60_000);
    h.setFail(true);
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('GitHub の障害中は、30秒の間は再取得せず期限切れのキャッシュを返す', async () => {
    const h = harness(pages);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 10 * 60_000);
    h.setFail(true);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 10 * 60_000 + 29_000);
    await getAllReleases(h.deps, 6);
    expect(h.calls).toHaveLength(2);
    h.setNow(1_000_000 + 10 * 60_000 + 31_000);
    await getAllReleases(h.deps, 6);
    expect(h.calls).toHaveLength(3);
  });

  it('GitHub が失敗し、キャッシュもなければ空配列。失敗はキャッシュしない', async () => {
    const h = harness(pages);
    h.setFail(true);
    expect(await getAllReleases(h.deps, 6)).toEqual([]);
    // 失敗直後のバックオフ(30秒)経過後は再取得して回復する
    h.setNow(1_000_000 + 31_000);
    h.setFail(false);
    expect(await getAllReleases(h.deps, 6)).toHaveLength(1);
  });

  it('2ページ目で失敗した場合は空(部分的な結果を返さない)', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ghRelease(`v6.0.${i}`, [ghAsset('PortalDots.zip')]));
    const h = harness([first]);
    const original = h.deps.fetchFn;
    h.deps.fetchFn = (async (input: string, init?: RequestInit) =>
      String(input).includes('page=2') ? new Response('x', { status: 502 }) : original(input, init)) as typeof fetch;
    expect(await getAllReleases(h.deps, 6)).toEqual([]);
  });

  it('GITHUB_TOKEN があれば Authorization ヘッダーを付け、なければ付けない', async () => {
    const withToken = harness(pages, 'dummy-token');
    await getAllReleases(withToken.deps, 6);
    expect(withToken.calls[0].headers.Authorization).toBe('Bearer dummy-token');

    const without = harness(pages);
    await getAllReleases(without.deps, 6);
    expect(without.calls[0].headers.Authorization).toBeUndefined();
  });

  it('ETag を保存し、期限切れ後は If-None-Match を送って 304 ならキャッシュを再利用する', async () => {
    const h = harness(pages);
    let callCount = 0;
    const orig = h.deps.fetchFn;
    h.deps.fetchFn = (async (input: string, init?: RequestInit) => {
      callCount += 1;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      h.calls.push({ url: String(input), headers: hdrs });
      if (callCount === 1) {
        return new Response(JSON.stringify(pages[0]), {
          status: 200,
          headers: { ETag: '"etag-v1"' },
        });
      }
      if (hdrs['If-None-Match'] === '"etag-v1"') {
        return new Response(null, { status: 304, headers: { ETag: '"etag-v1"' } });
      }
      return orig(input, init);
    }) as unknown as typeof fetch;

    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    h.setNow(1_000_000 + 121_000);
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    expect(h.calls[1].headers['If-None-Match']).toBe('"etag-v1"');
  });

  it('Cache API が空でも KV に新鮮なキャッシュがあれば GitHub を叩かずに返す', async () => {
    const kvMap = new Map<string, string>();
    const kv: KvStore = {
      async get(key) { return kvMap.get(key) ?? null; },
      async put(key, value) { kvMap.set(key, value); },
    };
    const h1 = harness(pages);
    h1.deps.kv = kv;
    await refreshCandidates(h1.deps);
    expect(h1.calls).toHaveLength(1);

    // 別のエッジ POP(Cache API が空)を想定
    const h2 = harness(pages);
    h2.deps.kv = kv;
    h2.setNow(1_000_000 + 60_000);
    expect((await getAllReleases(h2.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    expect(h2.calls).toHaveLength(0);
  });

  it('GitHub 障害時に Cache API が空でも KV の期限切れキャッシュをフォールバック返却する', async () => {
    const kvMap = new Map<string, string>();
    const kv: KvStore = {
      async get(key) { return kvMap.get(key) ?? null; },
      async put(key, value) { kvMap.set(key, value); },
    };
    const h1 = harness(pages);
    h1.deps.kv = kv;
    await refreshCandidates(h1.deps);

    const h2 = harness(pages);
    h2.deps.kv = kv;
    h2.setNow(1_000_000 + 35 * 60_000);
    h2.setFail(true);
    expect((await getAllReleases(h2.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('KV が 30 分以内なら利用者リクエストは GitHub API を叩かない(Cron 主導)', async () => {
    const kvMap = new Map<string, string>();
    const kv: KvStore = {
      async get(key) { return kvMap.get(key) ?? null; },
      async put(key, value) { kvMap.set(key, value); },
    };
    const h1 = harness(pages);
    h1.deps.kv = kv;
    await refreshCandidates(h1.deps);
    expect(h1.calls).toHaveLength(1);

    const h2 = harness(pages);
    h2.deps.kv = kv;
    h2.setNow(1_000_000 + 25 * 60_000);
    expect((await getAllReleases(h2.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    expect(h2.calls).toHaveLength(0);
  });

  it('403 レート制限の x-ratelimit-reset を尊重し、リセット時刻まで再試行しない', async () => {
    const h = harness(pages);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 121_000);
    const resetSec = Math.floor((1_000_000 + 121_000) / 1000) + 120;
    h.deps.fetchFn = (async (input: string, init?: RequestInit) => {
      h.calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response('rate limit', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) },
      });
    }) as unknown as typeof fetch;

    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    expect(h.calls).toHaveLength(2);
    // 60秒後(リセット時刻前)は再試行しない
    h.setNow(1_000_000 + 121_000 + 60_000);
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    expect(h.calls).toHaveLength(2);
    // リセット時刻経過後は再試行する
    h.setNow(resetSec * 1000 + 2000);
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
    expect(h.calls).toHaveLength(3);
  });

  it('前回 1 件以上あり今回 0 件なら空配列で上書きせず前回データを保持する', async () => {
    const h = harness(pages);
    await getAllReleases(h.deps, 6);
    h.setNow(1_000_000 + 121_000);
    h.deps.fetchFn = (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('KV の要素が破損していても 500 にせず破棄して再取得する', async () => {
    const kvMap = new Map<string, string>([
      ['candidates:v3', JSON.stringify({ candidates: [null, {}], fetchedAt: 1_000_000 })],
    ]);
    const kv: KvStore = {
      async get(key) { return kvMap.get(key) ?? null; },
      async put(key, value) { kvMap.set(key, value); },
    };
    const h = harness(pages);
    h.deps.kv = kv;
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('draft リリースおよび PortalDots*.zip 以外の単独成果物は除外する', async () => {
    const h = harness([
      [
        { ...ghRelease('v6.2.0', [ghAsset('PortalDots.zip')]), draft: true },
        ghRelease('v6.1.0', [ghAsset('manifest.json')]),
        ghRelease('v6.0.0', [ghAsset('PortalDots.zip')]),
      ],
    ]);
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('Cron 向け throwOnError では失敗時に古いキャッシュを残しつつ例外を投げる', async () => {
    const h = harness(pages);
    await refreshCandidates(h.deps);
    h.setNow(1_000_000 + 121_000);
    h.setFail(true);
    await expect(refreshCandidates(h.deps, { throwOnError: true })).rejects.toThrow();
    expect((await getAllReleases(h.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
  });

  it('5分おきの Cron が動き続ければ 60 分経過しても別拠点の利用者リクエストは GitHub を叩かない(R2-M1)', async () => {
    const kvMap = new Map<string, string>();
    const kv: KvStore = {
      async get(key) { return kvMap.get(key) ?? null; },
      async put(key, value) { kvMap.set(key, value); },
    };
    const cron = harness(pages);
    cron.deps.kv = kv;
    let now = 1_000_000;
    for (let step = 0; step <= 12; step++) {
      cron.setNow(now + step * 5 * 60_000);
      await refreshCandidates(cron.deps, { throwOnError: true });
      // 別拠点(空の Cache API)からの利用者リクエスト
      const edge = harness(pages);
      edge.deps.kv = kv;
      edge.setNow(now + step * 5 * 60_000 + 10_000);
      expect((await getAllReleases(edge.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);
      expect(edge.calls).toHaveLength(0);
    }
  });

  it('拠点が 403 バックオフ中でも KV が新しくなっていれば新しい内容を返す(R2-M2)', async () => {
    const kvMap = new Map<string, string>();
    const kv: KvStore = {
      async get(key) { return kvMap.get(key) ?? null; },
      async put(key, value) { kvMap.set(key, value); },
    };
    const edge = harness(pages);
    edge.deps.kv = kv;
    await getAllReleases(edge.deps, 6);

    // 35分後にエッジ側が 403 を受けてバックオフに入る
    edge.setNow(1_000_000 + 35 * 60_000);
    edge.deps.fetchFn = (async () =>
      new Response('rate limit', { status: 403, headers: { 'retry-after': '1800' } })) as unknown as typeof fetch;
    expect((await getAllReleases(edge.deps, 6)).map((r) => r.version)).toEqual(['6.0.0']);

    // 別拠点の Cron が新バージョン v6.1.0 を KV へ反映
    const updatedPages = [[ghRelease('v6.1.0', [ghAsset('PortalDots.zip')]), ...pages[0]]];
    const cron = harness(updatedPages);
    cron.deps.kv = kv;
    cron.setNow(1_000_000 + 38 * 60_000);
    kvMap.delete('backoff:v3');
    await refreshCandidates(cron.deps);

    // 元のエッジ拠点でも 120秒(edgeCachedAt) 経過後は KV の v6.1.0 をすぐ返す
    edge.setNow(1_000_000 + 38 * 60_000 + 5_000);
    expect((await getAllReleases(edge.deps, 6)).map((r) => r.version)).toEqual(['6.1.0', '6.0.0']);
  });
});
