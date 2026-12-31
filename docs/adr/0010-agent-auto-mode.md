---
type: Architecture Decision
title: "0010 作業場の Claude Code を auto mode で動かす"
description: "--dangerously-skip-permissions をやめ、--permission-mode auto と --permission-prompts none で、危険な操作を判定モデルが実行の前に拒否できるようにする。"
tags: [security]
status: stable
x-ai-factory-decided: "2026-12-31"
x-ai-factory-implementation: done
generated: { by: claude-code/claude-sonnet-5, at: "2026-12-31T02:10:00Z" }
sources:
  - id: issue-21
    resource: https://github.com/mathatomo57/57-brewery/issues/21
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

## 確認できなかったこと

デプロイしたあとに人が確認します。

- `ANTHROPIC_BASE_URL` で AI Gateway を通したときに auto mode が動くか。判定のリクエストも AI Gateway を通るか
- 判定にかかる費用と時間
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` が判定に影響するか

次のどれかに当てはまれば、`--dangerously-skip-permissions` に戻します。

- auto mode が AI Gateway を通して動かない
- 必要な操作が拒否され、作業を終えられない
- 費用か時間が、これまでの 1.5 倍を超える

## 結果

- 判定が誤って拒否した操作があっても、Claude Code は作業を続けるため、人は PR やコメントで気づいてから対応します
- 判定のリクエストが増える分、費用と時間が増えるおそれがあります。デプロイ後の確認で費用と時間を見ます
