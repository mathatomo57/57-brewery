---
type: Playbook
title: Slack で通知を受け取る
description: Slack アプリを作って登録する手順と、通知するものの一覧。
tags: [operations]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T15:18:36Z" }
sources:
  - id: manifest
    resource: https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests
    title: Configuring apps with app manifests
---

# Slack で通知を受け取る

オーナーの操作が必要になったときに、ボットがメンションを付けて Slack のチャンネルに投稿します。設計の理由は [ADR 0021](adr/0021-slack-bot.md) にあります。

設定しなければ何も送りません。ほかの機能はそのまま使えます。

## 設定する

1. [Slack アプリの管理画面](https://api.slack.com/apps?new_app=1) で、マニフェストからアプリを作る方法を選び、[`slack-app.json`](../slack-app.json) の内容を貼り付ける[^manifest]
2. 作ったアプリをワークスペースにインストールし、「OAuth & Permissions」に表示される `xoxb-` で始まるトークンを控える
3. 通知を受け取るチャンネルを作り、`/invite @57-brewer` でボットを招待する
4. `settings.env` に 2 つの値を書く
   - `SLACK_CHANNEL_ID`: チャンネルの ID。`C` で始まり、チャンネルの詳細の一番下に表示される
   - `SLACK_OWNER_ID`: メンションする相手のメンバー ID。`U` か `W` で始まり、プロフィールのメニューからコピーできる
5. トークンを `SLACK_BOT_TOKEN` として Worker に登録し、デプロイする（[シークレット](setup.md#シークレット)）

チャンネルにはリポジトリの名前と Issue のタイトルが流れます。見せてよい人だけがいるチャンネルを選んでください。

## 通知するもの

| 通知する | 通知しない |
|---|---|
| PR ができた | 作業、修正、確認を始めた |
| 依存関係の変更に承認が必要になった | 検査の失敗、レビューの指摘、`main` との衝突を自動で直した |
| 作業の失敗、中断、承認の期限切れ | レビューを確かめたが、直すものがなかった |
| 自動で直せなかったか、直すのをやめた | 予定を登録した、または登録できなかった |
| 変更がなく、PR を作らなかった | 予定の作業で変更がなく、Issue を閉じた |
| 予定の作業を始められなかった | |

通知には決まった文、Issue のタイトル、GitHub へのリンクだけを書きます。詳しい内容はリンク先のコメントにあります。

## 届かないとき

GitHub のコメントがあるのに Slack に届かないときは、Worker のログで `Slack did not post the notice` を探し、続けて書かれた理由を見ます。

| 理由 | 直し方 |
|---|---|
| `not_in_channel`、`channel_not_found` | ボットをチャンネルに招待する。`SLACK_CHANNEL_ID` も確認する |
| `invalid_auth`、`token_revoked` | トークンを登録し直す |
| `missing_scope` | アプリの権限を `slack-app.json` に合わせ、インストールし直す |

[^manifest]: Configuring apps with app manifests
