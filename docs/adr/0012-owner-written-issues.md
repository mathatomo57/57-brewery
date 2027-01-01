---
type: Architecture Decision
title: "0012 オーナーが書いた Issue だけで作業を始める"
description: ラベルを付けた人に加えて、Issue を書いた人もオーナーであることを確認する。
tags: [security, github]
status: stable
x-ai-factory-decided: "2026-12-31"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:41:33Z" }
---

# 0012 オーナーが書いた Issue だけで作業を始める

## 背景

公開リポジトリでは、誰でも Issue を書けます。Issue のタイトルと本文は Claude Code への指示になるため、オーナーがほかの人の Issue にラベルを付けると、その人の文章で作業が始まります。

## 決定

- `57-brewer` と `allow-deps` のラベルは、オーナーが書いた Issue に、オーナーが付けたときだけ受け付ける
- ほかの人の提案を進めるときは、オーナーが内容を確認し、自分の Issue に書き直す

本文を読んでからラベルを付ける運用だけに頼る案は、見落としを防げないため採用しませんでした。

## 結果

- Issue を編集できる権限を持つ人は、オーナーの Issue の本文を変えられる。リポジトリの書き込み権限は、信頼できる人にだけ渡す
- 作業に使うのはラベルを付けた時点の本文で、あとから編集しても反映されない
- Issue のコメントは、これまでどおり指示に使わない
- オーナーが登録した予定から作った Issue は例外とする（[ADR 0020](0020-schedule.md)）
- オーナーが Slack のボタンで認めた案から作った Issue も例外とする（[ADR 0023](0023-slack-buttons.md)）
