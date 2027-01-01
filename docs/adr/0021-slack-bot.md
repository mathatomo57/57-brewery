---
type: Architecture Decision
title: "0021 Slack とはボットでやりとりする"
description: 操作が必要なことを Worker が Slack のボットで知らせ、Claude Code の出力とトークンは Slack とコンテナに渡さない。
tags: [architecture, security]
status: stable
x-ai-factory-decided: "2027-01-02"
x-ai-factory-implementation: partial
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T15:18:36Z" }
sources:
  - id: design
    resource: https://github.com/mathatomo57/57-brewery/issues/62
    title: Slack で通知を受け取り、質問や依頼もできるようにする
  - id: post-message
    resource: https://docs.slack.dev/reference/methods/chat.postMessage
    title: chat.postMessage method
  - id: app-mention
    resource: https://docs.slack.dev/reference/events/app_mention
    title: app_mention event
  - id: github-app
    resource: https://github.com/integrations/slack
    title: GitHub integration for Slack
---

# 0021 Slack とはボットでやりとりする

## 背景

承認や確認が必要になったことは GitHub のコメントに書いていますが、ほかの通知に紛れて気づきにくくなります。Slack で知らせ、あとで Slack から質問や依頼もできるようにします。[^design]

## 決定

- Slack アプリのボットを使う。ボットの権限はそのとき使う機能に必要なものだけにする。通知に必要なのは投稿（`chat:write`）だけになる[^post-message]
- Slack との通信は Worker が行う。トークンは Worker のシークレットに置き、コンテナには渡さない。コンテナが通信できる相手も変えない
- Slack に送るのは、コードに書いた文、Issue のタイトル、リンクだけにする。Claude Code の出力には作業中に読み込んだ文章が混ざるため、送らない
- 記録は GitHub に残し、Slack は知らせるためだけに使う。Slack に送れなくても作業は止めない
- Slack の API を呼ぶコードは `src/slack/` に置く。Issue や実行の進め方は知らない

次の案は採用しませんでした。

- GitHub の公式の Slack アプリ。ラベルで絞り込めるが、操作が必要なものだけには絞れない[^github-app]
- Incoming Webhook。投稿だけの仕組みで、ボットへのメンションを受け取れない

## 結果

- 対象リポジトリの名前と Issue のタイトルが Slack に残る
- 送信は 1 回だけ試す。Slack が投稿したか分からないときに繰り返すと、同じ通知が重なるため。届かなかった通知は GitHub で確認する
- GitHub へのコメントと同じように、送った直後に再起動すると同じ通知が 2 回届くことがある
- メンションへの返事と、ボタンでの操作はまだ実装していない。メンションを受け取るには、`app_mentions:read` の権限を足す[^app-mention]

設定の手順と、通知するものの一覧は [Slack で通知を受け取る](../slack.md) にあります。

[^design]: Slack で通知を受け取り、質問や依頼もできるようにする
[^post-message]: chat.postMessage method
[^app-mention]: app_mention event
[^github-app]: GitHub integration for Slack
