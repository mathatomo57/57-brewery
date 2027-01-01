<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
    <img src="assets/logo-light.png" alt="五七酒造" width="420">
  </picture>
</p>

<h1 align="center">57-brewery</h1>

GitHub の Issue にラベルを付けると、Claude Code がコンテナの中で作業し、PR を作る個人用のシステムです。Cloudflare Workers、Durable Objects、Containers で動きます。

「こんなの作ろう」と思いついたときに、Issue を書くだけで試せる場所として作っています。

## システム構成

```mermaid
flowchart TB
  People(["オーナー、レビューするボット"])

  subgraph GitHub
    Repository["対象リポジトリ<br/>Issue、PR、GitHub Actions の検査"]
  end

  subgraph Cloudflare
    Worker["Worker<br/>通知の署名と送信者を確認"]
    Sandbox["AgentSandbox（Durable Object）<br/>実行の状態を保存し、進め方を決める"]
    Container["コンテナ<br/>Claude Code が作業する"]
    Outbound["Outbound<br/>許可した通信だけを通す"]
    Gateway["AI Gateway<br/>1 日の利用料を制限"]
  end

  Claude["Claude"]
  npm["npm"]

  People -- "Issue、ラベル、レビュー" --> Repository
  Repository -- "通知" --> Worker
  Worker --> Sandbox
  Sandbox -- "PR、コメント" --> Repository
  Sandbox -- "作業を頼み、変更を読み取る" --> Container
  Container -- "すべての通信" --> Outbound
  Outbound --> Gateway
  Gateway --> Claude
  Outbound -- "ダウンロード" --> npm
```

`AgentSandbox` とコンテナは、リポジトリと Issue の組ごとに 1 つずつあります。リポジトリの clone も `Outbound` を通り、作業を始める前だけ許可します。

## 作業の流れ

```mermaid
sequenceDiagram
  actor オーナー
  participant GitHub
  participant Worker
  participant コンテナ as コンテナ（Claude Code）
  オーナー->>GitHub: Issue に 57-brewer ラベルを付ける
  GitHub->>Worker: 通知
  Worker->>コンテナ: リポジトリを clone し、作業を頼む
  コンテナ-->>Worker: 変更したファイル
  Worker->>GitHub: PR を作る
  GitHub->>GitHub: GitHub Actions で検査
  GitHub->>Worker: 検査の失敗を通知
  Worker->>コンテナ: ログを渡し、修正を頼む（2 回まで）
  GitHub->>Worker: レビューを通知
  Worker->>コンテナ: 指摘が正しいかの確認を頼む
  コンテナ-->>Worker: 判定と根拠
  Worker->>コンテナ: 正しい指摘の修正を、新しいコンテナで頼む
  GitHub->>Worker: main が進んだことを通知
  Worker->>GitHub: main を PR に取り込む
  Worker->>コンテナ: 衝突したら、修正を頼む（3 回まで）
  オーナー->>GitHub: 確認してマージする
```

## 安全のための決まり

- コンテナには本物の鍵を渡さない。GitHub への書き込みは Worker が行う
- コンテナが通信できるのは、AI Gateway、対象リポジトリの clone、npm のダウンロードだけ。作業中は GitHub にも届かない
- 作業が始まるのは、オーナーが書いた Issue に、オーナーがラベルを付けたときだけ
- レビューは、オーナーと設定に書いたボットのものだけを受け付ける。指摘が正しいかを別の Claude が確かめ、正しいものだけを直す
- `main` が進んだら、開いている PR に取り込む。人がコミットを追加した PR には取り込まない
- 依存関係のファイルが変わったら、オーナーが `allow-deps` ラベルを付けるまで PR を作らない
- 1 回の作業は 30 分まで。Claude の利用料は AI Gateway で 1 日の上限を決める
- PR のマージは人が行う

決めた理由は [`docs/adr/`](docs/adr/index.md) にあります。

## 自分の環境で動かす

Cloudflare のアカウント、GitHub App、Docker が必要です。Cloudflare と Claude の利用には料金がかかります。

1. [`cloudflare.config.ts`](cloudflare.config.ts) の `AI_GATEWAY_ACCOUNT_ID`、`GITHUB_REPOSITORIES`、`GITHUB_APP_CLIENT_ID`、`GITHUB_OWNER_ID` を自分の値に変える。`GITHUB_REVIEWER_BOT_IDS` には、レビューを受け付けるボットの ID を書く
2. [`docs/setup.md`](docs/setup.md) に沿って、AI Gateway、GitHub App、シークレット、ラベルを用意する
3. 同じ文書の手順でデプロイする

## 開発

```sh
npm install --no-package-lock
npm run typecheck
npx vp lint
npx vp test run
```

テストには Docker が必要です。Docker がない環境では `npm run test:no-docker` を使います。

個人用に作っているため、Issue や PR には対応できないことがあります。

## ライセンス

[MIT](LICENSE)
