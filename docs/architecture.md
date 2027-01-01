---
type: Architecture
title: システム構成と作業の流れ
description: 構成要素のつながり、Issue から PR のマージまでの流れ、安全のための決まり。全体を知りたいときに最初に読む。
tags: [architecture, security]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T16:41:33Z" }
---

# システム構成と作業の流れ

用語の意味は [用語集](glossary.md) にあります。

## システム構成

```mermaid
flowchart TB
  People(["オーナー、レビューするボット"])

  subgraph GitHub
    Repository["対象リポジトリ<br/>Issue、PR、GitHub Actions の検査"]
  end

  subgraph Cloudflare
    Worker["Worker<br/>通知の署名と送信者を確認"]
    Sandbox["AgentSandbox（Durable Object）<br/>実行の状態を保存し、進め方を決める"]
    Container["コンテナ<br/>Claude Code が作業する"]
    Conversation["Conversation（Durable Object）<br/>Slack のスレッドごとに会話を保存し、答える"]
    Proposal["Proposal（Durable Object）<br/>依頼や予定の案を保存し、認められたら実行する"]
    Outbound["Outbound<br/>許可した通信だけを通す"]
    Gateway["AI Gateway<br/>1 日の利用料を制限"]
  end

  Claude["Claude"]
  Slack["Slack"]
  npm["npm"]

  People -- "Issue、ラベル、レビュー" --> Repository
  Repository -- "通知" --> Worker
  Worker --> Sandbox
  Sandbox -- "PR、コメント" --> Repository
  Sandbox -- "操作が必要なことを通知" --> Slack
  People -- "質問、相談、ボタン" --> Slack
  Slack -- "オーナーの発言とボタン" --> Worker
  Worker --> Conversation
  Conversation -- "返事" --> Slack
  Conversation -- "Issue、PR、ファイルを読む" --> Repository
  Conversation --> Gateway
  Conversation -- "案" --> Proposal
  Worker -- "ボタンが押された" --> Proposal
  Proposal -- "Issue を作る" --> Repository
  Proposal -- "作業を始める" --> Sandbox
  Sandbox -- "作業を頼み、変更を読み取る" --> Container
  Container -- "すべての通信" --> Outbound
  Outbound --> Gateway
  Gateway --> Claude
  Outbound -- "ダウンロード" --> npm
```

`AgentSandbox` とコンテナは、リポジトリと Issue の組ごとに 1 つずつあります。リポジトリの clone も `Outbound` を通り、作業を始める前だけ許可します。

## 作業の流れ

```mermaid
sequenceDiagram
  actor オーナー
  participant GitHub
  participant Worker
  participant コンテナ as コンテナ（Claude Code）
  オーナー->>GitHub: Issue に 57-brewer ラベルを付ける
  GitHub->>Worker: 通知
  Worker->>コンテナ: リポジトリを clone し、作業を頼む
  コンテナ-->>Worker: 変更したファイル
  Worker->>GitHub: PR を作る
  GitHub->>GitHub: GitHub Actions で検査
  GitHub->>Worker: 検査の失敗を通知
  Worker->>コンテナ: ログを渡し、修正を頼む（2 回まで）
  GitHub->>Worker: レビューを通知
  Worker->>コンテナ: 指摘が正しいかの確認を頼む
  コンテナ-->>Worker: 判定と根拠
  Worker->>コンテナ: 正しい指摘の修正を、新しいコンテナで頼む
  GitHub->>Worker: main が進んだことを通知
  Worker->>GitHub: main を PR に取り込む
  Worker->>コンテナ: 衝突したら、修正を頼む（3 回まで）
  オーナー->>GitHub: 確認してマージする
```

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
- 依存関係のファイルが変わったら、オーナーが `allow-deps` ラベルか Slack のボタンで承認するまで PR を作らない
- 1 回の作業は 30 分まで。Claude の利用料は AI Gateway で 1 日の上限を決める
- Slack には、作業中の Claude Code の出力を送らない
- Slack で会話する Claude は GitHub を読み、依頼や予定の案を見せるだけで、変更はできない。答えるのはオーナーだけ
- PR のマージは人が行う

決めた理由は [ADR](adr/index.md) にあります。
