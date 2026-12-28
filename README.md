# PortalDots リリース情報サーバー

`https://releases.portaldots.com/` で稼働している、PortalDots のリリース情報とダウンロード URL を提供する Cloudflare Workers サーバーです。PortalDots 本体の更新確認機能や公式サイトから参照されます。

## エンドポイント

| パス | 内容 |
| --- | --- |
| `GET /` | `https://github.com/portaldots/downloads` へ 301 リダイレクト |
| `GET /releases?current_major_version=N[&includes_prerelease=1]` | 指定したメジャーバージョンのリリース一覧（HTML） |
| `GET /releases.json?current_major_version=N[&includes_prerelease=1]` | 指定したメジャーバージョンのリリース一覧（JSON 配列、新しい順） |
| `GET /releases/latest.json?major_version=N[&includes_prerelease=1]` | 指定したメジャーバージョンの最新リリース 1 件（JSON、該当なしは `{}`） |
| `GET /downloads/latest.zip?major_version=N` | 指定したメジャーバージョンの最新版 ZIP へ 302 リダイレクト（該当なしは 404） |
| `GET /downloads/PortalDots-{version}.zip` | 指定した SemVer バージョンの ZIP へ 302 リダイレクト（形式不正は 404） |

すべてのレスポンスに `Access-Control-Allow-Origin: *` と `X-Robots-Tag: noindex` を付けます。

## データの取得とキャッシュ

- `portaldots/PortalDots` の GitHub Releases API を 100 件ずつ最大 10 ページ取得し、`draft` でないリリースのうち `PortalDots.zip` を持つものを対象にします。成果物が 1 件のみの過去リリースでは、ファイル名が `PortalDots*.zip` で正規の GitHub リリース URL を持つものも対象に含めます。
- 取得結果は Workers KV（`RELEASES_KV`）と Cache API の 2 層に保持します。5 分間隔の Cron Trigger（`*/5 * * * *`）で更新し、KV のデータが 30 分以内であればそのまま返すため、アクセスが集中しても GitHub API の呼び出しが増えません。
- レート制限や 5xx 応答、タイムアウトなどで GitHub API から取得できない場合は、Cache API または KV に残っている直前の成功データを返します。

## ローカル開発

Node.js 20 以上が必要です。ソースコードは `worker/` にあります。

```bash
cd worker
npm ci
npm test
npm run typecheck
npm run dev
```

`npm run dev` を実行すると `http://127.0.0.1:8787` で起動します。

## デプロイ

独自の Cloudflare アカウントへデプロイする場合は、Workers KV Namespace を作成し、`worker/wrangler.toml` の `[[kv_namespaces]]` の `id` と `routes` を環境に合わせて設定してください。

GitHub API のレート制限を避けるため、公開リポジトリを読み取れる fine-grained personal access token を `GITHUB_TOKEN` Secret に登録してからデプロイします。

```bash
cd worker
npx wrangler kv namespace create RELEASES_KV
npx wrangler secret put GITHUB_TOKEN
npm run deploy
```
