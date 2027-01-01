---
type: Architecture Decision
title: "0007 費用に上限を設ける"
description: Claude の利用料、タスクの時間、自動修正の回数、コンテナの起動時間に上限を設ける。
tags: [cost]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: partial
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T07:56:15Z" }
sources:
  - id: pr-5
    resource: https://github.com/mathatomo57/57-brewery/pull/5
    title: 1 回の作業に 30 分の上限を追加
  - id: pr-9
    resource: https://github.com/mathatomo57/57-brewery/pull/9
    title: Issue からの実行が終わったらコンテナを止める
  - id: containers-pricing
    resource: https://developers.cloudflare.com/containers/platform/pricing/
    title: Containers の Pricing
---

# 0007 費用に上限を設ける

## 背景

個人で運用しているため、費用を小さく保つ必要があります。主な費用は Claude の利用料です。AI が自動で何度も修正するようになると、止まらずに費用が増えるおそれがあります。

コンテナのメモリとディスクは、使っていないあいだも起動している時間で課金されます。

## 決定

| 上限 | 値 | 状態 |
|---|---|---|
| Claude の利用料 | 1 日 20 ドル（AI Gateway の設定） | 実装済み |
| タスクの時間 | 30 分 | 実装済み |
| 1 つの依頼に対する自動修正 | 2 回 | [実装済み](0009-fix-failed-checks.md) |
| 1 回の実行で受け付けるレビュー | 2 回 | [実装済み](0015-check-reviews.md) |
| 1 回の実行で直す `main` との衝突 | 3 回 | [実装済み](0016-merge-main.md) |
| 1 日の実行回数 | 未定 | 未実装 |
| Issue からの実行が終わったコンテナ | すぐに止める | 実装済み |
| 承認待ちのコンテナ | 変更を保存したらすぐに止める | 実装済み |

## 結果

- 上限に達したら、理由を [Issue か PR](0017-comment-destination.md) に報告して止める
- 自動修正で直らないものは人が引き継ぐ
