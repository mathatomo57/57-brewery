# ADR

設計で決めたことと、その理由を残します。決定を変えるときは元の ADR を消さずに、新しい ADR を追加して元の状態を「置き換え」にします。

| 番号 | 決定 | 状態 |
|---|---|---|
| [0001](0001-worker-opens-pull-requests.md) | 鍵は Worker だけが持ち、PR も Worker が作る | 実装済み |
| [0002](0002-github-app.md) | GitHub の認証に GitHub App を使う | 実装済み |
| [0003](0003-outbound-allowlist.md) | コンテナの通信は許可したものだけを通す | 実装済み |
| [0004](0004-dependency-approval.md) | 依存関係の変更には承認を求める | 実装済み |
| [0005](0005-workflows-orchestrator.md) | 進行役を Cloudflare Workflows に移す | 採用、未実装 |
| [0006](0006-code-modules.md) | コードを役割で 4 つに分ける | 採用、未実装 |
| [0007](0007-cost-limits.md) | 費用に上限を設ける | 採用、一部実装済み |

## 書き方

`背景`、`決定`、`結果` の 3 つの見出しで短く書きます。検討して採用しなかった案は理由と一緒に `背景` か `決定` に残します。
