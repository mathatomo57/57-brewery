---
type: Architecture Decision
title: "0001 鍵は Worker だけが持ち、PR も Worker が作る"
description: コンテナには本物の鍵を渡さず、変更の読み取りと PR の作成は Worker が行う。
tags: [security, github]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-30T14:51:05Z" }
sources:
  - id: pr-2
    resource: https://github.com/mathatomo57/ai-factory-sandbox/pull/2
    title: Claude Code を動かして PR を作る Worker を追加
---

# 0001 鍵は Worker だけが持ち、PR も Worker が作る

## 背景

Claude Code はコンテナの中で、確認を求めずにコマンドを実行します。指示やリポジトリに悪意のある内容が混ざると、コンテナから読める鍵は盗まれるおそれがあります。

## 決定

- コンテナには本物の鍵を渡さない。AI Gateway と GitHub の認証情報は、`Outbound` が通信の途中で付ける
- コンテナからの push は許可しない
- Worker がコンテナから変更を読み取り、GitHub の REST API でブランチと PR を作る

## 結果

- コンテナが乗っ取られても鍵は漏れず、GitHub に直接書き込むこともできない
- PR の中身は書き換えられるおそれがあるため、人が確認してからマージする
- 1 回に扱える変更は 100 ファイル、合計 5 MiB まで
