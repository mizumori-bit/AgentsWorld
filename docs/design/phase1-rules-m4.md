---
artifact: phase1_rules_m4
status: NORMATIVE（Phase 1 M4 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md, phase1-rules-m2.md, phase1-rules-m3.md
language: ja
---

# Phase 1 M4 規範 — 背景人口・人頭税・噂の伝播（生成器 g2 version 4、規則束 r6）

M3（`phase1-rules-m3.md`）の世界に、集落ごとの統計上の背景人口と、貨幣を集落へ戻す人頭税と、集落間を遅れて伝わる価格の噂を加える。
本書に書いていないことは M3・M2・M1・v2 とそれらの裁定に従う。g2 version 3／r5 のコードは残さず置き換える。

## 0. 目的（M3 の観測から）

M3 で世界の 1 年を進めた観測（M3 §11.1）では、(1) 市場の貨幣が NPC への買い取りで 30〜84 日のうちに尽き、以後は誰も売れない、
(2) どの NPC も自分の集落の市場しか知らず、集落間の運搬が 0 件、(3) 集落の間で穀物の価格に 1 と 215 の差があっても何も起きない、だった。
M4 は、これらを特定の結果へ誘導せず、因果の経路として閉じる（正本 DYN-01〜07、ECO-01、INFO-08、NPC-01・03、SAFE-07）。

- 背景人口（Social LOD L0）は市場の穀物を食べる。満ち足りれば増え、飢えれば減り、穀物の多い集落へ移る。
- 人頭税は、NPC が持つ貨幣を集落の市場へ戻す。
- 噂は、集落間の距離に応じた遅れで、他の集落の価格を市場の掲示板へ運ぶ。市場に立つ NPC は掲示板から遠くの市場を知る。

均衡・事件数・特定の人口は合否にしない。合否は保存則・決定論・知覚の境界・記録の完全性。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"4"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r6","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r6","version":"2"})` |

registry の族は g1 → r2、g2 version 4 → r6。g2 version 3 と r5 は未登録。

## 2. Parameters `g2-params-v4`

`g2-params-v3` に次を加える（schema 名 `"g2-params-v4"`）。基準 fixture G2 の値：

```json
"population":{"start":"100","max":"100000","grainPerMille":"40",
              "birthPerMille":"20","birthEveryDays":"30",
              "starveDays":"3","deathPerMille":"50",
              "migrateDays":"5","migratePerMille":"100"},
"tax":"1",
"rumour":{"cellsPerDay":"10"}
```

制約：すべて `IntString`。`birthEveryDays ≥ 1`、`starveDays ≥ 1`、`migrateDays ≥ 1`、`deathPerMille ≤ 1000`、`migratePerMille ≤ 1000`、`start ≤ max`。ほかは 0 以上。
`cellsPerDay = 0` は噂を無効にする（§7 を行わない）。`count × max × max(grainPerMille, birthPerMille, 1000)` が値域内。

## 3. 生成の追加

- state 表 `population`、キー `"s/k"`：
  `{"settlementId","count": start,"hungerDays":"0","birthAcc":"0","births":"0","deaths":"0","migratedIn":"0","migratedOut":"0"}`。
- control 表 `board`、キー `[host, about]`（`host`・`about` は settlementId、`host ≠ about`）：
  `{"host","about","x","y","prices":{…},"bidDepth":{…},"askDepth":{…},"seenAt"}`。Genesis では行なし。
- 表集合：state に `population`、control に `board` を加える。

**人口の不変条件**：全 commit の後で、`Σ count = Σ start + Σ births − Σ deaths`、かつ `Σ migratedIn = Σ migratedOut`（和は全集落）。

## 4. 日次処理の順序

日次処理（M1 §7、M2 §4、M3 §6）は、同じ 1 件の Δ（と commit の `control`）の中で、次の順に行う。

1. NPC の食事（M1 §7）
2. NPC の疲労の回復（M2 §4）
3. **人頭税**（§5）
4. **背景人口**（§6）
5. 価格の調整（M3 §6）。在庫は 1〜4 の後の値
6. **噂**（§7）。control 領域の `board` 行だけを変える

## 5. 人頭税

person の actor を `actorId` のバイト昇順に（M1 §7 と同じ対象：`kind == "person"`・`status == "active"`）、
`npc.home` の集落 actor へ `coin` を `tax` だけ移す。本人の `coin < tax` ならその日は払わない（借りは記録しない）。台帳は動かない（移転）。

## 6. 背景人口

集落を `settlementId` のバイト順に処理する。`P` を集落の `population` 行、`g` を集落 actor の `grain`、`d = day(T)`（その日）とする。

1. **食事**：`need = (P.count × grainPerMille + 999) div 1000`（切り上げ。1 人でもいれば 1 以上）、`eat = min(need, g)`。集落 actor の `grain −= eat`、台帳 `grain.sinks.eat += eat`。
   `eat < need` なら `P.hungerDays += 1`、そうでなければ `P.hungerDays = 0`。
2. **死亡**：`P.hungerDays ≥ starveDays` かつ `P.count ≥ 1` なら `k = min(P.count, max(1, P.count × deathPerMille div 1000))`、`P.count −= k`、`P.deaths += k`。
3. **出生**：`P.hungerDays == 0` かつ `d mod birthEveryDays == 0` かつ `P.count ≥ 1` なら、`P.birthAcc += P.count × birthPerMille`、`b = min(P.birthAcc div 1000, max − P.count)`、
   `P.birthAcc = P.birthAcc mod 1000`、`P.count += b`、`P.births += b`（端数を繰り越すので、小さな人口も間隔を重ねれば増える）。
4. **移住**：`P.hungerDays ≥ migrateDays` なら、`m = P.count × migratePerMille div 1000` とし、`m ≥ 1` のとき移住先を選ぶ：
   自分以外の集落のうち、その時点の集落 actor の `grain` が自分の `grain` より多いもの。複数なら `grain` の多い順、同じなら `settlementId` のバイト順で先頭。
   なければ移住しない。移住先 `u` があれば `m = min(m, max − u.count)` とし、`P.count −= m`、`P.migratedOut += m`、`u` の `count += m`、`migratedIn += m`。移住した人々は移住先の当日の食事には加わらない（`u` の処理が後でも、`u` の食事は移住前の `count` を使う。§6 の 1〜4 は全集落の 1 を先に済ませてから 2〜4 を行う）。

**順序の確定**：全集落の 1（食事）を `settlementId` 順に行い、次に全集落の 2・3・4 を `settlementId` 順に集落ごとにまとめて行う。

## 7. 噂

日次処理の最後に、集落の組 `(host, about)`（`host ≠ about`）を `(host, about)` のバイト順に見る。
`cellsPerDay = 0` なら何もしない。`dist` を 2 つの中心の間の地図全体の幅優先探索の歩数（M3 §7.3）とし、到達できない組は飛ばす。

- 間隔 `iv = max(1, dist div cellsPerDay)`（日）。`day(T) mod iv == 0` のとき、
  `board[host, about] = {"host","about","x","y": about の中心,"prices": about の市場の現在価格,"bidDepth","askDepth": about の現在の深さ（M3 §4）,"seenAt": T}`。
- 「現在」は日次処理の 5（価格の調整）の後の値。

噂は運ばれる情報であり、届いたときには古くなっている（`seenAt` は書いた tick だが、深さや価格は次の日には変わる）。

## 8. 思考の拡張

### 8.1 知覚の追加

窓の中に中心がある集落 `h` の掲示板の行 `board[h, *]`（その市場に立つか近くにいれば読める公開の掲示）。

### 8.2 信念の更新の順序

思考の始めに、次の順で信念を更新する。

1. 失敗からの学習（M3 §7.2）
2. **掲示板からの学習**：窓の中の各集落 `h`（`settlementId` 順）の各行 `board[h, u]`（`u` の順）について、
   自分の信念 `belief[a, u]` がない、または `board.seenAt > belief.seenAt` なら、`belief[a, u]` を掲示板の `{x, y, prices, bidDepth, askDepth, seenAt}` で置き換える（行がなければ作る）。
3. 窓の中の市場の書き換え（M3 §7.2）。窓の中の市場は現在の値で上書きされる

## 8a. 価格の上限（M3 §6 の変更）

M3 §6 の価格の調整で `I < G`（市場が品を求めている）のとき、計算した `p'` を、市場が不足分を自分の貨幣で買い取れる価格以下に抑える：

```
c  = (市場の coin) div (G − I)
a  = max(priceMin, min(priceMax, c × 1000 div bidPerMille))
p' = max(priceMin, min(p', a))
```

`bid(a) ≤ c` なので、市場は掲げた買値で不足分を払える。貨幣が乏しければ価格は下がる。`coin` は日次処理の 3・4 の後の値。
（M4 の世界の 1 年で、在庫不足の市場の価格が上限 1000 まで上がり、市場の貨幣では 1 単位も買えず（買いの深さ 0）、NPC が穀物を売れずに人口が飢えた。その経路を断つ）

## 8b. 運搬への専念（M3 §7.5 の変更）

- `intent` があり、その資源の保有が 1 以上のとき、候補は `sell:r:to` **だけ**とする（休む・ほかの作業も候補にしない）。
  `sell:r:to` が成立しない（`to` の信念がない・到達できない・`q = 0`）なら、`intent = null` にして通常の候補から選ぶ。
- `untilTick = T + ticksPerDay + (ticksPerStep + 1) × (travel(s) + D(s,u))`（移動だけの order ごとの思考の 1 tick を見込む）。
- 移動は疲労を増やさないので、専念しても疲労は増えない。
（M4 の世界の 1 年で、転売の意図 137 件のうち配達 0 件だった。途中で考え直すたびに、目的地での売りの効用が休みを下回り、期限切れの後に買った市場へ 1 単位 1 貨幣で売り戻していた）

## 8c. 失敗の学習の時刻（M3 §7.2 の変更）

失敗から深さ 0 を学んだ信念は `seenAt = T` とする。失敗より前に書かれた掲示板の情報で、学んだ 0 が打ち消されないようにする。

## 9. golden の追加

`final.population`（settlementId → `population` 行全体）と、`final.boards`（host → about → `{"prices","seenAt"}`）を加える。

## 10. 相互照合シナリオ（M4）

M3 の g2 シナリオは g2 v4 で作り直す（意図は同じ。人口や税が意図を壊すシナリオでは `population.start` を 0、`tax` を 0 にしてよい）。加えて：

| 名前 | 内容 |
|---|---|
| `g2-pop-basic` | 人口の食事・出生（間隔の日だけ）・飢えの日数・死亡（最低 1 人、残りが少ないときは残り全員）・人口 0 の集落 |
| `g2-pop-migrate` | 飢えた集落から穀物の多い集落へ移住。移住先の同点、移住先がない場合、移住者は移住先の当日の食事に加わらない |
| `g2-tax` | 人頭税：払える者・払えない者・外部の身体も払う |
| `g2-rumour` | 掲示板の更新の間隔（距離に比例）、到達できない組、NPC が掲示板から遠くの市場を知り、そこへ売りに行く |
| `g2-year-small` | 小さな世界で 1 年。人口・税・噂を含めて外部主体なしで進む |

## 11. 性質試験

- 資源の保存（貨幣を含む 5 種、人口の食事を含む）と人口の不変条件（§3）。
- 掲示板の行は日次処理でだけ変わる。信念は思考でだけ変わる。
- 知覚の境界：窓の外の集落の掲示板・人口・他の NPC の信念の違いが判断を変えない。窓の中の掲示板は判断を変えうる。
- 決定論：G2 を世界の 1 年進めて 2 回の root が一致（TypeScript の核）。
- **観測（合否ではない）**：世界の 1 年での人口の推移（集落ごと・月ごと）、飢えの日数が `starveDays` に達した回数、移住の回数と人数、
  市場の貨幣と価格の推移、集落間の運搬（転売の意図の設定・配達）の回数、NPC が知っている市場の数の分布。M5 の観測指標の材料にする。

## 12. 裁定記録（M4 の相互照合と世界の 1 年より）

両独立実装が g2 の 33 シナリオで一致した。TypeScript の核で世界の 1 年を進めた観測：貨幣の循環は閉じ（市場は 1 年を通じて貨幣を保つ）、内部 NPC 全員が 3 つの市場を知るようになった。
一方、二つの病理が出た。いずれも本書の式に起因し、§6・§8a〜§8c で直した。

| 観測（世界の 1 年） | 原因 | 対処 |
|---|---|---|
| 人口が 60 日で 100 → 24 に減り、以後 24 で固まる。出生 0 | 価格が上限まで上がり市場が買えない（§8a）。`need`・`births` の切り捨てで 25 人未満は食べず、50 人未満は増えない | §8a、§6 の切り上げと出生の繰り越し |
| 転売の意図 137 件、配達 0 件。期限後に買った市場へ売り戻す | 転売の効用と目的地での売りの効用が別の式で、途中の思考で休みが勝つ | §8b |

その他の裁定：

| 論点 | 裁定 |
|---|---|
| 移住者の当日の扱い | 移住先の食事には加わらない。移住先が後で処理されるなら、その日の死亡・出生・移住の計算には含める（両実装の読み） |
| 移住先の比較に使う穀物 | 全集落の食事の後の在庫。飢えた集落は在庫 0 なので「穀物がある集落」と同じになる。受け入れる |
| 掲示板と失敗の学習 | §8c（参照実装の指摘） |
| 千分率と人口の上限 | §2 の制約と `population.max`。日次処理の演算は制約の下で値域を超えない。超えた場合は不変条件の破れ（`CORRUPT_HISTORY` 相当）として扱う |
| 人口の知覚 | NPC は人口を知覚しない |
| 掲示板の窓の判定 | `host` の中心（`settlement` 表）が窓の中。複数の `host` が同じ `about` を持つなら、`(host, about)` の順に「より新しい」で置き換える（同時刻なら先の `host`） |
| 掲示板の深さと時刻 | 日次処理の 3・4 の後の貨幣と在庫（5 では残高は変わらない）。`seenAt` は日の始まりの tick。掲示板は commit の `control` に載り、Δ には載らない |
| 人頭税 | 外部の身体を含む全対象。`tax = 0` は何もしない。借りは記録しない |
| 到達できない組 | 掲示板は作られない。掲示板の行は消さない |
| 噂の無効化 | `cellsPerDay = 0`（§2） |
| 食事の台帳 | 人口の食事も `grain.sinks.eat` に数える（人口の観測は `population` 行から） |
| golden | `final.population` は行全体、`final.boards` は `{prices, seenAt}` |

### 12.1 2 巡目の裁定と観測

| 論点 | 裁定 |
|---|---|
| §8b と M3 §11.1（穀物の意図と `buygrain`） | §8b が優先する。運搬に専念している間は、飢えていても届けるか意図を捨てるまで穀物を買わない |
| 上限で入らない出生 | 捨てる（`birthAcc` は端数だけを残す） |
| 満員の移住先 | 誰も移らない。次の候補は試さない |
| 価格の上限は資源ごと | 各資源の上限は市場の貨幣全体で計算する。複数の資源が同時に不足すると、約束の合計が貨幣を超えうる。M5 で観測する |
| `priceMin` での保証 | `priceMin` では市場が払えないことがある（例外として扱う） |
| 専念中の売りが切り詰めで空になる | 休み、意図は保つ |
| 意図を捨てた後 | 通常の候補（転売を含む）から選ぶ |
| 学んだ 0 の `seenAt` | 「その市場について最後に知った時刻」を表す（価格を見た時刻とは限らない） |
| `grainPerMille = 0` | 許す。人口は食べない |
| 中間値 | 任意精度（M3 §11）。記録する値だけが値域内 |

**2 巡目の世界の 1 年（TypeScript の核。合否ではない）。** 人口は固まらなくなった（出生が続く。300 → 171 人。各集落は穀物の供給で決まる水準に落ち着く）。
穀物は市場に届く（売り 934 件・2,870 単位。1 巡目は 23 件・133 単位）。一方で新しい病理が出た。これは M5 で、複数 seed の観測を用意してから扱う。

- **貨幣の偏り**：市場の貨幣は約 3 で推移し、NPC が全貨幣の 99% を持つ。市場へ戻る経路が 1 日 1 貨幣の人頭税だけで、市場はそれを当日に価格 1 の買い取りへ使い切る。§8a の上限により穀物と道具の価格は下限 1 に張り付く。
- **過剰な買い取り**：買値が `max(1, …)` で下限を持つため、在庫が目標の 35 倍（349 対 10）でも市場は鉱石を買い続ける。
- **同時の売りの衝突**：命令 4,765 件中 327 件が `MARKET_EMPTY`。69% は同じ tick に同じ市場で先に売った NPC がいた場合。税が入った直後に、同じ小さな深さを見た NPC が一斉に売りに行く。
- 転売は 0 件（価格差が消えたため）。小さな世界で価格差がある場合は、運び屋は届ける。

