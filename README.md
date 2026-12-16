# kscp-assets

Kashiwazaki SEO ControlPanel が参照するデータ配信用リポジトリ。

- `manifest.json` — 全 `wp-` プラグイン/テーマの最新版情報をまとめた単一ファイル。
  GitHub Actions（`.github/workflows/generate-manifest.yml`）が **4 時間ごとに自動生成・更新** します。
- `tools/generate-manifest.mjs` — 生成スクリプト。

リポジトリ名を変えたプラグイン/テーマには、改名前の名前を `former_slugs` に入れます。
GitHub の改名転送で同じリポジトリにたどり着くことを確かめた名前だけを載せるので、手で書き足す必要はありません。
ControlPanel は、旧名のフォルダで導入されているサイトでも、この名前で照合します。

配信 URL: `https://raw.githubusercontent.com/TsuyoshiKashiwazaki/kscp-assets/main/manifest.json`

手動で即時更新する場合は Actions タブ → **Generate manifest** → **Run workflow**。
認証は GitHub Actions の自動トークンを使うため、追加設定は不要です。
