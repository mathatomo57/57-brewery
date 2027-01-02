---
type: Architecture Decision
title: "0020 オーナーが登録した予定からも作業を始める"
description: オーナーが Issue で登録した予定の控えを Worker が持ち、決まった日時に Issue を作って作業を始める。
tags: [architecture, security]
status: stable
x-ai-factory-decided: "2027-01-01"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:47:21Z" }
sources:
  - id: alarms
    resource: https://developers.cloudflare.com/durable-objects/api/alarms/
    title: Durable Objects Alarms
  - id: actions-schedule
    resource: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
    title: Events that trigger workflows
---

# 0020 オーナーが登録した予定からも作業を始める

## 背景

[ADR 0012](0012-owner-written-issues.md) では、オーナーが書いた Issue だけで作業を始めると決めました。定期的に作業を頼めるようにするには、人がラベルを付けなくても作業を始める方法と、そのときに信頼する指示を決める必要があります。

## 決定

- 予定はオーナーが自分の Issue で登録する。オーナーがラベルを付けたときの内容を Worker が控え、その控えだけを指示に使う。Issue をあとから編集しても、登録し直すまで反映しない
- 予定ごとに Durable Object（`Schedule`）を 1 つ置き、そのアラームで始める。作業場のアラームは実行の進行に使っているため共有しない
- 決まった日時に Worker が Issue を作り、控えの内容で作業場を直接動かす。GitHub の通知では始めない
- Worker が作った Issue では、オーナーが付けた `57-brewer` と `allow-deps` のラベルを受け付ける。やり直すときの指示は Issue の本文ではなく控えから取る
- Issue を作れたか分からないときは、もう一度作らずにその回をやめる。アラームは少なくとも 1 回動く仕組みで、2 回動くこともあるため[^alarms]

予定を止める操作は作業を増やさないので、オーナー以外がしても受け付けます。

次の案は採用しませんでした。

- 対象リポジトリのファイルに予定を書く。登録と変更のたびに PR とマージが必要になる
- 動くたびに、予定のラベルが付いた Issue を GitHub から探す。ラベルと本文はオーナー以外も変えられるので、そのときの内容は信頼できない
- GitHub Actions の `schedule` を使う。混雑すると遅れたり実行されなかったりし、公開リポジトリでは 60 日間動きがないと止まる[^actions-schedule]
- Slack から登録する仕組みを先に作る。今は GitHub の Issue で足り、あとから Slack をつなぐときも `Schedule` に登録すればよい

## 結果

- Slack で見せた案からも登録できる（[ADR 0023](0023-slack-buttons.md)）
- 人が見ていない間も Claude の利用料がかかる。1 日の上限はふだんの依頼と共有する
- 予定の一覧は Worker にはなく、GitHub の Issue で確認する
- コンテナの通信の制限は変わらない

使い方と細かい動作は [定期的に作業を頼む](../schedule.md) にあります。

[^alarms]: Durable Objects Alarms
[^actions-schedule]: Events that trigger workflows
