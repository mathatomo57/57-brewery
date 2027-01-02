---
type: Architecture Decision
title: "0025 進行役の Workflows 移行を段階的に進める"
description: "[0005](0005-workflows-orchestrator.md) で決めた Workflows への移行を4段階に分け、割り込みの出来事の扱い、decide の引き継ぎ方、移行中の整合性、実行中のジョブとの互換性を決める。"
tags: [architecture, cost]
status: draft
x-ai-factory-decided: "2027-01-02"
x-ai-factory-implementation: planned
generated: { by: claude-code/claude-sonnet-5, at: "2027-01-02T05:24:04Z" }
sources:
  - id: workflows
    resource: https://developers.cloudflare.com/workflows/
    title: Cloudflare Workflows
  - id: wait-for-event
    resource: https://developers.cloudflare.com/workflows/build/events-and-parameters/
    title: Workflows の Events and parameters
  - id: sleeping
    resource: https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/
    title: Workflows の Sleeping and retrying
---

# 0025 進行役の Workflows 移行を段階的に進める

## 背景

[0005](0005-workflows-orchestrator.md) で進行役を Cloudflare Workflows に移すと決めたが、実装できたのは変更を `AgentSandbox` の Durable Object のストレージに保存し、承認を待つあいだコンテナを止める部分だけだった。判断のロジックは [0013](0013-job-decisions.md) で `decide`(`src/factory/job-state.ts`)という純粋関数に分離してあり、`AgentSandbox`(`src/factory/agent-sandbox.ts`)の `handle` が状態を読み、`decide` を呼び、結果を保存してからアラームを設定し、操作を実行している。進行を起こしているのは今も `AgentSandbox` 自身のアラームだけで、Workflows はまだどこにも登場しない。

進行役をまるごと一度に Workflows へ移すのはリスクが大きい。`job.phase` には、コンテナの操作が要るものと要らないものが混ざっている。割り込みの出来事(検査の失敗、レビューの追加、main の移動、承認)がいつ届くかも分からない。この ADR は、どの部分から移すか、割り込みの出来事をどう扱うか、移行の途中でコンテナ操作と進行の一部が Workflows 側・一部が `AgentSandbox` 側に分かれても整合性を保てるか、実行中のジョブとの互換性をどう扱うかを決める。実装そのものはこの ADR の範囲に含めない。

## 決定

### `decide` は変えず、Workflows は呼び出す側に徹する

`decide` の判断ロジックと保証([0013](0013-job-decisions.md))は、移行の前後で変えない。Workflows は `decide` を呼び直したり、判断を複製したりしない。状態の読み取り、`decide` の呼び出し、保存、アラームの設定は、これまでどおり `AgentSandbox` の `handle` が 1 つの操作としてまとめて行う。Workflows の役割は、次にどの出来事を待つか、いつ `handle` を起こすかを決めて、`AgentSandbox` を呼ぶことに限る。

これにより、`decide` のテストや Quint のモデル([0014](0014-job-model.md))はそのまま使え、進行役をどちらが動かしていても判断の結果は変わらない。

### 段階分け

`job.phase` のうち、コンテナの操作を必要としないものから移す。コンテナを操作する段階は、Workflows のステップから `AgentSandbox` を繰り返し呼ぶ必要があり、待ち方やリトライの設計が増えるため、後に回す。

| 段階 | 対象のフェーズ・出来事 | 理由 |
|---|---|---|
| 1 | `waiting`(承認待ち) | このフェーズではすでにコンテナを止めてあり、変更も Durable Object のストレージに保存済み([0005](0005-workflows-orchestrator.md))。`step.waitForEvent` で `approval-changed` を待ち、最大 7 日の期限が来たら期限切れとして `handle` を呼ぶだけでよい。費用と変更の消失という、0005 が解決したかった問題が最もよく当てはまる段階でもある |
| 2 | `approved`・`merging`・`done` のあいだの割り込み(`check-failed`、`review-submitted`、`main-moved`) | `approved` はコンテナを使わず `publish` に進むだけ。`merging` の `inspect-branch`・`merge-main` は GitHub の API 呼び出しで、コンテナを使わない。`done` のあいだの 3 つの出来事も、対応する出来事を待って `handle` を呼ぶだけでよい |
| 3 | `queued`・`starting`・`working`(タスクの実行と 60 秒ごとのポーリング)・`working` から `publishing` に移る際の `collect-changes` | clone、タスクの開始と状態の確認、変更の取り出しはコンテナを使う。Workflows のステップがコンテナを持つ `AgentSandbox` をどう繰り返し呼ぶか(`step.sleep` と `step.do` の組み合わせ、タスクの時間切れの扱い)を別途詳しく設計する |
| 4 | 段階 3 で変更を集め終えたあとの `publish`(PR の作成・コミット)と、`AgentSandbox` 自身のアラームの完全な廃止 | 段階 1〜3 を終えると `AgentSandbox` に残る進行の判断はなくなる。残りの `publish` を移し、`AgentSandbox` からポーリングを起こすアラームの設定をやめ、コンテナの操作(clone、タスクの開始と停止、変更の取り出し、PR の作成の下請け)だけに絞る |

段階 4 を終えた状態が、[0005](0005-workflows-orchestrator.md) が目指す「`AgentSandbox` は作業場の操作に専念する」にあたる。各段階は独立した PR で進め、次の段階は前の段階が安定してから着手する。段階 3 の詳しい設計(ステップの回数、リトライ、`step.sleep` の粒度)は、この ADR では決めず、着手するときに別の ADR か設計で決める。

### 割り込みの出来事の扱い

レビューの追加、main の進行、検査の失敗は、どの段階でも `src/entry/webhook.ts` が受け取る。今は受け取った場所で直接 `AgentSandbox` の RPC メソッド(`startFix` など)を呼び `handle` に渡しているが、段階 1 以降は呼び出し先を次のように切り替える。

- 今のジョブの現在のフェーズが Workflows に移行済みなら、対応する Workflow のインスタンスに出来事を送る。Workflow は `step.waitForEvent` で型を指定して待っており、一致する出来事が届くとステップが進む[^wait-for-event]
- まだ移行していないフェーズなら、これまでどおり `AgentSandbox` の `handle` を直接呼ぶ

フェーズが Workflows に移行済みかどうかは、`AgentSandbox` が持つ新しいストレージの項目(起動した Workflow のインスタンス ID)で判断する。`decide` や `JobState` の形([0013](0013-job-decisions.md))は変えない。この項目は `AgentSandbox` だけが読み書きする、進行役の配線のための情報であり、判断には使わない。

期限切れ(承認の期限、タスクの時間切れ)は出来事ではなく、`decide` がすでに `JobState` に保存している期限(`approvalDeadline` など)を Workflows が読み、`step.sleep` と `waitForEvent` を組み合わせて扱う[^sleeping]。期限より先に出来事が届けば `waitForEvent` が勝ち、届かなければ期限切れとして `handle` を呼ぶ。

### 移行の途中の整合性

状態の書き込みは、どの段階でも `AgentSandbox` の `handle` だけが行う。Workflows は `JobState` を複製したり、自分のステップの記録を正として扱ったりしない。Workflows はあくまで「次にどの出来事を待ち、いつ `handle` を呼ぶか」を決めるだけで、書き込みは常に 1 か所([0013](0013-job-decisions.md) の不変条件)に保たれる。

あるフェーズを Workflows に渡すとき、`AgentSandbox` はそのフェーズの待ちに対応する自分のアラームを設定しない。`decide` はこれまでどおりアラームの時刻を返すが、対応するフェーズが移行済みなら、`AgentSandbox` はその値でアラームを設定する代わりに Workflow を起動する(または、すでに動いている Workflow に引き継ぐ)。フェーズを抜けて移行していないフェーズに移ったら、`AgentSandbox` は通常どおり自分のアラームに戻る。どちらのフェーズにいるかは `decide` が返す `JobState` の `job.phase` で分かるため、新しい判断をここに足す必要はない。

この仕組みにより、ある時点で 1 つのジョブの進行を実際に起こしているのは、`AgentSandbox` 自身のアラームか、1 つの Workflow のインスタンスかのどちらか一方になる。両方が同時に同じ出来事を起こして `handle` を二重に呼ぶ心配は、起動の分岐を 1 か所(`AgentSandbox` がアラームを設定する代わりに Workflow を起こす分岐)にまとめることで防ぐ。`handle` が呼ばれる回数が増えても、同じ手順が 2 回動く可能性への対処はこれまでどおり必要になる([0005](0005-workflows-orchestrator.md) の結果に書かれているとおり)。

### 実行中の既存ジョブとの互換性

ある段階を有効にするデプロイの時点で進行中のジョブは、Workflow のインスタンスを持たない。「起動した Workflow のインスタンス ID」の項目が無い(または該当するフェーズ用に作られていない)ジョブは、そのフェーズを抜けるまで従来どおり `AgentSandbox` 自身のアラームで進める。新しくその段階のフェーズに入るジョブだけが、以後 Workflow に引き継がれる。

これにより、`JobState` のストレージの形([0013](0013-job-decisions.md)の結果に書かれた「ストレージのキーと値の形は変わらない」という条件)を壊さずに、デプロイをまたいでジョブを続けられる。段階を 1 つ戻す(ロールバックする)場合も、手当てが要るのは進行中の Workflow のインスタンスを持つジョブだけに限られる。

## 結果

- [0005](0005-workflows-orchestrator.md) が未着手のまま残していた「進行役を Workflows に移す」作業を、4 段階に分けて進められるようになる
- `decide` の判断ロジックとテスト([0013](0013-job-decisions.md)、[0014](0014-job-model.md))は、どの段階でも変わらず使え、Quint のモデルや traces もそのまま使える
- 各段階のあいだ、`AgentSandbox` には「このフェーズの待ちは自分のアラームか Workflow か」を切り替える配線が一時的に残る。段階 4 が終わるとこの配線も不要になる
- 段階 3(タスクの実行中のポーリングと変更の取り出し)の詳しい設計は、この ADR では決めない。着手するときに別途設計する
- 既存ジョブの移行は、デプロイの時点でそのフェーズに入っていないジョブにのみ新しい経路を適用することで、個別の移行処理なしに行える

[^wait-for-event]: Workflows の Events and parameters
[^sleeping]: Workflows の Sleeping and retrying
