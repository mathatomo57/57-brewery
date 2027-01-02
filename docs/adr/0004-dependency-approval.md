---
type: Architecture Decision
title: "0004 依存関係の変更には承認を求める"
description: package.json や lock ファイルが変わったら、オーナーが承認するまで PR を作らない。
tags: [security, github]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:47:21Z" }
sources:
  - id: pr-7
    resource: https://github.com/mathatomo57/57-brewery/pull/7
    title: Issue のラベルから作業を始めて PR を作成
  - id: code-owners
    resource: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners
    title: About code owners
---

# 0004 依存関係の変更には承認を求める

## 背景

悪意のあるパッケージを含む PR をマージすると、本物の鍵がある環境でそのコードが動きます。GitHub の必須レビューは無料プランの非公開リポジトリでは使えません。

## 決定

- `package.json`、lock ファイル、`.npmrc` などが変わっていたら、Worker は PR を作らずに止める
- Issue からの実行では、オーナーが `allow-deps` ラベルを付けると PR を作る
- API の `/pr` では `allowDependencyChanges` を指定すると PR を作る
- 承認は Webhook の `labeled` イベントで記録する。ラベルはほかの人も付けられるので、付いているかどうかだけでは判断しない

## 結果

- 承認は Slack のボタンでもできる（[ADR 0023](0023-slack-buttons.md)）
- 頼んでいない依存関係の変更に、PR になる前に気づける
- 人が直接作った PR は対象にならない
- 承認は 1 回の実行ごとに必要になる。変更が消えて PR を作れなかったときだけ、次の実行に引き継ぐ
