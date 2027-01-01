---
type: Architecture Decision
title: "0018 バージョンを付けてリリースする"
description: 0.0.1 から始め、機能追加でマイナー、バグ修正でパッチを上げる。
tags: [github]
status: stable
x-ai-factory-decided: "2027-01-01"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T10:17:46Z" }
sources:
  - id: semver
    resource: https://semver.org/
    title: Semantic Versioning 2.0.0
  - id: release-notes
    resource: https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes
    title: Automatically generated release notes
  - id: dependabot-ecosystems
    resource: https://docs.github.com/en/code-security/dependabot/ecosystems-supported-by-dependabot/supported-ecosystems-and-repositories
    title: Dependabot supported ecosystems and repositories
---

# 0018 バージョンを付けてリリースする

## 背景

リポジトリを公開したため、どのバージョンで何が変わったかを、ほかの人にも分かるようにします。

## 決定

- `0.0.1` から始める
- 機能を追加したらマイナー、バグを修正したらパッチを上げる
- `1.0.0` までは、互換性のない変更でもマイナーを上げる
- 本番にデプロイしたコミットに、`0.0.1` のように番号だけのタグを付け、GitHub Releases に載せる
- リリースノートは GitHub の自動生成を使い、PR のラベルで分類する
- 依存関係の更新には Dependabot を使う

バージョンはタグだけで決めます。npm に公開していないため、`package.json` に `version` は書きません。

Renovate は併用しません。同じ更新の PR が 2 つできるためです。

## 結果

- リリースの一覧で、本番で動いているバージョンが分かる
- PR にラベルを付け忘れると、リリースノートの「その他」に入る
- Dependabot は Bun のパッケージの脆弱性を直す PR を自動では作らない
