---
type: Architecture Decision
title: "0006 コードを役割で 4 つに分ける"
description: src を entry、factory、sandbox、github に分け、手順の順番は factory だけが知る。
tags: [architecture]
status: deprecated
superseded_by: 0024-functional-core.md
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: partial
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:10:00Z" }
---

# 0006 コードを役割で 4 つに分ける

## 背景

`src/` の直下にすべてのファイルがあり、どこがどこに依存してよいかが決まっていません。`sandbox.ts` は約 750 行あります。

## 決定

| フォルダ | 担当 | 知らないこと |
|---|---|---|
| `src/entry/` | API、Webhook、認証 | 実行の手順 |
| `src/factory/` | 実行の手順、承認や回数の決まり | コンテナと GitHub API の詳細 |
| `src/sandbox/` | コンテナ、Claude Code の起動、変更の取り出し、通信の制限 | Issue と PR |
| `src/github/` | GitHub App の認証、PR とコメントの作成 | コンテナ |

手順の順番を知っているのは `src/factory/` だけにします。

例外として `src/sandbox/` の通信の制限は clone 用のトークンを発行するために `src/github/` の認証を使います。

## 結果

- `src/slack/` は [0021](0021-slack-bot.md)、`src/chat/` は [0022](0022-slack-conversation.md) で追加した
- レビュー役の AI などを足すときは、主に `src/factory/` に手順を追加すれば済む
- 最初にフォルダだけを分け、動作は変えない。そのあとで [0005](0005-workflows-orchestrator.md) を実装する
- 進め方の判断は [0013](0013-job-decisions.md) で `src/factory/` に移した。`src/sandbox/sandbox.ts` は判断の結果を保存し、操作を実行する部分も担当しているため、[0005](0005-workflows-orchestrator.md) を実装するまで `src/sandbox/` は `src/factory/` に依存する
