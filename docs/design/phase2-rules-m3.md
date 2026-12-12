---
artifact: phase2_rules_m3
status: NORMATIVE（Phase 2 M3b の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md 〜 phase1-rules-m5.md, phase2-rules-m1.md
language: ja
---

# Phase 2 M3b 規範 — 身体の歩調・疲労の上限・定型の改良（生成器 g2 version 7、規則束 r9）

M3a の実地試験（LLM の Muse 2 体、`docs/phase2-trial-1.md`）で、外部の身体が NPC と同じ物理に従っていないことが分かった。
1 つの stage に MOVE・WORK を 8 個まで並べて 1 tick に 8 マス歩き・8 回働けること、疲労に効果がないこと、
定型が失敗を毎 tick 繰り返して実行回数を数 tick で使い切ることである。本書はこれを直す。
本書に書いていないことは `phase2-rules-m1.md` とその裁定、Phase 1 の規範、`phase0-profile-v2.md` に従う。g2 version 6／r8 のコードは残さず置き換える。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"7"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r9","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r9","version":"2"})` |

registry の族は g1 → r2、g2 version 7 → r9。g2 version 6 と r8 は未登録。

## 2. Parameters `g2-params-v7`

`g2-params-v6` の `laws` に `"fatigueMax"` を加える（schema 名 `"g2-params-v7"`）。基準 fixture G2 の値は `"fatigueMax":"12"`。制約：`fatigueMax ≥ 1`。

## 3. 身体の歩調

**体の op** とは `MOVE`・`WORK`・`CRAFT` をいう（`SELL`・`BUY`・`TRANSFER`・`SAY` は含まない）。

### 3.1 `body` 行

`body` 行に `"readyTick"`（`IntString`）を加える：`{"actorId","x","y","born","end","readyTick"}`。
Genesis の body と `incarnate` で作る body は `"readyTick":"0"`。

### 3.2 実行時の判定

v2 §7 の stage job の手続きのうち、**手順 5（stage `s` の実行）だけ**で、体の op の成立条件に次を加える。
手順 4（`s == 0` での全 stage の仮実行）ではこの判定をしない。手順 4 の作業コピーは捨てられ、手順 5 は現状態の新しい作業コピーで行う。

- その op の既存の `NOT_AVAILABLE` の判定（能力・body・位置・目的地・場所・集落中心）の**直後**に、`T < body.readyTick` なら → `"PACE"`。
- 成立したら、同じ作業コピーで `readyTick` を更新する：`MOVE` は `T + ticksPerStep`、`WORK`・`CRAFT` は `T + 1`。

これは主体の命令・心の order・定型の order のすべてに同じく適用する。結果として、どの身体も 1 tick に体の op を高々 1 回しか行えず、
歩く速さは `ticksPerStep` tick に 1 マスを超えない（複数の order を並べても同じ）。

### 3.3 最初の job の期日

order を作るとき（主体の command の受理、心の order、定型の order）、最初の stage job の `dueTick` を
従来の値 `d` ではなく `max(d, body.readyTick)` とする（`body` はその時点の状態の行。body がなければ `d`）。
主体の command では、公開 receipt の `eligibleTick` もこの値になる。期日が先になっても `expiresTick` は変えない。

### 3.4 構造の検査（受理時）

r9 の世界では、`command-v1` の `plan` と `config-v1` の定型の `plan` に、v2 §6.4 の構造検査として次を加える（違反は `INVALID_DECLARATION`、`detail` に stage 番号）：

1. 各 stage の体の op は高々 1 個。
2. stage `i`（`i ≥ 1`）の直前の stage が `MOVE` を含むなら、stage `i` の `after ≥ ticksPerStep`。

心の plan（M2 §6）は 1 stage に 1 op、stage 間の `after = ticksPerStep` なので、作り方によってこの検査を満たす（性質試験で確かめる）。

## 4. 疲労の上限

`WORK`・`CRAFT` の成立条件に、§3.2 の `PACE` の判定の直後（手順 4 の仮実行では `NOT_AVAILABLE` の判定の直後）に次を加える：
`vital.fatigue ≥ fatigueMax` なら → `"EXHAUSTED"`。手順 4 の仮実行でも判定する（仮実行の作業コピーでも成立した `WORK`・`CRAFT` は `fatigue` を 1 増やす）。

その後の判定（`DEPLETED`・`INSUFFICIENT` など）は従来どおり。
日次の回復（`fatigueRecovery`）と思考の効用（M2 §6.5 の休む）は変えない。

## 5. 定型の改良

### 5.1 形

```
Routine = {"plan":[stage …],"maxRuns","untilTick","stopIfHungerAtLeast","everyTicks","stopAfterFailures"}
```

- `everyTicks`（`IntString`、`everyTicks ≥ 1`）：ある実行の order を作った tick から、次の実行の order を作れる tick までの最小の間隔。
- `stopAfterFailures`（`IntString`、`1 ≤ stopAfterFailures ≤ maxRuns`）：連続して失敗した実行がこの数に達したら止める。
- 他の項目と受理時の検査は M1 §7 と同じ。§3.4 の構造の検査を `plan` に加える。

`muse.routine` に保存する形：`{…Routine,"runs":"0","failures":"0","lastRunTick":null,"lastOrder":null}`。

### 5.2 定型の段階（M1 §8 を置き換える）

各 tick で、job の処理の後、思考の段階の**前**に、`routine` が null でない `muse` 行を `actorId` のバイト順に見る。actor を `a`、定型を `R` とする。

1. `a` の order（発行者を問わない）で `pending`／`waiting` のものがあれば、何もしない。
2. `R.lastOrder` が null でなければ、その order 行 `O` を読む（手順 1 により `O` は終端）。`O.status == "completed"` なら `failures = "0"`、
   そうでなければ（`failed`・`expired`・`cancelled`）`failures += 1`。`lastOrder = null`。
3. **停止の判定**（この順。最初に該当した理由で止める）：
   actor が `active` でない・body がない・`T ≥ body.end` → `"NO_BODY"`、
   `authority[owner, a]` が `"command"` を持ち `T + 1` で有効でない → `"NO_AUTHORITY"`、
   `failures ≥ stopAfterFailures` → `"FAILING"`、`runs ≥ maxRuns` → `"MAX_RUNS"`、`T ≥ untilTick` → `"EXPIRED"`、
   `vital.hunger ≥ stopIfHungerAtLeast` → `"HUNGRY"`。
   止めるときは `routine = null` とし、`append(a, {"kind":"routineStopped","reason","runs"})`。
4. `lastRunTick` が null でなく `T < lastRunTick + everyTicks` なら、ここで終える（手順 2 の書き換えは残る）。
5. 定型の order を作る（ID・`issuer`・`plan`・`expiresTick` は M1 §8 の 3 と同じ）。最初の job の `dueTick` は §3.3 により `max(T + 1, body.readyTick)`。
   `runs += 1`、`lastRunTick = T`、`lastOrder = orderId`。

手順 2・3・5 で `muse` 行が変わったら、その tick の control の変更に載る。
停止の判定が手順 1 の後にあるため、`routineStopped` は最後の実行の `order` 項目より後に書かれる。

### 5.3 規則束の切替

M1 §12 の裁定（切替で live の定型の order を取り消し、`muse.routine` は残す）はそのまま。取り消された order は手順 2 で失敗として数える。

## 6. 経験・応答で見える新しい値

- 失敗理由に `"PACE"`・`"EXHAUSTED"` が加わる（`order` 項目の `reason`、公開 receipt の `reason`）。
- `routineStopped` の `reason` に `"FAILING"` が加わる。
- 定型の order の `order` 項目（`routine: true`）の注意の水準は、M1 §4.2 の表で求めた水準が `"wake"` なら `"notify"` とする。
  定型が失敗を重ねても Muse を起こすのは止まったときの `routineStopped` だけにする（`stopAfterFailures` が起こす回数を決める）。主体自身の order の項目は変えない。

## 7. 表集合

state：`body` 行に `readyTick`。control：`muse.routine` の形（§5.1）。その他は変更なし。

## 8. golden とシナリオ

g2 のシナリオと golden はすべて g2 version 7／r9 で作り直す。g1 の 14 件は変えない。次を加える。

| 名前 | 確かめること |
|---|---|
| `g2-pace-structure` | 1 stage に MOVE 2 個・WORK と CRAFT・MOVE の直後の `after` 1 が、command と定型の両方で `INVALID_DECLARATION` |
| `g2-pace-parallel` | 同じ身体への 2 つの command が同じ tick に MOVE しようとすると、後の方が `PACE`。歩いた直後の command は `eligibleTick` が後ろへずれる |
| `g2-exhausted` | 疲労が `fatigueMax` に達した身体の WORK が `EXHAUSTED`（仮実行で落ちる場合と、後の stage で落ちる場合）。日次の回復の後は成功 |
| `g2-routine-every` | `everyTicks` の間隔で実行される。採り尽くした場所で `stopAfterFailures` 回の連続失敗の後に `FAILING`。成功で `failures` が 0 に戻る |
| `g2-routine-maxruns` | `MAX_RUNS` の `routineStopped` が最後の実行の `order` 項目より後。停止理由の優先順位 |

## 9. 性質試験と計測

- 心の plan は常に §3.4 を満たす。
- 状態の履歴で、どの身体の体の op も 1 tick に高々 1 回、続く MOVE の間隔は `ticksPerStep` 以上。
- 定型の `failures` は連続失敗の数に等しく、`runs ≤ maxRuns`。
- 計測：G2 の素の世界の 1 年で、NPC の order の `PACE`・`EXHAUSTED` の失敗の件数と、NPC の `fatigue` の最大値を報告する。
  §3.3 で最初の job の期日が後ろへずれた心の order の件数も報告する。
  NPC の振る舞いを変えないことが目的なので、`PACE`・`EXHAUSTED` が 0 件でなければ実装を進める前に設計担当へ報告する。

## 10. 裁定記録

| 論点 | 裁定 |
|---|---|
| 心の order の期日のずれ（§3.3） | 計測で、素の G2 の 1 年で心の order 3,334 件のうち 40 件の最初の job が 1 tick 後ろへずれた（最後の MOVE と同じ tick に作られた order）。NPC の `PACE`・`EXHAUSTED` は 0 件、NPC の疲労の最大は 4。このまま認める |
| inbox の `eligibleTick` と入場の数え上げ | inbox 行の `eligibleTick` は従来どおり `E`。v2 §6.4 の tick あたりの入場の数え上げも変えない（期日がずれた command で上限をすり抜けられないように）。主体の command の公開 receipt の `eligibleTick` だけを最初の stage job の `dueTick` とする |
| 到達可能性の検査（v2 §6.4 の 5） | ずれた後の最初の期日 `max(d, body.readyTick)` で `期日 + Σafter < expiresTick` を判定し、満たさなければ受理しない（従来と同じ答え）。受理されてから最初の stage の前に期限切れになることはない |
| 体の op を含まない command | §3.3 はすべての command に適用する（`SAY`・`SELL` だけの command も、歩いた直後なら最大 `ticksPerStep − 1` tick 待つ） |
| 仮実行での `EXHAUSTED` | 仮実行では各 stage の `fatigue` の増加を現在の tick で積み上げ、日次の回復を見込まない。日をまたぐ計画が先に拒否されることがあるが、文面どおりとする |
| 停止の判定の保留 | 身体に live の order がある間は、`NO_BODY`・`EXPIRED` を含めて停止の判定をしない。`untilTick` を過ぎても、最初の空いた tick で止まる |
| 定型の置き換え | `config-v1` で定型を置き換えると `failures = "0"`、`lastOrder = null` で始まり、古い定型の最後の order の結果は数えない（手順 1 によりその order の終わりは待つ） |
| 2 つ目以降の stage の期日 | ずらさない（`T + after` のまま）。§3.4 の下で後の stage が `PACE` で落ちるのは、同じ身体の別の order が並行するときだけ |
| `routineStopped.runs` | 手順 2 の後の `runs`（手順 2 は `runs` を変えない） |
| 値域の `NOT_AVAILABLE`（WORK・CRAFT） | §3.2 の列挙（能力・body・位置・目的地・場所・集落中心）は網羅的。受取側や台帳の値域超過による `NOT_AVAILABLE` は従来の位置（`PACE`・`EXHAUSTED`・`DEPLETED`／`INSUFFICIENT` の後）のまま |
| `readyTick` の値域 | `min(T + ticksPerStep, 2^63 − 1)`（`body.end` と同じく頭打ち）。WORK・CRAFT の `T + 1` も同じ |
| `everyTicks` の比較 | 数学的な整数として `T − lastRunTick < everyTicks` で判定する（加算の桁あふれを起こさない） |
| §3.4 の 2 の適用範囲 | 文面どおり。直前の stage が MOVE を含めば、stage `i` が体の op を含まなくても（`SAY` だけでも）`after ≥ ticksPerStep` |
| 構造の検査の `detail` | stage 番号は 0 始まり。文言は自由（ダイジェストに入らない） |
| 寿命の後の定型の order | その stage job は v2 §7 の 3 で `NOT_AVAILABLE` になり、失敗した実行として数える。定型は次の定型の段階で `NO_BODY` で止まる |
| 仮実行と `readyTick` | 仮実行は `readyTick` を判定しない。作業コピーは捨てるので、更新しても効果はない |
| 疲労の上限にいる NPC（未解決） | Controller は `fatigueMax` を知らず、上限の NPC が WORK を選んで `EXHAUSTED` で失敗し、日の初めまで毎 tick 考え直すことがありうる。G2 では起きない（最大 4）。後の Phase で、上限にいるときは WORK・CRAFT を候補から外すことを検討する |
