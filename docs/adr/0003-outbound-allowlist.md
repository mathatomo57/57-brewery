---
type: Architecture Decision
title: "0003 コンテナの通信は許可したものだけを通す"
description: コンテナから通信できる相手を AI Gateway、自分のリポジトリの clone、npm のダウンロードに限る。
tags: [security, network]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-31T03:09:01Z" }
sources:
  - id: pr-6
    resource: https://github.com/mathatomo57/57-brewery/pull/6
    title: コンテナから npm のダウンロードだけを許可
---

# 0003 コンテナの通信は許可したものだけを通す

## 背景

コンテナの中では、信頼できないコードが動く可能性があります。自由に通信できると、コードを外部に送れます。一方で、テストやビルドには npm のパッケージが必要です。

## 決定

コンテナの HTTP と HTTPS の通信はすべて `Outbound` が受け取ります。許可するのは次の 3 つです。

| 相手 | 許可すること |
|---|---|
| AI Gateway | このシステム用の Gateway へのリクエスト |
| `github.com` | 作業中の依頼があるリポジトリの clone と fetch だけ |
| `registry.npmjs.org` | GET と HEAD |

npm の GET 以外を断るのは、パッケージの公開を使ってコードを外に送れるためです。インストール時のスクリプトも既定で無効にします。

`github.com` は、作業中の依頼があるリポジトリ以外には 403 を返します。ファクトリーが扱うほかのリポジトリも対象です（[0011](0011-several-repositories.md)）。公開リポジトリに書かれた悪意のある指示を読み込むおそれを減らすためです。さらに、Claude Code のタスクが動いている間は `github.com` への通信をすべて止めます。`AgentSandbox` が `Outbound` に渡す `props`（`repository`）でこの切り替えをします。タスクを始めたことはストレージに記録するため、Durable Object が再起動しても止めた状態のままになります。新しいコンテナを始めたときだけ、次の clone のために許可し直します。

QA 用のコンテナを分ける案もありましたが、Claude Code が自分でテストして直せなくなるため採用しませんでした。

## 結果

- インストール時に npm 以外からファイルを取得するパッケージは使えない
- スクリプトの無効化は Claude Code が解除できるため、防御として頼るのは通信の制限のほうにする
- パッケージのコードは変更と同じコンテナで動くので、[0004](0004-dependency-approval.md) の承認で補う
- タスクが動いている間は `github.com` に全く届かないため、依頼とは別のリポジトリにある指示をコンテナが読みに行くことはできない
