---
type: Playbook
title: 画面で行う設定
description: Cloudflare と GitHub の画面で行う設定の手順と理由。同じ環境を作り直すときに使う。
tags: [operations]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T14:21:15Z" }
---

# 画面で行う設定

Cloudflare と GitHub の画面で行った設定は、コードに残りません。ここに手順と理由をまとめ、同じ環境を作り直せるようにします。

## 環境ごとの設定

アカウントやリポジトリのように環境ごとに違う値は、[`settings.env.example`](../settings.env.example) をコピーした `settings.env` に書く。コミットはしない。同じ名前の環境変数があれば、そちらを優先する。デプロイのときに [`cloudflare.config.ts`](../cloudflare.config.ts) が読み、足りない値があればデプロイを止める。

シークレットはこのファイルに書かず、Worker に登録する。`settings.env` がなくても、型の確認とテストは動く。

## AI Gateway

[ADR 0007](adr/0007-cost-limits.md) で決めた、Claude の利用料の上限をここで設定します。

- ゲートウェイの ID は `default`。変えるときは [`cloudflare.config.ts`](../cloudflare.config.ts) の `AI_GATEWAY_ID` も変える
- アカウント ID は `settings.env` の `AI_GATEWAY_ACCOUNT_ID` に書く
- 認証を有効にする。Worker はリクエストに `AI_GATEWAY_TOKEN` を付ける（[`src/sandbox/outbound.ts`](../src/sandbox/outbound.ts) を参照）
- 費用の上限は 1 日 10 ドル。期間は 86,400 秒、方式は fixed にする
- ログの収集を有効にする

## GitHub App

[ADR 0002](adr/0002-github-app.md) で決めた、個人のアクセストークンを使わない方針をここで設定します。

App の名前は `57-brewer`。クライアント ID は `settings.env` の `GITHUB_APP_CLIENT_ID` に書く。リポジトリの権限は次のとおり。

| 権限 | 設定 | 用途 |
|---|---|---|
| Contents | Read and write | clone とコミット |
| Pull requests | Read and write | PR の作成 |
| Issues | Read and write | ラベルの通知とコメント |
| Actions | Read-only | 失敗した検査のログの取得 |
| Workflows | **付けない** | ファクトリーが自分の検査を変えられないようにするため（[ADR 0008](adr/0008-checks-outside-factory.md)） |

- 受け取るイベントは Issues、Workflow run、Pull request review、Push
- Webhook の URL は `https://<Worker のドメイン>/github/webhook`。Secret は `GITHUB_WEBHOOK_SECRET` と同じ値にする
- 権限を増やしたときは、インストール先での承認も必要になる

## リポジトリを追加する

[ADR 0011](adr/0011-several-repositories.md) で決めた、対象リポジトリを増やす手順です。

1. GitHub App のインストール先の設定で、リポジトリへのアクセスを許可する
2. リポジトリに `57-brewer` と `allow-deps` のラベルを作る。予定を使うなら `57-brewer:schedule` も作り、フォームをコピーする（[定期的に作業を頼む](schedule.md)）
3. `settings.env` の `GITHUB_REPOSITORIES` に追加し、デプロイする
4. PR で検査を実行する `.github/workflows/check.yml` を用意する。別の名前では自動修正が動かない
5. ビルドやテストの方法を、リポジトリの `CLAUDE.md` に書く

インストール時のスクリプトと、npm 以外からのダウンロードが必要なビルドは、作業場では動きません。

## シークレット

[`cloudflare.config.ts`](../cloudflare.config.ts) で `bindings.secret()` になっているものについて、用途、作り方、入れ替え方をまとめます。

| シークレット | 用途 | 作り方 | 入れ替え方 |
|---|---|---|---|
| `AI_GATEWAY_TOKEN` | AI Gateway の認証トークン（[`src/sandbox/outbound.ts`](../src/sandbox/outbound.ts)） | ゲートウェイの Settings で、このゲートウェイ用のトークンを作る。値は作ったときにしか表示されない | 新しいトークンを作って Worker に登録し、動作を確認してから古いトークンを無効にする |
| `API_TOKEN` | Worker の API を呼ぶときの `Authorization: Bearer` の値（[`src/entry/index.ts`](../src/entry/index.ts)） | ランダムな文字列を生成する | 新しい値を Worker に登録し、呼び出し元の値も変える |
| `GITHUB_APP_PRIVATE_KEY` | GitHub App のトークン発行に使う秘密鍵（[`src/github/github-app.ts`](../src/github/github-app.ts)） | GitHub App の画面で PEM をダウンロードし、PKCS#8 の DER に変換して Base64 にする | 新しい鍵を作り、同じ手順で変換して Worker に登録する。動作を確認してから、GitHub App の画面で古い鍵を削除する |
| `GITHUB_WEBHOOK_SECRET` | GitHub からの Webhook の署名の検証（[`src/entry/webhook.ts`](../src/entry/webhook.ts)） | ランダムな文字列を生成する | 新しい値を Worker に登録し、すぐに GitHub App の Webhook の Secret も同じ値に変える。両方が揃うまでの通知は拒否される |

Worker への登録は `npm run deploy -- --secrets-file <ファイル>` で行う。最初のデプロイと、値を入れ替えるときだけ必要になる。登録した値は Worker に残るので、ふだんのデプロイでは渡さない。

ローカルで使う値は、[`.dev.vars.example`](../.dev.vars.example) をコピーした `.dev.vars` に置き、コミットしない。

## ラベル

[`src/entry/webhook.ts`](../src/entry/webhook.ts) と [ADR 0004](adr/0004-dependency-approval.md)、[ADR 0012](adr/0012-owner-written-issues.md) に合わせる。どのラベルも、オーナーが書いた Issue で有効になる。`57-brewer` と `allow-deps` は、予定から作った Issue でも使える。

| ラベル | 意味 | 付けてよい人 |
|---|---|---|
| `57-brewer` | この Issue で作業を始める。ファクトリーが作った PR にも、見分けるために自動で付く | オーナー（`GITHUB_OWNER_ID`）だけ。ほかの人が付けても無視される |
| `allow-deps` | 依存関係のファイルを含む変更でも PR を作ってよいという承認 | オーナー（`GITHUB_OWNER_ID`）だけ。ほかの人が付けても承認にならない |
| `57-brewer:schedule` | Issue の内容を予定として登録する。外すと止まる（[定期的に作業を頼む](schedule.md)） | オーナーだけ。ほかの人が付けても無視される |

## デプロイ

Docker が必要。

1. `main` の検査が成功していることを確認する
2. `npm run deploy` を実行する。シークレットの値は要らない
3. 署名のない Webhook と、トークンのない API へのリクエストに 401 が返ることを確認する

## リリース

番号の決め方は [ADR 0018](adr/0018-versioning.md) にある。

1. マージする前に、PR に `enhancement`（機能追加）か `bug`（バグ修正）のラベルを付ける。リリースノートの分類に使う
2. PR をマージし、デプロイする
3. GitHub の Releases で、デプロイしたコミットに `0.1.0` の形のタグを付ける。`v` は付けない。「Generate release notes」で説明を作る

数字で始まるタグはルールセットで変更と削除を禁止している。付け間違えたら、次の番号でリリースし直す。

## 依存関係の更新

[`.github/dependabot.yml`](../.github/dependabot.yml) の設定で、Dependabot が週に 1 回、種類ごとに 1 つの PR にまとめる。次のものは対象外なので、人が更新する。

- `vite`、`vite-plus`、`vitest`: `package.json` の `overrides` と同時に変える必要がある
- Node.js のメジャーバージョン: [`Dockerfile`](../Dockerfile) と、検査の `.github/workflows/check.yml` をそろえる
- Claude Code: [`Dockerfile`](../Dockerfile) の中でインストールしている

Bun のパッケージでは、脆弱性を直す PR は自動で作られない。
