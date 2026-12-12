---
artifact: phase2_rules_m1
status: NORMATIVE（Phase 2 M1 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md 〜 phase1-rules-m5.md
language: ja
---

# Phase 2 M1 規範 — 受肉・経験・発話・定型（生成器 g2 version 6、規則束 r8）

Phase 1 の世界（g2 version 5／r7）に、外部の Muse が身体を持つための核の仕組みを加える。
本書に書いていないことは Phase 1 の規範とその裁定、`phase0-profile-v2.md` に従う。g2 version 5／r7 のコードは残さず置き換える。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"6"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r8","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r8","version":"2"})` |

registry の族は g1 → r2、g2 version 6 → r8。g2 version 5 と r7 は未登録。

## 2. Parameters `g2-params-v6`

`g2-params-v5` に次を加える（schema 名 `"g2-params-v6"`）。基準 fixture G2 の値：

```json
"limits": { …既存…, "mindBudget":"128" },
"muse":{"lifespanTicks":"5184000","hearRadius":"3","maxSpeechBytes":"280","maxRoutineRuns":"1000"}
```

制約：`mindBudget ≥ 1`、`lifespanTicks ≥ 1`、`hearRadius ≥ 0`、`1 ≤ maxSpeechBytes ≤ 4096`、`maxRoutineRuns ≥ 1`。

## 3. tick 予算の分割（v2 §7 の変更）

job を二つの組に分ける：`issuer[0] == "sys/mind"` の job は**心の組**、それ以外（主体の stage job、cancel job、定型の job）は**主体の組**。
主体の組の予算は `tickBudget`、心の組の予算は `mindBudget`。

v2 §7 の手続きを次のように変える：期日の来た job を従来どおり `(dueTick, enqueueSeq)` の昇順に並べ、先頭から見る。
各 job について、その組がすでに打ち切られていれば延期（何も変えない）。その組の残り予算が費用 `c` より小さければ、その組を打ち切り、この job も延期する。
そうでなければその組の残り予算から `c` を引いて処理する。一方の組の打切りは他方の組に影響しない。
同じ tick 内で先行する cancel job が `pending` でなくした job を飛ばす規則（v2 §7）はそのまま。

## 4. 外部の身体の行

### 4.1 control 表 `muse`

キー `actorId`。`npc.controller == "external"` の person ごとに 1 行：

```
{"actorId","owner": principalId,"expSeq","routine": null | Routine,"attention": Attention}
```

- Genesis では、Parameters の `principals` で外部になった person ごとに作る。`owner` はその actor を値に含む principal のうち、キーのバイト順で最初のもの。`expSeq = "0"`。
- `Attention` の既定値：
  `{"daily":"low","heard":"notify","hungerWake":"3","orderDone":"notify","orderFailed":"wake","routineStopped":"wake"}`。
  水準は `"low"`・`"notify"`・`"wake"`。`hungerWake` は `IntString`（1 以上）。

### 4.2 control 表 `exp`（経験）

キー `[actorId, seq]`（`seq` は `IntString`）。経験の項目を追記する。**項目は追記だけで、書き換えも削除もしない。**

追記の手続き `append(a, item)`：`muse[a].expSeq += 1`、`s = muse[a].expSeq`、`exp[a, s] = item ＋ {"actorId": a,"seq": s,"tick": T,"attention": 水準}`。
`muse` 行のない actor には何も追記しない（NPC は経験の記録を持たない）。

| `kind` | 追加の項目 | 水準 |
|---|---|---|
| `"born"` | `"settlementId","x","y"` | `"notify"` |
| `"order"` | `"orderKey"`（`issuer[0]` がその身体の `owner` なら `issuer[1]`、それ以外（定型・他の主体）は null）、`"routine": bool`、`"status"`、`"reason"`、`"pc"` | `status == "completed"` なら `orderDone`、それ以外（`failed`・`expired`・`cancelled`）は `orderFailed` |
| `"daily"` | `"ate": bool`、`"hunger"`、`"fatigue"`、`"taxPaid"` | `hunger ≥ hungerWake` なら `"wake"`、そうでなければ `daily` |
| `"heard"` | `"speaker"`、`"x"`、`"y"`（話し手の位置）、`"textB64"` | `heard` |
| `"routineStopped"` | `"reason"`、`"runs"` | `routineStopped` |

経験の行は control 領域なので、commit の `control` に載り、Δ には載らない。

### 4.3 経験が書かれる時点

- `"order"`：tick の処理で、`muse` 行を持つ actor の order が `completed`・`failed`・`expired`・`cancelled` のいずれかになったその時点（処理の順序のまま）。
  cancel job による取消、規則束の切替による取消（`phase1-rules-m2.md` §11）も含む。stage の途中の完了は項目にしない。
- `"daily"`：日次処理の 3（税）の後、4（人口）の前に、`muse` 行を持つ person を `actorId` のバイト順に。`ate` はその日の食事で穀物を食べたか、`hunger`・`fatigue` は 1〜3 の後の値、`taxPaid` はその日に払った貨幣。
- `"heard"`：§6 の `SAY` の実行時。
- `"routineStopped"`：§8 の定型の段階。
- `"born"`：§5 の受肉。

## 5. 受肉（管理操作 `incarnate`）

`incarnate(state, env, principalId, settlementId)`。tick を進めない。現在の tick を `t` とする。この順で判定する：

1. `principalId` が `Id` で `sys/` で始まらない、`settlementId` が `Id` → そうでなければ `INVALID_DECLARATION`。
2. `settlement[settlementId]` がない → `NOT_AVAILABLE`。
3. `owner == principalId` の `muse` 行があり、その actor の `status == "active"` → `ALREADY_INCARNATE`。
4. `population[settlementId].count == 0` → `NO_POPULATION`。
5. 成立 → `INCARNATED`。`n = ++counters.incarnations`、`a = "m/" + n` として：
   - `population`：`count −= 1`、`incarnated += 1`。
   - `actor[a]`：`{"actorId":a,"kind":"person","status":"active","capabilities":["craft","move","trade","transfer","work"]}`。
   - `body[a]`：集落の中心、`born = t`、`end = t + lifespanTicks`。
   - `balance[a, r]`：5 種すべて `"0"`。`vital[a]`：`{"fatigue":"0","hunger":"0","toolWear":"0"}`。
   - `npc[a]`：`{"home": settlementId,"controller":"external","traits": M2 §3.2 の draw}`。
   - `authority[principalId, a]`：`{"ops":["cancel","command"],"fromTick": t + 1,"untilTick": null,"revision":"0"}`。`principal[principalId]` がなければ `seq "0"` で作る。
   - `muse[a]`：`owner = principalId`、`expSeq = "0"`、`routine = null`、`attention` は既定値。続けて `append(a, {"kind":"born", …})`。
   - commit の `kind` は `"incarnate"`、`input = {"principalId","settlementId"}`、`tickBefore = tickAfter = t`、`cutoff = counters.acceptSeq`。
     state の変更は Δ を 1 件作る：`class:"S"`、`cause = {"jobId":"sys/incarnate/" + n,"orderId":null,"stage":null}`、`ops:[]`。
     `executed = [{"jobId":"sys/incarnate/" + n,"outcome":"ok","reason":null,"deltaSeq"}]`。

拒否は何も記録しない。`population` 行に `"incarnated":"0"` を加え、人口の不変条件を `Σcount = Σstart + Σbirths − Σdeaths − Σincarnated` に改める。
`counters` 行に `"incarnations":"0"` を加える。

## 6. 発話 `SAY`

```
Op = … | {"kind":"SAY","textB64": string}
```

- **受理時の検査**（違反は `INVALID_DECLARATION`）：`textB64` は RFC 4648 §4 の Base64（`=` の埋めあり、空白なし）で、復号したバイト列を符号化し直すと同じ文字列になる。
  復号したバイト列は 1 以上 `maxSpeechBytes` 以下で、整形式の UTF-8（過長な符号化・サロゲート・U+10FFFF 超を含まない）。NFC は要求しない。
- **実行**：actor に body がなければ `NOT_AVAILABLE`。成立すると、話し手を除く、`muse` 行を持ち `status == "active"` で body のある actor のうち、
  話し手とのチェビシェフ距離が `hearRadius` 以下の者（位置は作業コピーのその時点の値）に、`actorId` のバイト順に `"heard"` を追記する。
- state は変わらない（成功した stage として Δ を 1 件作る。`changes:[]`）。費用は他の op と同じ。
- **stage 0 の仮実行では追記しない**（追記は実際の実行の時だけ）。

## 7. 設定の封筒 `config-v1`

```
{"schema":"config-v1","key":Id,"actor":Id,"attention"?: Attention,"routine"?: Routine | null}
```

`attention` と `routine` の少なくとも一方を持つ。`Attention` は §4.1 の 6 項目すべて。`Routine`：

```
{"plan":[stage …],"maxRuns":IntString,"untilTick":IntString,"stopIfHungerAtLeast":IntString}
```

- **受理の手続き**は v2 §6.4 に次を加えて変えたもの：
  1. 構造：`plan` は command の `plan` と同じ構造検査（stage 数・op 数・`after`・期間・`cost(0) ≤ tickBudget`・`rootCost ≤ rootBudget`。`SAY` を含めてよい）。
     `1 ≤ maxRuns ≤ maxRoutineRuns`、`untilTick > E`、`stopIfHungerAtLeast ≥ 1`。
  3. 機械権限：`authority[p, actor]` が `"command"` を持ち `E` で有効、かつ `muse[actor].owner == p`。そうでなければ `NOT_AVAILABLE`。
  4. 入場の上限：tick あたりの入場の数え上げに含める。同時進行の上限には数えない。
  5. 到達可能性の検査はしない。
- **受理の効果**：inbox 行（`kind:"config"`）を作り、同じ commit で `muse[actor]` を書き換える：`attention` があれば置き換え、`routine` があれば
  null なら null に、そうでなければ `{…Routine, "runs":"0"}` に置き換える。order・job は作らない。
- 公開 receipt（v2 §8.3）：`kind:"config"`、`status:"applied"`、`pc`・`stageCount`・`deltaCount`・`targetKey`・`outcome`・`reason`・`resultTick` は null。

## 8. 定型の段階

各 tick で、job の処理の後、思考の段階（M2 §6）の**前**に、`routine` が null でない `muse` 行を `actorId` のバイト順に見る。

1. **停止の判定**（この順。最初に該当した理由で止める）：`runs ≥ maxRuns` → `"MAX_RUNS"`、`T ≥ untilTick` → `"EXPIRED"`、
   `vital.hunger ≥ stopIfHungerAtLeast` → `"HUNGRY"`、actor が `active` でない・body がない・`T ≥ body.end` → `"NO_BODY"`、
   `authority[owner, actor]` が `"command"` を持ち `T + 1` で有効でない → `"NO_AUTHORITY"`。
   止めるときは `routine = null` とし、`append(actor, {"kind":"routineStopped","reason","runs"})`。
2. その actor の order（発行者を問わない）で `pending`／`waiting` のものがあれば、何もしない（本人の命令や前回の定型を待つ）。
3. そうでなければ定型の order を作る：ID `"r/" + T + "/" + actorId`、`issuer = ["sys/routine", actorId]`、`plan` は定型の `plan`、
   `expiresTick = T + 1 + Σafter + ticksPerDay`、最初の job の ID は `orderId + "/0"`、`dueTick = T + 1`、`enqueueSeq = ++counters.enqueueSeq`。`runs += 1`。
   order 行の形は M2 §5 の心の order と同じ（`plan` を order 行に持つ）。

定型の order の tick 時の権限判定（v2 §7 stage job の 2）：`muse[actorId]` があり、`authority[owner, actorId]` が `"command"` を持ち `T` で有効。
定型の order は主体ごとの上限（v2 §6.4）に数えない。主体の cancel は定型の order を指せない（inbox 行がない）。定型を止めるには `config-v1` で `routine: null` にする。

## 9. 表集合

- state：変更なし（`population` 行に `incarnated`）。
- control：`muse`・`exp` を加える（`counters` 行に `incarnations`）。

## 10. golden の追加とシナリオ

`final` に `muses`（actorId → `muse` 行全体）と `exp`（actorId → `seq` の順の項目の配列）を加える。
シナリオの step に `{"op":"incarnate","principal": Id,"settlement": Id}`（成功コード `INCARNATED`）を加える。

Phase 1 の g2 シナリオは g2 v6 で作り直す（意図は同じ）。加えて：

| 名前 | 内容 |
|---|---|
| `g2-incarnate` | 受肉の成功・同じ主体の二度目（`ALREADY_INCARNATE`）・人口 0（`NO_POPULATION`）・未知の集落・人口の不変条件・`born`。受肉した身体への命令と `order` の経験 |
| `g2-budget-pools` | 心の組が予算を使い切っても主体の job は延期されない、逆も同じ、組ごとの先頭延期 |
| `g2-say` | 聞こえる範囲の内外、複数の聞き手の順、話し手は聞かない、NPC は聞かない、仮実行では届かない、Base64・UTF-8 の検査（`acceptRaw` を含む） |
| `g2-routine` | 定型の設定、空いたときの繰り返し、本人の命令を待つ、`MAX_RUNS`・`EXPIRED`・`HUNGRY` での停止と `routineStopped`、他人の身体への設定は `NOT_AVAILABLE` |
| `g2-attention` | 各項目の水準、`hungerWake` による `daily` の `wake`、設定の更新 |

## 11. 性質試験

- 経験の連番：各 `muse` 行について、`exp[a, 1 … expSeq]` が欠けなく存在し、それ以外の `seq` はない。経験の行は追記されるだけ（前の commit の行が変わらない）。
- `muse` 行のない actor の経験の行はない。仮実行は経験を追記しない。
- 人口の不変条件（受肉を含む）。資源の保存（受肉は資源を動かさない）。
- 組ごとの予算：各 tick で主体の組・心の組の消費がそれぞれの予算以下。
- 定型：定型の order は、その身体に生存中の order がないときだけ作られ、各身体の生存中の定型の order は高々 1 件（本人の命令は定型の order と並んで受理されうる）。
- 知覚の境界（M2 §9）は変わらない。他の身体の経験・定型・注意の設定は NPC の判断に影響しない。

## 12. 裁定記録（M1 の相互照合より）

TypeScript／Python の独立実装が、g1 の 14 シナリオと g2 の 43 シナリオ（新規 5 件を含む）で一致した。両者の指摘への裁定：

| 論点 | 裁定 |
|---|---|
| 心の order の切り詰めと心の組の予算（両者が指摘） | `phase1-rules-m2.md` §6.7 の切り詰めの `cost(0) ≤ tickBudget` を `cost(0) ≤ min(tickBudget, mindBudget)` に改める。心の組の先頭で永久に延期される job をなくす |
| 規則束の切替と定型の order（両者が指摘） | 切替が成立したら、心の order と同じく、生存中の定型の order（`issuer[0] == "sys/routine"`）もすべて `cancelled`・`RULES_SWITCHED` とし、その pending の job を `cancelled` にする。定型そのもの（`muse.routine`）は残し、次の tick から新しい規則束のもとで定型の段階が作り直す。§4.3 の `"order"` の経験が書かれる |
| `orderKey` | `issuer[0]` が身体の `owner` のときだけ `issuer[1]`。他の主体のキーを所有者の経験に書かない（主体間の情報の境界）|
| `"daily"` の対象 | 日次処理の食事の対象（`status == "active"`）で `muse` 行を持つ person |
| 聞き手 | `muse` 行・`status == "active"`・body がある。`body.end` は見ない |
| `config-v1` の連番 | 受理の手続き（v2 §6.4 step 6）のとおり `acceptSeq`・`enqueueSeq`・`principalSeq` を払い出す |
| `untilTick > E` | 構造の検査（step 1）に含める。期限後の再送は `DUPLICATE` ではなく `INVALID_DECLARATION` |
| 失敗する stage の中の `SAY` | stage が成功したときだけ `"heard"` を追記する（同じ stage の後の op が失敗すれば何も追記しない） |
| 移動した後の発話 | 話し手の位置は作業コピーのその時点（同じ stage の先行する MOVE の後） |
| 受肉の Δ | `tick = t`、`execIndex = "0"`、`rules` は有効な規則束。`authority` 行は Genesis と同じ形（`principalId`・`actorId` を含む） |
| g1 の世界への受肉 | `NOT_AVAILABLE` |
| Genesis の主体の受肉 | すでに `muse` 行を持つので `ALREADY_INCARNATE` |
| 寿命の値域 | `end = min(t + lifespanTicks, 2^63 − 1)` |
| `NO_AUTHORITY` | M1 では権限の行を終わらせる仕組みがないので到達しない（試験は編集した状態で行う） |
| golden | `final.exp` は経験の行を持つ身体だけを載せる。経験の行は項目のフィールドと `actorId`・`seq`・`tick`・`attention`（比較はパース後の値） |

