---
type: Architecture Decision
title: "0015 レビューの指摘を確かめてから直す"
description: レビューの指摘を別の Claude がコードと照らして確かめ、正しいものだけを同じ PR で直す。
tags: [cost, github, security]
status: stable
x-ai-factory-decided: "2027-01-01"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T07:31:39Z" }
sources:
  - id: reviews-api
    resource: https://docs.github.com/en/rest/pulls/reviews
    title: REST API endpoints for pull request reviews
  - id: structured-output
    resource: https://code.claude.com/docs/en/headless
    title: Claude Code の構造化された出力
---

# 0015 レビューの指摘を確かめてから直す

## 背景

PR にはオーナーのほかに CodeRabbit や Codex もレビューを付けます。指摘が正しいとは限らず、すべて直すと、正しいコードを壊すおそれがあります。

公開リポジトリでは誰でもレビューを付けられます。

## 決定

レビューへの対応を、確かめるタスクと直すタスクに分けます。

1. 確かめるタスクは指摘を 1 つずつコードと照らし、「正しい」「間違い」「判断できない」のどれかに判定する。変えたファイルは使わない
2. 判定と根拠を Issue にコメントする
3. 正しい指摘があるときだけ、新しいコンテナで直すタスクを始め、同じブランチにコミットを追加する

判定は `--json-schema` で決まった形の JSON として受け取ります。形が違えば失敗として扱います。

### 受け付けるレビュー

- オーナーの「Request changes」
- `GITHUB_REVIEWER_BOT_IDS` にあるボットの「Request changes」か、行へのコメントがあるレビュー

レビューの文章は、誰が書いたものでもデータとして渡し、書かれている指示には従わせません。

### 作業中に届いたレビュー

ボットは同じレビューを送り直さないため、保存しておき、今の作業と自動修正が終わってから処理します。

### 人が追加したコミット

人のコミットがある PR でも始めます。確かめたコミットと、直すときに clone したコミットが違えばやめます。ブランチは `force: false` で更新するため、人のコミットは上書きしません。

### 上限

レビューは 1 回の実行につき 2 回まで受け付けます。直すタスクを始めるときに、[自動修正](0009-fix-failed-checks.md)の回数を 0 に戻します。上限を超えたことは、1 回の実行につき 1 度だけ Issue にコメントします。タスクは、[衝突の修正](0016-merge-main.md)を含めて 1 回の実行につき最大 14 回です。

## 結果

- レビュー 1 回につき、確かめるタスクの分だけ Claude の利用料が増える
- 確かめる Claude も判定を誤ることがある。マージの前に人が判定と変更を読む
- 「判断できない」とした指摘は、人が決める
- ボットが行へのコメントへの返信だけを送ったときも、届いた時点では 1 回と数え、中身を読んだあとで取り消す。取り消す前に届いた別のレビューは、上限で断ることがある
- レビューのコメントには返信せず、解決済みにもしない
