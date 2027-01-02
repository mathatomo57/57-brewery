---
type: Architecture
title: システム構成と作業の流れ
description: 構成要素のつながり、Issue から PR のマージまでの流れ、安全のための決まり。全体を知りたいときに最初に読む。
tags: [architecture, security]
status: stable
generated: { by: claude-code/claude-sonnet-5, at: "2027-01-02T05:06:07Z" }
---

# システム構成と作業の流れ

用語の意味は [用語集](glossary.md) にあります。

## システム構成

```mermaid
flowchart TB
  Owner(["オーナー"])
  GitHub["GitHub<br/>対象リポジトリの Issue、PR、検査"]
  Slack["Slack"]

  subgraph Cloudflare
    Worker["Worker<br/>届いた通知の署名と送信者を確認"]
    Schedule["Schedule<br/>決まった日時に依頼を作る"]
    Conversation["Conversation<br/>質問に答え、案を見せる"]
    Proposal["Proposal<br/>案を保存し、認められたら実行する"]
    Sandbox["AgentSandbox<br/>作業の進め方を決め、PR を作る"]
    Container["コンテナ<br/>Claude Code が作業する"]
    Outbound["Outbound<br/>許可した通信だけを通す"]
    Gateway["AI Gateway<br/>1 日の利用料を制限"]
  end

  Claude["Claude"]
  Download["GitHub の clone、npm"]

  Owner -- "Issue、ラベル、レビュー" --> GitHub
  Owner -- "質問、ボタン" --> Slack
  GitHub -- "通知" --> Worker
  Slack -- "通知" --> Worker
  Worker -- "予定の登録" --> Schedule
  Worker -- "発言" --> Conversation
  Worker -- "ボタン" --> Proposal
  Worker -- "作業の通知" --> Sandbox
  Conversation -- "案" --> Proposal
  Proposal -- "予定を登録" --> Schedule
  Proposal -- "作業を始める" --> Sandbox
  Schedule -- "作業を始める" --> Sandbox
  Sandbox -- "作業を頼む" --> Container
  Container -- "すべての通信" --> Outbound
  Outbound --> Download
  Outbound --> Gateway
  Conversation --> Gateway
  Gateway --> Claude
```

図が込み入るため、Worker から GitHub と Slack への書き込みは省きました。次の表の「外への書き込み」にまとめています。

### Worker の中の部品

`Schedule`、`Conversation`、`Proposal`、`AgentSandbox` は Durable Object です。それぞれが状態を保存し、時間のかかる処理をアラームで進めます。GitHub や Slack からの通知には、保存だけを済ませてすぐに応答します。

| 部品 | 作る単位 | 保存するもの | 外への書き込み |
|---|---|---|---|
| `AgentSandbox` | リポジトリと Issue の組 | 実行の状態、承認を待つ変更 | PR、コミット、コメント、Slack への通知 |
| `Schedule` | 予定の Issue | 予定の控え、次の日時 | 依頼の Issue、コメント、Slack への通知 |
| `Conversation` | Slack のスレッド | 会話 | Slack への返事。GitHub は読むだけ |
| `Proposal` | 案 | 案の全文 | 依頼か予定の Issue、Slack に表示した案の更新 |

コンテナは `AgentSandbox` ごとに 1 つあり、作業のあいだだけ動かします。リポジトリの clone も `Outbound` を通り、作業を始める前だけ許可します。

## 作業の流れ

### 始まり方

どの方法でも依頼の Issue が 1 つでき、そのあとの流れは同じです。

| 始め方 | Issue を書く人 | 指示に使う文章 |
|---|---|---|
| オーナーが Issue に `57-brewer` ラベルを付ける | オーナー | ラベルを付けた時点の Issue |
| オーナーが Slack で「作って始める」を押す | ボット | Slack に表示した案 |
| 登録した予定の日時になる（[定期的に作業を頼む](schedule.md)） | ボット | 登録したときの控え |

### PR ができるまで

```mermaid
sequenceDiagram
  actor オーナー
  participant GitHub
  participant Worker
  participant コンテナ as コンテナ（Claude Code）
  Worker->>コンテナ: リポジトリを clone し、作業を頼む
  コンテナ-->>Worker: 変更したファイル
  Worker->>Worker: 変更を保存し、コンテナを止める
  opt 依存関係のファイルが変わっている
    Worker->>オーナー: 承認を頼む（GitHub と Slack）
    オーナー->>Worker: allow-deps ラベルか「承認する」ボタン
  end
  Worker->>GitHub: PR を作る
  Worker->>オーナー: PR ができたことを知らせる（Slack）
```

### PR をマージするまで

```mermaid
sequenceDiagram
  actor オーナー
  participant GitHub
  participant Worker
  participant コンテナ as コンテナ（Claude Code）
  GitHub->>GitHub: GitHub Actions で検査
  opt 検査に失敗した（2 回まで）
    GitHub->>Worker: 失敗を通知
    Worker->>コンテナ: ログを渡し、修正を頼む
  end
  opt レビューが付いた（2 回まで）
    GitHub->>Worker: レビューを通知
    Worker->>コンテナ: 指摘が正しいかの確認を頼む
    コンテナ-->>Worker: 判定と根拠
    Worker->>コンテナ: 正しい指摘の修正を、新しいコンテナで頼む
  end
  opt main が進んだ
    GitHub->>Worker: push を通知
    Worker->>GitHub: main を PR に取り込む
    Worker->>コンテナ: 衝突したら、修正を頼む（3 回まで）
  end
  opt 検査に成功した
    GitHub->>Worker: workflow_run を通知
    Worker->>GitHub: リリースブランチに取り込む（ADR 0025）
  end
  オーナー->>GitHub: リリースPRを確認してマージする
```

修正で依存関係のファイルが変わったときも、PR に反映する前に承認を待ちます。検査に成功した PR のリリースブランチへの取り込みは人の確認を待たずに行いますが、本番に反映する最終判断（リリース PR のマージ）は引き続き人が行います。

### 報告を書く場所

レビューやマージの判断は PR で行うため、PR ができたあとの経緯は PR だけで追えるようにしています。

| 書く場所 | 内容 |
|---|---|
| Issue | 作業の開始、PR の作成、PR ができる前の失敗と承認の依頼 |
| PR | 検査の修正、レビューの判定と修正、`main` との衝突の修正。それぞれの失敗と承認の依頼も含む |

- 書く場所はコメントの文章と一緒に保存する。送る前に新しい実行が始まっても、元の場所に書くため
- `allow-deps` ラベルは Issue に付けたときだけ受け付ける。PR に書く承認の依頼には Issue の番号を入れる
- オーナーの操作が必要なものは、Slack でも知らせる（[Slack で通知を受け取り、会話する](slack.md)）
- PR に書くときは GitHub のトークンに Pull requests の書き込み権限を付ける。Issues の権限は付けない

## 安全のための決まり

- コンテナには本物の鍵を渡さない。GitHub への書き込みは Worker が行う
- コンテナが通信できるのは、AI Gateway、対象リポジトリの clone、npm のダウンロードだけ。作業中は GitHub にも届かない
- 作業が始まるのは、オーナーが書いた Issue にオーナーがラベルを付けたとき、オーナーが Slack で案のボタンを押したとき、オーナーが登録した予定の日時になったときだけ
- レビューは、オーナーと設定に書いたボットのものだけを受け付ける。指摘が正しいかを別の Claude が確かめ、正しいものだけを直す
- `main` が進んだら、開いている PR に取り込む。人がコミットを追加した PR には取り込まない
- 依存関係のファイルが変わったら、オーナーが `allow-deps` ラベルか Slack のボタンで承認するまで PR に反映しない
- 1 回の作業は 30 分まで。Claude の利用料は AI Gateway で 1 日の上限を決める
- Slack には、作業中の Claude Code の出力を送らない
- Slack で会話する Claude は GitHub を読み、依頼や予定の案を見せるだけで、変更はできない。答えるのはオーナーだけ
- 検査を通過した PR はリリースブランチへ自動で取り込むが、本番に反映する PR（リリースPR）のマージは人が行う

決めた理由は [ADR](adr/index.md) にあります。
