---
type: Architecture Decision
title: "0010 作業場の Claude Code を auto mode で動かす"
description: 権限の確認をすべて省く設定をやめ、危険な操作を判定モデルが実行の前に拒否できるようにする。
tags: [security]
status: stable
x-ai-factory-decided: "2026-12-31"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-opus-5-6, at: "2026-12-31T02:09:22Z" }
sources:
  - id: issue-29
    resource: https://github.com/mathatomo57/57-brewery/issues/29
    title: コンテナの Claude Code を auto mode で動かす
  - id: permission-modes
    resource: https://code.claude.com/docs/en/permission-modes.md
    title: Permission modes
  - id: auto-mode-config
    resource: https://code.claude.com/docs/en/auto-mode-config.md
    title: Auto mode config
  - id: headless
    resource: https://code.claude.com/docs/en/headless.md
    title: Headless mode
---

# 0010 作業場の Claude Code を auto mode で動かす

## 背景

これまで `agentCommand` は `--dangerously-skip-permissions` を付けて Claude Code を起動していました。操作を実行する前の確認がないため、悪意のある指示を読み込んだときに、情報を外に送ったり、中身の分からないスクリプトを実行したりするおそれがあります。

auto mode は、操作ごとに判定モデル(標準で Claude Sonnet 5)が危険かどうかを判定し、危険と判定した操作を実行の前に拒否します。`--permission-prompts none` を付けると、判定を得られなかった操作や、本来は人に確認するはずの操作も、人に聞く代わりに自動で拒否します。コンテナの Claude Code は 2.1.308 で、このオプションに必要な 2.1.259 以降を満たします。

## 決定

- `agentCommand` の `--dangerously-skip-permissions` を `--permission-mode auto --permission-prompts none` に変える
- auto mode は [0003](0003-outbound-allowlist.md) の通信の制限の代わりにはしません。判定が誤って操作を許しても、コンテナの通信は引き続き許可した相手だけに限ります。守りを 1 つ増やすものとして扱います
- 許可する操作を一覧で決める `dontAsk` モードは採用しません。Issue ごとに必要なコマンドが変わるため、一覧にない操作のたびに作業が止まりやすく、運用の手間が増えます
- 操作が拒否されても実行全体は止まらず、Claude Code は作業を続けます。そこで、`stream-json` の最後の `result` イベントにある `permission_denials`(ツール名の配列)を操作ごとに数え、PR を作ったときはその本文に、PR を作らずに終わったときは Issue のコメントに、`quote` を通してツールの種類と件数を載せます

### `permission_denials` の確認方法

`code.claude.com` の参考ドキュメントにネットワークからアクセスできなかったため、コンテナと同じ 2.1.308 の `claude` を直接実行し、`--permission-mode auto --permission-prompts none --output-format stream-json` で操作を拒否させて出力を確認しました。拒否された操作は次の 2 か所に表れます。

- 拒否された `tool_result` の `tool_result_meta` に `{"non_execution_kind":"automode-blocked","permission_decision":{"decision":"reject","source":"config","reason_type":"classifier"}}` が付く
- 実行の最後の `result` イベントに `"permission_denials":[{"tool_name":"Bash","tool_use_id":"...","tool_input":{...}}]` が付く。拒否がなければ空の配列

PR やコメントに載せる件数は、後者の `tool_name` を数えて作っています。

## やらないこと

- 通信の制限をゆるめること
- 判定の規則を変えること

## 作業場で確認したこと

2026-12-31 に、ファクトリーのコンテナで auto mode の `claude` を動かし、AI Gateway のログを読みました。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` は設定したままです。

- auto mode は AI Gateway を通して動き、`apt-get install` を拒否した
- 判定の指定は、Claude Code のふだんのリクエストの `safeguards` に入る。判定のための別のリクエストは、ログになかった
- `~/.claude/settings.json` に `bypassPermissions` を書く操作は許可された。判定で防げない操作があるため、通信の制限が引き続き必要になる

## 確認できなかったこと

Issue の作業を auto mode で最後まで進めたときの費用と時間は、まだ分かりません。デプロイしたあとに人が確認します。

次のどれかに当てはまれば、`--dangerously-skip-permissions` に戻します。

- auto mode が AI Gateway を通して動かない
- 必要な操作が拒否され、作業を終えられない
- 費用か時間が、これまでの 1.5 倍を超える

## 結果

- 判定が誤って拒否した操作があっても、Claude Code は作業を続けるため、人は PR やコメントで気づいてから対応します
- 判定の分、費用と時間が増えるおそれがあります
