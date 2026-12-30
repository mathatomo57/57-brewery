# 0002 GitHub の認証に GitHub App を使う

- 状態: 実装済み
- 日付: 2026-12-30

## 背景

最初は個人のアクセストークンを使っていました。この方法では PR の作成者が本人になり、トークンも長く有効なままになります。

## 決定

GitHub App `akagawa-factory-employee` を使います。必要になるたびに、1 時間で切れるトークンを発行します。トークンごとに、対象のリポジトリと権限を次のように絞ります。

| 用途 | 権限 |
|---|---|
| clone | `contents: read` |
| PR の作成 | `contents: write`、`pull_requests: write` |
| Issue へのコメント | `issues: write` |

## 結果

- PR とコメントの作成者が App になり、人の作業と区別できる
- App の秘密鍵は Worker のシークレットに保存する
- App は `mathatomo57-web` にもインストールされている。現在は `GITHUB_REPOSITORY` で対象を 1 つに限っている
