---
type: Glossary
title: 用語集
description: 依頼、実行、作業場、変更、承認などの用語と、その関係、実行の状態。
tags: [domain]
status: stable
generated: { by: claude-code/claude-sonnet-5, at: "2027-01-02T05:24:04Z" }
---

# 用語集

このシステムで使う用語と、その関係をまとめます。

## 用語

| 用語 | 意味 | コードでの名前 |
|---|---|---|
| 依頼 | 作業のきっかけになる Issue。オーナーが書いたものか、予定や案から作ったもの。指示には、ラベルを付けた時点のタイトルと本文か、予定の控えか、案を使う | `IssueRequest` |
| 予定 | 決まった日時に依頼を作るために、オーナーが Issue か案で登録したもの。[ADR 0020](adr/0020-schedule.md) で扱いを決めた | `Schedule` |
| オーナー | 作業の開始と承認ができる、ただ 1 人の GitHub ユーザー | `GITHUB_OWNER_ID` |
| 実行 | 1 つの依頼に対する 1 回分の作業。開始から報告まで | `IssueJob` |
| 対象リポジトリ | ファクトリーが作業するリポジトリ。一覧にないリポジトリの通知は無視する | `GITHUB_REPOSITORIES` |
| 作業場 | 1 つのコンテナと、それを操作する Durable Object。リポジトリと Issue の組ごとに 1 つ | `AgentSandbox`。コンテナの操作は `Sandbox` |
| タスク | 作業場で Claude Code を 1 回動かすこと。上限は 30 分 | `startTask`、`TaskStatus` |
| チェックアウト | clone したリポジトリ、ブランチ、コミットの記録。変更を比べる基準になる | `Checkout` |
| 変更 | チェックアウトのコミットと比べて、追加、編集、削除されたファイル | `ChangedFile` |
| 承認 | 依存関係のファイルを含む変更を PR にしてよいという、オーナーの許可 | `allow-deps` ラベル、`approveWaiting` |
| レビュー | オーナーか、一覧にあるボットが PR に付けたもの。正しいとは限らない | `ReviewReference` |
| 指摘 | レビューに書かれた問題の 1 つ。正しい、間違い、判断できないのどれかに判定する | `ReviewPoint` |
| 取り込み | 最新の `main` を PR のブランチにマージすること。衝突したときだけタスクを動かす | `inspectBranch`、`mergeMain` |
| 進行役 | 実行の手順を順番に進める部分 | 判断は `decide`、保存と操作は `AgentSandbox`。[ADR 0005](adr/0005-workflows-orchestrator.md) で分離し、[ADR 0026](adr/0026-workflows-migration-stages.md) で Workflows への移行の段階を決める |
| 出来事 | 実行の進め方を変えるきっかけ。ラベル、検査の失敗、レビュー、`main` への push、アラーム、操作の結果 | `JobEvent` |
| モデル | 実行の進み方を Quint で書いたもの。起こり得る順番をすべて検査できる | `spec/issue-job.qnt` |
| モデルの手順 | モデルから作った、動作と状態の並び。コードとの比較に使う | `spec/traces/` |
| 操作 | 判断の結果として行うこと。clone、タスクの開始、PR の作成、コメントなど | `JobAction` |
| 通知 | オーナーの操作が必要になったことを Slack で知らせるもの。[ADR 0021](adr/0021-slack-bot.md) で扱いを決めた | `Report` の `notice`、`notifyOwner` |
| 会話 | オーナーとボットが Slack の 1 つのスレッドでするやりとり。[ADR 0022](adr/0022-slack-conversation.md) で扱いを決めた | `Conversation` |
| 案 | 会話の中でボットが書いた、依頼か予定の下書き。オーナーがボタンを押すと、そのとおりに依頼や予定になる。[ADR 0023](adr/0023-slack-buttons.md) で扱いを決めた | `Proposal` |
| 知識 | 対象リポジトリの概念、関係、決定を書いた OKF の文書。[ADR 0019](adr/0019-repository-knowledge.md) で扱いを決めた | `knowledge.ts` |
| 通信の制限 | コンテナの通信をすべて受け取り、許可したものだけを通す部分。タスクが動いている間は `github.com` への通信も止める | `Outbound` |
| リリースブランチ | 検査を通過した `main` 向けの PR を集める、対象リポジトリごとのブランチ。[ADR 0025](adr/0025-release-train.md) で扱いを決めた | `releaseBranch`、`includeInRelease` |
| リリースPR | リリースブランチから `main` への PR。マージして本番に反映するかは人が判断する | `openReleasePullRequest` |

## 関係

```mermaid
flowchart LR
  オーナー -- ラベルを付ける --> 依頼
  オーナー -- 許可する --> 承認
  オーナー -- 登録する --> 予定
  オーナー -- 質問や相談をする --> 会話
  会話 -- 読む --> 対象リポジトリ
  会話 -- 1 対 多 --> 案
  オーナー -- ボタンを押す --> 案
  案 -- 1 対 0 か 1 --> 依頼
  案 -- 1 対 0 か 1 --> 予定
  予定 -- 1 対 多 --> 依頼
  依頼 -- 1 対 多 --> 実行
  進行役 -- 進める --> 実行
  実行 -- 使う --> 作業場
  作業場 -- 動かす --> タスク
  作業場 -- 通信する --> 通信の制限
  タスク -- 作る --> 変更
  変更 -- 必要なら待つ --> 承認
  変更 -- 1 対 0 か 1 --> PR
  PR -- 検査を通過する --> リリースブランチ
  リリースブランチ -- 1 対 1 --> リリースPR
  オーナー -- マージして本番に反映する --> リリースPR
  タスク -- 読んで更新する --> 知識
  対象リポジトリ -- 持つ --> 知識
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
| `merging` | 最新の `main` を PR に取り込んでいる |
| `done` | Issue か PR への報告に進んだ。成功と失敗の両方を含む |
