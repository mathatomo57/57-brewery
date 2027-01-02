---
type: Architecture Decision
title: "0022 Slack の会話はコンテナを使わず、読むだけの Claude が答える"
description: スレッドごとの Durable Object が Worker から Claude を呼び、GitHub を読む道具だけを渡して、オーナーだけに答える。
tags: [architecture, security, cost]
status: stable
x-ai-factory-decided: "2027-01-02"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:41:33Z" }
sources:
  - id: design
    resource: https://github.com/mathatomo57/57-brewery/issues/62
    title: Slack で通知を受け取り、質問や依頼もできるようにする
  - id: events-api
    resource: https://docs.slack.dev/apis/events-api
    title: The Events API
  - id: message-channels
    resource: https://docs.slack.dev/reference/events/message.channels
    title: message.channels event
  - id: signature
    resource: https://docs.slack.dev/authentication/verifying-requests-from-slack
    title: Verifying requests from Slack
  - id: alarms
    resource: https://developers.cloudflare.com/durable-objects/api/alarms/
    title: Durable Objects Alarms
---

# 0022 Slack の会話はコンテナを使わず、読むだけの Claude が答える

## 背景

Slack から作業の状況を聞いたり、設計や次に作るものを相談したりできるようにします。[^design] Slack には 3 秒以内に応答する必要がありますが、Claude の返事にはそれより長くかかります。[^events-api] 公開リポジトリの Issue やコメントは誰でも書けるため、Claude が読む文章に悪意のある指示が混ざることもあります。

## 決定

- Slack のスレッドごとに Durable Object（`Conversation`）を 1 つ作り、会話を保存する。Worker は発言を保存してすぐに応答し、返事は Durable Object のアラームで書く[^alarms]
- Claude は Worker から AI Gateway を通して呼ぶ。コンテナは使わない。起動を待たずに答えられ、会話にファイルの編集やコマンドの実行は要らないため
- Claude に渡す道具は対象リポジトリの Issue、PR、ファイルを読むものだけにする。GitHub のトークンも読み取りの権限だけで発行する。読んだ文章に指示が混ざっていても、GitHub は変更できない
- Slack からの通知は署名で確かめる。[^signature] 答えるのは、設定したチャンネルでオーナーが書いたものだけにする。利用料がかかり、非公開のリポジトリの内容が返事に含まれることもあるため
- 会話に使う Claude の返事は Slack に送る。作業場の Claude Code の出力を送らないという [0021](0021-slack-bot.md) の決定は変えない
- 会話のコードは `src/chat/` に置く

次の案は採用しませんでした。

- 作業場のコンテナで Claude Code に答えさせる。起動に時間がかかり、作業中の依頼ともぶつかる
- メンション（`app_mention`）だけを受け取る。続きの発言にも毎回メンションが必要になる
- 道具に書き込みも含める。読んだ文章の指示で Issue が作られるおそれがある。作成や承認は、オーナーがボタンを押したときに Worker が行うようにする

## 結果

- 会話はメンションで始まり、同じスレッドの続きにはメンションは要らない。続きを受け取るために、ボットがいるチャンネルの発言はすべて Worker に届く。[^message-channels] 会話に関係のないものは保存せずに捨てる
- 会話の費用は、作業と同じ AI Gateway の 1 日の上限に含まれる
- 読んだ文章の指示で、返事に不審なリンクが混ざるおそれは残る。Slack がリンクを自動で開かないようにし、返事の中のメンションも無効にしている
- Claude を呼んだあとで止まったときは、もう一度呼ばずに、答えられなかったことを書く。費用と返事が重なるのを防ぐため
- 道具を使うやりとりは `fetch` で書いた。依存関係を増やさずに済むが、API の変更には自分で合わせる
- 案を見せる道具は [0023](0023-slack-buttons.md) で加えた。GitHub を変更できないことは変わらない

使い方は [Slack で通知を受け取り、会話する](../slack.md) にあります。

[^design]: Slack で通知を受け取り、質問や依頼もできるようにする
[^events-api]: The Events API
[^message-channels]: message.channels event
[^signature]: Verifying requests from Slack
[^alarms]: Durable Objects Alarms
