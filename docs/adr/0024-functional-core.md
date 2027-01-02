---
type: Architecture Decision
title: "0024 判断と実行を分け、依存を一方向にする"
description: Functional Core, Imperative Shell の形を全体の方針にし、src の 6 つのフォルダの役割と依存の向きを決める。
tags: [architecture, testing]
status: stable
x-ai-factory-decided: "2027-01-02"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-02T02:45:10Z" }
sources:
  - id: functional-core
    resource: https://www.destroyallsoftware.com/screencasts/catalog/functional-core-imperative-shell
    title: Functional Core, Imperative Shell
---

# 0024 判断と実行を分け、依存を一方向にする

## 背景

[0006](0006-code-modules.md) で `src/` を 4 つのフォルダに分けたあと、`src/slack/` と `src/chat/` が増えました。全体の依存の向きは決めていません。

`src/sandbox/sandbox.ts` は約 1,100 行ありました。コンテナの操作に加えて、実行の状態の保存と `decide` が返した操作の実行も担当していたため、`src/factory/` と `src/sandbox/` が互いに依存していました。

## 決定

[0013](0013-job-decisions.md) で実行の進め方に使った形を、全体の方針にします。判断は通信も保存もしない関数に置き、Durable Object がその結果を保存して実行します。この形は Functional Core, Imperative Shell と呼ばれます。[^functional-core]

フォルダの役割と、依存してよい相手を次のように決めます。

| フォルダ | 役割 | 依存してよいフォルダ |
|---|---|---|
| `src/entry/` | API と、GitHub や Slack からの通知の受付。署名と送信者の確認 | すべて |
| `src/chat/` | Slack での会話 | `factory`、`github`、`slack` |
| `src/factory/` | 実行の進め方、承認や回数の決まり、予定、案 | `sandbox`、`github`、`slack` |
| `src/sandbox/` | コンテナの操作、変更の取り出し、通信の制限 | `github` の認証と対象リポジトリの確認だけ |
| `src/github/` | GitHub の認証と API | なし |
| `src/slack/` | Slack の API とメッセージの形 | なし |

実行の手順の順番を知っているのは、これまでどおり `src/factory/` だけにします。`src/sandbox/` が `src/github/` に依存するのは、通信の制限が clone 用のトークンを発行するためです。

次の案は採用しませんでした。

- 層ごとにインターフェースを置き、実装を差し替える形。今は差し替える相手がなく、読むファイルが増えるだけになる
- `Schedule`、`Proposal`、`Conversation` も、`AgentSandbox` のように出来事と操作の一覧で動かす形。状態が少なく手順も短いため、判断の関数だけを分ける

## 結果

- `AgentSandbox` は 1 つの Durable Object のままにする。コンテナは Durable Object に属し、実行の状態とアラームは一緒に保存する必要があるため。コンテナの操作は [`src/sandbox/sandbox.ts`](../../src/sandbox/sandbox.ts) の `Sandbox` に置き、[`src/factory/agent-sandbox.ts`](../../src/factory/agent-sandbox.ts) の `AgentSandbox` がそれを継承して実行を進める
- 依存の向きは lint で確かめる（[`vite.config.ts`](../../vite.config.ts) の `no-restricted-imports`）。型だけの import も対象にする。フォルダを足すときは、ここにも足す
- `src/github/` は、コミットするファイルの型を自分で持つ
- `AgentSandbox` の判断は `job-state.ts` の `decide` に置く。作業の時間切れもここで判断する
- `Schedule`、`Proposal`、`Conversation` の判断は、それぞれ `schedule-state.ts`、`proposal-state.ts`、`conversation-state.ts` に置く。Issue を作れたか分からないときの判断は、予定と案で同じ `issue-creation.ts` を使う

[^functional-core]: Functional Core, Imperative Shell
