---
type: Glossary
title: 用語集
description: 依頼、実行、作業場、変更、承認などの用語と、その関係、実行の状態。
tags: [domain]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-31T03:09:01Z" }
---

# 用語集

このシステムで使う用語と、その関係をまとめます。

## 用語

| 用語 | 意味 | コードでの名前 |
|---|---|---|
| 依頼 | 作業のきっかけになる Issue。ラベルを付けた時点のタイトルと本文を指示に使う | `IssueRequest` |
| オーナー | 作業の開始と承認ができる、ただ 1 人の GitHub ユーザー | `GITHUB_OWNER_ID` |
| 実行 | 1 つの依頼に対する 1 回分の作業。開始から報告まで | `IssueJob` |
| 対象リポジトリ | ファクトリーが作業するリポジトリ。一覧にないリポジトリの通知は無視する | `GITHUB_REPOSITORIES` |
| 作業場 | 1 つのコンテナと、それを操作する Durable Object。リポジトリと Issue の組ごとに 1 つ | `AgentSandbox` |
| タスク | 作業場で Claude Code を 1 回動かすこと。上限は 30 分 | `startTask`、`TaskStatus` |
| チェックアウト | clone したリポジトリ、ブランチ、コミットの記録。変更を比べる基準になる | `Checkout` |
| 変更 | チェックアウトのコミットと比べて、追加、編集、削除されたファイル | `ChangedFile` |
| 承認 | 依存関係のファイルを含む変更を PR にしてよいという、オーナーの許可 | `allow-deps` ラベル |
| 進行役 | 実行の手順を順番に進める部分 | 現在は `AgentSandbox` の中。[ADR 0005](adr/0005-workflows-orchestrator.md) で分離する |
| 通信の制限 | コンテナの通信をすべて受け取り、許可したものだけを通す部分。タスクが動いている間は `github.com` への通信も止める | `Outbound` |

## 関係

```mermaid
flowchart LR
  オーナー -- ラベルを付ける --> 依頼
  オーナー -- 許可する --> 承認
  依頼 -- 1 対 多 --> 実行
  進行役 -- 進める --> 実行
  実行 -- 使う --> 作業場
  作業場 -- 動かす --> タスク
  作業場 -- 通信する --> 通信の制限
  タスク -- 作る --> 変更
  変更 -- 必要なら待つ --> 承認
  変更 -- 1 対 0 か 1 --> PR
```

## 実行の状態

| 状態 | 意味 |
|---|---|
| `queued` | 依頼を受け取った |
| `starting` | clone してタスクを始めている |
| `working` | タスクが動いている |
| `waiting` | 承認を待っている |
| `approved` | 承認された |
| `publishing` | PR を作成している |
| `done` | Issue への報告に進んだ。成功と失敗の両方を含む |
