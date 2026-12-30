---
type: Architecture Decision
title: "0008 PR の検査は GitHub Actions で行い、ファクトリーには変更させない"
description: テスト、型チェック、lint は GitHub Actions で実行し、検査の設定は人が管理する。
tags: [architecture, security, cost]
status: stable
x-ai-factory-decided: "2026-12-31"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-30T15:08:15Z" }
sources:
  - id: issue-10
    resource: https://github.com/mathatomo57/ai-factory-sandbox/issues/10
    title: src を役割ごとに 4 つのフォルダに分ける
  - id: app-permissions
    resource: https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app
    title: Choosing permissions for a GitHub App
  - id: actions-billing
    resource: https://docs.github.com/en/billing/concepts/product-billing/github-actions
    title: GitHub Actions billing
---

# 0008 PR の検査は GitHub Actions で行い、ファクトリーには変更させない

## 背景

作業場には Docker がないため、本物のコンテナを使うテストを実行できません。Issue #10 の実行では、型チェックと lint のツールもクラッシュしました。[^issue-10]

検査の設定を Claude Code が変更できると、失敗する検査を外して PR を通せてしまいます。

## 決定

- PR の作成と更新のたびに、GitHub Actions で型チェック、lint、テストを実行する
- GitHub App に Workflows の権限を与えない。この権限がないと `.github/workflows` のファイルは変更できない[^app-permissions]
- ワークフローには本物の鍵を渡さない。PR のコードがそこで動くため

作業場のメモリを増やす案は採用しません。費用が増え、それだけでは Docker を使うテストを実行できないためです。

## 結果

- 検査の設定を変えるときは、人がファクトリーの外で PR を作る
- テストの内容は Claude Code が変更できるため、PR では `test/` の変更も確認する
- 非公開リポジトリでは月 12 ドル分の無料枠を使う。[^actions-billing] 1 回の実行は 10 分で打ち切る

[^issue-10]: src を役割ごとに 4 つのフォルダに分ける
[^app-permissions]: Choosing permissions for a GitHub App
[^actions-billing]: GitHub Actions billing
