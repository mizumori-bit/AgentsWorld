---
artifact: phase0_acceptance_record
kind: 独立監査による受入記録（実装担当とは別の査読者が作成）
spec: muse_world_implementation_spec_phase0_v0.1.1.md（§8 AC-01〜AC-28）
commit_under_test: d0710c88d48dbce1dddfb4f023586ca91771c084
recorded_on: 2026-12-01
language: ja
---

# Muse World Phase 0 受入記録

本書は、下記の 1 台の機械で、下記の commit に対して観測した事実だけを記す。
ここに書かれていない環境・commit・負荷での挙動については何も主張しない。
判定は仕様 §8 の「手順」と「合格条件」に照らして行い、試験が存在して通ることだけでは根拠にしていない
（試験本文を読み、条件が破れたときに落ちるかを、可能な範囲で変異試験と CLI の実操作で確かめた）。

判定語の意味：

| 判定 | 意味 |
|---|---|
| 合格 | 合格条件の各部分が、この環境で実際に示された |
| 部分合格 | 示された部分と示されていない（または成立しなかった）部分がある。内訳を §4 に書く |
| 未実施 | 手順が実行されていない |
| 不合格 | 合格条件に反する挙動を再現した |
| 対象外（後続Phase） | 仕様が後続 Phase に割り当てている |

## 1　試験環境と対象

| 項目 | 値 |
|---|---|
| 対象 commit | `d0710c88d48dbce1dddfb4f023586ca91771c084`（branch `main`、「Phase 0 wave 3」）。検査の前後とも `git status --porcelain` は空 |
| OS | Windows 11 Home 10.0.26300、x64 |
| CPU / メモリ | 12th Gen Intel Core i5-12400F（論理 12）、約 34.2 GB |
| Node.js / npm | v22.14.0（V8 12.4.254.21、Unicode 16.0、ABI 127）／ npm 10.9.2 |
| TypeScript / 実行 | typescript 6.0.3、tsx 4.23.15（ビルド工程なし） |
| 試験器 | vitest 5.1.2、fast-check 4.11.0、eslint 10.16.0、typescript-eslint 8.74.0 |
| SQLite ドライバ | better-sqlite3 13.2.0。ロードされた拡張は `node_modules/better-sqlite3/prebuilds/win32-x64.node`（SHA-256 `2442992c114c9dcaa299c2495370f09a890e02706e96c642f9f8d61ce2998848`） |
| SQLite 実版 | `sqlite_version()` = 3.54.1（接続を開いて照会） |
| Python（参照実装用） | 3.11.0（`C:\Users\jack_\AppData\Local\Programs\Python\Python311\python.exe`）。既定の `python` は 3.10.0 |
| 生成器 / 規則 / canon / rng | g1 version 1（genDigest `cbb0176cdb08b5f4eef555b22fcee1b3712245a735ff2f543d57b0a3e5453e0b`）／ r1 version 1（rulesDigest `c51d02a0c207d71ac35b5db71e87531d0107b845b45f41dba30c517402e1ce64`）／ c1 ／ r1 |
| 入力 fixture | `fixtures/g1/seed.txt` = `0`×64、`fixtures/g1/params.json`（SHA-256 `74cf64164ffb0a34af65973ee9845a50eb960b0f76d8cc6e39b7f5fda8712c71`、paramsDigest `a57c106c2941534296e171bbb15bfcf51a56750774bb91553bcb91bed1661331`）、`fixtures/scenarios/*.json` 11 件、`fixtures/golden/*.json` 11 件 |
| 文書の SHA-256 | 仕様 `6fcb4360df89616b63b918ddea5d4966d57a5658f825773a4c0b33bbdbb2e084`／正本 `3d751fc269e19b27fc8bd9bc37ccee913b8967ff12cb5d3df823f9a4263e2e69`（仕様 front matter の `source_sha256` と一致）／プロファイル `c0030cc19365b834ab8de51b41b317580b868e815cdc71e2508109fd20be17df`／アーキテクチャ `46e3d2aecc59dc657f58a37c4856ee920bbf87ae937c109baf539bdbdd808355`／`package-lock.json` `6a37f44646eff31a7b0c31d187d55a042fb58c3f8ef0a98fac16c8ae1f67e798` |

確認していない環境：ARM64、Linux/macOS、Node.js 24 系、`node:sqlite`、別媒体・別ホスト、電源断・OS クラッシュ。

## 2　実行した検査と結果（生値）

### 2.1　リポジトリの検査

| 検査 | 結果 |
|---|---|
| `npm run typecheck` | 終了値 0（約 3.0 秒） |
| `npm run lint` | 終了値 0、指摘 0（約 8.5 秒） |
| `npm test`（`vitest run --reporter=verbose` で実行） | 39 ファイル・660 件すべて成功、失敗 0・skip 0。vitest 表示の所要 45.50 秒（開始 00:20:49） |
| `python tools/refimpl/selfcheck.py`（3.11.0） | `selfcheck: all 2943 checks passed`、終了値 0（約 30.8 秒） |
| `python tools/refimpl/make_golden.py --check`（3.11.0） | 11 ファイルすべて `ok`、終了値 0（約 10.6 秒） |

基準値の照合（自分で CLI を操作して得た値と、参照実装が出力した `fixtures/golden` の値）：

| 対象 | 値 | 一致 |
|---|---|---|
| G1 Genesis の stateRoot / controlRoot / logHead | `3e7dc0bb…f9c09` / `be9a3578…febcb` / `84123b00…f4283` | `mw init --fixture G1` を空ディレクトリ 2 つで実行した値と `golden/s1-genesis.json` が一致 |
| k1 の payloadDigest | `5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9` | 仕様 §7 の値と `mw submit` の receipt が一致 |
| §7 基準履歴 tick 6（commit 8）の stateRoot / controlRoot / logHead | `4dca8f57…26023` / `0532867a…14662` / `ab039424…252ad` | 元世界・隔離復元先・`golden/s2-baseline.json` の 3 者が一致。残高 A/B/G = 5/3/2 |

### 2.2　性質試験の seed

`packages/core/test/ledger.property.test.ts` と `packages/verify/test/property.test.ts` は、環境変数 `MW_FC_SEED` を与えない限り実行ごとに無作為の seed を使い、成功時には seed を出力しない。
そのため §2.1 の `npm test` で使われた seed はこの記録に残せない。seed を固定した追加実行の結果は次のとおり。

| 実行 | 結果 |
|---|---|
| `MW_FC_SEED=20261201`、既定の回数（150／50／400 ほか） | 2 ファイル・9 件成功（15.58 秒） |
| `MW_FC_SEED=20261201 MW_FC_RUNS=2000`、既定の `testTimeout`（60 秒） | **2 件失敗・7 件成功（250.98 秒）**。原因の切り分けは §2.3 |

### 2.3　失敗履歴（再実行で通っても残す）

この監査の全実行を通じて、リポジトリの試験が失敗したのは次の 1 回（同条件の再実行を含めて 2 回）だけである。

| 項目 | 内容 |
|---|---|
| 実行 | `MW_FC_SEED=20261201 MW_FC_RUNS=2000 npx vitest run packages/core/test/ledger.property.test.ts packages/verify/test/property.test.ts`（回数を既定の 150／50 から 2000 に増やしたのは監査者の判断） |
| 失敗した試験 | `AC-15 … > property: random commands, cancels, duplicates and ticks`（164,592 ms）と `property: verify and replay agree with the live world > verify(ok) over the whole history; replay roots equal live roots at every commit`（175,089 ms） |
| エラー | どちらも `TestTimeoutError: Test timed out in 60000ms.`。反例（counterexample）の出力はない |
| 同条件の再実行 | 同じ 2 件が同じエラーで失敗（227.44 秒） |
| 切り分け | 同じ seed・同じ回数で `--testTimeout=1800000` を付けて実行 → 2 ファイル・9 件成功（226.85 秒）。失敗は `vitest.config.ts` の `testTimeout: 60_000` を、回数を 2000 に増やした試験が超えたことによる。性質の反例は見つかっていない |
| 最小例の保存先 | 反例がないため該当なし。ログは一時ディレクトリの `prop2000-default-timeout.log`・`prop2000-long-timeout.log`（恒久保存ではない） |

変異試験（§2.4 (b)）で意図的に起こした失敗と、監査者の操作ミス（E7 の途中で取消対象の `orderId` を取り違え `NOT_AVAILABLE` になった。E8 でやり直した）は、ここには数えていない。

### 2.4　監査で追加した確認（リポジトリの外で実施）

作業場所は一時ディレクトリ `C:\Users\jack_\AppData\Local\Temp\claude\8d4643e33cfa793b\2c21f255-315f-4505-beae-1a614817d2db\scratchpad\audit\`（再起動等で消える。恒久的な保存先ではないので、再現に必要な手順は本書に書く）。
リポジトリ内のファイルは本書以外変更していない。

**(a) 実 CLI の操作（`node apps/mw/bin/mw.mjs`）**

| ID | 内容 | 観測 |
|---|---|---|
| E1 | `tickBudget:"12"`、A・B 各 10 の世界で pA・pB が各 2 stage 命令を提出 → 1 tick → `archive` → `restore` → 元と復元先を進める | tick 1 は `j/1/0` のみ実行、pB の receipt は `deferred`・pc 0・deltaCount 0。復元後の tick 2 は元・復元先とも `j/2/0`（due 1, seq 2）→ `j/1/1`（due 2, seq 3）の順。tick 4 の head（logHead `30754e87…`）と job 行が両者で一致。`verify` は VERIFIED。3 stage×2 op の命令は `INVALID_DECLARATION`（first stage cost exceeds tickBudget） |
| E2 | 停止中の世界へ同じ k1 を 8 プロセスから同時に `submit`、続けて `step` を 4 プロセス同時 | submit：ACCEPTED 1、DUPLICATE 1、UNAVAILABLE（終了値 3）6。inbox 1 行・order 1 行・lastAccept 1。step：TICKED 1、UNAVAILABLE 3、tick は 1 だけ進んだ。`verify` は VERIFIED |
| E3 | G1 世界を 2 つ作り、片方だけ pB が先に MOVE 命令を提出。両方で pA が k1 を提出し 6 tick。`observe --as pA` を比較 | **出力が異なる**：`acceptSeq` が `"1"` と `"2"`、`orderId` が `"o/1"` と `"o/2"`。他の項目は同一。また `maxLiveOrdersWorld:"1"` の世界では、pB の生存命令があるときだけ pA の提出が `BUSY` になった |
| E4 | アーカイブの `manifest.json` の `world.worldId` と末尾 Snapshot の `worldId` を両方書き換え、ファイル digest と `manifest.sha256` を再計算 | `restore` は終了値 0 で `worldId:"w-forged"` の世界を作り、`verify` も VERIFIED。`--world <元のID>` を付けた `restore` は `NOT_AVAILABLE`（終了値 2）。`restore --at-tick` / `--at-commit` は未定義オプションとして `INVALID_DECLARATION` |
| E5 | 規則が拒否する作用（pB が actor A に命令して 5 grain を移す）を、Δ・制御差分・両 root・commit 鎖・Snapshot・manifest まで整合させたアーカイブにした（`@mw/core` を使って権限行を偽った状態から生成） | `restore` は**終了値 0 で成功**し、復元先で `observe --as pB` は残高 5、`step` も成功して tick が進んだ。`verify --dir`・`verify --archive` はともに終了値 4（`CORRUPT_HISTORY`、commit 1、`inbox` `["pB","steal"]`、「the rules answer NOT_AVAILABLE to the recorded input」）。`replay --archive` は終了値 0 |
| E7 | 空ディレクトリ 2 つに G1、別 seed（末尾 1）で 1 つ。続けて MOVE・TRANSFER の正常系と異常系を CLI で投入 | 同一入力は両 root・logHead・セル行が一致。別 seed は stateRoot・logHead・genesisHash が異なり controlRoot は同じ、下段 3 セルが通行不可。隣接移動は成立、(−1,0) と 2 マスは `failed/NOT_AVAILABLE`、`EXTEND_LIFE`・qty `9223372036854775808`・qty `-1` は `INVALID_DECLARATION`、同一 stage 6+6 と 2 stage 6+6 は `failed/INSUFFICIENT` で残高不変 |
| E8 | k1 の初回成立後に取消、取消の再送、他 principal からの取消、完了後の取消 | `cancelled`（k1 は pc 1・deltaCount 1 のまま）、再送は DUPLICATE、pB の取消は `NOT_AVAILABLE`、2 度目は `already_terminal`。残高 7/3/0、`j/1/1` は `cancelled` |
| E9 | 仕様 §7 の表を上から順に CLI で実行 | 表の期待値どおり（10/0/0 → 7/3/0 → tick 4 で archive → 復元先で再送 DUPLICATE・別本文 KEY_REUSED → tick 5 で 5/3/2 → tick 6 変化なし → Genesis 起点と Snapshot 起点の Replay が一致、Verify 9 commit） |
| E10 | k1・k2 を受理した G1 世界で、環境変数 `MW_FAULT=<障害点>@3` を付けて `mw step` を実行（tick 1 の commit の途中でプロセスを強制終了）。6 障害点それぞれについて新しい世界で実施 | 強制終了した `step` は標準出力 0 バイト・終了値 1。`after-rows`／`after-deltas`／`after-commit-log`／`after-head`／`before-commit` の後は commit 2・tick 0・残高 10/0/0・lastDelta 0 のまま、`after-commit` の後は commit 3・tick 1・残高 7/3/0・lastDelta 1。どの場合も `verify` は VERIFIED（storedState matches）、次の `step` は 1 tick だけ進み lastDelta は 1、k1 の再送は DUPLICATE（deltaCount 1） |

**(b) 変異試験**（リポジトリの `packages`・`apps`・`tests`・`fixtures`・`tools` を一時ディレクトリへ複製し、複製側だけを 1 か所ずつ書き換えて該当試験を実行。複製の無変異状態では 39 ファイル・660 件成功）

26 件中 25 件で試験が失敗し（＝違反を検出）、1 件は検出されなかった。

| 変異（複製側のみ） | 対応 AC | 結果 | 失敗した試験の例 |
|---|---|---|---|
| 地形 draw の index を x に依存させる | 01 | 検出（2 件） | 別 seed の Genesis、golden `s7-move` |
| MOVE で距離 2 を許す | 02 | 検出（5 件） | `rules.test` AC-02、golden `s7-move`、台帳性質試験 |
| 寿命終端を包含的にする（`T <= end`） | 02 | 検出（3 件） | `rules.test` AC-02、golden `s7-move` |
| 残高不足でも受取側に加算する | 04/06/15 | 検出（27 件） | 台帳性質試験、`baseline.test` AC-04、golden |
| 異なる本文の同一キーを DUPLICATE 扱いにする | 05 | 検出（8 件） | `accept.test`、`engine.test` AC-05、CLI 基準履歴、golden `s8` |
| 先頭 stage の全体仮実行を省く | 06 | 検出（4 件） | `rules.test` AC-06、golden `s4-overdraw` |
| 延期時に後続の安い job を先に走らせる | 07 | 検出（2 件） | `rules.test` AC-07、golden `s5-budget` |
| 期限を包含的にする（`T > expiresTick`） | 13 | 検出（3 件） | `rules.test` AC-13、golden `s5-budget` |
| `atTick(T)` が T 後の受理 commit まで含む | 08 | 検出（3 件） | `ac08-restore-points`、`replay.test` |
| 受理時の命令権限検査を外す | 10②/14 | 検出（6 件） | `verify.test` AC-10(2)、`ac14-visibility`、`accept.test` |
| Verify が Δ の再評価比較をしない | 10 | 検出（6 件） | `verify.test` AC-10(1)(2)、`cli-contract` |
| 重複キーを受け入れる／非 NFC を受け入れる | 11 | 検出（9 件／2 件） | `parse.test`、golden `s8`、`cli-contract` |
| アーカイブのファイル digest を照合しない | 12 | 検出（11 件） | `ac12-archive-restore`、`archive.test` |
| アーカイブの `prevHash` 連結の検査だけを外す | 12 | **未検出（0/57）** | 直後の「commit hash が record と一致するか」の検査が同じ `chain` 名で先に失敗するため。prevHash 連結の検査だけを分離して確かめる試験はない |
| 公開 receipt に Δ 連番を残す | 14 | 検出（1 件） | `ac14-visibility` のバイト比較 |
| 残高 100 超の他者 actor だけ拒否応答を変える | 14 | 検出（2 件） | `ac14-visibility`、`projections.test` |
| ルーターが policy の経路指定を無視する | 18 | 検出（12 件） | `decision/acceptance.test` AC-18 |
| 判断の重複採用／期限無視／別世界の採用を許す | 19 | 検出（各 4〜5 件） | `decision/acceptance.test` AC-19、`rules-decision.test`、`verify.test` |
| 別世界の Snapshot を束縛できる | 20 | 検出（2 件） | `ac20-world-identity`、`archive.test` |
| season 終端を無視する | 20 | 検出（3 件） | `ac20-world-identity`、`engine.test` |
| アーカイブ内 Snapshot の world 照合を外す | 21/20 | 検出（5 件） | `ac21-generations`、`ac20-world-identity`、`archive.test` |
| eligibleTick を現 tick にする | 03 | 検出（18 件） | `accept.test`、`runner.test`、golden |
| 遅延したパルスを追いつき実行する | 03 | 検出（3 件） | `runner.test`「pulses that are served late」 |

変異の検出は「その試験が、対応する条件の破れに反応する」ことを示すだけで、条件のすべての破れ方を網羅するものではない。

AC-09（障害注入）は変異を入れていない。該当試験（`engine/test/process.test.ts`、`store-sqlite/test/fault.test.ts`）は、強制終了後の head・全行・両 root・commit hash 列を無停止の対照実行と完全一致で比較していることを読んで確認し、E10 で CLI からも同じ結果を得た。

### 2.5　短時間ハーネスの実行（AC-16 の判定には使わない）

`npm run soak -- --profile <p> --seconds 30 --interval-ms 1000`（読取 5 プロセス並行、途中で WAL checkpoint 1 回とアーカイブ 1 回）。世界は一時ディレクトリ（C: ドライブ）。各 1 回だけの実行で、ばらつきは測っていない。

| 項目 | `deltas`（約 10Δ/tick） | `empty`（空 tick 中心） |
|---|---|---|
| 実時間 / tick 数 / commit 数 / Δ 数 | 30.02 秒 / 30 / 331 / 300 | 30.03 秒 / 30 / 33 / 2 |
| 提出の応答 | ACCEPTED 300 | ACCEPTED 2 |
| tick 処理時間 p50 / p95 / p99 / max（ms） | 6.682 / 9.308 / 21.999 / 21.999 | 4.583 / 6.744 / 7.553 / 7.553 |
| パルス遅延 max（ms）、overrun、欠落パルス、失敗パルス | 13.21、0、0、0 | 13.71、0、0、0 |
| 延期 job 最大 / 終了時 pending / キュー最古年齢（tick） | 0 / 0 / 0 | 0 / 0 / 0 |
| WAL 最大（byte） | 4,185,952 | 366,712 |
| 終了時 DB ファイル（byte） | 1,503,232 | 73,728 |
| 1 tick あたりの増分（byte）：commit 記録 / control 行 / Δ / DB ファイル | 25,645.83 / 7,014.43 / 6,176.20 / 48,742.40 | 641.13 / 45.33 / 40.80 / 1,092.27 |
| 途中のアーカイブ：所要 ms / byte | 233.05 / 718,693 | 59.08 / 122,337 |
| 読取プロセス（5 本）：読取回数 / 失敗 / 読取 p50（ms） | 130〜131 / 0 / 18.4〜23.4 | 141〜142 / 0 / 2.7〜2.9 |
| 終了後の Verify | VERIFIED 331 commit、211 ms | VERIFIED 33 commit、10 ms |

`deltas` の Δ 本体は 1 件あたり約 618 byte（6,176.20 ÷ 10）。DB ファイルの増分 48,742.40 byte/tick を 1 tick/秒で 1 日に延ばすと約 4.21 GB/日になる（30 秒の実測値からの単純な外挿で、長時間の実測ではない）。仕様 §10 の感度例（Δ 本体のみ 0.432 GB/日）とは数える対象が違う。

## 3　判定一覧

AC-01〜21 の内訳：**合格 15、部分合格 5、未実施 1、不合格 0**。AC-22〜28 は対象外（後続 Phase）。

| AC | 正本要件 ID | 判定 | 根拠（試験ファイルと要点／自分で行った確認） | 未充足・留保 |
|---|---|---|---|---|
| AC-01 | RUN-05・DEL-01/02/10 | 合格 | `core/test/genesis.test.ts`（Genesis の全行を手計算と照合、再生成一致、セルを逆順に評価・挿入しても行と root が一致、別 seed で `input` 参照が変わる、無関係な draw と領域追加で既存セル不変）、`canon/test/ints-r1.test.ts`（R1）、golden `s1-genesis`、`tests/acceptance/ac20`（DB 2 つ）。E7、変異 1 件検出 | 「評価順の逆転」は試験側が `g1Cell` を逆順に呼んで確かめる形（生成器に順序の引数はない）。G1 の seed では下段 3 セルがすべて通行可で、壁の有無は別 seed でしか現れない |
| AC-02 | ARCH-01/11・GOV-04・LIFE-02 | 合格 | `core/test/rules.test.ts` AC-02（14 件：隣接移動、壁、境界外、2 マス、対角、G の MOVE 拒否と受取、`T == body.end` の拒否と `end-1` の成立、寿命延長・他者指定の型拒否）、golden `s7-move`。E7、変異 2 件検出 | 壁の試験は G1 以外の seed を使う |
| AC-03 | TIME-01/02/04・RUN-06 | 合格 | `engine/test/runner.test.ts` AC-03（試験用時計で 10 パルス → tick 10・commit 10、tick 10 を観測した後の命令は eligibleTick 13 で現状態に対して `INSUFFICIENT`、commit 0〜10 の hash・両 root が不変）、`engine/test/admin.test.ts`（provider を構成しても 10 tick の間の呼出は 0）、`tests/acceptance/run.test.ts`（実時計 50 ms 周期）。変異 2 件検出 | 「永久に応答しない外部判断」を実際に接続した試験はない。provider は同期関数で tick 経路から呼ばれず、未応答は「採用が届かない」ことと同じ扱いになる構造であることをコードと lint 規則で確認した |
| AC-04 | DEL-12/13・ECO-01 | 合格 | `core/test/baseline.test.ts` AC-04（両順序、総量 10、負残高なし、Δ ごとの貸借一致、同じ受理列は同じ commit 鎖）、golden `s2`/`s3`、`engine/test/process.test.ts`（別プロセスが 240 commit を書く間、読取 5 接続が head・全行・再計算 root の一致と総量 10 を毎回確認）、`store-sqlite/test/store.test.ts` AC-04。E9、変異検出 | — |
| AC-05 | DEL-03/13・PILOT-09 | 合格 | `engine/test/engine.test.ts` AC-05（応答を捨てて再送、再起動 3 回、拒否済み k2 は同じ終端結果、別本文は KEY_REUSED、Δ 件数 1→2）、同ファイル AC-09（COMMIT 成功後に応答が失われた場合の再同期）、`core/test/accept.test.ts`、golden `s8`、`process.test.ts`・`run.test.ts`（要求口への同時再送で ACCEPTED 1・DUPLICATE 1）。E2、E9、変異検出 | 受理前に拒否した要求は記録されず、再送のたびに再評価される（プロファイル §12 の裁定） |
| AC-06 | LAW-01/02・ACT-03/05 | 合格 | `core/test/rules.test.ts` AC-06（7 件：同一 stage 6+6、2 stage 6+6、未確定収入を仮定しない、未知 op・`SCHEDULE` op・再帰参照フィールド・桁あふれ・負数・小数・先頭 0・JSON 数値を受理前に拒否し状態不変）、golden `s4-overdraw`。E7、変異検出 | 余力不足の拒否は受理時ではなく初回 stage の実行時（tick 1）に起きる。order 行の `status`・`budgetUsed` は変わる（A/B/G・pc・子予約・Δ は不変） |
| AC-07 | LAW-02・TIME-04・DEL-13 | 合格 | `core/test/rules.test.ts` AC-07（6 件：費用 7 が成立し次の 7 は行ごと不変、翌 tick に先行再開、先頭延期で後続も停止、継続 job の延期、単独で上限超過は受理前拒否）、golden `s5-budget`。E1（アーカイブ → 復元後の再開順）、変異検出 | 「復元後」を永続化層・CLI で確かめる試験はリポジトリにない。本記録の E1 だけが根拠 |
| AC-08 | DEL-01/03/06・PILOT-07 | 合格 | `tests/acceptance/ac08-restore-points.test.ts`（CLI：`replay --at-tick 4` は commit 6 で k3 の痕跡なし、最新 commit の復元は pending order 1 件、状態行は同一、tick 5 は `j/1/1` → `j/3/0`、範囲外 tick は `OUT_OF_RANGE`）、`tests/acceptance/baseline.test.ts`（§7）、`verify/test/replay.test.ts`。E9、変異検出 | `atTick(4)` は Replay／`inspect --at-commit` で再構成した状態。`restore` は常にアーカイブ末尾の commit まで復元する（E4） |
| AC-09 | DEL-12・ARCH-08・TECH-02 | 合格 | `engine/test/process.test.ts`（6 障害点 × commit 1・3・7 の 18 件と Genesis 6 件：実プロセスを SIGKILL。再起動後は前後どちらかの完全境界で、行・両 root・commit 列が対照と一致、孤立 Δ 0、再実行で全史が対照と一致、再送で増えない）、`store-sqlite/test/fault.test.ts`、`engine/test/engine.test.ts` AC-09（`SQLITE_FULL`・I/O エラー・BEGIN 失敗の注入）。E10 | ディスク満杯はドライバ層でのエラー注入で、実際に媒体を満杯にはしていない。確認したのはプロセス強制終了まで（電源断・OS クラッシュは未試験） |
| AC-10 | DEL-09/11/17/18・X-04 | 合格 | `verify/test/verify.test.ts`（① 改変を commit・表・キーで特定 ② 負残高を成立させた偽史と越権命令の偽史が Replay を通り Verify で失敗 ③ 判断の採用値の改変・欠落を検出、provider 呼出 0）、`verify/test/replay.test.ts`、`tests/acceptance/cli-contract.test.ts`（DB の行・Δ を直接書き換えて終了値 4）、golden `x3-rules-decision`。E5、変異 2 件検出 | Verify は記録からは独立だが、規則の再評価には稼働系と同じ `@mw/core` を使う。別実装との照合は golden 11 シナリオに限られる |
| AC-11 | DEL-10/13/23 | 部分合格 | `canon/test/*.test.ts`（キー順違いの同一 digest、重複キー、不正 UTF-8、非 NFC、`"01"`、int64 境界）、既知ベクタ k1、Python 参照実装との一致（selfcheck 2943 件、golden 11 件）、`verify/test/verify.test.ts` AC-11（規則束欠落時に digest と commit を示して停止） | ARM64 での照合が未実施（§4.1） |
| AC-12 | RUN-08・DEL-21/23・TECH-01 | 部分合格 | `tests/acceptance/ac12-archive-restore.test.ts`（別ディレクトリへ複製して復元 → Verify → tick 5 で 2 だけ移り再送は DUPLICATE、損傷 12 種は終了値 4 で世界を残さない、稼働中の世界への 2 台目・`step`・上書き復元を拒否）、`store-sqlite/test/archive.test.ts`（損傷・他世界 28 種）。E4、E5、E9 | 別媒体・別ホスト・旧 writer の隔離は未実施。整合した偽史は `restore` を通る（§4.2） |
| AC-13 | ABS-04・PILOT-07・TIME-02 | 合格 | `core/test/rules.test.ts` AC-13（11 件：次工程前の取消、同 tick の取消、完了後の取消、取消の再送、期限の排他性、延期で期限に達した継続の失効、将来工程直前の資源消費による原子的失敗、権限失効、取消権限の失効、20 tick の進行）、golden `s6-cancel`・`s5-budget`。E8、変異検出 | 単一 stage 命令の「実行前取消」は成立しない（常に `already_terminal`。プロファイル §12 の裁定）。権限失効は試験が状態行を直接書き換えて作っている（Phase 0 には権限行を変える遷移がない） |
| AC-14 | INFO-03〜10・JEV-02/05/06・META-INFO-03/04・SAFE-02/06 | 部分合格 | `tests/acceptance/ac14-visibility.test.ts`（他者の残高・地形・world/lineage ID・追加 principal・pA より後の他者命令が異なる 2 世界で、`observe`・`receipt` の照会 13 種（うち拒否 9 種）と拒否される提出 6 種の標準出力と終了値がバイト一致。読取側 API に書込口なし、読取接続は書込 SQL を拒否）、`engine/test/projections.test.ts`。E3、変異 3 件検出 | 他者が pA より先に受理されていると `acceptSeq`・`orderId` が変わる（E3 で再現）。秘密法則の差・審判停止の対比較は未実施（§4.3） |
| AC-15 | DEL-05/12・ECO-04 | 合格 | `core/test/ledger.property.test.ts`（無作為の命令・取消・重複・tick・規則切替・判断採用を、試験内の独立した整数台帳と commit ごとに比較。総量不変、拒否時は同一状態オブジェクト、生成器が 26 種の結果に到達することの確認つき）、`verify/test/property.test.ts`。seed 固定の追加実行（§2.2）、変異検出 | 比較は純粋層の commit ごと。失敗時の seed は標準出力に出るだけで、ファイルへ保存する仕組みはない。回数を 2000 に増やした実行の失敗は §2.3 |
| AC-16 | RUN-07/08/11・DEL-23 | 未実施 | — | 24 時間稼働・RPO/RTO の実測がない（§4.4） |
| AC-17 | TECH-02〜04・ADD-006 | 部分合格 | アーキテクチャ §1 の採用判断表、アーカイブ `rules/bundle.json` に実ロード版（node v22.14.0、sqlite 3.54.1、better-sqlite3、unicode 16.0、win32-x64）と `package-lock.json` の複製。Tier 2/3・既存作品なしで全試験が完走（実行時依存は better-sqlite3 13.2.0 と node-addon-api 8.9.2 のみ） | ライセンスの列挙、`node:sqlite` との比較、ARM64、Node 24 が未実施（§4.5） |
| AC-18 | ADD-007・ARCH-05・JEV-01/02/05 | 合格 | `decision/test/acceptance.test.ts` AC-18（6 件：policy で 3 スタブを切替え、呼出は選ばれた 1 つだけ、肯定の判断を採用しても残高不足は `INSUFFICIENT`・Δ 0、権限不足は受理前拒否、provider を全部外した §7 基準履歴は対照と commit hash 列まで一致）、`decision/test/router.test.ts`、`engine/test/admin.test.ts`。変異検出 | 純粋層と engine API での確認。CLI に判断の入口はない（設計どおり） |
| AC-19 | ADD-007・DEL-09・INFO-10 | 合格 | `decision/test/acceptance.test.ts` AC-19（6 件：期限後 EXPIRED、重複 DUPLICATE で 1 回だけ適用、別世界 NOT_AVAILABLE、相関違い DECISION_MISMATCH、他者の残高と保留命令だけが違う 2 世界で拒否のコードと詳細が一致、スタブを外して再生）、`verify/test/verify.test.ts` AC-10(3)/AC-19（Replay・Verify の provider 呼出 0）、`core/test/rules-decision.test.ts`。変異 3 件検出 | 2 世界比較は採用入口の応答（code と detail）に対するもの。判断結果を principal へ公開する投影は Phase 0 に存在しない |
| AC-20 | ADD-008・ARCH-08・DEL-01/13 | 合格 | `tests/acceptance/ac20-world-identity.test.ts`（world ID の違う G1 世界 2 つが同じ head・receipt、`--world` に他世界を指定した 16 コマンドがすべて `NOT_AVAILABLE` で副作用なし、他世界の Snapshot・Snapshot 差替え・分岐後の commit 混入を拒否、season 終端後は `WORLD_CLOSED`、実時間だけ経過しても head 不変）、`engine/test/engine.test.ts`（season gate）。変異 3 件検出 | cursor は Phase 0 に存在しないため未実施。履歴がバイト一致する間は `commits.jsonl` の取り違えを検出できない（試験が FINDING として記録）。アーカイブ全体の world 付替えは E4 のとおり通る |
| AC-21 | ADD-008・DEL-17/18/23 | 部分合格 | `tests/acceptance/ac21-generations.test.ts`（同一世界の 2 保存世代が同じ world/lineage ID で復元・Verify、古い世代を進めると新しい世代の head に一致、原記録は重なる範囲でバイト一致、アーカイブ取得で DB ファイル不変、manifest の world だけの差替えを検出） | 旧 `arch-v1` の読取と対応表が未実施（§4.6） |
| AC-22 | ADD-007・TECH-03/04 | 対象外（後続Phase） | 仕様は「採用時」、§13.6 は Phase 3 | — |
| AC-23 | ADD-007・JEV-04/06・DEL-09 | 対象外（後続Phase） | Phase 3 | — |
| AC-24 | ADD-008・TIME-04・ACTIVITY-01 | 対象外（後続Phase） | Phase 6 | Phase 0 にあるのは実時間境界での `WORLD_CLOSED` 応答だけ（AC-20 で確認）。封印手続はない |
| AC-25 | ADD-008・TECH-01・MVP-05 | 対象外（後続Phase） | Phase 6 | — |
| AC-26 | ADD-008・CIV-01・META-INFO-03/04・OBS-01 | 対象外（後続Phase） | Phase 4〜6（記憶部分 4、表現部分 5） | — |
| AC-27 | ADD-008・DEL-18/21/23・RUN-08 | 対象外（後続Phase） | Phase 6 | — |
| AC-28 | ADD-008・P-005・SAFE-06・ORI-01 | 対象外（後続Phase） | Phase 6 | — |

AC-22〜28 の中に Phase 0 の義務は見つからなかった（仕様 §13.6 が Phase 0 に割り当てるのは AC-18〜21）。

## 4　合格としなかった項目の詳細

### 4.1　AC-11（部分合格）

- 示された：x64（Node 22.14.0）と、同じ機械の CPython 3.11.0 による別実装とで、キー順の違う等価 JSON が同じ digest、重複キー・不正 UTF-8・非 NFC・`"01"`・JSON 数値・int64 境界外が拒否されること。規則束が登録されていないとき、Verify が `UNSUPPORTED_VERSION` と対象 digest・commit を返して止まること。
- 示されていない：**ARM64 での照合**。この機械は x64 だけである。
- 併記：「次版の規則束」は試験専用の `r1 version 2`（意味は version 1 と同一）で、試験と参照実装の registry にだけ登録されている。アーカイブが保管するのは規則束の識別子と digest で、解釈器のコードそのものではない（§5 の D-06）。
- 判定に必要なこと：ARM64 機で `npm test`、`selfcheck.py`、`make_golden.py --check` を実行し、§2.1 の基準値と比較する。

### 4.2　AC-12（部分合格）

- 示された：アーカイブを同じディスクの別ディレクトリへ複製し、空ディレクトリへ復元 → Genesis 起点の Verify → §7 の次工程が 1 回だけ成立。末尾欠落・1 バイト改変・長さ/digest 不一致・鎖の破断・manifest 未公開の世代は終了値 4 で拒否され、復元先に何も残らない。同じディレクトリへの 2 台目の writer は起動できない。
- 示されていない：
  1. **別媒体・別ホストからの復元**（試験ファイル冒頭にも「NOT exercised」と明記されている）。
  2. **旧 writer を隔離できない場合**の扱い。writer ロックは世界ディレクトリ単位で、復元先は元と同じ `worldId` を持つ別ディレクトリになる。元と復元先の両方へ書けることを E9・基準履歴試験で観測した（両方を tick 6 まで進められる）。「正式系への昇格」という操作がコードに存在しないため、「旧 writer が書ける状態での昇格成功 0 件」は評価できない。
- 観測した制約（E5）：`restore` が行うのはファイル・鎖・連続性・world 帰属・before 行の照合で、規則の再評価（Verify）は行わない。規則に反するが内部整合した世代は復元され、そのまま `step` できる。検出は別途 `mw verify` を実行したときである。仕様 §10 の復旧手順は Verify を writer 起動の前に置いているが、CLI はその順序を強制しない。
- 判定に必要なこと：別媒体（および別ホスト）へ世代を搬出して復元する演習の記録。旧 writer の停止確認から新 writer 起動までの手順と、その各段階の証跡。`restore` 後に Verify を必須にするか（または `restore` に組み込むか）の決定。

### 4.3　AC-14（部分合格）

- 示された：他者の残高、未観測の地形（別 seed・別サイズ）、world/lineage ID、追加 principal、**pA より後に受理された**他者の命令が異なる 2 世界で、pA への応答（`observe`、`receipt`、権限外・不在・別世界の照会、拒否される提出）が標準出力のバイト列と終了値まで一致。拒否はすべて `{"code":"NOT_AVAILABLE","retryable":false}`。読取側に書込口がない。
- 成立しなかった（E3 で再現、試験 `ac14-visibility.test.ts` も FINDING として固定している）：
  - 他者の命令が **pA より先に**受理されていると、pA の receipt の `acceptSeq` と `orderId` が変わる。pA からは見えない他者の活動（E3 では B の移動）の有無が、pA への観測本文から分かる。合格条件の「観測本文は同じ」「他者の存在を漏らさない」に対して、この構成では成立しない。
  - 再現：`mw init --fixture G1 --dir quiet`、`mw init --fixture G1 --dir noisy`。`noisy` だけに pB で `{"schema":"command-v1","key":"early","actor":"B","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"2","toY":"0"}]}]}` を提出。両方に pA で §7 の k1 を提出し `step --count 6`。`mw observe --dir <d> --as pA` の出力は `"acceptSeq":"1"…"orderId":"o/1"` と `"acceptSeq":"2"…"orderId":"o/2"` になる。
  - 世界全体の入場上限（`maxLiveOrdersWorld`、`maxAdmissionsPerTick`）による `BUSY` も他者の負荷に依存する（E3 後半。アーキテクチャ §10 が OPEN として挙げている）。
- 実施されていない：他者の**秘密法則**が異なる 2 世界（Phase 0 の世界はどれも同じ規則束 r1 で、差は seed と Parameters だけ）、**審判停止**時の対比較、公開カーソル（Phase 0 に存在しない）、Monitor という主体からの更新要求（Monitor は未実装。確認したのは読取 API 一般に書込口がないこと）。
- 背景：仕様 §7 は `submit` が「accepted と seq」を返すと定め、取消には `orderId` が要る。アーキテクチャ §7 は、これらを Phase 0 では残し Phase 2 で主体別の不透明ハンドルに置き換えると裁定している。実装はこの裁定どおりに動いている。監査者の読みでは、仕様 §7 の CLI 契約（seq を返す）と AC-14 の合格条件（他者の存在を漏らさない）は、世界共通の連番を使う限り Phase 0 の範囲で同時には満たせない。
- 判定に必要なこと：Phase 0 では `acceptSeq`／`orderId` の露出を AC-14 の対象外とするかどうかを仕様側で決める。対象に含めるなら、主体別の連番またはハンドルに置き換えたうえで、「他者が先に受理された世界」との対比較を試験に加える。

### 4.4　AC-16（未実施）

- 24 時間稼働（空 tick 中心と 10Δ/秒の 2 系列）、遅い読者・WAL checkpoint・バックアップ同時読取・予算不足の重畳、RPO/RTO の実測は行われていない。アーキテクチャ §8 も Phase 0 では実測しないと明記している。
- 存在するもの：短時間ハーネス `apps/mw/bench/soak.ts`（`npm run soak`）と `mw metrics`、およびアーキテクチャ §10 に記された 30 秒・200 ms 周期での観測値。後者は AC-16 の判定には使えないと同文書自身が述べている。本監査でも 30 秒ずつ動かした（§2.5）。ハーネスが動き、生値が取れることを確かめただけである。
- 判定に必要なこと：2 系列の 24 時間稼働で tick p50/p95/p99、遅延件数、キュー最古年齢、WAL 最大量、層別 byte/日を生値で記録し、媒体と中核を別々に失う演習で RPO/RTO を測る。

### 4.5　AC-17（部分合格）

- 示された：Tier 2/3 の判断器も既存作品のコードも使わずに Phase 0 の全試験と §7 の基準履歴が完走する。実行時依存は `better-sqlite3@13.2.0`（MIT）と `node-addon-api@8.9.2`（MIT）の 2 つで（`package-lock.json` の全 196 パッケージのうち開発用でないもの）、ネットワーク・HTTP・モデル SDK を使うコードは `packages/*/src`・`apps/mw` にない（`node:net` はローカル要求口だけ）。採用理由はアーキテクチャ §1 にある。実際にロードされた版はアーカイブの `rules/bundle.json` に記録される。
- 示されていない：
  1. 採用した依存の**ライセンスと通知義務の列挙**（設計文書にない。本監査で確認した直接依存の申告ライセンス：better-sqlite3 MIT、typescript Apache-2.0、vitest／fast-check／tsx／eslint／typescript-eslint／@eslint/js／@types/node は MIT。推移依存は未確認）。
  2. `node:sqlite` と better-sqlite3 の**同一履歴での比較**（アダプター境界 `SqlDriver` はあるが第二実装がない）。
  3. **ARM64** での確認、配備目標の **Node 24 系**での確認。
- 併記：`mw` の起動には `tsx` が必要だが、`package.json` では開発依存に置かれている。
- 判定に必要なこと：依存ごとの選定記録（版、配布物 digest、ライセンス、CPU/OS/ABI）、`node:sqlite` 実装での同一 fixture 比較、ARM64 と Node 24 での再実行。

### 4.6　AC-21（部分合格）

- 示された：arch-v1.1 の同じ世界の 2 保存世代が、同じ `worldId`・`lineageId` で復元され、それぞれ Genesis から Verify でき、古い世代を同じ入力で進めると新しい世代の head に一致する。2 世代の `commits.jsonl` は重なる範囲でバイト一致。アーカイブ取得の前後で元の `world.db` の SHA-256 が同じ。`manifest.json` の world だけを差し替えた場合は、照合値を再計算してあっても Snapshot との不一致で終了値 4。
- 示されていない：**旧 `arch-v1` の読取**、旧系統 ID から `worldId`／`lineageId`／世代への**永続的な対応表**、旧読取器との論理 root・順序の一致。v0.1.0 が実装されておらず旧形式の保存物が存在しないため、互換リーダーは作られていない（アーキテクチャ §8、試験ファイル冒頭に明記）。
- 観測した制約（E4）：world 識別はハッシュ領域の外にあるため、manifest と Snapshot の `worldId` を両方書き換えて照合値を再計算したアーカイブは、別の world として復元される。検出できるのは `--world` で期待 ID を与えた場合と、`manifest.sha256` の値を別の場所に控えて比べた場合だけである。
- 判定に必要なこと：旧形式を読む必要があるかどうかの決定（存在しない形式なら AC-21 の該当部分を対象外にする）。必要なら旧形式の保存物と対応表の fixture。

## 5　仕様・プロファイル・実装の相違

「可否」は、仕様が自身を「PROPOSED の実装プロファイル v1」と位置づけていることを前提に、この監査者が Phase 0 の成果物として受け入れられると考えるかどうかである。

### 5.1　プロファイル §12・アーキテクチャが自ら認めている簡略化・裁定

| # | 相違 | 可否と理由 |
|---|---|---|
| S-01 | order 行に `plan`・`rootBudget` を持たず、`inbox.body` と受理時検査で代替（仕様 §3） | 可。参照実装と 11 シナリオで一致し、Replay/Verify が成立している |
| S-02 | Δ に局所 hash・前提参照・検証入力参照を持たない（仕様 §3） | 可。before/after 行と `cause` から導出でき、Verify は再評価で照合している |
| S-03 | 受理時に job 化し、「期日の来た job」と「受理済み inbox」を一本の列にする（仕様 §5-3） | 可。単一 writer では順序が同じになることを golden `s2`/`s3`/`s5` で確認 |
| S-04 | 同時予約枠の解放記帳なし、未使用 root 予算の解放なし（仕様 §4） | 可。`rootBudget` の照合は受理時のみで、以後の計算に使われない |
| S-05 | 受理前の拒否を記録しない（仕様 §3「成功・拒否の双方を記録」） | 可。ただし受理前拒否の監査証跡が残らないことは運用側が知っておく必要がある |
| S-06 | 取消は対象の stage 0 より先に走れない。単一 stage 命令の取消は常に `already_terminal` | 条件付きで可。AC-13 の「実行前取消」を「後続 stage の停止」と読み替えている。仕様の所有者による確認が要る |
| S-07 | 正味の変化がない成功 stage でも Δ を 1 件作る（`changes:[]`） | 可。「空 Δ を作らない」は無変異 tick についての規則という読みで、参照実装と一致 |
| S-08 | 発行者でなくても actor への `cancel` 権限があれば取消できる（仕様 §4「発行者の権限を照合」） | 条件付きで可。G1 では principal と actor が 1 対 1 なので差が現れない。複数 principal が同じ actor を持つ世界を作る前に確認が要る |
| S-09 | NFC の判定が実行系の Unicode 版（ここでは 16.0）に依存 | 可。Phase 0 の入力面は ASCII に限られ、版は世界の meta とアーカイブに記録される |
| S-10 | 公開 receipt は `deltaSeqs` を件数 `deltaCount` に置き換え、`acceptSeq`・`orderId` は残す | AC-14 の未充足の原因（§4.3）。Phase 2 で置き換える計画が文書にある |
| S-11 | 要求口（名前付きパイプ／Unix ソケット）は無認証 | 単一利用者の開発機に限るなら可。Unix ソケット経路と Windows パイプの ACL は未確認と文書にある |
| S-12 | 旧 `arch-v1` リーダーなし、24 時間計測なし、別媒体演習なし、ARM64・`node:sqlite` 比較なし | 判定は §3 のとおり（未実施・部分合格）。可否ではなく未了事項 |

### 5.2　監査で確認した、仕様と実装の相違

| # | 仕様 | 実装で観測したこと | 可否 |
|---|---|---|---|
| D-01 | §10：Node.js 24 LTS が第一候補 | 22.14.0 で実行（`engines: >=22.12`） | 可（アーキテクチャ §1 に理由あり）。24 系での再実行は未了 |
| D-02 | §10：ロック競合は `BUSY` | writer ロック競合は `UNAVAILABLE`（reason `WRITER_LOCKED`、終了値 3、retryable）。`BUSY` は入場上限専用（E2） | 可。終了値の区分（3＝一時不能）は仕様 §7 と合う。コード名の差は仕様かプロファイルのどちらかで揃える必要がある |
| D-03 | §10 復旧手順：Genesis 起点の Verify を経てから writer を起動 | `restore` は Verify を行わず、復元直後の世界に `step`／`submit` できる（E5） | 条件付き。手順として Verify を必須にするか、`restore` に組み込むかを決める必要がある |
| D-04 | §13.3：隔離試験コピーの writer は正式系へ昇格する権限を持たない | 復元先は元と同じ `worldId`・同じ `kind` の書込可能な世界で、隔離コピーであることを示す印も、昇格という操作もない | Phase 0 が単一 Active・手動運用である限り可。別ホスト移管を行う前に必要 |
| D-05 | §13.3：同じ Seed・root だけで別世界の記録を同一視しない | world 識別はハッシュ領域外。アーカイブ全体の world 付替えは `--world` か外部に控えた manifest digest がなければ検出できない（E4）。`commits.jsonl` の行は world を含まない | 設計上の帰結で、文書に記載あり。manifest digest を独立に控える運用が前提になる |
| D-06 | §3・§10：規則宣言に加え、解釈する生成器・検証器の再現可能な配布物と依存ロックを保存。`rules/` に版固定一式 | `rules/bundle.json` は識別子・digest・実行環境の版、`rules/package-lock.json` は依存ロックの複製。解釈器のコードは含まれず、リポジトリの commit ID も記録されない | 不足。アーカイブ単体では解釈器を再構成できない。commit ID の記録か配布物の同梱が要る |
| D-07 | §10：増分世代（親 manifest の digest 参照）、可逆圧縮、DB のオンラインバックアップ像の併置 | 完全世代のディレクトリ形式のみ。`backup()` は store の API と試験にあるが CLI にはない | 可（アーキテクチャが Phase 6 に送っている） |
| D-08 | §4：受付負荷に件数とバイト数の上限を別に設ける | あるのは命令 1 件の `maxCommandBytes` と 1 tick の件数上限 `maxAdmissionsPerTick`。周期あたりのバイト数上限はない | 可（G1 の上限値では 1 tick あたり 16 件 × 8 KiB に抑えられる）。仕様の文言との差として記録 |
| D-09 | §11：試験では 100 tick 毎または明示要求で Snapshot | 明示要求（`mw snapshot`／`archive`）のみ | 可（「または」の一方） |
| D-10 | §13.1：ProviderDescriptor に実行場所・予算種別 | `providerId, version, digest, uses, languages, resultTypes, roles, available, priority`。実行場所と予算種別がない | 可（Phase 0 はスタブのみ）。実 adapter を入れる Phase で追加が要る |
| D-11 | §13.3・§13.4：season は startsAt・endsAt、期限は耐久化した fence で閉じる | `--season-ends-at` のみ指定可能。閉鎖は要求時点の壁時計との比較で、永続化されない（時計が戻れば再び受理する。`engine.test.ts` がその挙動を固定している） | 可（封印手続は Phase 6）。Phase 0 の `WORLD_CLOSED` は耐久的な閉鎖ではない |
| D-12 | §3：外部 JSON の数量・tick・seq・カウンタは十進整数文字列 | 世界の値はすべて文字列（`cli-contract.test.ts` が厳格パーサで確認）。`mw metrics` と `mw run` の出力は byte 数・所要時間・tick 件数・pid を JSON 数値で返す | 可。運用計測値を規則の対象に含めるかは仕様側で明記が要る |
| D-13 | §6：Verify は前提・権限・収支を「独立に再評価」 | 記録とは独立に再実行するが、使う規則実装は稼働系と同じ `@mw/core`。規則実装そのものの誤りは Verify では現れない | 可。別実装との照合（Python、11 シナリオ）がその穴を部分的に埋めている |
| D-14 | MVP-04 ⑧：指定 tick への復元 | 任意の tick／commit の状態は `replay`・`inspect --at-commit` で再構成できる。書込可能な世界として復元できるのはアーカイブの末尾 commit だけ（`restore` に地点指定がない。E4） | 可。過去の tick から書込を再開したい場合は、その tick でアーカイブを取っておく必要がある |
| D-15 | §10 容量試算：Δ 本体 500 byte × 10Δ/秒 | 30 秒の短時間計測（§2.5）で、約 10Δ/tick のとき Δ 本体は約 618 byte/件、commit 記録は約 25.6 KB/tick、DB ファイルは約 48.7 KB/tick 増。アーキテクチャ §10 の記載値と同じ水準 | OPEN。Δ 本体以外が増分の大半を占める。AC-16 の実測で容量計画を引き直す必要がある |
| D-16 | §3 Authority：開始 tick・排他的な期限・失効版 | 行の形はあるが、Phase 0 には権限行を変える遷移がなく、Parameters からも `untilTick` を設定できない。稼働中の世界で機械権限の失効は起こせない | 可。AC-13 の権限失効は純粋層で状態を直接編集した試験による |
| D-17 | プロファイル §9 の成功コード一覧 | CLI は一覧にない `OK`・`VERIFIED` と、理由 `NO_WORLD`・`WORLD_EXISTS`・`OUT_OF_RANGE`・`WRITER_LOCKED` を返す | 可。プロファイルへの追記が要る |

プロファイルと実装の間で、ダイジェストや状態遷移の食い違いは見つからなかった（参照実装の golden 11 件と TypeScript 実装が一致、`make_golden.py --check` も一致）。
参照実装の独立性は、`tools/refimpl` が `packages/`・`apps/`・`tests/` を import・参照していないことの確認と README の申告によるもので、作成過程までは確認していない。

## 6　Phase 0 完了条件・MVP-04 に対する所見

仕様冒頭の完了条件を文節ごとに分ける。

**この環境で言い切れること**

- 外部の判断器を接続せずに G1 の世界が進む。tick 経路は provider を呼ばず、provider を外した履歴は対照と commit hash 列まで一致した。
- 停止前の時計・予約・継続命令が、アーカイブから別ディレクトリへ復元される。復元先の head・全行・未処理 job が元の境界と一致し、次の作用（tick 5 の 2 grain）は元と復元先のそれぞれで 1 回だけ確定し、順序も同じだった。延期中の job についても同じことを E1 で確かめた。
- §7 の一連の履歴は CLI で通り、参照実装の期待値と各 commit の両 root・logHead が一致した。
- AC-18〜20 は合格、AC-21 は arch-v1.1 に関する部分が示された。
- MVP-04 ⑧：任意の tick・commit の状態を履歴から再構成でき、Genesis 起点と Snapshot 起点が一致する。
- MVP-04 ⑩：バックエンド LLM 呼出は 0。モデル SDK・HTTP クライアントはコードにも実行時依存にもない。

**言い切れないこと**

- 「別の保存先」が別媒体・別ホストであっても成り立つかどうか。確かめたのは同じディスクの別ディレクトリである。
- プロセス強制終了より強い障害（電源断・OS クラッシュ・実際の満杯）での耐久性。
- §8 の異常系のうち AC-16（長時間稼働・RPO/RTO）は実行されておらず、AC-11・12・17・21 は環境または対象物がないために一部が残っている。
- AC-14 は、他者が先に受理された場合に `acceptSeq`・`orderId` を通じて他者の活動の有無が見える。これは仕様 §7 の CLI 契約に従った結果でもあり、Phase 0 での扱いを仕様側で決める必要がある。
- 規則実装そのものの正しさは、Verify ではなく参照実装との一致（11 シナリオ）と性質試験に依っている。
- x64・Windows・Node 22.14.0 以外での再現性。

**全体**　AC-01〜21 のうち 15 項目は合格条件が示され、不合格は 0。残る 6 項目（部分合格 5、未実施 1）のうち、実装の挙動が合格条件と合わなかったのは AC-14 の 1 点で、ほかは手順が実行されていないことによる。
仕様の完了条件の中心（判断器なしで進む・別ディレクトリから復元して同じ順序で 1 回だけ確定する・§7 を CLI で通す）は、この機械とこの commit で観測した。
「§8 の異常系を独立に検証する」は、上記 6 項目が残っている限り完了していない。

## 7　再現手順の控え（一時ディレクトリが消えても再現できるように）

**E4（world の付替え）**　任意の世界で `mw archive` を取り、その複製に対して (1) `manifest.json` の `world.worldId` と `snapshots/<lastCommitNo>.json` の `worldId` を同じ新しい値に書き換える（どちらも C1：キー昇順・空白なし・末尾 LF）、(2) manifest の `files[]` の `bytes`・`sha256` を実ファイルから再計算する、(3) `manifest.sha256` を `<manifest.json の SHA-256>  manifest.json\n` に書き直す。`mw restore --archive <複製> --into <空dir>` が終了値 0 になり、出力の `worldId` は新しい値になる。

**E5（整合した偽史の復元）**
1. `mw init --fixture G1 --dir W --world-id w-forge --lineage-id l-forge`、`mw archive --dir W --out LEGIT`、`LEGIT` を `FORGED` へ複製。
2. `@mw/core` を import するスクリプトで、G1 の Genesis 状態に `authority[["pB","A"]]`（ops `["cancel","command"]`）を加えた状態を作り、そこへ `accept(…, 'pB', <A→B 5 grain の command-v1、key "steal">)`、続けて `tick` を実行して 2 つの commit を得る。
3. その 2 commit を、権限行を加えていない本物の Genesis 状態の上に載せ直す：各 commit の after 行を順に適用し、`stateRoot`・`controlRoot`・Δ digest・`commitNo`・`prevHash`・`hash` を再計算する（`packages/verify/test/forge.ts` の `forgeOn` と同じ構成法）。
4. `FORGED/history/commits.jsonl` を [Genesis, 偽 accept, 偽 tick] の 3 行に、`snapshots/0.json` を最終状態の `snapshots/2.json` に置き換え、manifest の `lastCommitNo`・`tick`・`lastDelta`・両 root・`logHead`・`files[]` と `manifest.sha256` を再計算する。
5. `mw restore --archive FORGED --into R` → 終了値 0。`mw observe --dir R --as pB` → B の残高 5。`mw step --dir R --count 1` → 成功。`mw verify --dir R` と `mw verify --archive FORGED` → 終了値 4。

**E3** は §4.3、**E10** は §2.4 の表の記述のとおりに実行できる。

## 8　評価できなかった仕様の箇所

- §8 AC-16、§10 の容量警告（残り日数の算出、30 日／7 日の閾値）、RPO 15 分・RTO 60 分の仮目標。
- §10 の別ホスト移管手順、無料枠の選定条件（アカウント単位の証拠が要る）。
- §11 の ARM64 実機に関する測定全般、`node:sqlite` との比較。
- §13.2 の MWDB、§13.4 のシーズン終端から後継 Genesis まで、§13.5 の継承と容量運用（いずれも後続 Phase）。
- Unix ソケット経由の要求口（Windows では名前付きパイプが使われる）。

---

## 追補：査読後の修正（2026-12-01、設計担当による再確認）

この追補は上記の監査（commit `d0710c8`）のやり直しではない。監査と欠陥探索で再現された問題の修正内容と、設計担当が現行コードで行った再確認だけを記す。各判定の更新は、次回の独立監査で行う。

**再確認した検査**：`npm run typecheck`・`npm run lint` 終了値 0。`npm test` 46 ファイル通過・1 スキップ、743 件通過・2 スキップ（スキップは大規模履歴と 40 万件送信の任意試験。両者とも担当者が手元で実行済み）。Python 参照実装の自己検査 3128 件通過、golden 12 件一致（`x4-decision-ascii` を追加）。

**監査の指摘への対応**

| 監査の指摘 | 対応 |
|---|---|
| §7「`mw restore` が Verify を実行しない」 | `restoreArchive` が公開前に Genesis 起点の Verify を必須とする。再現手順のアーカイブは終了値 4 で拒否され、何も残らないことを確認 |
| AC-07 の「延期→復元」を検査する試験がない | `tests/acceptance/ac07-deferral-restore.test.ts` を追加（engine＋SQLite の再オープン・アーカイブ復元、および CLI 経由） |
| アーカイブの `prevHash` 連結検査を単独で検出する試験がない | 連結だけを壊す損傷例を追加し、独立した検査名 `linkage` で報告 |
| ロック競合が `BUSY` でなく `UNAVAILABLE` | `BUSY`（再試行可、終了値 3）に変更 |
| アーカイブの `rules/` から解釈器を再構成できない | `rules/interpreter/` に `@mw/canon`・`@mw/core`・`@mw/verify` のソースを収め、各ファイルの長さと SHA-256、git commit id を記録 |

**未対応のまま残るもの**：AC-14 の世界共通連番（`acceptSeq`・`orderId`）と `BUSY` 経由の漏えい、AC-12 の別媒体・別ホスト、AC-16、AC-17、AC-21 の旧形式読取。いずれも本文の判定どおり。前二者は仕様判断（`docs/design/phase0-architecture.md` §11）を待つ。

