# ADR

* [0001 鍵は Worker だけが持ち、PR も Worker が作る](0001-worker-opens-pull-requests.md) - コンテナには本物の鍵を渡さず、変更の読み取りと PR の作成は Worker が行う。
* [0002 GitHub の認証に GitHub App を使う](0002-github-app.md) - 個人のアクセストークンをやめ、権限と対象を絞った 1 時間のトークンを GitHub App で発行する。
* [0003 コンテナの通信は許可したものだけを通す](0003-outbound-allowlist.md) - コンテナから通信できる相手を AI Gateway、自分のリポジトリの clone、npm のダウンロードに限る。
* [0004 依存関係の変更には承認を求める](0004-dependency-approval.md) - package.json や lock ファイルが変わったら、オーナーが承認するまで PR を作らない。
* [0005 進行役を Cloudflare Workflows に移す](0005-workflows-orchestrator.md) - 実行の手順は Workflows が進め、変更は AgentSandbox の Durable Object のストレージに保存し、AgentSandbox は作業場の操作に専念する。
* [0007 費用に上限を設ける](0007-cost-limits.md) - Claude の利用料、タスクの時間、自動修正の回数、コンテナの起動時間に上限を設ける。
* [0008 PR の検査は GitHub Actions で行い、ファクトリーには変更させない](0008-checks-outside-factory.md) - テスト、型チェック、lint は GitHub Actions で実行し、検査の設定は人が管理する。
* [0009 検査に失敗した PR を 2 回まで自動で直す](0009-fix-failed-checks.md) - GitHub Actions の検査が失敗した PR を、同じブランチで直し、1 つの依頼につき 2 回までコミットを追加する。
* [0010 作業場の Claude Code を auto mode で動かす](0010-agent-auto-mode.md) - 権限の確認をすべて省く設定をやめ、危険な操作を判定モデルが実行の前に拒否できるようにする。
* [0011 1 つのファクトリーで複数のリポジトリを扱う](0011-several-repositories.md) - 対象リポジトリを一覧で決め、作業場をリポジトリと Issue の組ごとに分ける。
* [0012 オーナーが書いた Issue だけで作業を始める](0012-owner-written-issues.md) - ラベルを付けた人に加えて、Issue を書いた人もオーナーであることを確認する。
* [0013 実行の進め方を決める部分を関数に分ける](0013-job-decisions.md) - 状態と出来事から次の状態と操作を決める関数を作り、コンテナや GitHub の操作と分ける。
* [0014 実行の進み方を Quint のモデルで確かめる](0014-job-model.md) - 実行の進み方をモデルに書いて全状態を検査し、モデルから作った手順でコードと比べる。
* [0015 レビューの指摘を確かめてから直す](0015-check-reviews.md) - レビューの指摘を別の Claude がコードと照らして確かめ、正しいものだけを同じ PR で直す。
* [0016 main が進んだら PR に取り込む](0016-merge-main.md) - main が進んだら GitHub の API で PR に取り込み、衝突したときだけ Claude Code に直させる。
* [0019 対象リポジトリの知識をそのリポジトリに残す](0019-repository-knowledge.md) - 対象リポジトリの概念、関係、決定を OKF の文書として残し、Claude Code が作業の前に読み、変更と同じ PR で更新する。
* [0020 オーナーが登録した予定からも作業を始める](0020-schedule.md) - オーナーが Issue で登録した予定の控えを Worker が持ち、決まった日時に Issue を作って作業を始める。
* [0021 Slack とはボットでやりとりする](0021-slack-bot.md) - 操作が必要なことを Worker が Slack のボットで知らせ、Claude Code の出力とトークンは Slack とコンテナに渡さない。
* [0022 Slack の会話はコンテナを使わず、読むだけの Claude が答える](0022-slack-conversation.md) - スレッドごとの Durable Object が Worker から Claude を呼び、GitHub を読む道具だけを渡して、オーナーだけに答える。
* [0023 Slack のボタンで、表示した案のとおりに作業を始める](0023-slack-buttons.md) - 会話の Claude は案を出すだけにし、オーナーがボタンを押したら、保存しておいた案のとおりに Worker が実行する。
* [0024 判断と実行を分け、依存を一方向にする](0024-functional-core.md) - Functional Core, Imperative Shell の形を全体の方針にし、src の 6 つのフォルダの役割と依存の向きを決める。
* [0025 検査を通過した PR をリリースブランチへ自動で集約する](0025-release-train.md) - main へのPRが検査を通過したら、人の確認を待たずにリリースブランチへ取り込む。本番への反映はリリースPRのマージで人が判断する。
* [0026 進行役の Workflows 移行を段階的に進める](0026-workflows-migration-stages.md) - 0005 で決めた Workflows への移行を4段階に分け、割り込みの出来事の扱い、decide の引き継ぎ方、移行中の整合性、実行中のジョブとの互換性を決める。

# 置き換えた ADR

* [0006 コードを役割で 4 つに分ける](0006-code-modules.md) - src を entry、factory、sandbox、github に分け、手順の順番は factory だけが知る。0024 に置き換えた。

# ほかの文書に移した ADR

* [0017 PR ができたあとの報告は PR に書く](0017-comment-destination.md) - 設計の選択ではないため、「システム構成と作業の流れ」に移した。
* [0018 バージョンを付けてリリースする](0018-versioning.md) - 設計の選択ではないため、「リリースと依存関係の更新」に移した。
