---
type: Architecture Decision
title: "0017 PR ができたあとの報告は PR に書く"
description: Issue には依頼と PR の作成の報告だけを書き、修正や取り込みの報告は PR に書く。
tags: [github]
status: stable
x-ai-factory-decided: "2027-01-01"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T07:56:15Z" }
sources:
  - id: issue-comments
    resource: https://docs.github.com/en/rest/issues/comments
    title: REST API endpoints for issue comments
---

# 0017 PR ができたあとの報告は PR に書く

## 背景

検査の修正、レビューの判定、`main` の取り込みの結果も、すべて Issue に書いていました。レビューやマージの判断は PR で行うため、PR を見ている人には経緯が伝わりませんでした。

## 決定

| 書く場所 | 内容 |
|---|---|
| Issue | 作業の開始、PR の作成、PR ができる前の失敗と承認の依頼 |
| PR | 検査の修正、レビューの判定と修正、`main` との衝突の修正。それぞれの失敗と承認の依頼も含む |

- 書く場所は、コメントの文章と一緒に保存する。送る前に新しい実行が始まっても、元の場所に書くため
- `allow-deps` ラベルは、これまでどおり Issue に付けたときだけ受け付ける。PR に書く承認の依頼には、Issue の番号を入れる

## 結果

- PR の経緯を PR だけで追える
- PR に書くときは、GitHub のトークンに Pull requests の書き込み権限を付ける。Issues の権限は付けない
