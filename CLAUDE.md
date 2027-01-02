# 57-brewery

GitHub の Issue にラベルを付けると、コンテナの中で Claude Code が作業し、Worker が PR を作成するシステムです。

## 作業の前に読む文書

`docs/` は Open Knowledge Format（OKF）v0.3 の形式です。`docs/index.md` から必要なものを選んで読んでください。

- `docs/principles.md`: 設計の方針。機能を足すときや迷ったときの判断の基準
- `docs/glossary.md`: 用語と、用語どうしの関係。コードの名前もこの用語に合わせる
- `docs/adr/`: 設計で決めたことと理由。決定に反する変更が必要なら、コードだけを変えずに新しい ADR を提案する
- `docs/writing-knowledge.md`: `docs/` を編集するときの書き方

## 守ること

- 本物の鍵やトークンをコンテナに渡さない
- コンテナから通信できる相手を増やすときは ADR を書く
- PR の作成は `src/factory/publish.ts` の `openPullRequest` を通す。依存関係の確認を省かないため
- Claude Code の出力を GitHub に書き込むときは `src/factory/publish.ts` の `quote` を通す
- 次に何をするかの判断を新しく足すときは、通信も保存もしない関数に書き、実行と分ける。今あるコードの書き直しは、依頼されたときだけ行う。フォルダの依存の向きは `docs/adr/0024-functional-core.md` に従う
- 実行の進み方（`src/factory/job-state.ts`）を変えるときは、先に `spec/issue-job.qnt` を変え、`spec/generate-traces.sh` で手順を作り直す
- 依存関係の追加や更新は、依頼されたときだけ行う
- `.github/workflows/` は変更しない。変更が必要なら、内容を最後の報告に書く

## 確認のコマンド

- 型の確認: `npm run typecheck`
- lint: `npx vp lint`
- テスト: `npx vp test run`。Docker が必要
- Docker がない環境のテスト: `npm run test:no-docker`。`container` タグの付いたテストを除いて実行する

`node_modules` がなければ、先に `npm install --no-package-lock` を実行してください。

`AgentSandbox` を呼び出すテストを追加するときは、`container` タグを付けてください。Docker がないと失敗するためです。
