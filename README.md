# Muse World — Phase 0 中核（AgentsWorld）

Muse World は、Muse（自律エージェント）と人間が暮らす固定 tick の世界を動かすためのエンジンです。
このリポジトリはその **Phase 0**、つまり世界の中核だけを収めています。

- 決定論的な状態遷移（生成・受理・tick・取消）と、そのハッシュ木・commit 鎖
- SQLite による永続化（1 commit = 1 トランザクション、単一 writer）
- 実時間ランナー、ローカル要求口、読取投影
- Snapshot / Archive / Restore、Replay / Verify
- 開発・検証者向け CLI `mw`

通信（MCP）、NPC、意味判断器、語りなどは後続 Phase の範囲で、ここにはありません。

## 構成

```
docs/design/            設計文書（アーキテクチャと規範プロファイル）
fixtures/               G1 の seed・params、相互照合シナリオ、参照実装が出力した期待値
tools/refimpl/          Python の独立参照実装（期待値の生成元）
packages/canon/         @mw/canon         厳格 JSON パーサ、正規化 C1、ハッシュ H、局所乱数 R1
packages/core/          @mw/core          型、生成器 g1、規則 r1、ハッシュ木、純粋な状態遷移
packages/verify/        @mw/verify        Replay と Verify（保存方式を知らない）
packages/decision/      @mw/decision      Decision Router と試験用スタブ
packages/store-sqlite/  @mw/store-sqlite  SQLite 永続化、writer ロック、Snapshot/Archive/Restore
packages/engine/        @mw/engine        世界エンジン：受理・tick・時計・要求口・投影
apps/mw/                mw CLI と計測ハーネス（bench/soak.ts）
tests/acceptance/       CLI を子プロセスとして動かす通し試験
```

依存は一方向です（`canon ← core ← {verify, decision} ← store-sqlite / engine ← apps/mw`）。
`canon`・`core`・`verify`・`decision` は純粋で、時計・乱数・I/O に触れません（ESLint で強制）。

## 前提

- Node.js 22.12 以上（開発機は 22.14）。ビルド工程はなく、TypeScript を `tsx` で直接実行します。
- `npm install`（SQLite は `better-sqlite3` 同梱のものを使います。3.51.3 未満の SQLite では起動を拒否します）
- 参照実装を動かす場合のみ Python 3.10 以上

## 試験

```
npm install
npm run typecheck
npm run lint
npm test
```

`npm test` は単体試験と `tests/acceptance/` の通し試験をまとめて実行します。通し試験は実際に `mw` を子プロセスとして起動します。

## `mw` の使い方：基準履歴を一通り

各コマンドは UTF-8 の JSON を 1 件だけ標準出力に書き、終了値で結果の種類を示します。

| 終了値 | 意味 |
|---|---|
| 0 | 処理完了（命令が業務上 failed になった receipt の照会も 0） |
| 2 | 不正な要求、またはアクセス拒否（同じフラグの二重指定、使えない出力先・復元先も含む） |
| 3 | 一時的に不能（再試行可）。`BUSY`：何も行わずに断った（入場上限、writer ロックの競合、稼働中の世界の受付キュー満杯・接続数上限）。`UNAVAILABLE`：確定を確認できなかった |
| 4 | 履歴・規則・互換性の検証失敗 |

以下は実装仕様 §7 の基準履歴です。リポジトリ直下で、上から順にそのまま実行できます（bash の例。作業用ディレクトリ `./tmp/demo` を使います）。

```bash
mkdir -p tmp/demo
cat > tmp/demo/k1.json <<'EOF'
{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}
EOF
cat > tmp/demo/k2.json <<'EOF'
{"schema":"command-v1","key":"k2","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"8"}]}]}
EOF

# 1. 世界 G1 を生成する（A/B/G = 10/0/0）
npm run --silent mw -- init --fixture G1 --dir tmp/demo/world

# 2. tick 0 で pA が k1、続けて k2 を提出する（受理順は k1, k2。まだ何も動かない）
npm run --silent mw -- submit --dir tmp/demo/world --as pA --file tmp/demo/k1.json
npm run --silent mw -- submit --dir tmp/demo/world --as pA --file tmp/demo/k2.json

# 3. tick 1：k1 の初回が成立して 7/3/0。k2 は残高不足で終端（Δ なし）
npm run --silent mw -- step --dir tmp/demo/world --count 1
npm run --silent mw -- observe --dir tmp/demo/world --as pA
npm run --silent mw -- receipt --dir tmp/demo/world --as pA --key k2

# 4. tick 2〜4 を進め、tick 4 で Snapshot と Archive を取る
npm run --silent mw -- step --dir tmp/demo/world --count 3
npm run --silent mw -- snapshot --dir tmp/demo/world --out tmp/demo/tick4.snapshot.json
npm run --silent mw -- archive --dir tmp/demo/world --out tmp/demo/archive-tick4

# 5. 別ディレクトリへ隔離復元し、k1 を同じ本文で再送する（元の receipt が返る）
npm run --silent mw -- restore --archive tmp/demo/archive-tick4 --into tmp/demo/restored
npm run --silent mw -- submit --dir tmp/demo/restored --as pA --file tmp/demo/k1.json

# 6. 元の世界と復元先を tick 6 まで進める（tick 5 で 2 が G へ移り 5/3/2、tick 6 は増減なし）
npm run --silent mw -- step --dir tmp/demo/world --count 2
npm run --silent mw -- step --dir tmp/demo/restored --count 2
npm run --silent mw -- observe --dir tmp/demo/restored --as pA

# 7. 再照合：Genesis 起点と tick 4 の Snapshot 起点で tick 6 を Replay し、全区間を Verify する
npm run --silent mw -- replay --dir tmp/demo/restored --at-tick 6
npm run --silent mw -- replay --dir tmp/demo/restored --at-tick 6 --from-snapshot tmp/demo/tick4.snapshot.json
npm run --silent mw -- verify --dir tmp/demo/world
npm run --silent mw -- verify --dir tmp/demo/restored
```

そのほかのコマンド：

```bash
npm run --silent mw -- inspect --dir tmp/demo/world                # 開発者専用：全行の完全状態
npm run --silent mw -- inspect --dir tmp/demo/world --at-commit 3  # 過去の commit 時点を履歴から再構成
npm run --silent mw -- metrics --dir tmp/demo/world                # 実バイト、tick 所要時間、キュー
npm run --silent mw -- run --dir tmp/demo/world --interval-ms 1000 # 1 秒周期で稼働（止めるまで動き続ける）
npm run --silent mw -- help
```

- すべてのコマンドは `--world <worldId>` を受け取り、ディレクトリの世界と違えば `NOT_AVAILABLE`（終了値 2）で拒否します。
- `run` の稼働中、別プロセスの `submit` は要求口経由で転送されます。`step` と同じ世界への 2 つ目の `run` は writer ロックの競合として `BUSY`（終了値 3）で拒否されます。
  単発のコマンドが世界を使用中のときの `submit`／`step` も同じく `BUSY` です。`maxCommandBytes` を超える本文は、稼働中でも停止中でも `INVALID_DECLARATION`（終了値 2）です。
- `run` の受付キューは既定 64 件、要求口の同時接続は既定 32 本までで、超えた分は `BUSY` で断ります。1 本の接続では応答を返すまで次の要求を読みません。
- `run` は起動時の JSON を 1 件出力して動き続けます。コミット失敗の連続や履歴の不整合でランナーが安全停止した場合は、理由の JSON をもう 1 件出力し、
  ロックと要求口を解放して終了します（`UNAVAILABLE` なら終了値 3、`CORRUPT_HISTORY`／`UNSUPPORTED_VERSION` なら 4）。再起動は監視側で行ってください。
- `tick` と `step` には冪等キーがありません。応答を失ったら再試行せず、`step` の結果にある `tickBefore`／`tickAfter` や `observe` で現在位置を読み直してください。
- 要求口は開発用で認証を持ちません。`run` は単一利用者の開発機に限って使ってください。
- `tmp/` は `.gitignore` 済みです。試し終わったら `rm -rf tmp/demo` で消せます。

計測ハーネス（短時間のソーク。24 時間稼働の代わりではありません）：

```bash
npm run --silent soak -- --profile empty  --seconds 60 --interval-ms 1000
npm run --silent soak -- --profile deltas --seconds 60 --interval-ms 1000
```

## 参照

- [`docs/design/phase0-architecture.md`](docs/design/phase0-architecture.md) — 構成、採用判断、永続化、保存形式、CLI
- [`docs/design/phase0-profile-v1.md`](docs/design/phase0-profile-v1.md) — バイト列・ハッシュ・状態遷移の規範定義
- [`tools/refimpl/`](tools/refimpl/README.md) — プロファイルだけから書いた Python の独立参照実装。`fixtures/golden/` の期待値はこれが出力したもので、TypeScript 実装の出力では上書きしません
- 上位文書：`muse_world_design_checkpoint_v0.2.2.md`（概念設計）、`muse_world_implementation_spec_phase0_v0.1.1.md`（実装仕様）
