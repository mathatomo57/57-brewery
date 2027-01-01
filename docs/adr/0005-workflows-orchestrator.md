---
type: Architecture Decision
title: "0005 進行役を Cloudflare Workflows に移す"
description: 実行の手順は Workflows が進め、変更は AgentSandbox の Durable Object のストレージに保存し、AgentSandbox は作業場の操作に専念する。
tags: [architecture, cost]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: partial
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-31T03:43:53Z" }
sources:
  - id: workflows
    resource: https://developers.cloudflare.com/workflows/
    title: Cloudflare Workflows
  - id: wait-for-event
    resource: https://developers.cloudflare.com/workflows/build/events-and-parameters/
    title: Workflows の Events and parameters
  - id: snapshots
    resource: https://developers.cloudflare.com/containers/guides/snapshots/
    title: Containers の Use snapshots
  - id: queues
    resource: https://developers.cloudflare.com/queues/
    title: Cloudflare Queues
---

# 0005 進行役を Cloudflare Workflows に移す

## 背景

`AgentSandbox` がコンテナの操作と実行の進行の両方を担当しています。今後は PR のコメントやテストの失敗をきっかけに修正したり、計画、実装、レビューを別々の AI に分担させたりする予定です。このまま続けると、進行の分岐がこのクラスに増え続けます。

変更がコンテナの中にしかないため、承認が約 30 分より遅れると変更が消えるという問題もあります。

## 決定

- 実行の進行は Cloudflare Workflows が担当する。承認は `step.waitForEvent` で待つ
- タスクが終わったら変更を `AgentSandbox` の Durable Object のストレージに保存し、すぐにコンテナを止める
- `AgentSandbox` は作業場の操作だけを担当する
- PR のコメントなどから続きの作業を始める機能を作るときは、止める前にコンテナのスナップショットを保存し、次の実行で復元する

コンテナを動かしたまま続きを待つ案は採用しません。次のコメントが翌日になることもあり、そのあいだ料金がかかり続けるためです。

Queues は採用しません。仕事を渡すための仕組みで、手順のどこまで進んだかは記録しないためです。

R2 は採用しません。Durable Object のストレージは 1 件につき 8 MB まで保存でき、変更の上限の 5 MiB が収まります。バケットを作る必要もなくなります。

## 結果

- 手順の記録、再開、再試行を自作しなくて済む
- 承認を待つあいだコンテナの費用がかからず、変更も消えない
- 同じ手順が 2 回動く可能性がある。PR やコメントを二重に作らない工夫は引き続き必要になる
- スナップショットはベータ版で、正式版の料金は決まっていない。Dockerfile を変えると復元できない。そのため、なくても clone から始められるように作る
- 実装したのは変更を Durable Object のストレージに保存し、承認を待つあいだコンテナを止める部分だけ。進行役を Workflows に移す作業はまだ行っていない。進め方の判断は [0013](0013-job-decisions.md) で関数に分けた
