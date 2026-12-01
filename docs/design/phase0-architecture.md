---
artifact: phase0_architecture
status: 設計担当による実装方針（実装仕様 v0.1.1 の PROPOSED を具体化）
date: 2026-11-30
language: ja
---

# Phase 0 アーキテクチャと採用判断

正本：`muse_world_design_checkpoint_v0.2.2.md`（概念設計）／`muse_world_implementation_spec_phase0_v0.1.1.md`（実装仕様、以下「仕様」）。
バイト列・ハッシュ・状態遷移の規範は `docs/design/phase0-profile-v2.md`（以下「プロファイル」）。本書は構成・ポート・物理形式・作業分担を定める。

## 1. 採用判断（2026-11-30 の調査に基づく）

| 論点 | 決定 | 理由／選び直す条件 |
|---|---|---|
| Node | `engines: >=22.12`。配備目標は 24.x（24.15.0 以降）。開発機は現状 22.14.0 | 22.14 でも下記ドライバなら全要件を満たす。24.15+ では `node:sqlite` が RC、型ストリップが安定。Node 更新はユーザー判断 |
| SQLite ドライバ | **better-sqlite3 13.x を第一実装**、`SqlDriver` アダプター越しに使用。`node:sqlite` は同じアダプターの第二実装として後で比較（AC-17） | 開発機の Node 22.14 同梱 SQLite は 3.47.2 で WAL-reset 修正（3.51.3）前、かつ `backup()` がない。better-sqlite3 13.2.0 は SQLite 3.54.1 同梱・プリビルド同梱と報告。起動時に `sqlite_version() >= 3.51.3` を検査し、満たさなければ起動拒否 |
| 正規 JSON・厳格パーサ | 自作（`@mw/canon`）。`canonicalize` は開発時の差分オラクルに限る | 既存ライブラリは数値・`toJSON`・等値の重複キーを通す。領域を文字列／配列／オブジェクト／null／真偽に限定した自作が最も安全 |
| 乱数 | 仕様 R1（SHA-256 による局所 draw）。逐次 PRNG は置かない | 地域追加が既存 draw を変えない（AC-01） |
| パッケージ管理・実行 | npm workspaces、`tsx` で直接実行、各パッケージは `./src/index.ts` を export（ビルド工程なし） | 既存 MuseDungeon の慣行に合わせる。`erasableSyntaxOnly` を有効にし、将来 Node の型ストリップへ移行可能にする |
| 言語設定 | TypeScript 6.0.x、`strict`・`noUncheckedIndexedAccess`・`verbatimModuleSyntax`・`erasableSyntaxOnly` | typescript-eslint が TS 7 未対応との報告のため 6.0 系 |
| 試験 | vitest + fast-check（+ `@fast-check/vitest` は任意） | MuseDungeon と同じ。性質試験と最小反例の保存（AC-15） |
| 決定論の柵 | ESLint flat config で `@mw/canon`・`@mw/core`・`@mw/verify`・`@mw/decision` の `src` から `Date`・`Math.random`・`performance`・タイマー・`node:fs`／`node:net`／`node:http`／`node:child_process`・浮動小数演算関数・`parseFloat`・JSON 数値化を禁止 | MuseDungeon の `eslint.config.js` の方式を踏襲（MIT、同一所有者）。peer 依存が合わなければ ESLint 9 に固定してよい |
| 状態の持ち方 | 正本は「正規行ストア」（表・キー・行を C1 文字列で保存）。WDE は起動時に全行をメモリへ読み、純粋関数の遷移結果を 1 トランザクションで書く | ハッシュ対象と保存物を一致させ、Replay/Verify を単純にする。検索用の型付き表は将来の派生投影として追加（破棄・再構築可） |
| 既存資産 | コードの直接移植はしない。IronRogic 系の「スキーマ＝データ＋厳格検証」、MuseDungeon の「純粋 decide・wake 三段階・rev」、MuseScenarist の「list/ack＋呼出側カーソル」は Phase 1/2/5 の設計に再利用 | IronRogic・MuseScenarist はライセンス未設定。浮動小数物理と手番 feed は固定 tick と相容れない |

## 2. リポジトリ構成と依存方向

```
docs/design/            設計文書（本書・プロファイル）
fixtures/g1/            G1 の seed・params
fixtures/scenarios/     相互照合シナリオ入力
fixtures/golden/        独立参照実装が出力した期待値（実装の出力で上書きしない）
tools/refimpl/          Python の独立参照実装（golden の生成元。TS 実装を読まずに書く）
packages/canon/         @mw/canon     厳格パース、C1、H、整数文字列、R1
packages/core/          @mw/core      型、生成器 g1、規則 r1、ハッシュ木、純粋な状態遷移、記録
packages/verify/        @mw/verify    Replay と Verify（HistorySource 越し。SQLite を知らない）
packages/decision/      @mw/decision  DecisionRouter、ProviderDescriptor、試験用スタブ
packages/store-sqlite/  @mw/store-sqlite  SqlDriver アダプター、物理スキーマ、writer ロック、Snapshot/Archive 入出力
packages/engine/        @mw/engine    WDE サービス：受理・tick・時計・要求口・投影
apps/mw/                mw CLI
tests/acceptance/       AC-xx の通し試験（CLI 経由を含む）
```

依存は一方向：`canon ← core ← {verify, decision}`、`{core, verify} ← store-sqlite`、`{core, decision, store-sqlite} ← engine ← apps/mw`。
`store-sqlite` は `HistorySource` の実装（DB・アーカイブ）を提供するため `verify` に依存する。`canon`・`core`・`verify` は `decision` を import できない（lint で強制）。
`canon`・`core`・`verify`・`decision` は純粋（I/O・壁時計・SQLite・ネットワークを参照しない）。保存ポートは `core`/`engine` 側で定義し `store-sqlite` が実装する。

## 3. 核のインターフェース（`@mw/core`）

状態遷移はすべて純粋関数。入力の `WorldState` を破壊せず、次状態と commit を返す。

```ts
type Env = { seed: string; params: G1Params; registry: RuleRegistry };

genesis(env): { state: WorldState; commit: CommitBundle }
accept(state, env, principalId: string, rawBody: Uint8Array | string): AcceptResult
  // AcceptResult = { code: 'ACCEPTED'; state; commit; receipt }
  //              | { code: 'DUPLICATE'; receipt }
  //              | { code: 'INVALID_DECLARATION' | 'NOT_AVAILABLE' | 'KEY_REUSED' | 'BUSY'; ... }
tick(state, env): { state: WorldState; commit: CommitBundle }
switchRules(state, env, newRulesDigest): Result
adoptDecision(state, env, worldId, rawBody): Result   // 判定順と形はプロファイル §11

type CommitBundle = { record: CommitRecord; hash: string; prevHash: string;
                      deltas: DeltaRecord[]; stateChanges: RowChange[]; controlChanges: RowChange[] };
applyCommit(state, bundle): WorldState   // Replay 用：before を照合して after を適用。規則を評価しない
```

`WorldState` は表ごとの行集合と、ハッシュ木の増分更新に必要なバケットを保持する。行の取得・走査は `WorldState` のメソッド経由に限り、
将来「必要な行だけ読む StateView」に差し替えられる形にする。`RuleRegistry` は `rulesDigest → 規則実装` の対応で、未登録の digest は `UNSUPPORTED_VERSION`。

## 4. 永続化（`@mw/store-sqlite`）

### 4.1 物理スキーマ

```sql
meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)                       -- world manifest(JSON)、schema 版
head(id INTEGER PRIMARY KEY CHECK(id = 1), commit_no, tick, last_accept, last_delta, enqueue_seq,
     rules, state_root, control_root, log_head)                -- 世界につき 1 行
row(domain TEXT, tbl TEXT, k TEXT, v TEXT NOT NULL, PRIMARY KEY(domain, tbl, k)) WITHOUT ROWID
                                                               -- k = C1(key)、v = C1(row)
commit_log(commit_no INTEGER PRIMARY KEY, kind TEXT, tick_before, tick_after,
           hash TEXT NOT NULL UNIQUE, prev_hash TEXT NOT NULL, record TEXT NOT NULL)
delta(delta_seq INTEGER PRIMARY KEY, commit_no INTEGER NOT NULL REFERENCES commit_log(commit_no),
      tick, digest TEXT NOT NULL, record TEXT NOT NULL)
ops_tick(tick INTEGER PRIMARY KEY, wall_ms, duration_us, executed, deferred, queue_len)  -- 計測用。ハッシュ領域外
```

接続設定：`journal_mode=WAL`、`synchronous=FULL`（明示）、`foreign_keys=ON`、整数は BigInt で読む。
1 commit = 1 トランザクション（`BEGIN IMMEDIATE` → 行の upsert/delete → delta → commit_log → head → `COMMIT`）。
呼出元へ成功を返すのは `COMMIT` 成功後。失敗時はメモリ状態を差し替えない。
AC-09 用に、各段階の直後でプロセスを強制終了できる障害注入点（環境変数または注入コールバック）を用意する。

起動時：`sqlite_version()` 検査 → 全行を読み両 root を再計算 → head と不一致なら `CORRUPT_HISTORY` で停止（自動補正しない）。

### 4.2 writer の唯一性と要求口

- 書込プロセス（`run`、単発の `submit`/`step`/`init`）は、世界ディレクトリ内の副 DB `writer.lock` に `BEGIN EXCLUSIVE` を取りプロセス生存中保持する。
  OS のファイルロックなのでプロセス異常終了で自動解放され、残骸ロックが生じない。取得失敗は 2 台目として起動拒否。
- `run` はローカル要求口（Windows：名前付きパイプ、その他：世界ディレクトリ内の Unix ソケット。改行区切り JSON）を開く。
  `run` 稼働中の `submit` はロック取得失敗を検知して要求口へ転送する。`step` は `run` 稼働中は `UNAVAILABLE`（終了値 3）。
- 読取系（`observe`/`receipt`/`inspect`/`replay`/`verify`/`metrics`/`snapshot`/`archive`）は読取専用接続で 1 つの読取トランザクションから読む。
- 別ホストへの移管・旧 writer の隔離手順（仕様 §10、AC-12 の一部）は運用手順であり Phase 0 のコードでは扱わない。
- **要求口は開発用で認証を持たない。** パイプ／ソケットを開ける者が principal を選べる。Windows の名前付きパイプの ACL と遠隔クライアント拒否は未検証、Unix ソケット経路は未実行。
  複数利用者が触れる環境に置く前に、Phase 2 の認証付き MCP 入口へ置き換える（それまで `run` は単一利用者の開発機に限る）。
- writer ロックの SQLite ハンドルは、参照が切れると解放されてロックが黙って外れる。保持中のロックはモジュール内の登録簿で固定する（第 2 波で発見・対処済み）。
- 物理スキーマの追加（ハッシュ領域外）：`delta.commit_no` の外部キーは `DEFERRABLE INITIALLY DEFERRED`（Δ を commit_log より先に書くため）、`ops_tick.lag_ms`、索引 `delta_commit`。
- 確認できているのはプロセス強制終了に対する耐久性まで。電源断・OS クラッシュは未試験（`synchronous=FULL` の設定と読戻しのみ）。

### 4.3 World Manifest

`meta` とアーカイブに保存。ハッシュ領域外。

```json
{"schema":"world-manifest-v1","worldId":"<UUID>","lineageId":"<UUID>","generation":"1",
 "kind":"development","parent":null,
 "season":{"basis":"utc","startsAt":null,"endsAt":null},
 "seed":"…","params":{…},"gen":"<genDigest>","rules":"<rulesDigest>","canon":"c1","rng":"r1",
 "engineAbi":"1","archiveFormat":"arch-v1.1","genesisHash":"<commit 0 の hash>"}
```

エンジンの全 API は要求に `worldId` を伴い、不一致は `NOT_AVAILABLE`。CLI は `--dir` の manifest から補い、`--world` 指定時は照合する。
`season.endsAt` が設定され現在時刻がそれ以降なら、新規受理と tick を `WORLD_CLOSED` で拒否する（封印手続は後続 Phase）。壁時計だけが進んでも tick は増えない。

### 4.4 Snapshot と Archive（arch-v1.1、ディレクトリ形式）

```
<C>/manifest.json                 最後に公開（仮名で完成 → 検算 → rename）
<C>/rules/bundle.json             gen・rules・canon・rng の記述子と digest、エンジン版、package-lock のコピー
<C>/history/commits.jsonl         1 行 1 commit：{"hash","prevHash","record","deltas":[deltaRecord…]}（C1、LF 終端、欠番なし）
<C>/snapshots/<commitNo>.json     {"schema":"mw-snapshot-v1","worldId","lineageId","genesisHash","commitNo","head":{…},
                                   "state":{表:[[key,row]…]},"control":{表:[[key,row]…]}}
<C>/manifest.sha256               manifest.json の SHA-256（独立した照合値。別の場所にも控える）
```

**arch-v1.2（容量対策、2026-12-01）。** `history/commits.jsonl` と `snapshots/<commitNo>.json` を gzip で可逆圧縮し、`history/commits.jsonl.gz`・`snapshots/<commitNo>.json.gz` として置く。
manifest の各ファイル項目に、圧縮後のバイト長と SHA-256 に加えて、圧縮前のバイト長と SHA-256（`content`）を記録する。復元・検証は圧縮後の digest を確かめてから逐次展開し、展開した内容の digest も照合する。
アーカイブの同一性は圧縮前の内容で判断する（zlib の版が違えば圧縮後のバイト列は一致しなくてよい）。`rules/` と manifest 自体は圧縮しない。`arch-v1.1` の読取りは保つ。
gzip は圧縮前 1 MiB ごとのメンバーに分けた複数メンバー形式（deflate level 9、MTIME 0、OS 255、各メンバーの長さを FEXTRA の副フィールド "MW" に記録）。
標準の gzip ツールでそのまま展開でき、同期・一定メモリでの読み書きとブロック単位の随時参照ができる（一本の gzip -9 より約 1% 大きい）。
`bundle.json` に zlib の版を記録する。単体の `mw snapshot --out` の出力は非圧縮のまま。

Snapshot に world 帰属を持たせるのは、同じ入力から作った二つの世界は行・root・commit hash が完全に一致し、帰属情報なしでは他世界の Snapshot を拒否できないため。
`commits.jsonl` の各行は world を含まない（履歴が同一バイトの間は取り違えても検出不能かつ無害）。帰属は manifest と Snapshot で結ぶ。
`rules/package-lock.json` は別ファイルとして置き、`bundle.json` から長さと digest で参照する（JSON 数値を含むため C1 文書に入れられない）。
アーカイブ manifest は作成時刻を持たない（エンジン版以外は決定的）。RPO 計測に必要な時刻は運用メタデータとして別に記録する。

`manifest.json`：形式版、world manifest、Genesis hash、開始／終端 commitNo、tick、lastDelta、両 root、logHead、各ファイルのバイト長と SHA-256、規則依存リスト。
既存の完成物への上書きは拒否。`restore` は空ディレクトリにのみ行い、ファイル名・長さ・digest・commit 連続性・world 帰属を検査してから DB を構築する。
`snapshot` は単体の復元点ファイル、`archive` は Genesis からの全履歴＋末尾 Snapshot。可逆圧縮と増分世代は Phase 6。

## 5. Replay と Verify（`@mw/verify`）

`HistorySource`（manifest、commit 列、任意の Snapshot を返す読取インターフェース）を SQLite と Archive の双方が実装する。

| 操作 | 手順 | 規則評価 |
|---|---|---|
| Replay | Genesis を再生成、または検査済み Snapshot を読み、commit を順に `applyCommit`。before 照合・両 root・commit 鎖を確認 | しない |
| Verify | Genesis を manifest の seed/params/規則版から再生成し commit 0 と比較。以降、`accept` は記録された `input` から `core.accept` を再実行、`tick` は `core.tick` を再実行し、生成された commit の hash・Δ・control 差分を記録と比較 | する（独立再評価） |

Verify は「整合した偽の after と hash」を、再実行結果との不一致として検出する（AC-10②）。最初の不一致 commit と局所キー（表・キー）を報告する。
Replay・Verify とも DecisionProvider を呼ばない（採用値は `decision` commit から読む）。未登録の規則 digest は `UNSUPPORTED_VERSION` と対象版を返す。
`atTick(T)` は T を初めて確定した tick commit の末尾、`atCommit(k)` は厳密な地点。

## 6. Decision Router（`@mw/decision`）と採用記録

Phase 0 で固定するのは依存の向きと WDE の独立性。モデル SDK・HTTP は入れない。

- 型：`DecisionRequest`（schemaVersion、worldId、requestId、use、role、subject、observedTick、input、inputDigest、allowedResultType、deadlineTick）、
  `ProviderDescriptor`（providerId、version、digest、uses、languages、resultTypes、roles、available、priority）、
  `DecisionResult`（worldId、requestId、inputDigest、providerId、providerVersion、policyVersion、status、resultType、value、evidenceRefs）。
  `inputDigest = H("decision-input-v1", input)`。status は `resolved / abstained / needs_revision / unsupported / unavailable`。
- `route(request, registry, policy)`：use・role・結果型・稼働可否を満たす登録先を版付き優先順で**ただ一つ**選ぶ純粋関数。該当なしは `unsupported`（provider `sys/router`）。一斉送信はしない。
  policy は `policyVersion` と、use ごとの任意の許可順リストを持つ。リストがなければ `priority` 昇順、次に providerId 順。
  例外を投げた・契約を破った provider の結果は `unavailable` とし、別の provider へ自動で回さない。相関フィールドはルーターが付与する。
- スタブ 3 種：規則スタブ（決定表）、交換スタブ（別 providerId で同じ契約）、不通スタブ（常に `unavailable`）。
- 採用封筒 `decision-adoption-v1`：`{"schema","request","result"}`（厳密な形と判定順はプロファイル §11.2）。WDE の専用ポート `adoptDecision` だけが受け取る（Muse 向け `submit` からは到達不可）。
  採用前検査：world・requestId・inputDigest の相関、`inputDigest` の再計算、結果型、`status == "resolved"`、`tick + 1 ≤ deadlineTick`、同じ requestId の未採用。
  不合格（別世界・期限後・重複・型不一致）は記録せず拒否。合格なら `decision` 表（主キー requestId）に 1 行追加し `kind:"decision"` の commit を確定（行の形はプロファイル §11.2）。
- 採用は世界の作用を成立させない。作用は別途 `command-v1` として受理され、現状態で再検証される（「渡してよい」と判断されても残高不足なら拒否、Δ 0）。

## 7. CLI（`apps/mw`）

仕様 §7 の表のとおり。各コマンドは UTF-8 JSON を 1 件出力し、終了値は 0／2／3／4。失敗時も `code` と `retryable` を返す。
`init --fixture G1 --dir D [--world-id U --lineage-id L --params FILE --seed HEX]`、`step`、`submit`、`receipt`、`observe`、`inspect`（開発者専用）、
`snapshot`、`archive`、`restore`、`replay`、`verify`、`metrics`、`run`。引数解析は `node:util.parseArgs`。

`observe --as p`：自分が操作権限を持つ actor の位置・残高、自分の命令の receipt、現 tick だけを返す。権限外・対象不在は同形の `NOT_AVAILABLE`。
他者の残高・内部 ID・規則 digest・局所ハッシュ・件数差を返さない（AC-14）。

**公開 receipt の形。** プロファイル v2 §8.3 で規範化した（`principalSeq`・`deltaCount`・`targetKey` を持ち、`acceptSeq`・`orderId`・`deltaSeq` を持たない）。
取消は `cancel-v2 {key, targetKey}` で自分のキーを指す。`inspect` は開発者専用で全項目を返す。

**閉じた世界への再送（裁定）。** `season.endsAt` 以降でも、既に受理済みの `(principal, key)` を同じ本文で再送した場合は `DUPLICATE` と receipt を返す（仕様 §13.4）。新規入力と tick は `WORLD_CLOSED`。

**tick の冪等性。** `tick`／`step` には冪等キーがない。COMMIT 後に応答が失われた場合、呼出側は再試行せず head を読み直す。CLI の `step` は要求前後の tick を結果に含める。

## 8. 受入条件の割当と作業分担

| 波 | 担当 | 範囲 | 受入条件 |
|---|---|---|---|
| 1 | 実装 A | リポジトリ足場、`@mw/canon`、`@mw/core`、シナリオ実行器 | AC-01/02/04/06/07/11/13/15（純粋層）、§7 基準履歴 |
| 1 | 参照 B | `tools/refimpl`（Python、プロファイルのみから実装）、`fixtures/scenarios`、`fixtures/golden` | 仕様 §8 実装順 (1)「別実装でも照合」 |
| 2 | 実装 C | `@mw/store-sqlite`、`@mw/engine`（受理・tick・時計・ロック・要求口・障害注入） | AC-03/05/09、AC-04 の並行読者 |
| 2 | 実装 D | `@mw/verify`、`@mw/decision`、`core` の `switchRules`/`adoptDecision` | AC-10/11（規則版）/18/19 |
| 3 | 実装 E | `apps/mw`、Snapshot/Archive/Restore、投影、通し試験、計測スクリプト | AC-08/12/14/20/21、§7 を CLI で通す |
| 4 | 査読 F | 全試験の再実行、AC 対応表の照合、欠陥探索 | 全 AC の判定記録 |

**Phase 0 では実測しない／範囲外とするもの（判定は「未実施」と記録する）：**

- AC-16 の 24 時間稼働・AC-12 の別媒体／別ホスト演習・RPO/RTO：計測スクリプトと短時間試験までを用意する。
- AC-17 の ARM64 実機照合・`node:sqlite` との比較：アダプター境界までを用意する。
- AC-21 の旧 `arch-v1` 読取：v0.1.0 は未実装で旧形式の保存物が存在しないため、互換リーダーは作らない。world 差替え検出・同一世界の複数保存世代の再取込は実施する。
- AC-22〜28：該当 Phase で実施。

## 9. 後続 Phase への調査メモ

| Phase | 採用方針 | 根拠 |
|---|---|---|
| 1 | NPC の選択は自作の小さな Utility スコアラ。決定表は自作の版付き表から始め、ZEN Engine は ARM64 での再現性確認後に評価 | JS/TS に成熟した Utility AI ライブラリなし。zen は Rust ネイティブで `evaluate()` が非同期のため同期 tick と相性確認が必要 |
| 1〜2 | 空間は rot-js の FOV・A* のみ包んで使う（地形生成は使わない）。地形は simplex-noise に R1 由来の PRNG を注入 | rot-js の RNG はモジュール単一インスタンスで呼出毎の注入不可。FOV・A* は RNG 非依存 |
| 2 | MCP は SDK v2（`@modelcontextprotocol/server`、仕様 2026-07-28）。セッションレスで「サーバー発行ハンドルを通常の引数で渡す」方式＝主体別の不透明カーソル。認証は Bearer。人間が発行する登録コード＋接続別レート制限 | 2026-07 仕様でセッション・再開ストリームが廃止され、ポーリング＋カーソルが標準形。SpaceMolt の登録コード方式が安価な多重登録対策 |
| 2 | 参加 Muse 向け Agent Skill `muse-world-participant`（`SKILL.md`＋`references/orders.md`＋世界用記憶テンプレート）を配布物に含める | SpaceMolt の skill.md 構成を参考に、仕様準拠の frontmatter で作る。世界用 Memory.md の分離・啓示の扱いを手順として渡せる |
| 2 | orders スキーマは「データとしてのスキーマ＋厳格検証＋LLM 向け schema_view」。wake は notify / wake / escalate の三段階と重複抑止キー | IronRogic の orders.py、MuseDungeon の pilot の設計再利用 |
| 3 | 意味判断器（ja-nli-v1、Laya 系、jev）はすべて ML 推論。エンジンの確定経路に入れず、§6 のポート越しの任意候補として MWDB で評価 | いずれも公開を確認。Gemini Decisions API は有償ホストのため初期無効のまま |
| 5 | 語り側は MuseScenarist の `list_events`/`ack_events`（呼出側がカーソル保持）を読取アダプターの型として再利用 | 固定 tick 世界で語り手が非同期に追随する形に合う |

## 10. 第 3 波の計測で判明した設計課題（OPEN）

短時間のハーネス実行（Windows 11 x64、i5-12400F、Node 22.14.0、200 ms 周期・30 秒・読取 5 並行。AC-16 の判定には使わない）から。

| 観測 | 意味 | 扱い |
|---|---|---|
| 約 10 Δ/tick で Δ 本体は平均約 620 byte（仕様の仮定 500 byte に近い）。一方 commit 記録は約 25.5 KB/tick、control 行は約 7 KB/tick、DB ファイルは約 48 KB/tick 増える | 仕様 §10 の容量試算は Δ 本体だけを数えており、プロファイル v1 の記録形式では**約 10 倍**になる（1 tick/秒で約 4 GB/日）。主因は commit 記録が control 差分の before・after 全行と受理本文を重複して持つこと | 容量計画はこの実測値で引き直す。記録形式の軽量化（before の省略、本文の重複排除、再計算可能な control 差分の圧縮）はプロファイル v2 の課題。Replay が規則評価なしで動く性質との兼ね合いで決める |
| 全行読取が 3 ms → 約 73 ms（p50）へ増加 | 終端した inbox／order／job 行を刈り込まず、読取側が全状態をメモリへ読むため | Phase 0 の規模では許容。必要な行だけ読む StateView と終端行の Warm/Cold 移送を後続で設計 |
| 稼働プロセス内でアーカイブを取ると tick ループを約 0.8 秒塞いだ（1 回の超過、3 パルス欠落。ランナーは 1 tick だけ実行して再設定） | 仕様どおりの挙動だが、アーカイブは別プロセス（`mw archive`）で取るべき | 運用手順に明記 |
| `BUSY` は世界全体の入場数に依存する | 他者の負荷を推測できる | プロファイル v2 で主体別の上限だけにして解消（§12） |

## 11. 査読（第 4 波）を受けた設計変更

受入監査（`docs/phase0-acceptance-record.md`）と欠陥探索の再現結果による。

| 指摘（再現済み） | 決定 |
|---|---|
| `restore` が Verify を行わず、整合するよう作り込んだ規則違反のアーカイブから書込可能な世界を作れた | `restoreArchive` は公開（rename）前に Genesis 起点の Verify を必ず通す。不合格は `CORRUPT_HISTORY`（終了値 4）で世界を残さない（仕様 §10 復旧手順 3、AC-12「不正世代は公開不可」） |
| Replay／Verify が、土台の commit と矛盾する自己整合 Snapshot を受け入れた | 履歴がその commit を持つ場合、Snapshot の両 root・tick・rules・logHead が commit 記録と一致することを要求する |
| `archive`／`restore` が履歴全体をメモリに載せ、約 600 MB の履歴でヒープ枯渇 | `commits.jsonl` は逐次書込・逐次読取（増分 SHA-256、行単位）。Replay・Verify・復元は commit を 1 件ずつ流して処理する |
| 中断した復元の作業ディレクトリが、同じ worldId の開ける世界として残った | 作業中の DB は世界として開けない名前で作り、最後に `world.db` へ改名。残骸の作業ディレクトリは次回に掃除する |
| 稼働中の受付キューが無制限で、1 接続が他者の受付を 10 秒以上飢餓させた | 受付キューに上限（既定 64 件）。超過は `BUSY`。1 接続につき処理中の要求は 1 件（応答するまで次の行を読まない）。仕様 §5.6「受付は有界」 |
| `step` が、確定したが確認できなかった tick を数え落とした | `TICKED` 以外の結果では head を読み直してから `ticks`／`tickAfter` を計算する |
| 稼働中の世界へ上限超過の本文を送ると `UNAVAILABLE` になった | 送信前に `maxCommandBytes` を検査し `INVALID_DECLARATION` を返す |
| `world.db` だけ消えたディレクトリへの `init` が古い WAL を取り込み壊れた世界を作った | `world.db` がなく `-wal`／`-shm`／`-journal` だけ残る場合、`init` は拒否する |
| writer ロック競合が `UNAVAILABLE` | 仕様 §10 に合わせ `BUSY`（再試行可） |
| アーカイブの `rules/` が記述子と lockfile だけで、解釈器を再構成できない | `rules/interpreter/` に `@mw/canon`・`@mw/core`・`@mw/verify` のソース一式を収め、各ファイルの長さと SHA-256、取得できれば git commit id を `bundle.json` に記録する |
| tick・受理の計算量が、これまでに受理した全単位数に比例（終端 40 万件で空 tick 449 ms） | `WorldState` に派生索引（pending job の順序集合、live order 数、tick ごとの入場数）を持たせ、tick・受理を全走査しない形にする。索引はハッシュ領域外で、意味は変えない |
| 判断採用の入力経由で、Unicode 版依存の文字列が確定史に入り得た | プロファイル §11.2：採用封筒の文字列を ASCII に限る |

**仕様判断として残すもの（コードは変えない）**

| 論点 | 現状 | 判断材料 |
|---|---|---|
| 入場上限の公平性 | 仕様 §4 の「1 周期の入場 16 件」は世界共通。取消は live 上限の対象外なので、1 主体が毎 tick 16 件の取消で他者を締め出せる（再現済み） | 主体別の入場枠を足すには Parameters の形が変わり、G1 の全ダイジェストが変わる。プロファイル v2 で扱う |
| 公開 receipt の `acceptSeq`・`orderId` | 他者の受理が先にあると値が変わる（再現済み）。仕様 §7 は seq を返すと定め、AC-14 は他者の秘密で観測が変わらないことを求める | 世界共通の連番を公開する限り両立しない。取消の指定を「自分のキー」に変え、seq を返さない形にするのが解。プロファイル v2／Phase 2 の入口設計で決める |
| world の付け替え | manifest と Snapshot の worldId を一貫して書き換えたアーカイブは別世界として復元できる | world 識別はハッシュ領域外（仕様どおり）。manifest の digest を独立に控える運用で検出する |
| 終端行の刈り込み | inbox／order／job の終端行は残り続け、メモリと DB が単調に増える | 索引化で計算量は抑えるが、保存量は Warm/Cold 移送（Phase 6）まで増える |

### 11.1 修正結果（2026-12-01）

上表の「決定」はすべて実装済み。各修正は、修正前のコードで落ちる試験を先に書いてから行った。設計担当が現行コードで査読担当の再現スクリプトを再実行し、次を確認した。

| 再現 | 修正前 | 修正後 |
|---|---|---|
| 規則違反を整合的に作り込んだアーカイブの `restore` | 終了値 0、書込可能な世界ができる | 終了値 4（`CORRUPT_HISTORY`、commit 5、`balance` `["A","grain"]`）、何も残らない |
| 土台の commit と矛盾する自己整合 Snapshot | `replay` 成功、`verify --from-snapshot` が `VERIFIED` | 両方とも終了値 4。本物の Snapshot からの replay は成功 |
| 確定したが確認できなかった tick を含む `step` | DB は tick 2、`step`・`status` は tick 1 | 一致（tick 2） |
| 1 接続から 40 万件の送信 | 他接続の `submit` が 10 秒待って失敗、581 MB | 1 ms で応答、65 MB、tick 遅延最大 14 ms（担当者の計測） |
| 終端 40 万件での空 tick／受理 | 475 ms／557 ms | 0.17 ms／2.1 ms（担当者の計測） |
| 15 万 tick・94.5 MB の履歴の `archive` | 1191 MB | 193 MB（担当者の計測。履歴長に対してほぼ一定） |

**残る課題（OPEN）**

- 受理 1 件あたり約 1.7 ms は、256 バケット固定のハッシュ木で 1 バケットの行数が増えることによる（40 万件で約 1,560 行／バケット）。プロファイル §5 のバケット数に起因し、プロファイル v2 で可変深さの木を検討する。
- 世界を開く時間は全行数に比例する（`fromRows`、終端 40 万件で約 13 秒）。終端行の刈り込み（Phase 6）まで残る。
- writer の起動時検査は最後の commit だけを head と照合する。全史の照合は `mw verify --dir` で行う。
- `mw metrics` は pending job の数を job 表の全走査で得ている。保存層に pending job の絞り込み照会を足せば解消する。
- アーカイブの `gitCommit` は HEAD を指すだけで、作業ツリーが未コミットでも記録される（収録ソース自体は実バイト）。

## 12. プロファイル v2（2026-12-01）

§11 で仕様判断として残した 4 件のうち、ユーザーの判断で次の 3 件をプロファイル v2 で扱う。規範はプロファイル v2 §13。

| 論点 | v2 の決定 |
|---|---|
| 入場上限の公平性 | 世界共通の上限を廃止し、主体ごとの「非終端 order 数」と「tick あたり入場（取消を含む）」の上限だけにする。取消は進行中で取消が出ていない自分の order にだけ受理し、同時進行の上限には数えない（上限に達しても取消で枠を空けられる） |
| 公開 receipt の世界共通連番 | 公開 receipt から `acceptSeq`・`orderId`・`deltaSeq` を除き、主体ごとの `principalSeq` を返す。取消は自分のキーで対象を指す（`cancel-v2`） |
| 容量 | 変更項目の変更前の行を `beforeHash` に置き換え、受理本文の二重記録をやめる。効果は実測で確かめ、Cold 層の可逆圧縮率も併せて測る |

world の付け替え（§11）と終端行の刈り込みは v2 の対象外のまま残す。v1 の規則束を実装するコードは保持しない（プロファイル v2 §13.3）。

### 12.1 v2 の実測結果（2026-12-01）

**公平性と漏えい（達成）。** 両独立実装が 14 シナリオで一致。AC-14 の再試験では、他の主体が先に受理されても、上限まで送り続けても、pA への応答 39 件がバイト単位で同一。
設計担当も実 CLI で再確認した（pB が先に受理された世界と、そうでない世界で、pA への `submit`・`observe`・`receipt` の出力が同一。内部連番・Head を含まない）。
主体向けの応答に残る世界共通の信号は、延期（混雑）、要求口の `QUEUE_FULL`・`TOO_MANY_CONNECTIONS`、要求口の `status`（認証なしで Head を返す）。
最後の二つは開発用要求口の性質であり、Phase 2 の認証付き入口では主体に出さない。

**容量（未達）。** 同じ負荷（Windows 11、i5-12400F、200 ms 周期・30 秒、約 9.8 Δ/tick、各 2 回）で v1 と v2 を比べた。

| 1 tick あたり | v1 | v2 | 差 |
|---|---:|---:|---:|
| commit_log | 25,516 B | 約 24,550 B | −3.8% |
| DB ファイルの増分 | 約 48,130 B | 約 46,960 B | −2.4% |
| 履歴（commits.jsonl） | 33,515 B | 約 32,840 B | −2.0% |
| 履歴の gzip -9 | 2,985 B | 約 4,505 B | **+50.9%** |

原因：v1 の変更前の行は直前の変更後の行の繰り返しなので圧縮がよく効くが、v2 の `beforeHash`（64 hex）は圧縮できない。受理本文の重複除去は約 150 B の本文を 64 hex の digest に替えるだけで 84 B しか減らず、
`principal` 行の変更項目（153 B）がそれを上回る。tick commit は −20% だが受理 commit が +6%。
1 tick/秒での外挿（この負荷が続く場合。外挿値）：DB は v1・v2 とも約 4 GB/日（Hot 層に全履歴を残すため）、gzip 圧縮後の履歴は v1 0.258 GB/日（90 日 23.2 GB）、v2 0.389 GB/日（90 日 35.0 GB）。
仕様の Δ のみの試算は 0.432 GB/日、90 日 38.88 GB。

**判断（設計担当）。**
1. `beforeHash` はやめ、変更項目を変更前の行全体に戻す。長期に残るのは Cold 層の圧縮済み履歴であり、そこでは変更前の行のほうが小さい。変更前の行は Replay なしで履歴を読める利点もある。
2. 受理本文の重複除去（受理 commit の `input` は digest だけ）は残す。小さな本文では効果が小さいが、大きな本文では履歴がほぼ半分になる。
3. 容量対策の本命は Cold 層の可逆圧縮（v1 形式で約 1/11）と、Hot 層から古い履歴を外すこと（現状は DB が全履歴を持ち続ける）。前者はアーカイブ形式に入れる。後者は Hot/Warm/Cold の移送設計であり、Phase 6 の範囲だが、正式世界を長く動かす前に必要になる。

### 12.2 容量対策の結果（2026-12-01）

§12.1 の判断どおり、変更項目を変更前の行全体に戻し、アーカイブを `arch-v1.2`（gzip）にした。同じ負荷・同じ機械で再計測した（各 2 回）。

| 1 tick あたり | v1 | v2（beforeHash 案） | v2 確定 |
|---|---:|---:|---:|
| DB ファイルの増分（Hot） | 48,128 B | 46,956 B | 48,553 B |
| 履歴（展開後） | 33,515 B | 32,844 B | 34,143 B |
| 圧縮後の履歴（Cold） | 2,985 B | 4,505 B | 3,129 B |

1 tick/秒での外挿（この負荷が続く場合）：**Cold 層の圧縮済み履歴は 0.270 GB/日、90 日 24.3 GB**。仕様の Δ のみの試算（0.432 GB/日、38.88 GB）の約 0.63 倍で、Replay と Verify に必要な情報をすべて保持したまま下回る。
大規模履歴（15 万 tick）でもアーカイブ・検証・復元の最大 RSS は約 180 MB で一定（展開後 94.5 MB の履歴が 14.0 MB）。

**残る課題（OPEN）**
- Hot 層（DB）は全履歴を持ち続けるため約 4.2 GB/日（仕様の試算の約 9.7 倍）。DB から古い履歴を外し、アーカイブ（Cold）から検証・復元する移送設計が要る。仕様上は Phase 6 だが、正式世界を長く動かす前に必要。
- 終端した inbox・order・job 行も刈り込まれず、control 行は約 0.63 GB/日（展開後）で増える。
- 計測は同じ形の命令を繰り返す負荷で、圧縮がよく効く。合成した大規模履歴の圧縮率は 0.148（この負荷では 0.092）。
- Δ 1 件は約 620 B（仕様の仮定は 500 B）。受理 1 件の記録は v1 より約 3% 大きい（`principal` 行の変更項目のため）。

