<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
    <img src="assets/logo-light.png" alt="五七酒造" width="420">
  </picture>
  <h1>57-brewery</h1>

<a href="https://github.com/mathatomo57/57-brewery/releases"><img alt="リリース" src="https://img.shields.io/github/v/release/mathatomo57/57-brewery?style=for-the-badge&label=release&labelColor=000000&color=c8321f"></a>
<a href="LICENSE"><img alt="ライセンス" src="https://img.shields.io/github/license/mathatomo57/57-brewery?style=for-the-badge&labelColor=000000&color=c8321f"></a>

</div>

## はじめに

GitHub の Issue にラベルを付けると、Claude Code がコンテナの中で作業し、PR を作るシステムです。Cloudflare Workers、Durable Objects、Containers で動きます。

「こんなの作ろう」と思いついたときに、Issue を書くだけで試せる場所として作っています。

- 仕組みを知りたいときは、[システム構成と作業の流れ](docs/architecture.md) を読んでください。
- 自分の環境で動かすときは、[設定の手順](docs/setup.md) に沿って進めてください。Cloudflare のアカウント、GitHub App、Docker が必要で、Cloudflare と Claude の利用には料金がかかります。

## ドキュメント

用語や設計で決めたことは [`docs/`](docs/index.md) にあります。

## 開発への参加

変更を確認する方法は [CONTRIBUTING.md](CONTRIBUTING.md) にあります。個人用に作っているため、Issue や PR には対応できないことがあります。
