# Muse World — Phase 0 中核と Phase 1 自律世界（AgentsWorld）

Muse World は、Muse（自律エージェント）と人間が暮らす固定 tick の世界を動かすためのエンジンです。
このリポジトリはその **Phase 0**（世界の中核）と、**Phase 1**（Muse がいなくても進む自律世界：地形・集落・NPC・市場・背景人口）を収めています。

- 決定論的な状態遷移（生成・受理・tick・取消）と、そのハッシュ木・commit 鎖
- SQLite による永続化（1 commit = 1 トランザクション、単一 writer）
- 実時間ランナー、ローカル要求口、読取投影
- Snapshot / Archive / Restore、Replay / Verify
- 開発・検証者向け CLI `mw`
- Phase 1：生成器 g2 の世界（集落・NPC の Controller・市場・人口・税・噂）、加速実行 `mw simulate` と読取専用の監視（`@mw/monitor`）

通信（MCP）、意味判断器、語りなどは後続 Phase の範囲で、ここにはありません。

## 構成

```
docs/design/            設計文書（アーキテクチャと規範プロファイル）
fixtures/               G1 の seed・params、相互照合シナリオ、参照実装が出力した期待値
tools/refimpl/          Python の独立参照実装（期待値の生成元）
packages/canon/         @mw/canon         厳格 JSON パーサ、正規化 C1、ハッシュ H、局所乱数 R1
packages/core/          @mw/core          型、生成器 g1／g2、規則束 r2／g2 用、ハッシュ木、純粋な状態遷移と模擬実行
packages/verify/        @mw/verify        Replay と Verify（保存方式を知らない）
packages/decision/      @mw/decision      Decision Router と試験用スタブ
packages/store-sqlite/  @mw/store-sqlite  SQLite 永続化、writer ロック、Snapshot/Archive/Restore
packages/engine/        @mw/engine        世界エンジン：受理・tick・時計・要求口・投影
packages/monitor/       @mw/monitor       監視（読取専用・純粋）：日ごとの指標と年代記
apps/mw/                mw CLI と計測ハーネス（bench/soak.ts）
tests/acceptance/       CLI を子プロセスとして動かす通し試験
```

依存は一方向です（`canon ← core ← {verify, decision, monitor} ← store-sqlite / engine ← apps/mw`）。
`canon`・`core`・`verify`・`decision`・`monitor` は純粋で、時計・乱数・I/O に触れません（ESLint で強制）。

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
| 3 | 一時的に不能（再試行可）。`BUSY`：何も行わずに断った（自分の入場上限、writer ロックの競合、稼働中の世界の受付キュー満杯・接続数上限）。`UNAVAILABLE`：確定を確認できなかった |
| 4 | 履歴・規則・互換性の検証失敗（プロファイル v1 で作った世界・アーカイブ・Snapshot は `UNSUPPORTED_VERSION`） |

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

### 取消（`cancel-v2`）

取消は `{"schema":"cancel-v2","key":…,"targetKey":…}` で、**自分が受理させた command をそのキーで**指します。
他の主体の命令、存在しないキー、終端済みの命令、取消が処理待ちの命令はどれも区別せず `NOT_AVAILABLE`（終了値 2）です。
プロファイル v1 の `cancel-v1 {key, orderId}` は未知の schema として `INVALID_DECLARATION` になります。

```bash
cat > tmp/demo/long.json <<'EOF'
{"schema":"command-v1","key":"long","actor":"A","expiresTick":"40","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"1"}]},{"after":"20","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"1"}]}]}
EOF
cat > tmp/demo/cancel-long.json <<'EOF'
{"schema":"cancel-v2","key":"c-long","targetKey":"long"}
EOF
npm run --silent mw -- init --fixture G1 --dir tmp/demo/cancel
npm run --silent mw -- submit --dir tmp/demo/cancel --as pA --file tmp/demo/long.json
npm run --silent mw -- step --dir tmp/demo/cancel --count 1          # 初回 stage が成立（A は 9）、次の stage は tick 21
npm run --silent mw -- submit --dir tmp/demo/cancel --as pA --file tmp/demo/cancel-long.json
npm run --silent mw -- step --dir tmp/demo/cancel --count 1          # tick 2 で取消が実行される
npm run --silent mw -- receipt --dir tmp/demo/cancel --as pA --key long     # status "cancelled", reason "CANCELLED"
npm run --silent mw -- receipt --dir tmp/demo/cancel --as pA --key c-long   # status "completed", outcome "cancelled"
```

### 入場上限は主体ごと

受理前の上限（Parameters の `limits`）は主体ごとにだけあり、世界全体の上限はありません。数えるのはその主体自身の行だけで、
他の主体がどれだけ送っても自分の判定は変わりません（G1 の値は括弧内）。

- `maxLiveOrdersPerPrincipal`（16）：進行中（pending／waiting）の自分の命令の数。command だけに適用し、取消は数えません。
- `maxAdmissionsPerPrincipalPerTick`（4）：同じ tick に入場する自分の command と取消の合計。
- 超えた要求は `BUSY` と `retryAfterTick`（次の tick。その tick での成功は保証しない）で断られ、何も記録されません（終了値 3）。
- 進行中の命令が上限に達していても取消は受理されます（tick あたりの枠の範囲で）。取消が実行された次の tick から新しい命令が入ります。
  ただし自分の取消が tick 予算の不足で延期されている間は、新しい取消も `BUSY` です（延期は世界で共有する tick 予算の混雑で起きるので、混雑時には取消が `BUSY` になり得ます）。

### 主体に返す応答

`submit`・`receipt`・`observe`（主体向けの応答）が返すのは、公開 receipt、現在の `tick`、その主体が権限を持つ actor の位置と残高だけです。
公開 receipt は主体ごとの連番 `principalSeq`、`status`・`reason`・`resultTick`・`pc`・`stageCount`・`deltaCount`、取消なら `targetKey`・`outcome` を持ち、
世界共通の連番や内部 ID（`acceptSeq`・`orderId`・`jobId`・`enqueueSeq`・`deltaSeq`）を持ちません。Head（`commitNo`・`lastAccept`・`lastDelta`・`enqueueSeq`・各 root・`logHead`）も載せません。
これらの失敗応答は `code`・`retryable` と固定の `reason`（と自分の引数についての説明）だけで、commit 番号や行の位置などの運用者向けの診断は含みません。
運用者向けのコマンド（`init`・`step`・`run`・`inspect`・`metrics`・`replay`・`verify`・`snapshot`・`archive`・`restore`）は Head や診断を返します。
混雑は秘密ではないため、tick 予算の不足による延期（receipt の `status: "deferred"`）は他の主体の活動で起こり得ます。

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
- `archive` が書くアーカイブ（`arch-v1.2`）は、履歴 `history/commits.jsonl.gz` と末尾の Snapshot `snapshots/<commitNo>.json.gz` を gzip で圧縮します
  （独立したブロックを並べた通常の gzip なので、`gzip -d` などでもそのまま展開できます）。`manifest.json` は各圧縮ファイルの長さと SHA-256 に加えて、
  展開後の長さと SHA-256（`content`）を持ちます。`restore`・`verify --archive`・`replay --archive` は圧縮後の digest を確かめてから逐次展開し、展開後の digest も照合します。
  `rules/` と `manifest.json` は圧縮しません。以前の非圧縮のアーカイブ（`arch-v1.1`）もそのまま読めます。
- `tmp/` は `.gitignore` 済みです。試し終わったら `rm -rf tmp/demo` で消せます。

計測ハーネス（短時間のソーク。24 時間稼働の代わりではありません）：

```bash
npm run --silent soak -- --profile empty  --seconds 60 --interval-ms 1000
npm run --silent soak -- --profile deltas --seconds 60 --interval-ms 1000
```

## Phase 1：g2 の世界と加速実行

### g2 の世界を CLI で使う

`--fixture G2` は `fixtures/g2/`（48×32 の地図、集落 3、NPC 24、資源 5 種、1 日 144 tick）から世界を作ります。`--params`／`--seed` で変えられます。
`step`・`run`・`submit`・`receipt`・`observe`・`inspect`・`snapshot`・`archive`・`restore`・`replay`・`verify`・`metrics` は g1 と同じように使え、
`verify` は NPC の思考段階も含めて各 commit を再実行します。

```bash
npm run --silent mw -- init --fixture G2 --dir tmp/demo/g2
npm run --silent mw -- step --dir tmp/demo/g2 --count 144     # 世界の 1 日：NPC が自分で考えて働き、日の始まりに食事・税・人口・価格・噂
npm run --silent mw -- observe --dir tmp/demo/g2 --as pA      # pA が操る外部の身体 n/0/0 の位置と 5 種の残高、自分の receipt、tick だけ
npm run --silent mw -- verify --dir tmp/demo/g2
```

主体（G2 では `pA` が `n/0/0`、`pB` が `n/1/0`）は外部の身体を `command-v1` で動かします（`MOVE`・`WORK`・`CRAFT`・`SELL`・`BUY`）。
外部の身体は Controller が動かしません。主体の job は NPC の心の order と同じ tick 予算を使うので、混雑すると数 tick 延期されることがあります。
`observe` は g1 と同じく、自分が操る actor の位置と残高、自分の receipt、現在の tick だけを返し、他の actor・市場・内部 ID は返しません。

### 加速実行と監視（`mw simulate`）

```bash
npm run --silent mw -- simulate --fixture G2 --seeds 1,2,3,4,5 --years 10 --out tmp/sim --repeat 2
```

- 各 seed の世界を生成し、核の模擬実行（commit を作らない）で 1 日ずつ進め、日の区切りごとに `@mw/monitor` が指標と年代記を取ります。
  DB は作らず、外部判断器・LLM は呼びません。
- `--params FILE` か `--fixture G2`、`--seeds`（64 桁の hex、または十進の小さな数。`1` は G2 の seed）、`--years Y` か `--days D`、`--out DIR`。
  `--every N` は N 日ごとの日次指標だけを書き（最終日は必ず書く）、`--repeat 2` は同じ seed をもう一度進めて、毎年末と最後の両 root が一致するかを確かめます。
- `DIR/seed-<seed>.json` に日次指標（集落の人口・飢え・出生／死亡／移住・市場の貨幣と在庫と価格・掲示板、NPC の貨幣と保有価値と空腹と知っている市場の分布、
  命令の種類と結果、転売の意図、集落間の配送（ある集落で買った物を別の集落で売ったこと）、資源台帳（全ての源と吸い込み）、表ごとの行数、不変条件、処理時間とメモリ）と
  年代記（飢饉・移住・価格の急変・市場の困窮・集落の消滅と再興・交易路の開通。根拠の tick と行のキー付き）、年末の root を、
  `DIR/summary.json` に seed ごとの要約（集落ごとの人口・価格・在庫の幅、NPC の貨幣の占有率と集中度、経路ごとの配送数など）を書きます。既存のファイルは上書きしません。
- 監視は読取専用で、指標を合否にしません。保存則・人口の不変条件は日ごとに確かめて報告します。
- 長い試験は環境変数で有効にします：`MW_PHASE1_FULL=1`（5 seed × 10 年、各 2 回）、`MW_PHASE1_CENTURY=1`（1 seed × 100 年、2 回）。

## 参照

- [`docs/design/phase0-architecture.md`](docs/design/phase0-architecture.md) — 構成、採用判断、永続化、保存形式、CLI
- [`docs/design/phase0-profile-v2.md`](docs/design/phase0-profile-v2.md) — バイト列・ハッシュ・状態遷移の規範定義
- [`docs/design/phase1-design.md`](docs/design/phase1-design.md)、`phase1-rules-m1.md`〜`phase1-rules-m5.md` — Phase 1 の設計と g2 の規範、
  [`docs/design/phase1-observation.md`](docs/design/phase1-observation.md) — 加速実行と監視
- [`tools/refimpl/`](tools/refimpl/README.md) — プロファイルだけから書いた Python の独立参照実装。`fixtures/golden/` の期待値はこれが出力したもので、TypeScript 実装の出力では上書きしません
- 上位文書：`muse_world_design_checkpoint_v0.2.2.md`（概念設計）、`muse_world_implementation_spec_phase0_v0.1.1.md`（実装仕様）
