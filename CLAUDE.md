# ai-factory-sandbox

GitHub の Issue にラベルを付けると、コンテナの中で Claude Code が作業し、Worker が PR を作成するシステムです。

## 作業の前に読む文書

`docs/` は Open Knowledge Format（OKF）v0.3 の形式です。`docs/index.md` から必要なものを選んで読んでください。

- `docs/glossary.md`: 用語と、用語どうしの関係。コードの名前もこの用語に合わせる
- `docs/adr/`: 設計で決めたことと理由。決定に反する変更が必要なら、コードだけを変えずに新しい ADR を提案する
- `docs/writing-knowledge.md`: `docs/` を編集するときの書き方

## 守ること

- 本物の鍵やトークンをコンテナに渡さない
- コンテナから通信できる相手を増やすときは ADR を書く
- PR の作成は `src/factory/publish.ts` の `openPullRequest` を通す。依存関係の確認を省かないため
- Claude Code の出力を GitHub に書き込むときは `src/factory/publish.ts` の `quote` を通す
- 依存関係の追加や更新は、依頼されたときだけ行う
- `.github/workflows/` は変更しない。変更が必要なら、内容を最後の報告に書く

## 確認のコマンド

- 型の確認: `npm run typecheck`
- lint: `npx vp lint`
- テスト: `npx vp test run`。Docker が必要

`src/sandbox/sandbox.ts` には以前からの lint の指摘が 4 件あります。
