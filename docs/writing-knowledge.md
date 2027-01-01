---
type: Playbook
title: 文書の書き方
description: ADR や用語を OKF v0.3 の形式で追加、変更、廃止する手順。
tags: [documentation]
status: stable
generated: { by: claude-code/claude-opus-5-6, at: "2027-01-01T14:45:28Z" }
sources:
  - id: okf-spec
    resource: https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md
    title: Open Knowledge Format v0.3
---

# 文書の書き方

`docs/` は Open Knowledge Format（OKF）v0.3 の形式で書きます。[^okf-spec] 1 つのファイルで 1 つの話題を扱い、先頭の YAML にその文書の情報を書きます。

## ADR に書くこと

ADR には変えるときに設計から考え直す必要がある選択と、その理由だけを書きます。信頼する相手、部品の分け方、データの置き場所、使うサービスなどです。

機能の使い方や細かい動作、運用の決まりは `docs/` の別の文書に書き、ADR からリンクします。たとえば予定の機能では、設計を [ADR 0020](adr/0020-schedule.md) に、使い方を [定期的に作業を頼む](schedule.md) に分けています。

## ADR を追加する

1. `docs/adr/` に、次の番号を付けたファイルを作る
2. 先頭の YAML を書く
3. 本文を `背景`、`決定`、`結果` の 3 つの見出しで短く書く。採用しなかった案も理由と一緒に残す
4. `docs/adr/index.md` に、`title` と `description` を使って 1 行追加する

```yaml
---
type: Architecture Decision
title: "0008 決めたこと"
description: 決めたことの 1 文の要約。
tags: [architecture]
status: stable
x-ai-factory-decided: "2026-12-30"
x-ai-factory-implementation: planned
generated: { by: "human:mathatomo57", at: "2026-12-30T00:00:00Z" }
---
```

## YAML の項目

| 項目 | 書くこと |
|---|---|
| `status` | 検討中は `draft`、決まったら `stable`、置き換えたら `deprecated` |
| `x-ai-factory-decided` | 決めた日 |
| `x-ai-factory-implementation` | 実装の進み具合。`planned`、`partial`、`done` のどれか |
| `generated` | 今の内容を書いた人か AI と、その日時。意味が変わる編集をしたら更新する |
| `verified` | 内容を確認した人と日時。AI は自分で `human:` の確認を書かない |
| `sources` | 根拠にした資料や PR |

`x-ai-factory-` で始まる項目は OKF にない情報を残すための独自のものです。

## 決定を変える

元の ADR は消しません。新しい ADR を追加し、元の ADR の YAML を次のように変えます。

```yaml
status: deprecated
superseded_by: 0008-new-decision.md
```

ADR に書く内容ではなかったときは、`docs/` の別の文書に移します。元のファイルは消さずに本文を移動先へのリンクだけにし、`superseded_by` に移動先を書きます。`docs/adr/index.md` では「ほかの文書に移した ADR」に置きます。

[^okf-spec]: Open Knowledge Format v0.3
