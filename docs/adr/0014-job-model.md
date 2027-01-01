---
type: Architecture Decision
title: "0014 実行の進み方を Quint のモデルで確かめる"
description: 実行の進み方をモデルに書いて全状態を検査し、モデルから作った手順でコードと比べる。
tags: [architecture, testing]
status: stable
x-ai-factory-decided: "2027-01-01"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T07:31:39Z" }
sources:
  - id: quint
    resource: https://quint.sh/docs/model-based-testing
    title: Quint Model-Based Testing
---

# 0014 実行の進み方を Quint のモデルで確かめる

## 背景

ラベル、検査の結果、再起動が届く順番の組み合わせは多く、人が思いつく例だけでは設計の誤りを見落とします。実際に、再起動で結果のコメントが届かない手順は、モデルの検査で見つかりました。

## 決定

- [`spec/issue-job.qnt`](../../spec/issue-job.qnt) に、実行の進み方だけを Quint で書く。コンテナや GitHub API の細かい動作は書かない
- 実行の状態や上限を変えるときは、先にモデルを変え、`quint verify` で全状態を検査する。状態の数を抑えるため、検査では回数の上限をコードより小さくする
- [`spec/generate-traces.sh`](../../spec/generate-traces.sh) でモデルから手順を作り、`spec/traces/` に保存する
- [`test/issue-job-spec.test.ts`](../../test/issue-job-spec.test.ts) で同じ手順を [0013](0013-job-decisions.md) の `decide` に渡し、1 手ごとに状態を比べる
- モデルとコードが違ったら、ADR と今の動作からどちらが正しいかを決める。テストを通すためだけに、モデルや比べる値を変えない

モデルの検査には Java が必要なので、人の手元で行います。GitHub Actions では手順との比較だけを実行します。

有志が作った `@firfi/quint-connect` は使いません。テストは Workers の環境で動くため Quint を起動できず、依存関係も増えるためです。

## 結果

- モデルの検査で分かるのは、モデルに書いた範囲の設計の誤りだけになる。コードとの比較も保存した手順に限られ、コードが正しいことの証明にはならない
- アラームの時刻と、保存の順番は比べない。コンテナを使うテストで確かめる
- 一度も使われない動作や状態の変化があると、テストは失敗する
- モデルを変えるたびに、手順を作り直す必要がある
