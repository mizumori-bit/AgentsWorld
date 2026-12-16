---
artifact: phase3_rules_m3
status: NORMATIVE（Phase 3 M3 の実装プロファイル / 概念設計上は PROPOSED）
base: phase3-rules-m2.md（とその裁定）と、それ以前の規範
language: ja
---

# Phase 3 M3 規範 — 法則と発明（生成器 g2 version 10、規則束 r14）

世界ごとに隠れた法則（反応）と場所の質を生成する。Muse はそれを観測と実験で調べ、見つけた反応を組み合わせた定義を発明として提案する。
規則型の審査を通った定義は登録され、以後は意味の審査なしに、実行時の条件だけを確かめて使える（`APPLY`）。定義の知識は契約で他者に教えられる。

| 正本 | 内容 |
|---|---|
| LAW-01、§23.1 | 有限の作用と法則の語彙。発見（L2）・発明（L3）を区別する |
| §23.2 | 法則は seed から生成し、生成の後は変わらない。主体は観測と実験から推理する |
| §23.4 | 法則は誰にも変えられない。無から資源は生まれない |
| ACT-03〜05、§23.3 | 提案者が作用を宣言し、規則型の審査と WDE の検証で成立する。任意のコードは実行しない |
| JEV-01・JEV-04 | 審査は非 LLM の判断表と先例。成立した定義は再利用でき、審査を軽くする |
| ADD-001 | 審査は非同期。審査中も世界時計は進み、主体は活動を続ける。実行時に再検証する |
| INV-01・INV-02・INV-04 | 機械の定義（台帳）と、誰がそれを知るかを分ける。台帳は権限を越えて公開しない |
| LAW-02（§23.5） | 合成全体の資源収支、有限性、展開の上限を検証する |

本書に書いていないことは `phase3-rules-m2.md` までの規範とその裁定に従う。r13 のコードは残さず置き換える。

**範囲。** 長期設備（定義を据えて繰り返し運転する）は M3b で扱う。組織が知識を持つこと、知識の公開・特許、技能は扱わない。NPC は実験も発明もしない。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"10"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r14","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r14","version":"2"})` |

registry の族は g1 → r2、g2 version 10 → r14。g2 version 9 と r13 は未登録。

## 2. Parameters `g2-params-v10`

`g2-params-v9` に `"research"` を加える（schema 名 `"g2-params-v10"`）。基準 fixture G2 の値：

```json
"research":{"lawPerMille":"500","lawLossPerMille":"500","maxLawQty":"12",
            "reviewTicks":"6","reviewPerStep":"12"}
```

制約（違反は `INVALID_PARAMS`、`stage:"params"`）：`0 ≤ lawPerMille ≤ 1000`、`0 ≤ lawLossPerMille ≤ 1000`、`1 ≤ maxLawQty ≤ maxExperimentQty`（§3）、
`1 ≤ reviewTicks ≤ contract.maxTicks`、`0 ≤ reviewPerStep ≤ contract.maxTicks`。

## 3. 規則束の定数（L1。公開する）

**素材**（4 種。`coin` は素材ではない）と**価値**：

| 素材 | `grain` | `ore` | `tools` | `wood` |
|---|---|---|---|---|
| 価値 `worth` | 1 | 3 | 7 | 2 |

`CRAFT`（`wood 2 + ore 1 → tools 1`）は価値を保つ（4 + 3 = 7）。

**方法**（4 種、バイト順）：`grind`（砕く）、`heat`（焼く）、`press`（圧す）、`soak`（浸す）。
**場所の種類**（4 種、バイト順）：`centre`（集落の中心）、`field`（畑）、`mine`（鉱山）、`woodlot`（森）。

**上限：**

| 名前 | 値 | 意味 |
|---|---|---|
| `maxExperimentQty` | 16 | 実験に入れる素材 1 種あたりの数の上限 |
| `maxBagQty` | 999 | 定義の入力・出力・段の数の上限（素材 1 種あたり） |
| `maxSteps` | 8 | 定義の段の数の上限 |
| `maxTimes` | 9 | 段 `use` の回数の上限 |
| `maxFlatSteps` | 64 | 定義を展開したときの方法の段の数の上限 |
| `maxKnown` | 64 | 1 つの身体が知る定義の数の上限 |
| `maxFindings` | 256 | 1 つの身体の発見の行の数の上限 |
| `maxOpenInventions` | 4 | 主体の審査中の提案の数の上限 |
| `maxNameBytes` | 64 | 定義の名前（UTF-8）のバイト数の上限 |

**袋（Bag）。** 素材 → 数量の object。キーは素材（バイト順は C1 による）、値は `IntString`。空でない。
実験の袋は各値 `1..maxExperimentQty`、定義の袋は各値 `1..maxBagQty`。袋の価値 `worth(B) = Σ worth(r) × B[r]`。

## 4. 生成（g2 version 10 で加わるもの）

draw はすべて `draw64(stream, entity) = drawHex(seed, genDigest, stream, entity, "0", "0")` の先頭 64 bit（`phase1-rules-m1.md` §3）。
`ceil(a / b)`（`b > 0`）は、`a ≤ 0` のとき使わない（下の手順で場合を分ける）。

### 4.1 場所の質

`site` 行に `"grade"` を加える：`grade = draw64("grade", "x,y") mod 10`（`IntString`）。生成の後は変わらない。

### 4.2 法則（state 表 `law`）

方法 `m`（バイト順）と場所の種類 `k`（バイト順）の組ごとに、`e = m + "," + k`（例 `"heat,mine"`）として、次の順に決める。

1. **有無。** `draw64("law", e) mod 1000 ≥ lawPerMille` なら、反応はない（行を作らない）。
2. **出力の素材 `o`。** 4 つの素材を `(draw64("law-out", e + "," + r), r のバイト列)` の昇順に並べた先頭。
3. **出力の数 `oq`。** `1 + draw64("law-oq", e) mod 2`。
4. **損失 `loss`。** `draw64("law-loss", e) mod (lawLossPerMille + 1)`。
5. **入力の候補。** `grain`・`ore`・`wood` から `o` を除き、`(draw64("law-in", e + "," + r), r のバイト列)` の昇順に並べたもの `cand`。入力の種類の数 `c = 1 + draw64("law-n", e) mod 2`。
6. **入力の数。** 次を繰り返す。
   1. `W = ceil(worth(o) × oq × (1000 + loss) / 1000)`。
   2. `c == 1`：`r1 = cand[0]`、`q1 = ceil(W / worth(r1))`。入力 `{r1: q1}`。
   3. `c == 2`：`r1 = cand[0]`、`r2 = cand[1]`、`share = ceil(W × (1 + draw64("law-split", e) mod 3) / 4)`、`q1 = max(1, ceil(share / worth(r1)))`、
      `rem = W − q1 × worth(r1)`、`q2 = rem ≤ 0 ? 1 : max(1, ceil(rem / worth(r2)))`。入力 `{r1: q1, r2: q2}`。
   4. 入力の数がすべて `maxLawQty` 以下か、`oq == 1` なら終える。そうでなければ `oq −= 1` として 1 へ戻る。
7. 入力の数のどれかが `maxLawQty` を超えるなら、反応はない。
8. **必要な質。** `k == "centre"` なら `minGrade = 0`。そうでなければ `draw64("law-grade", e) mod 10`。

行（キー `[m, k]`）：`{"method": m,"place": k,"inputs": 入力の袋,"outputs": {o: oq},"minGrade"}`。数値は `IntString`。

**性質（生成から従う）。** 出力は 1 種で、入力に含まれない。入力に `tools` は現れない。`worth(outputs) ≤ worth(inputs)`。`law` 行は生成の後に変わらない。

### 4.3 試算（参考。規範ではない）

seed `"0"×63 + s`（`s = 1…9`）、G2 の値での試算：反応は世界あたり平均 8.2 個（3〜11）。出力は `grain` 2.1・`ore` 2.0・`tools` 1.2・`wood` 2.9 個。
9 世界のうち 8 で、道具を作る反応が 1 つ以上ある。素材どうしの反応は、価値の損失が 0〜50% の範囲で、多い素材を足りない素材に変える。

**運用の注意。** 法則は seed と公開の算法だけで決まる。fixture の seed は推測できるので、主体が参加する試験の世界は、記録に残さない乱数の seed で作る（§16）。
個々の世界の法則を、Skill など主体に見える資料に書かない。

### 4.4 その他の行

- `ledger` 行：`sources` に `"transform"`、`sinks` に `"experiment"`・`"transform"` を加える（すべて `"0"`）。台帳の不変条件に `+ sources.transform − sinks.experiment − sinks.transform` を加える。
- `muse` 行の `Attention` に `"research"` を加える（9 項目。既定値 `"notify"`）。Genesis と `incarnate` で作る行は既定値。`config-v1` の `attention` は 9 項目すべてを持つ。
- `counters` は変えない。

### 4.5 表集合

- state：g2 version 9 の state 表に `law` を加える。
- control：g2 version 9 の control 表に `def`・`finding`・`invention`・`know` を加える。

## 5. 身体の場所

tick `T` の作業コピーで、身体の位置 `(x, y)` の**場所の種類**を次で決める。

- いずれかの `settlement` 行の中心なら `centre`（質はない）。
- そうでなく `site` 行 `"x,y"` があれば、その `kind`（`field`・`mine`・`woodlot`）と `grade`。
- どちらでもなければ、場所はない。

## 6. 作用（`command-v1` の op）

```
Op = … | {"kind":"ASSAY"}
       | {"kind":"EXPERIMENT","method": M,"inputs": Bag}
       | {"kind":"APPLY","def": DefId}
```

- **構造**（受理時、違反は `INVALID_DECLARATION`）：`method` は §3 の方法。`inputs` は実験の袋（§3）。`DefId` は `d/` に続く 16 進の小文字 24 文字。未知のフィールドは拒否。
- **体の op** に `ASSAY`・`EXPERIMENT`・`APPLY` を加える（`phase2-rules-m3.md` §3）。1 つの stage に体の op は高々 1 個。成立したら `readyTick = T + 1`、`vital.fatigue += 1`。
- **労働の計画**（`phase3-rules-m1b.md` §2.1）は変えない。`ASSAY`・`EXPERIMENT`・`APPLY` は `command` の権限が要る。
  `APPLY` は食料（`grain`）を消費しうるので、財布を渡さない `work` の委任に入れない。
- 費用は他の op と同じ（op 1 件につき 1）。定型の計画にも使える。

### 6.1 判定（上から順。最初に該当した理由で失敗）

| op | 判定 | 成立時の変更 |
|---|---|---|
| `ASSAY` | actor が `"work"` を持たない／body がない／場所が `field`・`mine`・`woodlot` でない → `NOT_AVAILABLE`。`PACE`。`EXHAUSTED` | 経験 `assayed`（§9） |
| `EXPERIMENT` | actor が `"craft"` を持たない／body がない／場所がない → `NOT_AVAILABLE`。`PACE`。`EXHAUSTED`。保有が `inputs` に満たない → `INSUFFICIENT` | `inputs` をすべて消費（台帳 `sinks.experiment`）。§6.2 の結果。発見の行（§7.1）と経験 `observed` |
| `APPLY` | actor が `"craft"` を持たない／body がない／`know[actor, def]` がない／場所の種類が `def.place` でない → `NOT_AVAILABLE`。`PACE`。`EXHAUSTED`。保有が `def.inputs` に満たない → `INSUFFICIENT`。§6.3 の反応の判定 → `NO_REACTION`。受取側の値域 → `NOT_AVAILABLE` | `def.inputs` をすべて引き（`sinks.transform`）、その後に `def.outputs` をすべて足す（`sources.transform`）。同じ素材が両方にあっても、台帳は総額で付ける（相殺しない）。値域は足した後に判定する |

`PACE` は手順 5 でだけ、`EXHAUSTED` は手順 4（仮実行）でも判定する（`phase2-rules-m3.md` §3.2・§4。`WORK`・`CRAFT` と同じ）。
台帳の値域（`sinks.experiment`・`sources.transform`・`sinks.transform` が値域を超える）は、`WORK`・`CRAFT` と同じく `NOT_AVAILABLE`。表の判定のすべての後に判定する（実際には起きない）。
`APPLY` は `INSUFFICIENT` を `NO_REACTION` より先に判定する。素材を持たずに、場所の質が足りるかを探れないようにするため。
`NO_REACTION` は v2 §9 の終端理由に加わる（receipt の中身。CLI 終了値 0）。

**経験と発見を書く時点。** 手順 5 の実際の実行で、その stage が成功したときだけ書く（`SAY` の `"heard"` と同じ。`phase2-rules-m1.md` §12）。手順 4 の仮実行では書かない。

### 6.2 実験の結果

方法 `m`、場所の種類 `k`（質 `s`）、入れた袋 `X` とする。`L = law[m, k]`（ないこともある）。`active = keys(X) ∩ keys(L.inputs)`。

| 順 | 条件 | 結果 `outcome` |
|---|---|---|
| 1 | `L` がない、または `active` が空 | `"none"` |
| 2 | `k ≠ "centre"` かつ `s < L.minGrade` | `"faint"` |
| 3 | `L.inputs` のすべての `r` で `X[r] ≥ L.inputs[r]` | `"complete"`。回数 `n = min_r (X[r] div L.inputs[r])`、観測した出力 `n × L.outputs` |
| 4 | それ以外 | `"partial"`。`took = active`、`short = { r ∈ active : X[r] < L.inputs[r] }`（ともにバイト順の配列） |

どの場合も `X` はすべて消費され、品物は何も残らない（観測した出力は加えない）。
`partial` で `short` が空なら、入れなかった素材が要る。`faint` は、この場所の質が足りないことを示すが、どの素材が働いたかは示さない。

### 6.3 `APPLY` の反応の判定

場所の種類 `k = def.place`。`def.methods` の各方法 `m` について、`law[m, k]` があり、`k == "centre"` であるか、場所の質 `s ≥ law[m, k].minGrade`。
1 つでも満たさなければ `NO_REACTION`。

## 7. 知識の行（control）

### 7.1 `finding`（発見）

キー `[actorId, findingId]`。`findingId = hex24(H("finding", [m, k, X, outputs]))`（`X` は入れた袋、`outputs` は観測した出力）。

```
{"actorId","findingId","method","place","inputs": X,"outputs","x","y","tick"}
```

- `EXPERIMENT` の結果が `complete` のとき、同じキーの行がなく、その身体の発見の行が `maxFindings` 未満なら作る（`x`・`y`・`tick` は最初の観測）。
- 同じキーの行があれば書き換えない。上限に達していれば作らない（経験の `finding` は null）。
- 発見の行は、持ち主が `forget-v1`（§8.4）で消すまで残る。法則が変わらないので、発見は常に正しい。

### 7.2 `invention`（審査中と決着した提案）

キー `inventionId`。

```
{"inventionId","actor","nameB64","place","inputs","outputs","steps",
 "openedTick","decideTick","status":"reviewing"|"accepted"|"rejected"|"abandoned",
 "reasons":[Reason…],"def": null | DefId}
```

### 7.3 `def`（定義。発明台帳）

キー `defId`。

```
{"defId","inventor": actorId,"nameB64","place","inputs","outputs","steps",
 "methods":[M…],"flatSteps": IntString,"createdTick","invention": inventionId}
```

- `methods`：展開したすべての方法の段の方法（`use` の先の定義の `methods` を含む）を、重複なくバイト順に。
- `flatSteps`：方法の段は 1、`use` の段は `times × 先の定義の flatSteps` を足したもの。
- 定義の行は消えない。作った身体が死んでも残る（GOV-13・CIV-03 の「文明に残る」）。

### 7.4 `know`（知っている）

キー `[actorId, defId]`。`{"actorId","defId","tick","via":"invented"|"taught","contract": null | cid}`。
`tick` は、発明では決定の `T`（`def.createdTick` と同じ）、教わったときは教えた `T`。

- 1 つの身体の `know` の行は `maxKnown` を超えない。
- 行は、持ち主が `forget-v1`（§8.4）で消すまで残る。身体が死んでも行は残るが、使えない。忘れても `def` の行は残る。

### 7.5 ID

- `h = hex24(H("invention-id", [p, key]))`（`p`・`key` は `invent-v1` の封筒のもの）。`inventionId = "i/" + h`、成立したときの `defId = "d/" + h`。
- ID は世界の活動量を表さない。並行して同じ中身を発明した二人には、別の ID の定義ができる（重複を他者に知らせない）。

## 8. 発明の提案と審査

### 8.1 `invent-v1`（提案）

```
{"schema":"invent-v1","key":Id,"actor":Id,"nameB64":String,"place":K,
 "inputs":Bag,"outputs":Bag,"steps":[Step…]}
Step = {"kind":"method","method":M,"inputs":Bag,"outputs":Bag}
     | {"kind":"use","def":DefId,"times":IntString}
```

受理の手続は `phase3-rules-m2.md` §5.1 と同じ（構造 → 冪等 → 機械権限 → 入場上限 → 受理。order・job は作らない。公開 receipt は `config-v1` と同じ）。inbox の `kind` は `"invent"`。

- **構造：**
  - `nameB64` は正規の Base64 で、復号したバイト列が正しい UTF-8 で 1〜`maxNameBytes` バイト（`org-found-v1` と同じ）。
  - `place` は §3 の場所の種類。`inputs`・`outputs` と方法の段の袋は、定義の袋（§3）。
  - `1 ≤ |steps| ≤ maxSteps`。`use` の `1 ≤ times ≤ maxTimes`。
- **機械権限：** 共通の条件（`muse[actor].owner == p`、actor が `active`、body があり `E < body.end`）。`inventionId` の行がない。
- **入場上限：** `status == "reviewing"` の `invention` 行のうち、提案した身体 `b` が `muse[b].owner == p` で、`active` で body があり `E < body.end` であるものの数が `maxOpenInventions` 以上なら `BUSY`。
  死んだ身体の審査中の提案は数えない（`decideTick` に `abandoned` になる）。
- **効果：** `invention` 行を作る。`openedTick = E`、`decideTick = E + reviewTicks + reviewPerStep × （方法の段の数）`、`status:"reviewing"`、`reasons:[]`、`def: null`。
  経験 `submitted`（§9）を書く。

`use` の段は審査の時間を増やさない（先例は審査を軽くする。JEV-04）。

### 8.2 研究の段階

各 tick で、組織の段階の後、定型の段階の前に行う（§11）。
`status == "reviewing"` で `decideTick ≤ T` の `invention` 行を `(decideTick, inventionId)` の順に審査する。この段階は state を変えない（Δ を作らない）。tick 予算を使わない（件数は `maxOpenInventions` で抑える）。

**身体の確認。** 提案した身体が `active` で、body があり、`T < body.end` でなければ、`status:"abandoned"`（経験は書かない）。

**判断表。** 提案した身体を `a` とする。理由（Reason）を次の順に集める。

1. **段の根拠。** 各段 `i`（昇順）について：
   - 方法の段：`a` の `finding` の行に、`method`・`place`・`inputs`・`outputs` がこの段と（`place` は提案の `place` と）等しいものがなければ `NO_EVIDENCE`。
   - `use` の段：`know[a, def]` がなければ `UNKNOWN_DEF`。あっても `def.place ≠ place` なら `PLACE`。
2. 1 で理由があれば、ここで止める（2 以降を判定しない）。
3. **流れ。** 袋 `pool = inputs` から始め、各段 `i` で、消費 `need`（方法の段は段の `inputs`、`use` は先の定義の `inputs × times`）と生産 `make`（同じく `outputs`）を求める。
   素材のバイト順に `pool[r] < need[r]` のものがあれば、最初のものについて `FLOW_SHORT` を加えて止める。なければ `pool = pool − need + make`。
   すべての段の後、`pool`（0 の素材を除く）が `outputs` と等しくなければ `FLOW_END` を加えて止める。
4. 3 で理由があれば、ここで止める。
5. 展開した方法の段の数（§7.3 の `flatSteps` と同じ数え方）が `maxFlatSteps` を超えれば `TOO_COMPLEX`。
6. `a` が知っている定義のうち、`{place, inputs, outputs, steps}` が C1 のバイト列として等しいものがあれば `DUPLICATE`（最初のものの `defId`、`defId` のバイト順）。
7. `a` の `know` の行が `maxKnown` 以上なら `LIMIT`。

1 では全段を調べ、段ごとの理由をすべて集める。5〜7 は止めずに集める（同時に複数つきうる）。
同じ tick の研究の段階で先に採択された定義と `know` の行は、後に審査する提案から見える（審査は順に、作業コピーの上で行う）。

**Reason の形：** `{"code","step": IntString | null,"detail": 値 | null}`。

| `code` | `step` | `detail` |
|---|---|---|
| `NO_EVIDENCE`・`UNKNOWN_DEF`・`PLACE` | 段の番号 | null |
| `FLOW_SHORT` | 段の番号 | `{"resource","need","have"}` |
| `FLOW_END` | null | `{"left": pool}`（0 の素材を除いた袋。空なら `{}`） |
| `TOO_COMPLEX` | null | null（展開の数は、知らない先の定義の段の数を含むので示さない） |
| `DUPLICATE` | null | `{"def"}` |
| `LIMIT` | null | null |

**決定。**

- 理由がなければ `accepted`：`def` 行（`inventor = a`、`createdTick = T`）と `know[a, defId]`（`via:"invented"`、`contract: null`）を作り、`invention.def = defId`。経験 `accepted`。
- 理由があれば `rejected`：`reasons` に入れる。経験 `rejected`（`detail` は理由の配列）。

審査は提案の時点ではなく `decideTick` の状態で行う。審査中に行った実験の発見も根拠になる（ADD-001）。

### 8.3 秘匿の性質（規範）

審査の結果（採否・理由・`detail`）は、`a` の `finding` と `know` の行、`a` が知っている定義の行、提案の本文、規則束の定数だけで決まる。
法則の表・場所の質・他の身体の行は審査に使わない。知らない定義の中身を使う判定（流れ・展開の数）は、2 で止めることにより行わない。

### 8.4 `forget-v1`（忘れる）

`{"schema":"forget-v1","key":Id,"actor":Id,"def": DefId | null,"finding": Hex24 | null}`

- 受理の手続は §8.1 と同じ（inbox の `kind` は `"forget"`）。入場上限は v2 の数え上げだけ。
- 構造：`def` と `finding` のちょうど一方が null でない。`finding` は 16 進の小文字 24 文字。
- 機械権限：共通の条件。`know[actor, def]`（または `finding[actor, finding]`）の行がある。
- 効果：その行を消す。経験は書かない。

知識と発見の上限（`maxKnown`・`maxFindings`）が埋まっても、持ち主が空けられるようにする。教わった定義で枠を埋められても（§10）、取り戻せる。

## 9. 経験

経験の項目に `"research"` を加える：`{"kind":"research","event": 出来事,"invention": id | null,"def": id | null,"detail": 値 | null}`。
`Attention` に `"research"` を加える（9 項目。既定値 `"notify"`）。

| 出来事 | 時点 | `detail` | 水準 |
|---|---|---|---|
| `assayed` | `ASSAY` の実行 | `{"x","y","kind","grade"}` | `research` |
| `observed` | `EXPERIMENT` の実行 | `{"method","place","x","y","inputs","outcome","took","short","times","outputs","finding"}`（下の表） | `research` |
| `submitted` | `invent-v1` の受理 | `{"decideTick"}` | `research` |
| `accepted` | 研究の段階 | null（`def` に ID） | `research` を一段上げる |
| `rejected` | 研究の段階 | 理由の配列 | `research` を一段上げる |

**`observed` の `detail`。** `method` は op の方法、`place` は場所の種類、`x`・`y` は身体の位置、`inputs` は入れた袋（`X`）、`outcome` は §6.2 の結果。残りは結果ごとに次の値をとる。

| `outcome` | `took` | `short` | `times` | `outputs` | `finding` |
|---|---|---|---|---|---|
| `none`・`faint` | `[]` | `[]` | `"0"` | `{}` | null |
| `partial` | `active` | 不足の素材 | `"0"` | `{}` | null |
| `complete` | `[]` | `[]` | `n` | `n × L.outputs` | この観測に当たる発見の行の ID（新しく作った行でも、前からある行でも）。上限で作れなかったときは null |

## 10. 契約の `teach` 条項（知識を教える）

```
Term = … | {"kind":"teach","from":Id,"to":Id,"def":DefId,"after":IntString,
            "spec": null | {"place":K,"inputs":Bag,"outputs":Bag}}
```

- **構造**（`contract-v1`、組織の `offer` の `ContractBody`）：`from ≠ to`、ともに `parties` の要素。`0 ≤ after ≤ maxTicks`。`spec` は null か、§8.1 と同じ規則の `place` と定義の袋。資源の保存の式には関わらない。
- **機械権限**（申込）：`from`・`to` は `muse` 行を持つ person（組織は不可。M2 §12 の委任と同じく、`contract-v1` は機械権限で、組織の申込は実行で `NOT_AVAILABLE`）。
  申込の時点では、`from` が定義を知っているかを判定しない（他の身体の知識を探る手段にしない）。
- **成立の確認**（`phase3-rules-m1.md` §5.3 の a.2 の 2 の後に加える）：各 `teach` について、`know[from, def]` があり、`spec` が null か、定義の `{place, inputs, outputs}` と等しい。満たさなければ `failed`／`NOT_AVAILABLE`。
- **教える**（§5.3 の d を「期日の払いと教え」とし、`onDelivery`・`onBreach` がともに null の `pay` と、`teach` を、条項の順に扱う）：`open` の `teach` で `activeTick + after == T` のもの。
  - `from` と `to` がともに `active` で body があり、`T < body.end` でなければ `void`。
  - 教える時点では、`from` がまだ知っているかを判定しない。中身は成立の確認で確かめてある。成立の後に `from` が忘れても（§8.4）、約束は免れない。
  - `to` がすでに知っていれば `taught`（行を作らない）。
  - `to` の `know` の行が `maxKnown` 以上なら `void`。
  - そうでなければ `know[to, def]`（`via:"taught"`、`contract: cid`）を作り、`taught`。
- **状態**：`open` → `taught`／`void`。合意解約（b）では `open` の `teach` は `void`。
- **経験**：契約の項目 `taught`（全当事者、`detail: {"def","to"}`）。`void` は従来の `void` の項目。

申込を受けた当事者は、条項の `def`（ID）と `spec` だけを見る。`spec` を書くかは教える側が決める。`spec` があれば、成立の確認で中身が保証される。

- `def` は構造の検査で DefId の形式を確かめる（違反は `INVALID_DECLARATION`）。
- `pay` は `teach` の結果に結び付かない。`to` がすでに知っているとき、または `to` の `know` の行が `maxKnown` 以上のときも、払いは条項どおりに行われる（§17.1）。買う側は、申し込む前に自分の知識と空きを確かめる。

## 11. tick の段階（規範。この順に行う）

| 順 | 段階 |
|---|---|
| 1 | 日次処理（日の始まりの tick だけ） |
| 2 | job（order の stage、cancel） |
| 3 | 契約の段階 |
| 4 | 組織の段階 |
| 5 | **研究の段階**（§8.2） |
| 6 | 定型の段階 |
| 7 | 思考の段階 |

## 12. 契約の項目は身体ごとに 1 通（M2 の積み残し）

`phase3-rules-m1.md` §7 の「全当事者」に書く項目と、`phase3-rules-m2.md` §8.3 の組織の構成員への項目を、次の**書く先の列**に 1 通ずつ書く。

- `parties` の順に、身体ならその身体を、組織ならその時点の構成員を `members` の順に並べる。
- すでに列にある身体は加えない（最初に現れた位置に残す）。

当事者でもあり構成員でもある身体は、出来事ごとに 1 通だけ受け取る。水準は従来どおり（`offered` は一段上げる）。
当事者ごとの項目（`refunded`・`fulfilFailed`）は変えない。

**`offered` の書く先。** 申込者を除いた `parties` から同じ規則で列を作り、その後、申込者が身体ならその身体を列から除く。

- 身体 A が申込者で、A が当事者の組織 G の構成員でもあるとき、A は自分の申込の `offered` を受け取らない。
- 組織が申込者のとき、その構成員は、別に当事者として名がある場合だけ `offered` を受け取る（承諾が要るため）。

## 13. 公開と秘匿

- **法則と場所の質。** `law` の行と `site.grade` は、主体の観測（`observe`・`bodies`・場所の一覧）に現れない。主体は自分の `assayed`・`observed` の経験と `finding` の行からだけ知る。運営の読取り専用の監視は見てよい。
- **発見と提案。** `finding` と `invention` の行は、その身体の持ち主だけに見せる。委任された主体にも見せない（委任で見えるのは知覚と保有だけ。`phase3-rules-m1.md` §6）。
- **定義。** `def` の行は、その定義を知る身体の持ち主だけに見せる。見せる列は `defId`・`nameB64`・`place`・`inputs`・`outputs`・`steps` だけ。
  `inventor`・`createdTick`・`invention`・`methods`・`flatSteps` は、発明した身体の持ち主だけに見せる（再び教わった者に、元の発明者と時期、知らない先の定義の方法を見せない）。
  `use` の段の先の定義は、それを知らなければ ID だけ。知っていれば、その定義の見せる列。
  発明者の列は、読み手の身体のどれかがその定義を知っている場合に限って加える。発明した身体の持ち主でも、どの身体も知らなくなれば（忘れた後など）、定義そのものが見えない。
- 見せない行の照会は、存在しない行と同じ答え（`NOT_AVAILABLE`）。
- `APPLY` で知らない定義は、定義の有無によらず `NOT_AVAILABLE`。
- `teach` の申込は、`from` の知識を判定しない（§10）。

## 14. golden とシナリオ

g2 のシナリオと golden はすべて g2 version 10／r14 で作り直す。g1 の 14 件は変えない。

- `genesis` に `laws` と `grades` を加える。
  - `laws`：`"m,k"`（例 `"heat,mine"`）→ `law` の行。反応のない組は載せない。
  - `grades`：`"x,y"` → `grade`（全 `site`）。
- `final` に、`orgs`・`proposals` の後に次を加える。
  - `findings`：`actorId` → `findingId` → `finding` の行。行のない身体は載せない。
  - `inventions`：`inventionId` → `invention` の行。
  - `defs`：`defId` → `def` の行。
  - `knows`：`actorId` → `defId` → `know` の行。行のない身体は載せない。
- object の並びは C1 の正規化に従う。行は表の中身そのまま（列を省かない）。

| 名前 | 確かめること |
|---|---|
| `g2-law-genesis`、`-a`・`-b`・`-c` | §4 の生成：G2 と、`lawPerMille`・`lawLossPerMille`・`maxLawQty` を変えた小さな世界 3 件（1 シナリオに 1 世界）。`oq` を下げる場合と、反応がなくなる場合を含む |
| `g2-assay` | 畑・森・鉱山での `assayed`。中心と場所のないセルで `NOT_AVAILABLE`。`PACE`・`EXHAUSTED`・疲労の増加 |
| `g2-experiment` | 4 つの結果（`none`・`faint`・`partial`（`short` が空の場合を含む）・`complete`（`n ≥ 2` を含む））。消費と台帳 `sinks.experiment`。発見の行の重複なし。`INSUFFICIENT`。同じ stage の後の op が失敗すれば発見も経験も残らない |
| `g2-invent` | 1 段の発明の `accepted`。`NO_EVIDENCE`、`FLOW_SHORT`、`FLOW_END`、`DUPLICATE`、`LIMIT`（`maxKnown` を小さくできないので、多数の発明で）。`use` の段の合成と `UNKNOWN_DEF`・`PLACE`。審査中の実験が根拠になる。`decideTick`。身体の終わりで `abandoned`。`BUSY` |
| `g2-apply` | `APPLY` の成功と台帳 `transform`（入力と出力に同じ素材がある定義を含む）。知らない定義・場所の種類の違いで `NOT_AVAILABLE`。質が足りず `NO_REACTION`。素材がなければ質によらず `INSUFFICIENT`。`work` の権限だけの受け手の `APPLY` は受理で `NOT_AVAILABLE` |
| `g2-forget` | 定義と発見を忘れる。忘れた定義の `APPLY` は `NOT_AVAILABLE`、`def` の行は残る。ない行は `NOT_AVAILABLE`。忘れた後に `LIMIT` が解ける |
| `g2-teach` | `pay` と `teach` の交換。`from` が知らない、`spec` が違う → 成立で `failed`。すでに知っている → `taught`。合意解約で `void`。`after > 0` |
| `g2-contract-items-once` | 組織の契約で、当事者でもある構成員が各出来事を 1 通だけ受け取る |

## 15. 性質試験

- `law` の行と `site.grade` は Genesis の後に変わらない。各法則は §4.2 の性質を満たす（出力 1 種、入力に含まれない、`tools` が入力にない、`worth(outputs) ≤ worth(inputs)`、中心は `minGrade = 0`）。
- 台帳の不変条件（§4.4）が各 commit の後で成り立つ。
- 各定義について `worth(outputs) ≤ worth(inputs)`、`flatSteps ≤ maxFlatSteps`、`methods` の各方法で `law[m, place]` がある。
- 定義の `use` は先に作られた定義だけを指す（循環がない）。
- 各身体の `know` の行は `maxKnown` 以下、`finding` の行は `maxFindings` 以下。`know` は既存の `def` だけを指す。
- **秘匿の差分試験。** 身体 `a` の審査の結果は、他の身体の `finding`・`invention`・`know` の行、`a` が知らない `def` の行、`law` の行、`site.grade` を変えても変わらない（`a` の根拠を保つ範囲で）。
- **NPC の世界の水準。** 生成器の版が変わると `genDigest` が変わり、地図と NPC の draw もすべて変わる（`phase2-rules-m4.md` の裁定と同じ）。r13 との一致は求めない。
  代わりに、較正（`phase2-economy.md` §8）と同じ計測（seed 1〜9 × 3 年）で、崩壊と死亡の数が同じ水準であることを報告する。NPC の判断は `law`・`grade` を読まない。

**計測の結果（2026-12-15）。**

| 項目 | 結果 |
|---|---|
| 崩壊（年の初めの半分を下回った集落の年） | 81 中 0 |
| 死亡 | 0 |
| 飢えた集落の日 | 0 |
| 台帳の均衡 | 全 seed で成立 |
| 3 年後の人口 | 102〜146 |

- 人口の伸びは g2 version 9 の地図より小さい。木材の採取は 3 年で 57〜3,848 で、多くが道具の製作に使われ、出生に回るのは 55〜595 である。
- 原因は地図である（規則ではない）。r14 の規則のまま `genDigest` だけを version 9 に戻した計測（seed 1〜3）では、次の値になり、以前の水準に戻った。
  - 木材の採取：4,228〜6,065
  - 出生に回った木材：630〜1,450
  - 3 年後の人口：128〜203
  - 死亡：0
- 基準 fixture の seed 1 の地図では、森は 5 か所しかなく、すべて s/2 の近くにある。seed 5 では森からほとんど採れない（57）。
- 地図しだいで人口の伸びが大きく変わる脆さは、経済の課題として扱う（`phase2-economy.md` §6・§8）。法則には木材を生む反応が世界あたり平均 2.9 個あり（§4.3）、主体が見つければ木材の不足を補える。

## 16. 入口（設計担当の方針。規範ではない）

- `act` の op に `ASSAY`・`EXPERIMENT`・`APPLY` を加える。
- 道具：`invent`（`invent-v1`）、`get_research`（自分の身体の発見・提案・知っている定義）、`get_definition`（知っている定義の中身）。
- 契約の道具に `teach` の条項。自分の身体を `from` とする `teach` に旗は要らない（身体を渡すわけではない）。
- 観測の応答に `grade` を出さない（AC-14 の試験に加える）。
- 道具 `forget`（`forget-v1`）。
- Skill に `references/research.md`：方法・場所・価値表、実験の読み方（`none`・`faint`・`partial`・`complete`）、審査の理由と直し方、`teach` で売る・贈る型。
  売るときは `teach` と `pay` をともに `after 0` にすると、成立の tick に交換が同時に起きる（`after > 0` では、教える側が死ぬと払いだけが済む）。
- **試験の世界。** 主体が参加する試験の世界は、記録に残さない乱数の seed で作る（§4.3）。参加者に、リポジトリの算法や fixture を読ませない。
  試験キットの `start --seed random` は、seed を運営の記録（`trial.json`）と世界の DB にだけ残し、標準出力にも Muse に渡すものにも出さない。`report --laws` のときだけ、運営に法則と質を見せる。
- `get_research` の対象は既定で今の身体。`actor` で、同じ主体の昔の身体も指せる（`get_experience` と同じ）。提案は、審査中のものすべてと、決着したものを新しい順に既定 20 件まで返す（`max` で 1〜200 件）。古いものは `older` を次の `before` に渡してたどる。
  1 件の提案は `get_invention` で引く（提案した身体の持ち主だけ。それ以外は存在しない ID と同じ `NOT_AVAILABLE`）。
- `rules` の話題 `research` は公開の L1（§3）と、その世界の `reviewTicks`・`reviewPerStep` を示す。法則の生成の Parameters（`lawPerMille`・`lawLossPerMille`・`maxLawQty`）は示さない。秘密ではないが、探索の手掛かりを増やさない。
  場所の質と必要な質の範囲（0〜9、§4.1・§4.2）は示す。`faint` の後に、どこまで質の高い場所を探せばよいかを判断できるようにするため（実地試験 3 で、質 6 の場所でも `faint` が続き、上限が分からなかった）。
- `incarnate` した身体は素材も貨幣も持たずに始まる。研究の前に、`WORK` などで素材を得る必要がある。

## 17. 裁定記録

### 17.1 実装前の設計レビューで決めたこと

独立したレビュー（実装の前）の指摘を本文に入れた。無から資源を作る道と、審査を法則の探索に使う道は見つからなかった。

| 指摘 | 決定 |
|---|---|
| 知識と発見の上限が一度埋まると戻せず、教えることで他者の枠を埋められる | `forget-v1`（§8.4）を加える |
| `work` の委任の受け手が `APPLY` で持ち主の穀物を使い切れる | `APPLY` を労働の計画に入れない（§6） |
| 生成器の版を上げると地図も変わり、r13 との一致は確かめられない | 多 seed の計測で水準を比べる（§15） |
| `APPLY` の失敗の理由で、素材なしに場所の質を探れる | `INSUFFICIENT` を `NO_REACTION` より先に判定する（§6.1） |
| 定義の行から、元の発明者・時期・知らない先の定義の方法が漏れる | 知る者に見せる列を限る（§13）。`TOO_COMPLEX` の `detail` を null にする |
| 死んだ身体の審査中の提案が `BUSY` の枠を占める | 生きている身体の提案だけを数える（§8.1） |
| seed から法則を計算できる | 試験の世界は記録に残さない seed で作る（§4.3、§16） |
| `observed` の中身、golden の形、`offered` の宛先、`APPLY` の記帳の順が曖昧 | 明記した（§9、§14、§12、§6.1） |
| `teach` の払いを教えたことに結び付けられない | 条件付きの払いは加えない。`after 0` の同時交換を Skill で示す（§16） |

### 17.2 相互照合の裁定

TypeScript の核と Python の参照実装を、たがいのコードを読まずに規範だけから書いた。

- g2 の 76 件（新しいシナリオ 11 件を含む）で、genesis・final・各 step が完全に一致した。g1 の 14 件は変わらない。
- 不一致は 0 件。
- 両者が挙げた曖昧な点は、すべて同じ読みだった。golden に場面がない点も、コードで同じ読みであることを確かめた。
- 次の読みを採り、本文に書き足した。

| 点 | 裁定 | 本文 |
|---|---|---|
| 審査の理由 5〜7 は集めるか | 止めずに集める。1 は全段の理由を集め、3 の `FLOW_SHORT` は最初の 1 件で止める | §8.2 |
| 同じ tick に審査する複数の提案 | 先に採択された定義と `know` は、後の提案から見える | §8.2 |
| 教える時点で `from` がまだ知っているか | 判定しない。成立の後に忘れても約束は免れない | §10 |
| `to` がすでに知っているとき | `taught` の項目を書き、既存の `know` の行は書き換えない | §10（元から） |
| 払いと教えの結び付き | 結び付けない。`to` が知っている・上限のときも払いは行われる | §10 |
| `know.tick` | 発明は決定の `T`、教えは教えた `T` | §7.4 |
| `submitted` の項目の tick | 受理時の時計（`E − 1`）。`openedTick` は `E`（M2 の提案と同じ） | §8.1（M2 §5.8 に従う） |
| 台帳の値域 | `NOT_AVAILABLE`。表の判定のすべての後 | §6.1 |
| 名前の検査 | 正しい UTF-8 であることも求める | §8.1 |
| `teach` の `def` の形式 | 構造で検査し、違反は `INVALID_DECLARATION` | §10 |
| `observed`・`assayed` と `order` の項目の順 | stage の適用のときに書くので、同じ身体の `order` の項目より先 | §6.1（元から） |
| 発明者の列の見え方 | 読み手の身体のどれかが知っている場合だけ。忘れた後は定義そのものが見えない | §13 |
| `use` の先の定義を知っているとき | その定義の見せる列を見せる | §13 |
| `g2-law-genesis` の件数 | 1 シナリオに 1 世界。`-a`・`-b`・`-c` を加える | §14 |
| 法則が取らない素材を実験に入れたとき（設計の注記） | 文面どおり、`complete` の発見の `inputs` は入れた袋全体。その発見を根拠にした方法の段は、働かない素材も消費する。価値は減る側なので §15 は保たれる。Skill で、反応に要る素材だけで確かめ直すよう勧める | §6.2・§7.1（元から） |
