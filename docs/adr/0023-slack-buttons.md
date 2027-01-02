---
type: Architecture Decision
title: "0023 Slack のボタンで、表示した案のとおりに作業を始める"
description: 会話の Claude は案を出すだけにし、オーナーがボタンを押したら、保存しておいた案のとおりに Worker が実行する。
tags: [architecture, security]
status: stable
x-ai-factory-decided: "2027-01-02"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:41:33Z" }
sources:
  - id: design
    resource: https://github.com/mathatomo57/57-brewery/issues/62
    title: Slack で通知を受け取り、質問や依頼もできるようにする
  - id: interaction
    resource: https://docs.slack.dev/interactivity/handling-user-interaction
    title: Handling user interaction in your Slack apps
  - id: alarms
    resource: https://developers.cloudflare.com/durable-objects/api/alarms/
    title: Durable Objects Alarms
---

# 0023 Slack のボタンで、表示した案のとおりに作業を始める

## 背景

Slack で相談した内容を、そのまま依頼や予定にできるようにします。[^design] 会話の Claude は誰でも書ける Issue やコメントを読むため、案に悪意のある指示が混ざることがあります。また、ボットが作った Issue はオーナーが書いたものではないので、[0012](0012-owner-written-issues.md) のままでは作業を始められません。

## 決定

- 会話の Claude に渡す道具に、依頼と予定の案を見せるものを加える。この道具は GitHub に何も書かない
- 案ごとに Durable Object（`Proposal`）を 1 つ作り、案を保存する。保存した案は変えない。ボタンには案の番号だけを入れ、押されたときは保存した案を使う
- 案は全文を、書式を付けずに表示する。目に見えない文字は保存する前に取り除く。オーナーが見ていない指示で作業が始まるのを防ぐため
- オーナーがボタンを押すことを、自分で Issue を書いてラベルを付けることと同じに扱う。[0012](0012-owner-written-issues.md) の例外になる。作業の指示には GitHub の Issue ではなく、保存した案を使う
- Slack からの通知は会話と同じように署名とオーナーを確かめる。3 秒以内に応答する必要があるため、Issue の作成は `Proposal` のアラームで行う[^interaction][^alarms]
- 依存関係の変更の承認も通知のボタンでできるようにする。ボタンが有効なのは、通知した変更が承認を待っている間だけにする

次の案は採用しませんでした。

- Claude に Issue を作る道具を渡す。読んだ文章の指示で作業が始まるおそれがある
- 会話の `Conversation` で Issue を作る。返事を書いている間はアラームが使えず、ボタンを押しても始まらない

## 結果

- ボットが作った Issue でも、オーナーが付けた `57-brewer` と `allow-deps` のラベルを受け付ける。やり直すときも、指示は保存した案から取る
- 案の文章は Claude が書いたものだが、オーナーが全文を見て認めたものとして、そのまま Issue に書く。ほかの人に通知が届かないように、メンションだけは無効にする
- Issue を作れたか分からないときは、もう一度作らずに、そのことを案の下に書く

使い方は [Slack で通知を受け取り、会話する](../slack.md) にあります。

[^design]: Slack で通知を受け取り、質問や依頼もできるようにする
[^interaction]: Handling user interaction in your Slack apps
[^alarms]: Durable Objects Alarms
