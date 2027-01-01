---
type: Architecture Decision
title: "0016 main が進んだら PR に取り込む"
description: main が進んだら GitHub の API で PR に取り込み、衝突したときだけ Claude Code に直させる。
tags: [cost, github]
status: stable
x-ai-factory-decided: "2027-01-01"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T07:31:39Z" }
sources:
  - id: merges-api
    resource: https://docs.github.com/en/rest/branches/branches#merge-a-branch
    title: Merge a branch
  - id: update-branch-api
    resource: https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request-branch
    title: Update a pull request branch
  - id: push-event
    resource: https://docs.github.com/en/webhooks/webhook-events-and-payloads#push
    title: push イベント
---

# 0016 main が進んだら PR に取り込む

## 背景

複数の Issue を並行して進めると、先にマージした PR と残りの PR が衝突することがあります。衝突しなくても、組み合わせると正しく動かないことがあります。

## 決定

`main` への push を受け取ったときと、ファクトリーが PR のブランチにコミットを追加したときに、最新の `main` を PR に取り込みます。

1. GitHub の「Merge a branch」の API で取り込む。コンテナも Claude Code も使わない
2. 衝突しなければ、できたコミットを記録する。Issue にはコメントしない
3. 衝突したら、コンテナで `git merge --no-commit` を実行し、Claude Code に直させる

取り込んだあとの検査が失敗したら、[自動修正](0009-fix-failed-checks.md)が動きます。PR のマージは人が行います。

### 「Update a pull request branch」の API を使わない

この API の応答に新しいコミットの SHA が含まれることを、ドキュメントで確認できません。SHA が分からないと、自分の取り込みと人のコミットを区別できません。

### 人が追加したコミット

ブランチの先頭がファクトリーの最後のコミットと違うときは取り込みません。「Merge a branch」の API では、想定している先頭を指定できません。そのため、呼び出す前に先頭を確認し、応答にある 1 つ目の親が最後のコミットと同じときだけ記録します。

取り込む `main` のコミットは API を呼び出す前に保存します。記録する前に再起動しても、先頭のコミットの親を見れば、自分の取り込みかどうかが分かります。

### 衝突を直した変更

変更は `main` のコミットと比べて集めます。PR のブランチと比べると `main` 側の変更まで含まれ、[依存関係の確認](0004-dependency-approval.md)が PR と関係のない変更に反応するためです。

コミットの親は PR のブランチ、`main` の順にします。次のときは、コミットせずに失敗として報告します。

- 衝突の印が残っているファイルがある
- Claude Code が `git merge` を取り消した。このままコミットすると、`main` の変更を打ち消してしまう

### 上限

衝突の修正は 1 回の実行につき 3 回までです。Claude Code を起動する前に数えます。上限を超えたら Issue にコメントし、その PR への取り込みをやめます。衝突しない取り込みは数えません。

## 結果

- `main` が進むたびに、開いている PR の検査がもう一度動く
- 依存関係を変えた PR で衝突を直すと、以前に承認していても、もう一度承認が必要になる
- 取り込みに失敗したら、`main` が次に進むまでやり直さない
- GitHub App には Workflows の権限がない。`main` で `.github/workflows` が変わったときに取り込めるかは確かめていない。断られたら Issue に報告する
