---
type: Playbook
title: リリースと依存関係の更新
description: バージョンの番号の決め方、リリースの手順、依存関係を更新する方法。
tags: [operations, github]
status: stable
generated: { by: claude-code/claude-sonnet-5, at: "2027-01-02T05:06:07Z" }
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

# リリースと依存関係の更新

どのバージョンで何が変わったかを、ほかの人にも分かるようにするための決まりです。

## リリースブランチとリリースPR

`main` 向けの PR が検査を通過すると、人の確認を待たずに `release` ブランチへ自動で取り込まれます。`release` ブランチと、そこから `main` へのリリース PR は、最初に取り込む PR が決まったときに自動でできます（[ADR 0025](adr/0025-release-train.md)）。

- dependabot のパッチ・マイナーの更新も、同じように自動で取り込まれます。メジャーの更新は対象外で、今まで通り下の「依存関係の更新」の手順で承認してから人がマージします
- 本番に反映するかどうかは、引き続き人がリリース PR を見てマージを判断します。リリース PR をマージしない限り、`main` は進みません
- 取り込みが衝突したら、対象の PR にコメントが付きます。手元で `release` ブランチに取り込んでください

## バージョンの番号

`0.0.1` から始め、Semantic Versioning の形で番号を付ける。[^semver]

| 変更 | 上げる番号 |
|---|---|
| 機能の追加 | マイナー（`0.1.0` → `0.2.0`） |
| バグの修正 | パッチ（`0.1.0` → `0.1.1`） |
| `1.0.0` より前の、互換性のない変更 | マイナー |

バージョンはタグだけで決める。npm に公開していないため、`package.json` に `version` は書かない。

## リリースの手順

1. マージする前に、個々の PR に `enhancement`（機能追加）か `bug`（バグ修正）のラベルを付ける。付け忘れると、リリースノートの「その他」に入る。リリースブランチへ自動で取り込まれたあとも、コミットの元の PR として扱われる
2. `main` に反映する PR（通常はリリース PR）をマージし、[デプロイする](setup.md#デプロイ)
3. GitHub の Releases で、デプロイしたコミットに `0.1.0` の形のタグを付ける。`v` は付けない。「Generate release notes」で説明を作る[^release-notes]

数字で始まるタグはルールセットで変更と削除を禁止している。付け間違えたら、次の番号でリリースし直す。

## 依存関係の更新

Dependabot を使う。Renovate は併用しない。同じ更新の PR が 2 つできるため。

[`.github/dependabot.yml`](../.github/dependabot.yml) の設定で、Dependabot が週に 1 回、種類ごとに 1 つの PR にまとめる。このまとめた PR は `update-types` でパッチとマイナーだけに絞っているため、メジャーの更新は 1 件ずつの別の PR になる。メジャーの PR はリリースブランチへの自動集約の対象外で、[ADR 0004](adr/0004-dependency-approval.md) の `allow-deps` で承認してから人がマージする。

次のものは対象外なので、人が更新する。

- `vite`、`vite-plus`、`vitest`: `package.json` の `overrides` と同時に変える必要がある
- Node.js のメジャーバージョン: [`Dockerfile`](../Dockerfile) と、検査の `.github/workflows/check.yml` をそろえる
- Claude Code: [`Dockerfile`](../Dockerfile) の中でインストールしている

Bun のパッケージでは、脆弱性を直す PR は自動で作られない。[^dependabot-ecosystems]

[^semver]: Semantic Versioning 2.0.0
[^release-notes]: Automatically generated release notes
[^dependabot-ecosystems]: Dependabot supported ecosystems and repositories
