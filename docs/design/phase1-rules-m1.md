---
artifact: phase1_rules_m1
status: NORMATIVE（Phase 1 M1 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md
language: ja
---

# Phase 1 M1 規範 — 生成器 g2 と規則束 r3

本書は `phase0-profile-v2.md`（以下「v2」）の上に、生成器 **g2** と規則束 **r3** を定める。
本書に書いていないことは v2 に従う（C1、H、R1、ハッシュ木、受理手続、tick 手続、記録、公開 receipt、§11 の管理操作）。
v2 と食い違う箇所は本書が優先し、その箇所を §9 に列挙する。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"1"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r3","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r3","version":"2"})`（意味は r3 version 1 と同一。試験と参照実装でのみ登録） |

`paramsDigest`・`payloadDigest`・`rowHash`・`deltaDigest`・`commitHash` は v2 と同じ。g1／r2 は残し、registry は生成器の digest から規則束の族を選ぶ（g1 → r2、g2 → r3）。

## 2. Parameters `g2-params-v1`

全フィールド必須。フィールド集合は全階層で完全一致。基準 fixture **G2** は次の値と `seed = "0"×63 + "1"`。

```json
{"schema":"g2-params-v1",
 "map":{"width":"48","height":"32","lattice":"8"},
 "calendar":{"ticksPerDay":"144","daysPerYear":"360","daysPerSeason":"90"},
 "settlements":{"count":"3","radius":"5","minSpacing":"11"},
 "npcsPerSettlement":"8",
 "start":{"grain":"6","coin":"10","toolsEvery":"2"},
 "laws":{"fieldCap":"40","fieldGrowth":"2","timberCap":"60","timberGrowth":"1",
         "oreMin":"100","oreSpan":"201",
         "yieldField":"4","yieldWood":"3","yieldOre":"2","toolBonus":"2","toolLife":"10",
         "growingSeasons":["0","1","2"],"hungerMax":"255"},
 "principals":{"pA":["n/0/0"],"pB":["n/1/0"]},
 "limits":{"maxStages":"8","maxOpsPerStage":"8","maxSpanTicks":"64","maxCommandBytes":"8192",
           "rootBudget":"128","tickBudget":"128",
           "maxLiveOrdersPerPrincipal":"16","maxAdmissionsPerPrincipalPerTick":"4"}}
```

制約（違反は世界を生成せず拒否）：

- 整数値はすべて `IntString`。`width ≥ 8`、`height ≥ 8`、`width × height ≤ 65536`、`1 ≤ lattice ≤ 64`。
- `ticksPerDay ≥ 1`、`daysPerSeason ≥ 1`、`daysPerYear` は `daysPerSeason` の倍数。季節の数 `seasonsPerYear = daysPerYear / daysPerSeason`。
- `count ≥ 1`、`radius ≥ 1`、`minSpacing ≥ 2 × radius + 1`、`npcsPerSettlement ≥ 1`、`count × npcsPerSettlement ≤ 1000`、`toolsEvery ≥ 1`。
- `laws` の数値は 0 以上。ただし `toolLife ≥ 1`、`hungerMax ≥ 1`。`growingSeasons` は `0 ≤ s < seasonsPerYear` の重複のない `IntString` を昇順に並べた配列（空でもよい）。
- `principals` のキーは `Id`、値は生成される person actor の ID の、空でない重複のない配列。存在しない ID は拒否。
- `limits` は v2 §4.1 と同じ。
- 集落を配置できない seed（§3.3）も拒否する（`INVALID_PARAMS`。どの段階で失敗したかを示す）。

## 3. 生成

以下の draw はすべて `drawHex(seed, genDigest, stream, entity, "0", "0")` から得る（v2 §2）。`draw64` は 64 bit 符号なし整数、`mod` は非負の剰余、`div` は切り捨て除算。

### 3.1 地形

- 格子点の数：`nx = (width − 1) div lattice + 2`、`ny = (height − 1) div lattice + 2`。格子点 `(i, j)`（`0 ≤ i < nx`、`0 ≤ j < ny`）の
  標高 `E[i,j] = draw64("elev", "i,j") mod 1000`、湿度 `M[i,j] = draw64("moist", "i,j") mod 1000`。entity は十進の `i` と `j` をカンマで結んだ文字列。
- セル `(x, y)` の値（`V` は `E` または `M`）：`i = x div L`、`j = y div L`、`fx = x mod L`、`fy = y mod L`（`L = lattice`）として
  `v = ((L−fx)(L−fy)·V[i,j] + fx(L−fy)·V[i+1,j] + (L−fx)fy·V[i,j+1] + fx·fy·V[i+1,j+1]) div (L·L)`。
- 地形：`e < 250` → `water`、`e ≥ 800` → `mountain`、`650 ≤ e < 800` → `hills`、それ以外は `m ≥ 550` なら `forest`、そうでなければ `plains`。
- 通行可：`plains`・`forest`・`hills`。`water`・`mountain` は通行不可。

### 3.2 セル行

state 表 `cell`、キー `"x,y"`：`{"x","y","terrain","passable":bool}`。全セルに 1 行。

### 3.3 集落の配置

1. 候補：`terrain == "plains"` かつ `radius ≤ x < width − radius` かつ `radius ≤ y < height − radius` のセル。
2. 候補を `(draw64("settle", "x,y"), C1("x,y") のバイト列)` の昇順に並べる。
3. 先頭から順に見て、すでに選んだすべての集落中心とのチェビシェフ距離 `max(|dx|,|dy|)` が `minSpacing` 以上なら選ぶ。`count` 件選んだら終了。足りなければ生成失敗。
4. 選んだ順に集落番号 `k = 0, 1, …` を付ける。

集落 `k` の**領域**は、中心からのチェビシェフ距離が `radius` 以下のセル。`minSpacing ≥ 2·radius + 1` なので領域は重ならない。

### 3.4 場所（site）

state 表 `site`、キー `"x,y"`。各集落の領域内で、地形に応じて 1 セル 1 行：

| 地形 | `kind` | 行 |
|---|---|---|
| `plains`（集落中心を除く） | `field` | `{"x","y","kind":"field","settlement":"s/k","stock": fieldCap div 2,"asOfDay":"0"}` |
| `forest` | `woodlot` | `{"x","y","kind":"woodlot","settlement":"s/k","stock": timberCap,"asOfDay":"0"}` |
| `hills` | `mine` | `{"x","y","kind":"mine","settlement":"s/k","stock": oreMin + (draw64("ore","x,y") mod oreSpan),"asOfDay":"0"}` |

`water`・`mountain` と領域外のセルには行を作らない。数値はすべて `IntString`。

### 3.5 actor・身体・残高

- 集落 `k` ごとに組織 actor `s/k`：`{"actorId":"s/k","kind":"org","status":"active","capabilities":["transfer"]}`。身体なし。
- 集落 `k` の NPC `i`（`0 ≤ i < npcsPerSettlement`）：actor `n/k/i`、`kind:"person"`、
  `capabilities:["craft","move","transfer","work"]`（バイト昇順）、身体は集落中心 `{"actorId","x","y","born":"0","end":"1000000000"}`。
  寿命の進行は Phase 4 で扱うので、M1 では `end` を十分大きくする。
- 残高（state 表 `balance`、キー `[actorId, resource]`）：資源は `coin`・`grain`・`ore`・`tools`・`wood` の 5 種。
  各 person に全 5 種の行を作る：`grain = start.grain`、`coin = start.coin`、`tools = (i mod toolsEvery == 0 ? 1 : 0)`、`ore = 0`、`wood = 0`。
  組織 `s/k` にも全 5 種の行を 0 で作る。
- state 表 `vital`、キー `actorId`（person のみ）：`{"actorId","hunger":"0","toolWear":"0"}`。

### 3.6 資源台帳

state 表 `ledger`、キー `resource`（5 行）：

```
{"resource","genesis",
 "sources":{"craft":"0","harvest":"0"},
 "sinks":{"craft":"0","eat":"0","wear":"0"}}
```

`genesis` は Genesis 時点の全 actor の保有の合計。**不変条件**：全 commit の後で、資源ごとに

```
Σ balance.qty（全 actor） = genesis + sources.craft + sources.harvest − sinks.craft − sinks.eat − sinks.wear
```

### 3.7 control 領域

v2 §4.2 の control 表（`authority, clock, counters, decision, inbox, job, order, principal, rules`）に変更なし。`authority` は `principals` の各組に 1 行（v2 と同形）、`principal` は各キーに 1 行。

### 3.8 表集合

- state：`actor, balance, body, cell, ledger, site, vital`
- control：`authority, clock, counters, decision, inbox, job, order, principal, rules`

`rules` 行の `gen` は g2 の genDigest、`rules` は r3 の rulesDigest。

## 4. 暦

- `day(T) = T div ticksPerDay`、`season(d) = (d mod daysPerYear) div daysPerSeason`、`year(d) = d div daysPerYear`。
- tick `T` が**日の始まり**であるのは `T ≥ 1` かつ `T mod ticksPerDay == 0` のとき。そのとき始まる日は `day(T)`。
- 成長日数 `G(a, b)`（`a ≤ b`）：`a < d ≤ b` を満たし、`season(d)` が `growingSeasons` に含まれる日 `d` の数。整数演算で数える（年の周期を使ってよいが、結果は数え上げと一致すること）。

## 5. 自然在庫の遅延評価

場所の在庫は「確定量 `stock` と確定した日 `asOfDay`」で持つ。tick `T` における実在庫：

| `kind` | 実在庫 `avail(T)` |
|---|---|
| `field` | `min(fieldCap, stock + fieldGrowth × G(asOfDay, day(T)))`。ただし `stock ≥ fieldCap` なら `stock` |
| `woodlot` | `min(timberCap, stock + timberGrowth × (day(T) − asOfDay))`。ただし `stock ≥ timberCap` なら `stock` |
| `mine` | `stock`（増えない） |

**確定**：場所に作用するとき、まず `stock = avail(T)`、`asOfDay = day(T)` に書き換えてから作用を適用する。作用がなければ書き換えない（行は変わらない）。
成長は資源ではないので台帳を動かさない。

## 6. 作用（r3）

v2 §6.1 の `command-v1` に op を 2 種追加する。`MOVE`・`TRANSFER` は v2 と同じ（`TRANSFER` の `resource` は 5 種のいずれでもよい）。

```
Op = … | {"kind":"WORK","site":"x,y"} | {"kind":"CRAFT","recipe":"tools"}
```

`site` は `(0|[1-9][0-9]*),(0|[1-9][0-9]*)` に一致する文字列（`Id` ではない。§10）。`recipe` は M1 では `"tools"` のみ。費用（v2 §6.3）の数え方は同じ（op 1 件につき 1）。

作業コピー上で、表の上から順に判定する。失敗理由は終端理由として order に記録される。

| op | 判定（上から順。最初に該当した理由で失敗） | 成立時の変更 |
|---|---|---|
| `WORK` | actor が `"work"` を持たない／body がない／body の位置が `site` と一致しない／`site` 行がない → `NOT_AVAILABLE`。確定後の `stock == 0` → `DEPLETED` | 在庫を確定し、`kind` に応じて `y = yieldField`（field）・`yieldWood`（woodlot）・`yieldOre`（mine）、actor の `tools ≥ 1` なら `y += toolBonus`。`q = min(stock, y)`。`stock −= q`。資源 `grain`／`wood`／`ore` を actor に `+q`、台帳 `sources.harvest += q`。道具を使った場合（`tools ≥ 1` だった場合）は `vital.toolWear += 1`、`toolWear == toolLife` になったら `tools −= 1`、`sinks.wear += 1`、`toolWear = 0` |
| `CRAFT` | actor が `"craft"` を持たない／body がない／body の位置がいずれかの集落中心でない → `NOT_AVAILABLE`。`wood < 2` または `ore < 1` → `INSUFFICIENT` | `wood −= 2`、`ore −= 1`、`tools += 1`。台帳：wood と ore の `sinks.craft` にそれぞれ 2 と 1、tools の `sources.craft` に 1 |

受取側の加算が値域を超える場合は `NOT_AVAILABLE`（v2 と同じ）。`DEPLETED` は v2 §9 の終端理由に加わる（receipt の中身。CLI 終了値 0）。

## 7. 日次処理（system job）

日の始まりの tick `T` では、order の job より**先に** system job `sys/day/<day(T)>` を 1 件実行する。tick 予算を消費しない。

1. person の actor を `actorId` のバイト昇順に処理する。`status == "active"` の者だけ。
2. `grain ≥ 1` なら `grain −= 1`、台帳 `grain.sinks.eat += 1`、`vital.hunger = 0`。そうでなければ `vital.hunger = min(hungerMax, hunger + 1)`。
3. 処理全体で Δ を 1 件作る（変更が一つもなくても作る）。`cause = {"jobId":"sys/day/<d>","orderId":null,"stage":null}`、`ops = []`。
4. `executed` の先頭に `{"jobId":"sys/day/<d>","outcome":"ok","reason":null,"deltaSeq":…}` を置く。Δ の `execIndex` は `"0"`。

空腹による能力低下・死亡は M2 以降（死亡は Phase 4）。

## 8. 相互照合シナリオ（M1）

形式は v2 §10 と同じ。`final` に次を加える。

- `final.ledger`：資源ごとの台帳行全体（§3.6 の形）。
- `final.sites`：作用を受けた場所だけ、キー `"x,y"` → `{"stock","asOfDay"}`。
- `final.vital`：person ごとの `{"hunger","toolWear"}`。
- `final.balances` は v2 と異なり、actor → 資源 → 数量の二段。
- `genesis` に `cells`（地形の文字列：行 `y = 0…height−1` ごとに、セル `x = 0…width−1` の地形の頭文字 `w`/`p`/`f`/`h`/`m` を並べた文字列の配列）と
  `settlements`（集落番号順の中心 `["x","y"]` の配列）を加える。
- Genesis が失敗するシナリオの golden は `{"name","genesisError":"INVALID_PARAMS","stage":"settlements"|"params"}` だけを持ち、`steps` を持たない。

基準シナリオ：

| 名前 | 内容 | 主に確かめること |
|---|---|---|
| `g2-genesis` | G2 を生成するだけ | §3：地形・集落配置・場所・初期在庫・台帳 |
| `g2-terrain-*`（複数） | 小さな地図（`lattice` 2〜4、`width`・`height` 8〜12）を seed を変えて生成。少なくとも 1 件は集落を置けずに生成失敗 | §3.1・§3.3 の境界、生成失敗 |
| `g2-work` | `ticksPerDay` を小さく（例 4）。畑・森・鉱山での WORK、道具あり／なし、道具の摩耗で 1 本消える、在庫切れ `DEPLETED`、位置不一致 | §5・§6 |
| `g2-growth` | 季節をまたぐ成長（成長しない季節を含む）、上限で止まる、作用のない場所は書き換えない | §4・§5 |
| `g2-craft` | 集落中心での CRAFT、材料不足、中心以外 | §6 |
| `g2-daily` | 日次処理：食事、穀物切れでの空腹の増加と上限、日の始まりの tick と order の job の順序 | §7 |
| `g2-ledger` | 採取・製作・移転・食事・摩耗を混ぜた長めの履歴 | §3.6 の不変条件（各 step で）、Replay／Verify |

Phase 0 の 14 シナリオ（g1／r2）は不変であること。

## 9. v2 に対する変更点

| 箇所 | v2 | 本書 |
|---|---|---|
| 表集合（v2 §4.2） | 固定 | 生成器ごとに定義（g1 は v2 のまま、g2 は §3.8） |
| `executed` と Δ の `cause` | `orderId`・`stage` は `Id`／`IntString` | system job では `jobId` が `sys/…`、`orderId`・`stage` は null |
| 終端理由（v2 §9） | `INSUFFICIENT`／`EXPIRED`／`CANCELLED` ほか | `DEPLETED` を追加 |
| `TRANSFER` の資源 | G1 は `grain` のみ存在 | 5 種 |
| registry の既定 | r2 version 1 | 生成器ごとに族を選ぶ（g1 → r2、g2 → r3） |

## 10. 裁定記録（M1 の相互照合より）

TypeScript／Python の独立実装が、g2 の 12 シナリオ（生成失敗 2 件を含む）と G2 Genesis の全値で一致した。両者が同じ読みで実装した箇所を規範とする。

| 論点 | 裁定 |
|---|---|
| `WORK.site` の文法 | `Id` ではなく `(0|[1-9][0-9]*),(0|[1-9][0-9]*)`。不一致・未知フィールド・`"tools"` 以外の `recipe` は受理時に `INVALID_DECLARATION`。g1 の世界では WORK・CRAFT は未知の op |
| registry | 生成器ごとに族を持つ。g2 の世界で r2 の digest へ切替える要求は `UNSUPPORTED_VERSION` |
| system job の記帳 | job 行・`enqueueSeq`・tick 予算を使わない。`deltaSeq` は消費する（`counters` 行が変わる）。Δ は `class:"V"`、`rules` は有効な規則束、`rng:[]`。cancel job を含むすべての job より先に実行 |
| 日次処理の対象 | `kind == "person"` かつ `status == "active"`。身体・寿命は見ない |
| stage 0 の仮実行 | 後続 stage の WORK も現在の tick `T`（`day(T)`）で評価する |
| WORK の場所 | どの集落の場所でもよい（`site.settlement` は情報のみ）。CRAFT はいずれかの集落中心で可 |
| 確定の書き換え | 成功した WORK は種類によらず `stock`・`asOfDay` を書き換える（鉱山も `asOfDay` が進む）。`q = 0` でも成功なら書き換える。失敗した op は何も書かない |
| 道具の摩耗 | 摩耗は人に付く。WORK 時に `tools ≥ 1` なら `q` や `toolBonus` によらず摩耗する。道具を移転しても摩耗は動かない |
| TRANSFER の資源 | 文法は `Id` のまま。残高行のない資源は実行時に `INSUFFICIENT`。台帳は動かない |
| 値域 | WORK・CRAFT で受取側の残高・台帳の計数が値域を超えるなら `NOT_AVAILABLE`（他の判定の後） |
| Parameters の追加制約 | `daysPerYear ≥ 1`、`oreSpan ≥ 1`、資源ごとの Genesis 合計と `oreMin + oreSpan − 1` が値域内、`growingSeasons` は整数として昇順、`principals` は空でもよく組織は指せない、不正な seed は `stage:"params"`、Parameters の検査はすべて集落配置より先 |
| `INVALID_PARAMS` | 世界を生成しない拒否。CLI の終了値は 2 |
| golden | `final.sites` は Genesis の行と異なる場所。`final.balances` は全残高行（組織を含む）、`final.vital` は全 person。生成失敗のシナリオ入力は `"steps": []` を持ってよい |
| 身体の `end` | 文字どおり `"1000000000"` |

**欠け（M2 で直す）。** 集落の中心が状態の行にない。CRAFT の判定に seed と Parameters からの再計算が要り、状態の行だけでは判定できない。M2 で state 表 `settlement` を加える。

