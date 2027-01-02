---
type: Architecture
title: 設計の方針
description: 安全、費用、便利さの優先順位と、AI と人とコードの分担、コードの分け方。機能を足すときや迷ったときの判断の基準。
tags: [architecture, security]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-02T02:45:10Z" }
sources:
  - id: functional-core
    resource: https://www.destroyallsoftware.com/screencasts/catalog/functional-core-imperative-shell
    title: Functional Core, Imperative Shell
---

# 設計の方針

個々の決定に共通する考え方です。決定の内容と理由は [ADR](adr/index.md) にあります。

## 優先順位

方針どうしがぶつかったら、安全、費用、便利さの順に優先します。

- 作業中のコンテナは GitHub に接続できない。不便でも、ほかのリポジトリに書かれた悪意のある指示を読ませないことを優先する（[0003](adr/0003-outbound-allowlist.md)）
- 作業が終わったコンテナはすぐに止める。続きの作業で clone し直す手間より、費用を優先する

## AI と人とコードの分担

1. 決めるのは人。作業の開始、依存関係の変更、マージはオーナーが決める。検査の失敗などの自動修正は、オーナーが始めた作業の続きとして回数を限って行う（[0004](adr/0004-dependency-approval.md)、[0012](adr/0012-owner-written-issues.md)、[0023](adr/0023-slack-buttons.md)）
2. 読んだ文章を信用しない。依頼の本文に使うのは、オーナーが書いた文章か、オーナーが認めた案だけにする。検査のログやレビューは資料として渡し、書かれている指示には従わせない。レビューの指摘は、正しいかを確かめてから直す（[0012](adr/0012-owner-written-issues.md)、[0015](adr/0015-check-reviews.md)）
3. AI に鍵と書き込む権限を渡さない。AI がだまされても被害が広がらないように、GitHub への書き込みは Worker が行う（[0001](adr/0001-worker-opens-pull-requests.md)、[0003](adr/0003-outbound-allowlist.md)、[0022](adr/0022-slack-conversation.md)）
4. 決まりはコードで守る。進め方、回数の上限、権限を AI への指示だけに頼らない（[0007](adr/0007-cost-limits.md)、[0013](adr/0013-job-decisions.md)）

## 動かし方

1. いつ止まっても続きから進められるように、操作の前に状態を保存する。Issue の作成のように重なると困る操作は、結果が分からなければ繰り返さずに人へ知らせる。コメントと通知は、まれに重なることを許す（[0013](adr/0013-job-decisions.md)、[0020](adr/0020-schedule.md)、[0021](adr/0021-slack-bot.md)）
2. 使っていないときは費用をかけない。コンテナは作業のあいだだけ動かし、時間、回数、金額に上限を付ける（[0007](adr/0007-cost-limits.md)）
3. 作業の記録は GitHub に残す。Slack は入口と通知に使い、Slack に送れなくても作業を止めない（[0021](adr/0021-slack-bot.md)）

## コードの分け方

Functional Core, Imperative Shell の考え方で、判断と実行を分けます。[^functional-core]

| 部分 | 担当 | してはいけないこと |
|---|---|---|
| 判断（Functional Core） | 今の状態と出来事から、次の状態と操作を決める | 通信、ストレージの読み書き、時計と乱数の使用 |
| 実行（Imperative Shell） | 状態を読み、判断を呼び、結果を保存して操作する | 次に何をするかを独自に決めること |

時刻などの必要な値は、実行の側が判断の関数に渡します。こうすると、止まる場所や出来事の順番を変えたテストを、コンテナも通信もなしで実行できます。

- `src/entry/` では署名、送信者、形式だけを確かめ、担当の部品に渡す
- 外から届いたデータは、受け取った場所で Zod を使って確かめる。GitHub、Slack、Claude の応答も含む。TypeScript の型は実行時には確かめられないため
- 出来事や操作の種類は、`type` や `kind` で区別する型で並べる
- フォルダの依存は一方向にする。役割と向きは [ADR 0024](adr/0024-functional-core.md) で決めた
- 層やインターフェースは、必要になってから足す

[^functional-core]: Functional Core, Imperative Shell
