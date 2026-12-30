---
type: Architecture Decision
title: "0002 GitHub の認証に GitHub App を使う"
description: 個人のアクセストークンをやめ、権限と対象を絞った 1 時間のトークンを GitHub App で発行する。
tags: [security, github]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-sonnet-5, at: "2026-12-30T16:00:00Z" }
sources:
  - id: pr-4
    resource: https://github.com/mathatomo57/ai-factory-sandbox/pull/4
    title: GitHub の認証を GitHub App に変更
---

# 0002 GitHub の認証に GitHub App を使う

## 背景

最初は個人のアクセストークンを使っていました。この方法では PR の作成者が本人になり、トークンも長く有効なままになります。

## 決定

GitHub App `akagawa-factory-employee` を使います。必要になるたびに、1 時間で切れるトークンを発行します。トークンごとに、対象のリポジトリと権限を次のように絞ります。

| 用途 | 権限 |
|---|---|
| clone | `contents: read` |
| PR の作成 | `contents: write`、`pull_requests: write` |
| 修正のコミット | `contents: write` |
| 検査のログの取得 | `actions: read` |
| Issue へのコメント | `issues: write` |

## 結果

- PR とコメントの作成者が App になり、人の作業と区別できる
- App の秘密鍵は Worker のシークレットに保存する
- App は `mathatomo57-web` にもインストールされている。現在は `GITHUB_REPOSITORY` で対象を 1 つに限っている
