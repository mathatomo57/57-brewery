# 開発への参加

個人用に作っているため、Issue や PR には対応できないことがあります。

コードを変える前に、[用語集](docs/glossary.md) と [ADR](docs/adr/index.md) を読んでください。

## 変更を確認する

```sh
npm install --no-package-lock
npm run typecheck
npx vp lint
npx vp test run
```

テストには Docker が必要です。Docker がない環境では `npm run test:no-docker` を使います。
