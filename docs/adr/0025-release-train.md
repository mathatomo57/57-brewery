---
type: Architecture Decision
title: "0025 検査を通過した PR をリリースブランチへ自動で集約する"
description: main へのPRが検査を通過したら、人の確認を待たずにリリースブランチへ取り込む。本番への反映はリリースPRのマージで人が判断する。
tags: [cost, github]
status: stable
x-ai-factory-decided: "2027-01-02"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-sonnet-5, at: "2027-01-02T05:06:07Z" }
sources:
  - id: merges-api
    resource: https://docs.github.com/en/rest/branches/branches#merge-a-branch
    title: Merge a branch
  - id: workflow-run-event
    resource: https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_run
    title: workflow_run イベント
  - id: dependabot-groups
    resource: https://docs.github.com/en/code-security/dependabot/dependabot-version-updates/configuration-options-for-the-dependabot.yml-file#groups
    title: Dependabot の groups の設定
---

# 0025 検査を通過した PR をリリースブランチへ自動で集約する

## 背景

開いている PR が増えると、1 件ずつ検査を待ってマージの判断をする負担が大きい。一方で、本番に出す最終判断は人が行うという原則（[設計の方針](../principles.md)、[ADR 0016](0016-merge-main.md)）は変えたくない。

dependabot の PR も同様に、パッチやマイナーの更新まで毎回人が見るのは負担だが、メジャーの更新は [ADR 0004](0004-dependency-approval.md) の承認を省略したくない。

## 決定

対象リポジトリごとに `release` ブランチと、そこから `main` への PR（以下リリース PR）を使う。まだなければ、最初に取り込む PR が決まったときに自動で作る。タイトルは `Release 2027-01-02` のように取り込んだ日を入れる。

1. `main` 向けの PR の検査（`.github/workflows/check.yml`）が `workflow_run` の `success` で完了したら、[ADR 0016](0016-merge-main.md) と同じ「Merge a branch」の API で、その PR の先頭コミットを `release` ブランチへ取り込む。コンテナも Claude Code も使わない
2. フォークからの PR は対象にしない。取り込んだ結果がどの PR の分か分からなくなるため
3. dependabot の PR は、作者が `dependabot[bot]` で、タイトルからメジャーの更新と分かるものを対象外にする。[`dependabot.yml`](../../.github/dependabot.yml) の `groups` に `update-types: ["minor", "patch"]` を指定し、まとめた PR には常にメジャーが混ざらないようにした。メジャーの更新は今まで通り 1 件ずつの PR になり、この自動集約の対象から外れるだけで、[ADR 0004](0004-dependency-approval.md) の承認を経て人が直接マージする今までの流れは変えない
4. 衝突したら、自動では直さない。対象の PR にコメントし、手元で `release` ブランチに取り込むよう伝える
5. `release` ブランチの内容を `main` へ反映する（本番に出す）かどうかは、引き続き人がリリース PR を見てマージを判断する。ここは自動化しない

個別の PR の取り込みは自動化するが、本番公開の最終判断は人に残るという点で、[設計の方針](../principles.md)の「決めるのは人」「本物の鍵と書き込む権限を渡さない」と矛盾しない。書き込みは Worker が行い、コンテナは関わらない。

### 状態を保存しない

`release` ブランチの作成、リリース PR の作成、ブランチへの取り込みは、どれも GitHub の応答だけで冪等に扱える。

- ブランチの作成は、すでにあれば 422 が返るので、無視してよい
- PR の作成も、開いている PR がすでにあれば探して再利用する
- 取り込みは [ADR 0016](0016-merge-main.md) の「Merge a branch」と同じ API で、すでに取り込み済みなら `up-to-date` が返る

そのため、`Schedule` や `Proposal` のような Durable Object は使わず、`src/factory/release.ts` の関数を Worker から直接呼ぶ。出来事から次の操作を決める部分は `src/factory/release-state.ts` に、通信も保存もしない関数として分けた（[ADR 0024](0024-functional-core.md)）。状態を持たないため、実行の進み方を Quint のモデルで確かめる対象（`spec/issue-job.qnt`）には含めない。これは `IssueJob` の状態機械を変えていないため。

### dependabot のメジャー更新の見分け方

PR のラベルでは見分けられない。dependabot は既定でメジャーかどうかのラベルを付けないため。代わりに、タイトルから判断する。

- 1 件だけの更新は `Bump axios from 1.2.3 to 2.0.0` の形になるので、メジャーの番号を比べる
- まとめた更新は `Bump the packages group with 3 updates` の形になり、`dependabot.yml` の設定でメジャーを含まないようにしたので、常に対象にしてよい
- どちらの形にも一致しないタイトルは、メジャーの更新として扱い、対象にしない

### 採用しなかった案

- 衝突を Claude Code に直させる（[ADR 0016](0016-merge-main.md) と同じ形）。`release` ブランチは複数の PR を次々に取り込むため衝突が起きやすく、都度コンテナを起動すると費用がかさむ。人が最後にリリース PR を確認する流れがあるので、自動修正なしでも困らない
- dependabot のメジャー判定を `allow-deps` と同じラベルの仕組みで行う。dependabot の PR に人がラベルを付ける手間が増えるだけで、タイトルと `dependabot.yml` の設定で十分に見分けられる

## 結果

- 検査に失敗した PR は取り込まれない
- `release` ブランチや `main` に関係のない PR（フォーク、対象外のリポジトリ、`release` ブランチ自身の PR）は無視する
- `release` ブランチと `main` の比較は、マージするたびにリリース PR の差分に表れる。中身の確認はリリース PR で行う
- `release` ブランチを `main` へ反映するには、引き続き人がリリース PR をマージする。このリポジトリではここまでで、デプロイやロールバックの自動化は別に考える
