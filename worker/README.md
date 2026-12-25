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
- 通常更新は **Cron Trigger（5 分間隔 `*/5 * * * *`）** が行い、1 ページ完結時は `If-None-Match`（ETag）で条件付き取得します。利用者のリクエストは KV キャッシュが 30 分以内ならそのまま返すため、アクセス集中時も GitHub API と KV 書き込み回数（無料枠 1,000 writes/日）を抑えます。新しい GitHub リリースの反映は通常 10 分以内です（公開手順では `latest.json` の版番号を確認してから次へ進みます）。
- GitHub 取得が失敗（403 レート制限・429・5xx・8 秒タイムアウト・前回 1 件以上からの 0 件応答など）した場合は、Cache API または KV に残っている直前の成功データを返します。403/429 時は `Retry-After` / `X-RateLimit-Reset`（ヘッダー未指定時は 60 秒）を KV に共有し、再試行を待ちます。Cron 実行時は異常検知のため古いデータを残したままエラー終了します。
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

想定される差分は次の 3 種類のみです（本番の PHP 版が一時的に GitHub のレート制限に達している場合を除く）。

- リダイレクト先組織名の正規化（`github.com/portal-dots/...` → `github.com/portaldots/...`）
- 存在しないメジャーバージョンの `/downloads/latest.zip` が `500` から `404` へ改善
- SemVer ではない `/downloads/PortalDots-{version}.zip` が `302` から `404` へ改善

## デプロイと本番切り替え

1. **事前準備**: `portaldots.com` ゾーンを Cloudflare DNS へ移行し、既存の全レコード（`www`、`docs`、`demo`、`releases`、メール用の `MX` / `TXT`）を欠落なく引き継ぎます。切り替え 24 時間以上前に `releases.portaldots.com` の TTL を 300 秒程度に下げておくと切り戻しが速くなります。
2. KV Namespace を作成し、`wrangler.toml` の `[[kv_namespaces]]` の `id` に設定します。
   ```bash
   npx wrangler kv namespace create RELEASES_KV
   ```
3. 本番では権限なし（公開リポジトリ読み取りのみ）の fine-grained token を Secret に登録します。
   ```bash
   npx wrangler secret put GITHUB_TOKEN
   ```
4. **事前検証（切り替え前に旧サーバーを止めずに実施）**:
   - `portaldots.com` ゾーンで **Bot Fight Mode を無効** にします（有効にするとレンタルサーバーの PHP/Guzzle からの API リクエストがチャレンジで失敗する場合があります）。
   - 先に検証用サブドメイン（例: `releases-cf.portaldots.com`）を Worker のカスタムドメインに割り当て、Cron が KV（`candidates:v3`）へ書き込んだ後、`scripts/compare.sh https://releases.portaldots.com https://releases-cf.portaldots.com` で一致を確認します。
   - レンタルサーバー上の PHP（または同等環境）から `https://releases-cf.portaldots.com/releases/latest.json?major_version=5` を取得し、Cloudflare 経由の応答が 200 JSON であることを確認します。
5. **本番切り替え**:
   - `wrangler.toml` で `workers_dev = false`、`preview_urls = false`、`routes = [{ pattern = "releases.portaldots.com", custom_domain = true }]` を設定してデプロイします（既存の `releases` の A/AAAA レコードと競合して失敗する場合は、管理画面で競合レコードの削除と同時にカスタムドメインを作成し、証明書発行の空白を最小化します）。
   - 切り替え直後に `https://releases.portaldots.com/releases/latest.json?major_version=5` とレンタルサーバーからの取得を再度確認します。検証用サブドメインのカスタムドメインは確認後に削除します。

## 切り戻し

1. `wrangler.toml` の `routes` を外して再デプロイ（または Cloudflare 管理画面でカスタムドメインを削除）。
2. DNS の `releases.portaldots.com` を旧コアサーバー（A: `163.44.176.12`、AAAA: `2400:8500:1301:162::12:1`、DNS only）へ戻します。
3. 旧サーバーの PHP 版は切り替え後もしばらく停止せず残します。
