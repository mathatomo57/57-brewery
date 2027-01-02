---
type: Playbook
title: Slack で通知を受け取り、会話する
description: Slack アプリを作って登録する手順、会話とボタンの使い方、通知するものの一覧。
tags: [operations]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-02T02:24:55Z" }
sources:
  - id: manifest
    resource: https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests
    title: Configuring apps with app manifests
---

# Slack で通知を受け取り、会話する

オーナーの操作が必要になったときに、ボットがメンションを付けて Slack のチャンネルに投稿します。ボットに話しかければ、作業の状況や設計の相談にも答え、頼めば依頼や予定の案を出します。設計の理由は [ADR 0021](adr/0021-slack-bot.md)、[ADR 0022](adr/0022-slack-conversation.md)、[ADR 0023](adr/0023-slack-buttons.md) にあります。

設定しなければ、通知も会話もしません。ほかの機能はそのまま使えます。

## 設定する

1. [Slack アプリの管理画面](https://api.slack.com/apps?new_app=1) で、マニフェストからアプリを作る方法を選び、[`slack-app.json`](../slack-app.json) の内容を貼り付ける。[^manifest] 2 か所の `request_url` にある `YOUR-WORKER.workers.dev` は自分の Worker のホスト名に変える
2. 作ったアプリをワークスペースにインストールし、「OAuth & Permissions」に表示される `xoxb-` で始まるトークンを控える。「Basic Information」の Signing Secret も控える
3. 通知と会話に使うチャンネルを作り、`/invite @57-brewer` でボットを招待する
4. `settings.env` に 2 つの値を書く
   - `SLACK_CHANNEL_ID`: チャンネルの ID。`C` で始まり、チャンネルの詳細の一番下に表示される
   - `SLACK_OWNER_ID`: メンションする相手のメンバー ID。`U` か `W` で始まり、プロフィールのメニューからコピーできる
5. トークンを `SLACK_BOT_TOKEN`、Signing Secret を `SLACK_SIGNING_SECRET` として Worker に登録し、デプロイする（[シークレット](setup.md#シークレット)）
6. Slack アプリの「App Manifest」の画面で、`request_url` を確認するボタンを押す。署名を確かめるため、デプロイの後に行う

`slack-app.json` の権限が変わったときは、同じ画面の内容を新しいものに置き換え、アプリをインストールし直してください。

チャンネルにはリポジトリの名前と Issue のタイトルが流れ、会話の返事にはリポジトリの内容が含まれることもあります。見せてよい人だけがいるチャンネルを選んでください。

## 会話する

設定したチャンネルで `@57-brewer` にメンションすると、スレッドで答えます。同じスレッドの続きにはメンションは要りません。通知のスレッドで「何を変えたの？」と聞くときも、最初の 1 回だけメンションを付けてください。

- 答えるのは、`SLACK_OWNER_ID` の人が書いたものだけ
- 対象リポジトリの Issue、PR、ファイルを読んで答える。リポジトリに関係のない質問にも答える
- スレッドが長くなると、古いやりとりから忘れる。話題が変わったら、新しいスレッドで始めるとよい
- 利用料は、作業と同じ 1 日の上限に含まれる

## 作業や予定を頼む

会話の中で「検索を速くして」「毎週月曜の 9 時に文書を直して」のように頼むと、ボットが案の全文とボタンを表示します。

| ボタン | 押すと起きること |
|---|---|
| 作って始める | 案の内容で Issue を作り、作業を始める |
| 登録する | 案の内容で Issue を作り、[予定](schedule.md)として登録する |
| 承認する | 依存関係の変更を PR に反映する。承認を求める通知に付く |

- ボタンを押すまで、何も始まらない。使えるのは `SLACK_OWNER_ID` の人だけ
- 案の内容は対象リポジトリの Issue にそのまま書かれる。公開リポジトリなら誰でも読めるので、押す前に全文を確認する
- 案を直したいときは、スレッドで頼むと新しい案が出る。古い案のボタンも使えるので、押し間違えに注意する
- 承認のボタンが使えるのは、その通知の変更が承認を待っている間だけ。変わったファイルは通知のリンク先のコメントで確認する
- PR のマージと、予定の変更や停止は GitHub で行う

## 通知するもの

| 通知する | 通知しない |
|---|---|
| PR ができた | 作業、修正、確認を始めた |
| 依存関係の変更に承認が必要になった | 検査の失敗、レビューの指摘、`main` との衝突を自動で直した |
| 作業の失敗、中断、承認の期限切れ | レビューを確かめたが、直すものがなかった |
| 自動で直せなかったか、直すのをやめた | 予定を登録した、または登録できなかった |
| 変更がなく、PR を作らなかった | 予定の作業で変更がなく、Issue を閉じた |
| 予定の作業を始められなかった | |

Slack のボタンで始めた作業の通知は、ボタンを押したスレッドに届きます。そのあとの検査やレビューについての通知も同じです。ほかの作業と予定の通知は、チャンネルに新しく投稿します。

通知には決まった文、Issue のタイトル、GitHub へのリンクだけを書きます。詳しい内容はリンク先のコメントにあります。

## 返事がないとき

- メンションを付けても何も返らないときは、「App Manifest」の画面で `request_url` が確認済みかを見る。`SLACK_OWNER_ID` と `SLACK_CHANNEL_ID` も確認する
- 「うまく答えられませんでした」と返るときは、Worker のログで `Could not answer in Slack` を探す

## ボタンを押しても動かないとき

- ボタンを押してエラーが出るときは、「App Manifest」の画面で `interactivity` の `request_url` を確認する
- 案の下に理由が書かれたときは、その内容に従う。詳しい原因は、Worker のログで `Could not carry out a proposal` を探す

## 通知が届かないとき

GitHub のコメントがあるのに Slack に届かないときは、Worker のログで `Slack did not post the notice` を探し、続けて書かれた理由を見ます。返事が届かないときは `Slack did not post the reply` を探します。

| 理由 | 直し方 |
|---|---|
| `not_in_channel`、`channel_not_found` | ボットをチャンネルに招待する。`SLACK_CHANNEL_ID` も確認する |
| `invalid_auth`、`token_revoked` | トークンを登録し直す |
| `missing_scope` | アプリの権限を `slack-app.json` に合わせ、インストールし直す |

[^manifest]: Configuring apps with app manifests
