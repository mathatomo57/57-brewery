---
type: Architecture Decision
title: "0009 検査に失敗した PR を 2 回まで自動で直す"
description: GitHub Actions の検査が失敗した PR を、同じブランチで直し、1 つの依頼につき 2 回までコミットを追加する。
tags: [cost, github]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-31T03:31:49Z" }
---

# 0009 検査に失敗した PR を 2 回まで自動で直す

## 背景

ファクトリーが作った PR も、[0008](0008-checks-outside-factory.md)の検査に失敗することがあります。これまでは人が気づいて直す必要がありました。[0007](0007-cost-limits.md)で決めた「1 つの依頼に対する自動修正は 2 回まで」をここで実装します。

## 決定

`workflow_run`イベントを受け取り、署名の確認に加えて次のすべてを満たすときだけ直します。`sender`は App になるため、オーナーかどうかは確認しません。

- `action`が`completed`、`conclusion`が`failure`
- `workflow_run.event`が`pull_request`、`path`が`.github/workflows/check.yml`
- `repository.full_name`がこのリポジトリと同じ
- `head_branch`が`agent/issue-<番号>-<8桁の16進数>`の形
- 検査した PR のブランチが、フォークではなく対象リポジトリにある
- `head_branch`と`head_sha`が、実行に記録したブランチと、ファクトリーが最後に作ったコミットに一致する
- 実行の`phase`が`done`

最後の 2 つは`AgentSandbox`で確認します。`head_sha`を記録したコミットと比べるのは、人がコミットを追加した PR を自動では変更しないためです。人が直している途中にファクトリーが上書きすると、作業が消えるおそれがあります。通知のあとに人がコミットを追加することもあるため、clone したコミットも同じように比べ、違えば修正をやめます。

条件を満たすと、対象のブランチを clone し、失敗した手順の名前とログを指示に入れてタスクを始めます。ログは信頼しないデータとして渡し、検査を通すためだけにテストを削除したり弱めたりしないことも指示します。指示が`maxPromptBytes`を超えるときは、ログの先頭を削ります。終わったら、`addCommit`で同じブランチにコミットを追加します。依存関係の確認は、PR の作成と同じものを通します。

修正の回数は`IssueJob`に記録し、タスクを始める前に増やして保存します。途中で中断しても 2 回を超えません。2 回まで試し、3 回目の失敗ではタスクを始めずに「自動で直せなかった」と Issue にコメントして終えます。`agent`ラベルから新しい実行を始めると、回数は 0 に戻ります。

## 結果

- 検査のログを読むために、`actions: read`の権限を使います([0002](0002-github-app.md))
- 人が PR にコミットを追加すると、記録したコミットと一致しなくなるため、その PR は自動修正の対象から外れます
- [0007](0007-cost-limits.md)の「1 つの依頼に対する自動修正」が実装済みになります
