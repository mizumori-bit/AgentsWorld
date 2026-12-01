---
artifact: phase1_rules_m2
status: NORMATIVE（Phase 1 M2 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md
language: ja
---

# Phase 1 M2 規範 — NPC の Controller と Pilot（生成器 g2 version 2、規則束 r4）

M1（`phase1-rules-m1.md`、以下「M1」）の世界に、NPC が自分の知覚と欲求から行動を選ぶ仕組みを加える。
本書に書いていないことは M1、M1 に書いていないことは `phase0-profile-v2.md`（以下「v2」）に従う。
M1 の世界（g2 version 1／r3）は開発用で正式世界がないため、コードは残さず g2 version 2／r4 に置き換える（v2 §13.3 と同じ扱い）。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"2"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r4","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r4","version":"2"})`（意味は同一。試験と参照実装でのみ登録） |

registry の族は g1 → r2、g2 version 2 → r4。g2 version 1 と r3 は未登録（`UNSUPPORTED_VERSION`）。

## 2. Parameters `g2-params-v2`

M1 §2 の `g2-params-v1` から次だけを変える。schema 名は `"g2-params-v2"`。

- `laws` に 4 項目を加える：`"sightRadius":"6","ticksPerStep":"2","restTicks":"36","fatigueRecovery":"6"`。制約：`sightRadius ≥ 1`、`ticksPerStep ≥ 1`、`restTicks ≥ 1`、`fatigueRecovery ≥ 0`。
- そのほかの項目・制約・M1 §10 の追加制約はそのまま。

基準 fixture **G2** は M1 の値に上の 4 項目を加えたもの（seed は同じ）。

## 3. 生成の追加

### 3.1 state 表 `settlement`

キー `"s/k"`：`{"settlementId":"s/k","x","y","radius"}`。M1 §3.3 で選んだ集落ごとに 1 行（`radius` は Parameters の値）。
CRAFT の「いずれかの集落中心」はこの表の `(x, y)` で判定する（M1 §10 の欠けを解消）。

### 3.2 state 表 `npc`

キー `actorId`（person 全員）：

```
{"actorId","home":"s/k","controller":"internal"|"external",
 "traits":{"caution","diligence","thrift"}}
```

- `home` は生成された集落。
- `controller` は、その actor が Parameters の `principals` のどれかの値に含まれていれば `"external"`、そうでなければ `"internal"`。
  外部の主体が操る身体は Controller が自動で動かさない（正本 ARCH-12「不在時に内部 Controller へ交換しない」）。
- 人格値：`traits.<name> = draw64("trait", actorId + ":" + name) mod 10`（`name` は `caution`・`diligence`・`thrift`、entity は文字列連結）。値は `IntString`。

### 3.3 `vital` の変更

`vital` 行に `"fatigue":"0"` を加える：`{"actorId","fatigue","hunger","toolWear"}`。

### 3.4 control 表 `mind`

キー `actorId`（`controller == "internal"` の person のみ）：`{"actorId","thinkAt":"1"}`。

### 3.5 表集合

- state：`actor, balance, body, cell, ledger, npc, settlement, site, vital`
- control：`authority, clock, counters, decision, inbox, job, mind, order, principal, rules`

## 4. 作用と日次処理の変更

- `WORK`・`CRAFT` が成功したら、その actor の `vital.fatigue += 1`。失敗では変わらない。
- 日次処理（M1 §7）で、食事の処理に続けて、対象の各 person の `fatigue = max(0, fatigue − fatigueRecovery)`。同じ 1 件の Δ に含める。
- `CRAFT` の位置判定は `settlement` 表の中心による（判定の順序・理由は M1 §6 のまま）。

## 5. 心の order（Controller が出す命令）

Controller が出す命令を**心の order**と呼ぶ。主体の命令と同じ order／job の仕組みで実行し、同じ tick 予算・同じ費用・同じ実行時の検証を受ける。

| 項目 | 主体の order（v2） | 心の order |
|---|---|---|
| order の ID | `"o/"+acceptSeq` | `"m/" + T + "/" + actorId`（`T` は考えた tick） |
| job の ID | `"j/"+acceptSeq+"/"+stage` | `orderId + "/" + stage` |
| `issuer` | `[principalId, key]` | `["sys/mind", actorId]` |
| 計画の置き場所 | `inbox` 行の `body.plan` | order 行の `plan`（v2 の command の `plan` と同形） |
| inbox 行・`acceptSeq`・`principalSeq` | 作る | 作らない |
| `enqueueSeq` | 受理時に採番 | 最初の job を作るときに `++counters.enqueueSeq` |
| tick 時の権限判定（v2 §7 stage job の 2） | `authority` 行 | `npc[actorId].controller == "internal"` であること（満たさなければ `failed`／`NOT_AVAILABLE`） |
| 主体ごとの上限（v2 §6.4） | 適用 | 適用しない（1 人の NPC が同時に持つ心の order は高々 1 件。§6） |

order 行のそれ以外の項目（`pc`・`stageCount`・`status`・`reason`・`expiresTick`・`budgetUsed`・`resultTick`・`deltaSeqs`）と、
stage の実行・期限・失敗・延期・stage 0 の仮実行は v2 §7 と同じ。主体の cancel は心の order を対象にできない（inbox 行がないため）。

## 6. 思考（system 処理）

### 6.1 いつ考えるか

各 tick `T` で、order と job の処理がすべて終わった後（予算の打切りを含む）、commit の前に**思考段階**を置く。
`controller == "internal"`・`status == "active"` の person を `actorId` のバイト昇順に見て、次をすべて満たす者が考える：

- `mind[actorId].thinkAt ≤ T`
- その actor の心の order で、status が `pending`／`waiting` のものがない

思考段階は tick 予算を使わず、`executed` にも Δ にも現れない（変わるのは control 領域の `order`・`job`・`mind`・`counters` の行だけで、commit の `control` に載る）。

### 6.2 知覚ビュー

考える NPC `a`（位置 `(px, py)`）の Controller に渡すのは次だけ。これ以外の行を判断に使ってはならない。

| 知覚 | 内容 |
|---|---|
| 自分 | `balance`（5 種）、`vital`（`hunger`・`fatigue`・`toolWear`）、位置、`npc` 行（`home`・`traits`） |
| 視界 | `max(|x−px|, |y−py|) ≤ sightRadius` のセル（視界の窓）の地形と通行可否、窓の中の `site` 行（種類と、M1 §5 の `avail(T)`）、窓の中にある `settlement` の中心 |
| 暦 | `T`、`day(T)`、`season(day(T))` |

他の actor の残高・体調・位置、窓の外の場所、資源台帳、order・job・inbox は知覚に含まれない。

### 6.3 距離

窓の中の通行可能なセルだけをたどる 4 近傍の幅優先探索で、自分の位置からの歩数を求める。近傍は `(+1,0)`、`(0,+1)`、`(−1,0)`、`(0,−1)` の順に調べ、
最初に到達した経路を親とする（同じ歩数の経路のうち、この順序で最初に見つかったもの）。到達できないセルは候補にならない。

### 6.4 欲求（整数、千分率）

自分の保有を `grain`・`wood`・`ore`・`tools` とし、`d = traits.diligence`、`t = traits.thrift`、`c = traits.caution` とする。

```
F（食料） = min(1000, 250 × hunger + 100 × max(0, 5 − grain))
H（保有の価値） = grain + 2 × wood + 3 × ore + 10 × tools
W（蓄え） = min(1000, max(0, 300 + 40 × t − 5 × H))
```

### 6.5 候補と効用

候補は次の 5 種。`dist` は §6.3 の歩数。

| 候補 | キー | 成立条件 | 効用 `U` |
|---|---|---|---|
| 畑で採取 | `"harvest:x,y"` | 窓の中の `field` で `avail(T) ≥ 1`、到達可能 | `F + W div 2 + 10 × d − 15 × dist` |
| 森で伐採 | `"chop:x,y"` | 窓の中の `woodlot` で `avail(T) ≥ 1`、到達可能 | `Nw + W div 2 + 10 × d − 15 × dist`。`Nw = 400`（`tools == 0` かつ `wood < 2`）、それ以外 0 |
| 鉱山で採掘 | `"mine:x,y"` | 窓の中の `mine` で `stock ≥ 1`、到達可能 | `No + W div 2 + 10 × d − 15 × dist − 10 × c`。`No = 400`（`tools == 0` かつ `ore < 1`）、それ以外 0 |
| 道具を作る | `"craft:x,y"` | `tools == 0`、`wood ≥ 2`、`ore ≥ 1`、窓の中の集落中心 `(x,y)` に到達可能 | `900 − 15 × dist` |
| 休む | `"rest"` | 常に | `100 + 25 × (9 − d) + 150 × fatigue` |

`div` は 0 方向への切り捨てではなく、v2 の非負整数の切り捨て除算（`W ≥ 0` なので同じ）。`U` は負になりうる（符号付き整数として比べる）。

### 6.6 選択

候補を `(U の降順, draw64("mind", C1([actorId, T, キー])) の昇順, キーのバイト列の昇順)` に並べ、先頭を選ぶ。
draw は `drawHex(seed, rulesDigest, "mind", C1([actorId, T, キー]) を文字列にしたもの, T, "0")`（v2 §2。`rulesDigest` は有効な規則束）。

### 6.7 命令の組み立て

- **休む**：order を作らない。`mind.thinkAt = T + restTicks`。
- それ以外：目的地 `g`（候補のセル）までの §6.3 の経路を `p_1 … p_n`（`n = dist`）とする。`maxStages`（Parameters の `limits`）を `S` とする。
  - `n ≤ S − 1`：stage は `MOVE(p_1)` … `MOVE(p_n)` と、最後に作用の stage（`WORK` は `{"kind":"WORK","site":"x,y"}`、`CRAFT` は `{"kind":"CRAFT","recipe":"tools"}`）。合計 `n + 1` stage。
  - `n ≥ S`：`MOVE(p_1)` … `MOVE(p_S)` の `S` stage だけ（作用なし。着いた後に考え直す）。
  - **上限への切り詰め。** 組み立てた計画が、主体の命令の受理時の構造検査（v2 §6.4 step 1）のうち `cost(0) ≤ tickBudget`・`rootCost ≤ rootBudget`・`Σafter ≤ maxSpanTicks` のどれかを満たさない間、計画の最後の stage を取り除く。
    取り除いた結果 stage が 0 件になったら「休む」と同じに扱う。作用の stage が取り除かれた場合は移動だけの計画になる（着いた後に考え直す）。
  - 各 stage の `ops` は 1 件。`after` は最初の stage が `"0"`、以降は `ticksPerStep`。
  - `expiresTick = T + 1 + Σafter + ticksPerDay`。
  - order 行 `"m/"+T+"/"+actorId`：`{"orderId","issuer":["sys/mind",actorId],"actorId","plan":[…],"pc":"0","stageCount","status":"pending","reason":null,"expiresTick","budgetUsed":"0","resultTick":null,"deltaSeqs":[]}`。
  - 最初の job `orderId+"/0"`：`{"jobId","kind":"stage","orderId","stage":"0","issuer":["sys/mind",actorId],"dueTick":T+1,"enqueueSeq":++counters.enqueueSeq,"status":"pending","outcome":null}`。
  - `mind.thinkAt = T + 1`。

切り詰めにより、心の order の stage 0 の費用は常に `tickBudget` 以下である。延期と期限の扱いは v2 §7 のまま（予算を得た job だけが期限の判定を受ける）。

## 7. 記録と golden

- 思考段階の変更は commit の `control` に載る。Δ・`executed` には載らない。
- golden の `final` に `npc`（person ごとの `{"home","controller","traits"}`）、`mind`（`{"thinkAt"}`）、`settlements`（`settlement` 表の行）を加える。`final.orders` は心の order を含む全 order。`final.vital` は `fatigue` を含む。

## 8. 相互照合シナリオ（M2）

| 名前 | 内容 | 主に確かめること |
|---|---|---|
| `g2-genesis` | G2 v2 を生成するだけ | §3：`settlement`・`npc`・`mind`・人格値 |
| `g2-mind-basic` | 小さな世界で NPC 1〜2 人。採取・伐採・採掘・製作・休息がそれぞれ選ばれる場面を作る | §6.4〜§6.7 |
| `g2-mind-path` | 通行不可のセルを迂回する経路、`maxStages` を超える距離（途中で考え直す）、窓の外の目的地は候補にならない | §6.3、§6.7 |
| `g2-mind-tie` | 効用が同点の候補があり、draw で決まる | §6.6 |
| `g2-mind-fail` | 2 人の NPC が同じ場所を狙い、後の者が `DEPLETED` で失敗して考え直す。延期された心の order が期限で `expired` | §5、§6.1 |
| `g2-mind-external` | `controller == "external"` の person は考えない。主体の命令で動く | §3.2 |
| `g2-year-small` | 小さな世界で 1 年（`ticksPerDay` を小さく）を外部主体なしで進める | 自律の進行、台帳の不変条件 |

M1 の g2 シナリオは g2 v2 の世界で作り直す（意味は同じ。`vital` の形・表集合・digest が変わる）。g1 の 14 シナリオは不変。

## 9. 性質試験（両実装で）

- **知覚の境界**：考える NPC の知覚ビュー（§6.2）が同じで、ビューの外の行（他の actor の残高・体調、窓の外の場所の在庫、台帳、他の order）だけが異なる二つの状態から、同じ tick で同じ命令が組み立てられる。
- **資源の保存**：M1 §3.6 の不変条件が全 commit で成り立つ。
- **心の order の数**：各 NPC の生存中の心の order は高々 1 件。
- **外部の身体**：`controller == "external"` の person に心の order が作られない。
- **決定論**：外部主体なしで G2 を世界の 1 年（`ticksPerDay = 144`、51,840 tick）進めて、2 回の実行の両 root が一致する。

## 10. v2・M1 に対する変更点

| 箇所 | 以前 | 本書 |
|---|---|---|
| order 行 | 計画は inbox 行の本文 | 心の order は order 行に `plan` を持つ |
| tick 手続（v2 §7） | job の処理の後に commit | job の処理の後、commit の前に思考段階 |
| tick 時の権限判定 | `authority` 行 | 心の order は `npc.controller` |
| 表集合（M1 §3.8） | — | `settlement`・`npc`（state）、`mind`（control）を追加 |
| `vital` 行 | `hunger`・`toolWear` | `fatigue` を追加 |

## 11. 裁定記録（M2 の相互照合より）

TypeScript／Python の独立実装が、g2 の 19 シナリオと G2 v2 Genesis の全値で一致した。両者の指摘への裁定：

| 論点 | 裁定 |
|---|---|
| 予算を超える心の order（両者が指摘した矛盾） | 旧 §6.7 の「延期されたまま期限で expired」は v2 §7 と矛盾し、世界全体の job 処理を止めうる。§6.7 の「上限への切り詰め」に改め、心の order にも主体の命令と同じ構造上の上限を課す。r4 だけの特別な期限処理は設けない |
| `sys/` の予約 | `sys/` で始まる principal ID は予約する。Parameters の `principals` のキーに使えば `INVALID_PARAMS`、受理では `NOT_AVAILABLE`（生成器によらず） |
| 規則束の切替（v2 §11.1）と心の order | 静止点の判定は主体の order（`issuer[0]` が `sys/` で始まらない order）だけを数える。切替が成立したら、同じ commit で生存中の心の order をすべて `status:"cancelled"`・`reason:"RULES_SWITCHED"`・`resultTick = tick` にし、その pending の stage job を `cancelled` にし、該当 NPC の `mind.thinkAt = tick + 1` とする（新しい規則束のもとで考え直す） |
| 試験用別版の draw | 別版は規則の意味が同一だが digest が異なる。R1 の draw は規則束の digest を鍵に含むので、同点の決め方は別版で変わりうる（意図どおり） |
| 人格値の draw | 生成の draw（M1 §3：genDigest、tick `"0"`、drawIndex `"0"`）、entity は `actorId + ":" + 名前` |
| 心の order の識別 | `issuer[0] == "sys/mind"` で識別する（`plan` の有無ではない） |
| 思考の対象 | person・`status == "active"`・`npc.controller == "internal"` を `actorId` のバイト順。予算で tick が打ち切られた場合も、日の始まりの tick（日次処理の後）も考える。終端した心の order の NPC は同じ tick で考え直す。新しい心の order の job の `enqueueSeq` は、同じ tick で先に作られた後続 stage の job より後 |
| 知覚 | 窓は地図の内側に切り詰める。他の actor の位置は窓の中でも知覚に含めない。鉱山は `stock` を見る（`avail` と同じ） |
| 経路 | 幅優先探索の起点は自分のセル（通行可否によらない）。距離 0 の候補は作用だけの 1 stage |
| 疲労 | 成功した WORK・CRAFT の op ごとに +1（1 stage に 2 件なら +2）。上限なし。日次の回復は外部の身体を含む全対象に、食事の後で同じ Δ の中で行う |
| 退役した Parameters | `g2-params-v1` は未知の schema として `INVALID_PARAMS`（`stage:"params"`） |
| golden の形 | `final.settlements` は settlementId → 行全体。`final.npc` は actorId → `{home, controller, traits}`。`final.mind` は内部の NPC だけ |
| `sys/` の判定位置 | 受理の構造検査（v2 §6.4 step 1）の後、冪等照会の前。不正な本文は `sys/` の主体からでも `INVALID_DECLARATION` |
| 切り詰めで空になった計画 | 普通の「休む」（`thinkAt = T + restTicks`）。次点の候補には移らない |
| 切替による心の order の取消 | order の `pc`・`budgetUsed` は保つ。取消した job の `outcome` は null のまま。生存中の心の order がない NPC の `thinkAt` は変えない |
| 上限の試験 | 上限は世界全体の値なので、切り詰めの 3 つの原因はシナリオを分けて試す（`g2-mind-limits`・`-span`・`-rest`） |
| 1 年の決定論（§9） | TypeScript の核で実施（封印経路で約 17 秒）。参照実装は全量のハッシュ再計算をするため 1 日分で代替する |

