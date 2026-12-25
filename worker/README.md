# PortalDots リリース情報サーバー (Cloudflare Workers 版)

`https://releases.portaldots.com/` を Cloudflare Workers で動かすための実装です。リポジトリ直下の PHP (Laravel) 版と同じ URL・同じレスポンスを返します。PHP 版は切り戻し用にそのまま残してあります。

## エンドポイント

| パス | 内容 |
| --- | --- |
| `GET /` | `https://github.com/portaldots/downloads` へ 301 |
| `GET /releases?current_major_version=N[&includes_prerelease=1]` | HTML 一覧 |
| `GET /releases.json?current_major_version=N[&includes_prerelease=1]` | リリースの JSON 配列(降順) |
| `GET /releases/latest.json?major_version=N[&includes_prerelease=1]` | 最新 1 件。該当なしは `{}` |
| `GET /downloads/latest.zip?major_version=N` | 最新版 ZIP へ 302。該当なしは 404 |
| `GET /downloads/PortalDots-{version}.zip` | SemVer なら GitHub の ZIP へ 302、不正なら 404 |

全レスポンスに `Access-Control-Allow-Origin: *` と `X-Robots-Tag: noindex` を付けます。

## キャッシュと障害時の動作

- GitHub Releases API を 100 件ずつ最大 10 ページ取得し、`draft` でないリリースから `PortalDots.zip`（単独成果物の旧リリースは `PortalDots*.zip` かつ正規の GitHub リリース URL のみ）を選びます。
- 取得結果は **Workers KV (`RELEASES_KV`)** と **Cache API** の 2 層に保持します。
- 通常更新は **Cron Trigger（5 分間隔 `*/5 * * * *`）** が行い、1 ページ完結時は `If-None-Match`（ETag）で条件付き取得します。利用者のリクエストは KV キャッシュが 30 分以内ならそのまま返すため、アクセス集中時も GitHub API と KV 書き込み回数（無料枠 1,000 writes/日）を抑えます。
- GitHub 取得が失敗（403 レート制限・429・5xx・8 秒タイムアウト・前回 1 件以上からの 0 件応答など）した場合は、Cache API または KV に残っている直前の成功データを返します。403/429 時は `Retry-After` / `X-RateLimit-Reset` を尊重して再試行を待ちます。Cron 実行時は異常検知のため古いデータを残したままエラー終了します。
- **トークン推奨**: 未認証の GitHub API は共有 IP 枠（60 回/時）の影響を受け、未認証時の 304 はレート制限対象外になりません。本番運用では権限なしの読み取り専用 fine-grained token を `GITHUB_TOKEN` Secret に登録することを推奨します。

## ローカルで確認する

Node.js 20 以上が必要です。

```bash
cd worker
npm ci
npm test
npm run typecheck
npm run dev      # http://127.0.0.1:8787 で起動
```

### 旧サーバーとの比較

```bash
scripts/compare.sh https://releases.portaldots.com http://127.0.0.1:8787
```

## デプロイと本番切り替え

1. KV Namespace を作成し、`wrangler.toml` の `[[kv_namespaces]]` の `id` に設定します。
   ```bash
   npx wrangler kv namespace create RELEASES_KV
   ```
2. 本番では権限なし（公開リポジトリ読み取りのみ）の fine-grained token を Secret に登録します。
   ```bash
   npx wrangler secret put GITHUB_TOKEN
   ```
3. `wrangler.toml` で `workers_dev = false`、`preview_urls = false`、`routes = [{ pattern = "releases.portaldots.com", custom_domain = true }]` を有効化してデプロイします。
4. **Cloudflare ゾーン側の注意**: `portaldots.com` ゾーンで **Bot Fight Mode を無効** にしてください（有効にするとレンタルサーバーの PHP/Guzzle からの API リクエストがチャレンジで失敗する場合があります）。切り替え前にレンタルサーバー上の PHP から `https://releases.portaldots.com/releases/latest.json?major_version=5` を取得できることを確認します。

## 切り戻し

1. `wrangler.toml` の `routes` を外して再デプロイ（または Cloudflare 管理画面でカスタムドメインを削除）。
2. DNS の `releases.portaldots.com` を旧コアサーバー（A: `163.44.176.12`、AAAA: `2400:8500:1301:162::12:1`、DNS only）へ戻します。
3. 旧サーバーの PHP 版は切り替え後もしばらく停止せず残します。
