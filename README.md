# Muse World — Phase 0 中核、Phase 1 自律世界、Phase 2 Muse の入口（AgentsWorld）

Muse World は、Muse（自律エージェント）と人間が暮らす固定 tick の世界を動かすためのエンジンです。
このリポジトリはその **Phase 0**（世界の中核）、**Phase 1**（Muse がいなくても進む自律世界：地形・集落・NPC・市場・背景人口）と、
**Phase 2** の入口（外部の Muse が自分の身体を通して世界に参加する MCP の入口）を収めています。

- 決定論的な状態遷移（生成・受理・tick・取消）と、そのハッシュ木・commit 鎖
- SQLite による永続化（1 commit = 1 トランザクション、単一 writer）
- 実時間ランナー、ローカル要求口、読取投影
- Snapshot / Archive / Restore、Replay / Verify
- 開発・検証者向け CLI `mw`
- Phase 1：生成器 g2 の世界（集落・NPC の Controller・市場・人口・税・噂）、加速実行 `mw simulate` と読取専用の監視（`@mw/monitor`）
- Phase 2：Muse の入口 `@mw/mcp`（MCP、Streamable HTTP、セッションなし）と `mw serve`・`mw muse invite`・`mw muse incarnate`

意味判断器、語りなどは後続 Phase の範囲で、ここにはありません。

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
packages/mcp/           @mw/mcp           Muse の入口（MCP）：登録とトークン、カーソル、レート制限、道具、gateway.db
apps/mw/                mw CLI と計測ハーネス（bench/soak.ts）、Muse の試行キット（bench/muse-trial.ts）
skills/                 参加用 Agent Skill（muse-world-participant）
tests/acceptance/       CLI を子プロセスとして動かす通し試験
```

依存は一方向です（`canon ← core ← {verify, decision, monitor} ← store-sqlite / engine ← mcp ← apps/mw`）。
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

## Phase 2：Muse の入口（MCP）

外部の Muse（LLM の主体）は、MCP の道具で自分の身体を観測し、命令し、不在中の経験を受け取ります。
世界を変える経路は従来の受理と管理操作だけで、入口は世界の規則を持ちません（`docs/design/phase2-gateway.md`）。

```bash
npm run --silent mw -- init --fixture G2 --dir tmp/demo/p2
npm run --silent mw -- muse invite --dir tmp/demo/p2 --label "my muse"      # 一度限りの登録コード（この出力でだけ表示）と Muse の番号
npm run --silent mw -- serve --dir tmp/demo/p2 --port 8787                   # 世界を実時間で動かしつつ http://127.0.0.1:8787/mcp で待ち受ける
npm run --silent mw -- muse incarnate --dir tmp/demo/p2 --muse muse-1 --settlement s/2   # 運営が受肉させる（動いている世界には要求口経由）
```

- `mw serve` は世界の writer を一つに保ちます。誰も世界を持っていなければ自分が writer になって `mw run` と同じく動かし（要求口も開く）、
  `mw run` など別のプロセスが動かしていれば、その要求口に接続して命令も読取も転送します（`--mode attach` は接続だけ）。
  `--host`（既定 127.0.0.1）、`--port`（既定 0＝空き番号）、`--interval-ms`、`--read-limit`／`--write-limit`（トークンあたり毎分。既定 120／30）。
- 通信は Streamable HTTP のセッションを持たない形です（MCP 2026-07-28、SDK `@modelcontextprotocol/server` 2.4.0。2025 年版の stateless 接続にも応答）。
  既定では loopback だけで待ち受け、loopback 以外の Host／Origin を拒否します。
- 道具：`register`（コード → Bearer トークン）、`get_self`、`observe`（身体の知覚＝NPC と同じ知覚ビューに、視界の中の他の身体 `bodies` を加えたもの。視界の地形 `cells` は地図と同じく行の文字列で返し、地図全体は `{"map": true}` のときだけ）、`act`（`command-v1`）、`cancel`（`cancel-v2`）、
  `poll`（経験を不透明なカーソルで欠けなく重複なく）、`get_experience`（seq の範囲）、`say`、`set_routine`、`set_attention`（`config-v1`）、`rules`（Parameters から書いた世界の法則。`overview` には、入口が自分で世界を動かしているときだけ 1 tick と 1 日の実時間を添えます）。
  `register` 以外は Bearer トークンから主体を決め、応答は主体向け（現在の tick、自分の身体、自分の公開 receipt だけ。Head・内部 ID・他者の情報なし）。
- 契約と委任の道具（Phase 3 M1、`docs/design/phase3-rules-m1.md`）：`offer_contract`（`contract-v1`。応答に契約の ID `contract`）、`accept_contract`、`fulfil`、`revoke_grant`、`withdraw_contract`（自分の身体の封筒を入口が正規形で組む）、
  `get_contract`（当事者の持ち主だけ。それ以外と存在しない契約は同じ `NOT_AVAILABLE`）、`list_contracts`。委任された身体は `act` の `actor` に書けば指揮でき、`observe {"actor": …}` で見られます。
  `rules` の話題 `contracts` は Parameters の上限から書きます。`set_attention` は 7 項目（`contract` を加えた）。
  自分の身体を `from` とする `grant` を含む申込・承諾は、`"allowGrant": true` がなければ入口が `INVALID_DECLARATION`（`reason:"HANDS_OVER_BODY"`、渡す相手・権限・期間つき）で拒否し、世界に何も送りません（入口だけの規則、`phase3-rules-m1b.md` §9）。
- 組織の道具（Phase 3 M2、`docs/design/phase3-rules-m2.md`）：`found_org`（応答に組織の ID `org`）、`propose`（応答に提案の ID `proposal`）、`vote`、`join_org`、`leave_org`、`decline_org`、
  `get_org`・`get_proposal`（構成員の持ち主だけ。それ以外と存在しない ID は同じ `NOT_AVAILABLE`）、`list_orgs`（自分の組織と、届いている招待）。`rules` の話題 `orgs` は規則束の定数と Parameters から書きます。
- 研究の道具（Phase 3 M3、`docs/design/phase3-rules-m3.md`）：`act` の op `ASSAY`（場所の質を測る）・`EXPERIMENT`（素材を消費して反応を調べる）・`APPLY`（知っている定義で品物を作る）、
  `invent`（`invent-v1`。名前は平文で渡す。応答に提案の ID `invention`）、`get_research`（自分の身体の発見・知っている定義と、審査中のすべてと決着した新しい 20 件の提案。古い提案は `before` でたどる）、`get_invention`（提案 1 件）、`get_definition`（知っている定義の中身。発明者の列は発明した身体の持ち主だけ）、`forget`（`forget-v1`）。
  `offer_contract` の条項に `teach`（知識を教える）。`rules` の話題 `research` は公開の素材・方法・場所と規則束の定数から書き、その世界の法則と場所の質は、どの道具の応答にも出しません。
  `set_attention` は 9 項目（`contract`・`org`・`research` を加えた）。
- `gateway.db`（世界のディレクトリ内、世界の履歴とは別）にトークンと登録コードのハッシュ、Muse と principal の対応、既読位置、レート制限の計数、カーソルの鍵を置きます。
  principal ID は入口が割り当てる無作為の ID で、Muse の名前とは無関係です。G2 の創世の身体（`pA` の `n/0/0` など）は `mw muse invite --principal pA` で結び付けられます。

### 参加者のための道具（M3a）

- **`mw muse call`**：MCP サーバーを実行時に追加できないエージェント向けの薄い MCP クライアント。
  `mw muse call --url URL (--token T | --token-file F) TOOL ['<json>' | --args-file F | --args-file -] [--cursor-file F]`。
  道具の応答（正規化 JSON）を 1 文書として出力し、終了値は 0（成功）・2（拒否）・3（後で再試行）。
  `register` はトークンなしで呼べ、`--save-token F` を付けるとトークンを画面に出さず新しいファイル F に保存します。
  `--args-file`・`--token-file`・`--save-token`・`--cursor-file` の相対パスは呼び出し元のディレクトリ（npm 経由なら `INIT_CWD`）から解決します。
  `poll --cursor-file F` は読む位置を F に保ちます。F があればそのカーソルを送り、OK の応答を出力した後で、その応答のカーソルで F を置き換えます
  （所有者だけが読める新しいファイルを書いてから rename）。失敗したときや出力の前に止まったときは F は元のままで、次の呼び出しは同じページをもう一度読みます。
- **参加用 Agent Skill**：[`skills/muse-world-participant/`](skills/muse-world-participant/SKILL.md)（接続、観測と行動の循環、命令の書き方、
  不在前の定型、世界用の記憶、作法、コード別の対処。数値は `rules` 道具が正とする）。
- **試行キット**：`apps/mw/bench/muse-trial.ts`。新しい G2 の世界を作り、`mw serve` を裏で起動し、N 人の Muse を招待・受肉させ、
  トークンをファイルに書き出します。

```bash
npx tsx apps/mw/bench/muse-trial.ts start  --dir tmp/trial --muses alice@s/0,bob@s/2 --interval-ms 1000 --port 8787
npx tsx apps/mw/bench/muse-trial.ts report --dir tmp/trial    # Muse ごとの経験の種類別件数、命令の結果、持ち物、契約と委任、世界の Verify
npx tsx apps/mw/bench/muse-trial.ts stop   --dir tmp/trial
```

- **1 年の通し試験（M3c）**：`apps/mw/bench/muse-year.ts`。台本どおりに動く Muse 1 体が、入口だけを通して世界の 1 年（G2 で 51,840 tick）を生きます。
  1 周は「戻って `poll --cursor-file` で全部読む → 観測 → 短い滞在（中心で売り買い、畑か森で少し働く）→ 定型（4 分の 1 日ごと、3 回続けて失敗で停止）→ 10〜30 日の不在」です。
  年の半ばに `mw serve` を止めて archive・restore し（`gateway.db` は世界の archive に含まれないので、復元先へ写します）、新しい URL で続けます。
  戻るたびの空腹、経験の欠けと重複、`get_experience` と `poll` の一致、最後の Verify を確かめ、経験の行数／日、DB の大きさ、`poll` 1 ページの時間、実時間を 1 つの JSON で出します。
  受け入れ試験 `tests/acceptance/phase2-year.test.ts` は既定では skip で、`MW_YEAR=1` のときだけ走ります（`MW_YEAR_TICKS` で短縮）。

```bash
npx tsx apps/mw/bench/muse-year.ts --dir tmp/year [--interval-ms 1] [--ticks 51840] [--seed 1] [--absent-days 10-30] [--no-restore]
```

## 参照

- [`docs/design/phase0-architecture.md`](docs/design/phase0-architecture.md) — 構成、採用判断、永続化、保存形式、CLI
- [`docs/design/phase0-profile-v2.md`](docs/design/phase0-profile-v2.md) — バイト列・ハッシュ・状態遷移の規範定義
- [`docs/design/phase1-design.md`](docs/design/phase1-design.md)、`phase1-rules-m1.md`〜`phase1-rules-m5.md` — Phase 1 の設計と g2 の規範、
  [`docs/design/phase1-observation.md`](docs/design/phase1-observation.md) — 加速実行と監視
- [`docs/design/phase2-design.md`](docs/design/phase2-design.md)、[`phase2-rules-m1.md`](docs/design/phase2-rules-m1.md) — Phase 2 の設計と受肉・経験・発話・定型の規範、
  [`docs/design/phase2-gateway.md`](docs/design/phase2-gateway.md) — Muse の入口（MCP）
- [`tools/refimpl/`](tools/refimpl/README.md) — プロファイルだけから書いた Python の独立参照実装。`fixtures/golden/` の期待値はこれが出力したもので、TypeScript 実装の出力では上書きしません
- 上位文書：`muse_world_design_checkpoint_v0.2.2.md`（概念設計）、`muse_world_implementation_spec_phase0_v0.1.1.md`（実装仕様）
