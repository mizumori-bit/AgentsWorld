---
artifact: phase1_rules_m3
status: NORMATIVE（Phase 1 M3 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md, phase1-rules-m2.md
language: ja
---

# Phase 1 M3 規範 — 市場・価格・信念・運搬（生成器 g2 version 3、規則束 r5）

M2（`phase1-rules-m2.md`）の世界に、集落の市場と、NPC の価格の記憶（信念）と、集落間の運搬を加える。
本書に書いていないことは M2・M1・v2 に従う（M2 §11・M1 §10 の裁定を含む）。g2 version 2／r4 のコードは残さず置き換える。

正本との対応：経済は資源の生産・加工・輸送・消費の循環（ECO-01）、組織は共通 Actor で正式な規則を定型実行する（GOV-01・02）、
主体の認識は主体ごと（INFO-06）、情報は経路に沿って伝わる（INFO-08）、困難と機会は世界の状態から生じる（DYN-06）。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"3"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r5","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r5","version":"2"})` |

registry の族は g1 → r2、g2 version 3 → r5。g2 version 2 と r4 は未登録。

## 2. Parameters `g2-params-v3`

`g2-params-v2` に次を加える（schema 名 `"g2-params-v3"`）。基準 fixture G2 の値：

```json
"market":{"coin":"200",
          "stock":{"grain":"40","ore":"10","tools":"4","wood":"20"},
          "target":{"grain":"40","ore":"10","tools":"4","wood":"20"},
          "price":{"grain":"2","ore":"6","tools":"30","wood":"4"},
          "priceMin":"1","priceMax":"1000","bidPerMille":"900","maxTradeQty":"10"},
"keep":{"grain":"8","ore":"1","tools":"1","wood":"2"}
```

`laws` に `"stepCost":"15"` を加える（効用の距離係数。M2 §6.5 の `15` をこの値に置き換える）。

制約：`market` の 4 つの資源の組（`stock`・`target`・`price`）と `keep` はちょうど `grain`・`ore`・`tools`・`wood` をキーに持つ。
`target` の各値 ≥ 1、`1 ≤ priceMin ≤ price の各値 ≤ priceMax`、`1 ≤ bidPerMille ≤ 1000`、`maxTradeQty ≥ 1`、`stepCost ≥ 0`。
資源ごとの Genesis 合計（集落の在庫と貨幣を含む）が値域内。

## 3. 生成の追加

- 集落の組織 actor `s/k` の `capabilities` は `["trade","transfer"]`。残高は `coin = market.coin`、`grain`・`ore`・`tools`・`wood` は `market.stock` の値。
- person の `capabilities` は `["craft","move","trade","transfer","work"]`。
- state 表 `market`、キー `"s/k"`：`{"settlementId","prices":{"grain","ore","tools","wood"}}`。初期値は `market.price`。
- control 表 `belief`、キー `[actorId, settlementId]`：`{"actorId","settlementId","x","y","prices":{…},"bidDepth":{…},"askDepth":{…},"seenAt"}`。
  Genesis では内部の NPC（`controller == "internal"`）ごとに、自分の `home` の集落について 1 行（中心の座標、初期価格、`seenAt:"0"`）。
- 表集合：state に `market`、control に `belief` を加える。

## 4. 価格

- 売値（市場が売る価格）`ask(s, r) = market[s].prices[r]`。
- 買値（市場が買う価格）`bid(s, r) = max(1, ask(s, r) × bidPerMille div 1000)`。
- 深さ（市場が公開する取引可能量）：買いの深さ `bidDepth(s, r) = coin_s div bid(s, r)`（市場が今買える数量）、売りの深さ `askDepth(s, r) = r_s`（市場の在庫）。
  `coin_s`・`r_s` は集落 actor `s` の残高（行がなければ 0）。

## 5. 作用（r5）

M2 の作用に 2 種を加える。`r` は `grain`・`ore`・`tools`・`wood` のいずれか（`coin` は不可）、`1 ≤ qty ≤ maxTradeQty`。これ以外は受理時に `INVALID_DECLARATION`。

```
Op = … | {"kind":"SELL","resource":r,"qty":IntString} | {"kind":"BUY","resource":r,"qty":IntString}
```

body の位置が `settlement` 表のいずれかの中心 `(x, y)` と一致するとき、その集落 `s` の市場と取引する。作業コピー上で上から順に判定する。

| op | 判定（最初に該当した理由で失敗） | 成立時の変更 |
|---|---|---|
| `SELL` | actor が `"trade"` を持たない／body がない／集落の中心にいない → `NOT_AVAILABLE`。actor の `r < qty` → `INSUFFICIENT`。市場（`s` の残高）の `coin < bid × qty` → `MARKET_EMPTY` | actor：`r −= qty`、`coin += bid × qty`。市場：`r += qty`、`coin −= bid × qty` |
| `BUY` | 同じ 3 条件 → `NOT_AVAILABLE`。actor の `coin < ask × qty` → `INSUFFICIENT`。市場の `r < qty` → `MARKET_EMPTY` | actor：`coin −= ask × qty`、`r += qty`。市場：`r −= qty`、`coin += ask × qty` |

どちらも移転であり台帳を動かさない。値域超過は `NOT_AVAILABLE`（他の判定の後）。`MARKET_EMPTY` は終端理由に加わる（receipt の中身、CLI 終了値 0）。
成功した SELL・BUY は `fatigue` を増やさない。価格は op の実行時点の `market` 行の値（同じ tick の先行する取引で変わらない。価格が変わるのは §6 だけ）。

## 6. 日次の価格調整

日次処理（M1 §7、M2 §4）の食事と疲労の回復の後、同じ Δ の中で、集落を `settlementId` のバイト順、資源を `grain`・`ore`・`tools`・`wood` の順に処理する。
`I` を市場の在庫（集落 actor の残高）、`G = target[r]`、`p = 現在価格` として：

```
I < G :  p' = min(priceMax, p + max(1, p × (G − I) div (10 × G)))
I > G :  p' = max(priceMin, p − max(1, p × (I − G) div (10 × G)))
I = G :  p' = p
```

## 7. 思考の拡張

### 7.1 知覚の追加

- 窓の中に中心がある集落の、市場の現在価格（`ask`・`bid`）と深さ（`bidDepth`・`askDepth`）。
- 自分の `belief` 行すべて（自分の記憶。他の NPC の信念は知覚に含まれない）。
- 地図の全セルの地形と通行可否（地理は共有の知識とする）。他の actor の位置・残高は従来どおり含まれない。

### 7.2 信念の更新

考える NPC は、判断の前に、窓の中に中心がある各集落 `s` について `belief[actorId, s]` を
`{"x","y","prices": 現在の ask,"bidDepth": {…},"askDepth": {…},"seenAt": T}` に書き換える（行がなければ作る）。
Genesis の home の信念は、初期価格と Genesis 時点の深さを持つ。

**失敗からの学習。** `mind` 行に `"lastOrder": null | orderId` を加える（Genesis では null。心の order を作ったときにその ID を入れる）。
思考の始め、窓の中の信念を書き換える**前に**、`lastOrder` が終端していて理由が `MARKET_EMPTY` なら、その order の最後の op（`SELL r` または `BUY r`）と、
その op を実行する予定だった集落 `s`（計画の最終位置にある中心）について、`SELL` なら `belief[actorId, s].bidDepth[r] = "0"`、`BUY` なら `askDepth[r] = "0"` とする（`seenAt` は変えない）。
その後 `lastOrder = null`。窓の中の信念の書き換えはこの後に行うので、市場が窓の中にあれば現在の深さで上書きされる。
（NPC は自分の命令の結果を知る。正本 PILOT-04「実際の実行結果を記録する」。出発前の仮実行で失敗した遠くの市場への計画を、毎 tick 作り直さないための規則）窓の外の集落の行は変えない。
判断は更新後の信念を使う。信念の更新は考えた NPC だけに起きる（考えない tick には更新しない）。

### 7.3 移動距離

- 窓の中の場所（M2 の採取・伐採・採掘・製作）は M2 §6.3 の窓内の幅優先探索の歩数。
- 信念にある集落の中心へは、**地図全体**の通行可能なセルをたどる 4 近傍の幅優先探索（近傍の順序は M2 §6.3 と同じ）の歩数 `travel(s)`。到達できなければ候補にしない。

### 7.4 追加の候補

M2 §6.5 の候補に次を加える。`ask_b(s, r)`・`bid_b(s, r)` は信念の価格から §4 の式で求めた値。`hold_r` は自分の保有。`t = traits.thrift`。

| 候補 | キー | 成立条件 | 効用 `U` | 作用 |
|---|---|---|---|---|
| 余剰を売る | `"sell:r:s"` | `s` の信念がある、`q ≥ 1` | `150 + (bid_b(s,r) × q) div 2 + 10 × t − stepCost × travel(s)`、`q = min(hold_r − keep[r], maxTradeQty, bidDepth_b(s,r))`（`hold_r ≤ keep[r]` なら候補なし） | `SELL r q` |
| 食料を買う | `"buygrain:s"` | `grain < 3`、`s` の信念がある、`q ≥ 1` | `F + 100 − stepCost × travel(s)`、`q = min(4, maxTradeQty, askDepth_b(s,grain), coin div ask_b(s,grain))` | `BUY grain q` |
| 道具を買う | `"buytools:s"` | `tools == 0`、`coin ≥ ask_b(s,tools)`、`askDepth_b(s,tools) ≥ 1`、`s` の信念がある | `700 − stepCost × travel(s)` | `BUY tools 1` |
| 転売のために買う | `"trade:r:s:u"` | `s ≠ u`、両方の信念がある、`π = bid_b(u,r) − ask_b(s,r) ≥ 1`、`q ≥ 1`、`D(s,u)` が到達可能 | `100 + 5 × π × q + 20 × t − stepCost × (travel(s) + D(s,u))`、`q = min(maxTradeQty, coin div ask_b(s,r), askDepth_b(s,r), bidDepth_b(u,r))`。`D(s,u)` は信念にある 2 つの中心の間の地図全体の歩数 | `BUY r q`（`s` で） |

`bidDepth_b`・`askDepth_b` は信念に記録した深さ。M2 §6.5 の 5 種の効用の `15` は `stepCost` に置き換える。並べ方・draw・命令の組み立て・上限への切り詰めは M2 §6.6〜§6.7 のとおり（目的地は集落 `s` の中心、作用は表の列）。
### 7.5 転売の意図

control 表 `mind` の行に `"intent": null | {"resource","from","to","untilTick"}` を加える（Genesis では null）。

- 思考で `trade:r:s:u` を選び、心の order が作られたら（切り詰めで休みになった場合は作られない）、
  `intent = {"resource": r, "from": s, "to": u, "untilTick": T + ticksPerDay + ticksPerStep × (travel(s) + D(s,u))}` とする。
- 思考の始め（信念の更新の後、候補の列挙の前）に、`intent` があり、`hold_r == 0` または `T > untilTick` なら `intent = null` とする。
- `intent` があるとき、その資源 `r` の「余剰を売る」は `sell:r:to` だけが候補になり、数量は `keep` を差し引かない：`q = min(hold_r, maxTradeQty, bidDepth_b(to, r))`。
  「転売のために買う」は、どの資源についても候補にしない（運ぶ荷は一度に一つ）。ほかの候補は通常どおり。

## 8. golden の追加

`final` に `markets`（settlementId → `{"prices"}`）と `beliefs`（actorId → settlementId → `{"prices","seenAt","x","y"}`）を加える。
深さ・意図・`lastOrder` は golden の `final` には載せない（control root に含まれる）。

## 9. 相互照合シナリオ（M3）

M2 の g2 シナリオは g2 v3 で作り直す（意図は同じ）。加えて：

| 名前 | 内容 |
|---|---|
| `g2-market-basic` | 主体の命令で SELL・BUY。買値と売値、`INSUFFICIENT`・`MARKET_EMPTY`・中心以外の `NOT_AVAILABLE`、`coin` の取引の拒否 |
| `g2-market-price` | 日次の価格調整：在庫不足で上がる・余剰で下がる・`priceMin`／`priceMax` で止まる・目標と等しければ動かない |
| `g2-belief` | 窓の中の市場だけが信念を更新する。古い信念に基づいて行動し、着いてから新しい価格を見る |
| `g2-mind-trade` | NPC が余剰を売る、穀物を買う、道具を買う |
| `g2-arbitrage` | 2 つの集落の価格差を知る NPC が、安い方で買い、高い方へ運んで売る |
| `g2-year-small` | 小さな世界で 1 年。市場を含めて外部主体なしで進む |

## 10. 性質試験

- 資源の保存（貨幣を含む 5 種）。各市場の在庫と貨幣は負にならない。価格は `[priceMin, priceMax]` に入る。
- 知覚の境界：考える NPC の知覚（§7.1、M2 §6.2）の外だけが異なる二つの状態から、同じ信念の更新と同じ命令が作られる。他の NPC の信念は知覚の外。
- 信念の時刻：`seenAt ≤ T`、窓の外の集落の信念は書き換わらない。
- 決定論：G2 を世界の 1 年進めて 2 回の root が一致（TypeScript の核）。

## 11. 裁定記録（M3 の相互照合より）

TypeScript／Python の独立実装が g2 の 27 シナリオで一致した。両者の指摘と、TypeScript の核で世界の 1 年を進めた観測への裁定：

| 論点 | 裁定 |
|---|---|
| 空回り（世界の 1 年で、注文 68 万件の 99% 超が `MARKET_EMPTY` の再試行） | 市場の取引可能量が知覚になく、同じ知覚から同じ失敗する命令を毎 tick 作っていた。§4 に市場が公開する深さを加え、知覚（§7.1）・信念（§7.2）・候補の数量（§7.4）に使う。市場の前に立つ NPC は今の深さで判断する |
| 転売品の扱い（参照実装の指摘） | 運ぶ前に買った市場で売り戻しうる。§7.5 の短期の意図を加える |
| `buygrain` の数量 | `min(4, maxTradeQty, 売りの深さ)`。心の order も `maxTradeQty` を超えない |
| 市場の候補の経路 | 信念にある集落の中心への計画は、`travel(s)` を定める地図全体の幅優先探索の経路でつくる（中心が窓の中でも）。窓内の候補（採取・伐採・採掘・製作）は窓内の経路のまま |
| `D(s,u)` が到達不能 | その転売の候補はない |
| 窓の外の集落の中心 | 自分の信念を通してだけ知る |
| 信念の更新 | 休む場合・切り詰めで休む場合も、判断の前に窓の中の信念を書き換える。座標は `settlement` 行から。外部の身体は信念を持たない |
| 候補の資源 | 売買・転売の候補の `r` は `grain`・`ore`・`tools`・`wood`（`coin` は対象外） |
| 途中の演算 | 中間値は任意精度の整数で計算し、記録する値だけが値域内であればよい |
| Parameters | `market` のキーは `coin`・`stock`・`target`・`price`・`priceMin`・`priceMax`・`bidPerMille`・`maxTradeQty` の 8 つ。`keep`・`market.coin`・`market.stock` は 0 以上。`priceMin ≤ priceMax` |
| 組織の `trade` 能力 | 市場の側の判定には使わない（組織は命令を受けない） |
| 日次の価格調整の在庫 | 食事・疲労の回復の後の在庫（組織は食べない） |
| 基準 fixture の較正 | 初期在庫を目標量と同じにする（`stock` = `target`）。初期在庫が目標の半分だと価格が毎日上がり続けた（観測） |
| 1 年の決定論 | TypeScript の核で実施。参照実装は `g2-year-small` の 2 回の実行で代替 |
| 観測（合否ではない） | 市場の貨幣は NPC への買い取りで数週間のうちに尽き、集落間の運搬は 1 年で 0 件。背景人口の消費（M4）がない間、貨幣は市場から NPC へ一方向に流れる。M4 の設計の入力とする |

### 11.1 追加の裁定（深さの導入後の相互照合より）

| 論点 | 裁定 |
|---|---|
| 遠くの市場への計画の空回り（参照実装が再現） | 深さは窓の中の市場にしか効かない。古い信念で遠くの市場へ売りに行く計画は、出発前の stage 0 の仮実行で `MARKET_EMPTY` になり、NPC は近づけないので信念を更新できず、毎 tick 同じ計画を作った。§7.2 の「失敗からの学習」を加える |
| 切り詰めで休みになった転売の選択 | 意図を設定しない（order がないので運ぶ荷もない）。両実装の読みが分かれていた（golden はこの場面を含まない） |
| 意図の枠 | 一つ。意図がある間はどの資源の転売も候補にしない |
| 意図の期限 | 移動距離に合わせる：`T + ticksPerDay + ticksPerStep × (travel(s) + D(s,u))` |
| `buygrain` の数量 | 払える数量まで減らす（`coin div ask` を含めた最小値）。3 単位しか払えない飢えた NPC も買える |
| 規則束の切替と意図 | 切替は意図を変えない（意図を変えるのは思考だけ） |
| 意図と穀物の購入 | 穀物の意図があっても `buygrain` は候補になる |
| 学習の対象の集落 | 計画の最終位置（最後の MOVE の行き先、MOVE がなければ自分の位置）と座標が一致する、自分の信念の行。行がなければ何も学ばない（行を作らない） |
| `lastOrder` の消去 | 思考のたびに必ず null にし、その思考で order を作ったらその ID を入れる |
| 学習は資源ごと | `MARKET_EMPTY` の売りで 0 にするのは失敗した資源の `bidDepth` だけ（貨幣不足は市場全体に効くが、ほかの資源は遠くからもう一度ずつ失敗しうる）。受け入れる |
| 学んだ 0 の解消 | 市場が窓に入ったときの書き換えだけ。市場が後で回復しても、窓に入らない NPC は知らない。情報の伝播は M4 で扱う |
| 意図の期限の余裕 | 移動だけの order ごとの思考の 1 tick は数えない。日が短く長い旅では途中で切れうる。受け入れる |
| 観測（TypeScript の核、世界の 1 年） | 空回りは解消（`MARKET_EMPTY` は 3,058 件中 7 件）。ただし全 NPC が 1 年間で自分の集落の市場しか知らず、転売は 0 件。集落 0 は穀物在庫 0・価格 215 で NPC が空腹、他の集落では価格 1。市場の貨幣は 30〜84 日で尽きる。情報の伝播と貨幣の循環は M4 で扱う |

