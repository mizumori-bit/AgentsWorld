---
artifact: phase2_rules_m4
status: NORMATIVE（Phase 2 M4 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md 〜 phase1-rules-m5.md, phase2-rules-m1.md, phase2-rules-m3.md
language: ja
---

# Phase 2 M4 規範 — 経済の較正（生成器 g2 version 8、規則束 r10）

較正の経緯と目標は `phase2-economy.md`。本書は採用した仕組みだけを定める。
本書に書いていないことは `phase2-rules-m3.md` までの規範とその裁定に従う。g2 version 7／r9 のコードは残さず置き換える。

採用した仕組みは次の 4 つ。

- 人頭税を 0 にする（F）。
- NPC が売るために道具を作る（A）。ただし売り先の深さを超えて作らない（K）。
- NPC が材料を市場で買う（A2）。利得のための購入では手元に貨幣を残す（R）。
- genesis の貨幣を 10 倍にする（G10）。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"8"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r10","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r10","version":"2"})` |

registry の族は g1 → r2、g2 version 8 → r10。g2 version 7 と r9 は未登録。

## 2. Parameters `g2-params-v8`

`g2-params-v7` に対して次を変える（schema 名 `"g2-params-v8"`）。基準 fixture G2 の値：

| キー | v7 | v8 | 制約 |
|---|---|---|---|
| `tax.head` | `"1"` | `"0"` | `≥ 0`（従来どおり） |
| `market.coin` | `"200"` | `"2000"` | 従来どおり |
| `start.coin` | `"10"` | `"100"` | 従来どおり |
| `keep.coin` | なし | `"100"`（新しいキー） | `≥ 0` |

`keep` は従来 `grain`・`ore`・`tools`・`wood` を持つ。`keep.coin` は §3 の `spendable` にだけ使い、M3 §7.4 の「余剰を売る」の対象にはならない（`coin` は売買の資源でない）。
ほかの値（資産税 `wealthPerMille` 20、価格、目標、`maxTradeQty` など）は変えない。

## 3. 思考の追加の項

思考の始めの信念の更新（M3 §7.2、M4 §8.2）と意図の消去（M3 §7.5）の後、候補の列挙の前に、考える NPC について次を求める。
`bid_b(s, r)`・`ask_b(s, r)`・`bidDepth_b(s, r)`・`askDepth_b(s, r)` は M3 §7.4 と同じく信念の値。保有は `tools`・`wood`・`ore`・`coin`。

- `bestBid(r)`（`r` は `wood`・`ore`・`tools`）：信念のある集落 `s` のうち `bidDepth_b(s, r) ≥ 1` のものについての `bid_b(s, r)` の最大。なければ 0。
- `mt`：`bidDepth_b(s, tools) ≥ 1` かつ `bid_b(s, tools) = bestBid(tools)` である集落 `s` のうち、`settlementId` のバイト順で最初のもの。なければなし。
- **売るための製作が開いている**（K）：`tools ≥ 1`、`mt` がある、かつ `tools − keep[tools] < bidDepth_b(mt, tools)`（左辺は負になりうる。符号付き整数として比べる）。
- `M`：開いているとき `bestBid(tools) − 2 × bestBid(wood) − bestBid(ore)`、そうでなければ 0。
- `S`：`M ≥ 1` なら `min(600, 20 × M)`、そうでなければ 0。
- `spendable`：`max(0, coin − keep[coin])`（R）。

## 4. 候補の変更（M2 §6.5、M3 §7.4 の変更）

| 候補 | 変更 |
|---|---|
| 森で伐採 `"chop:x,y"` | `Nw` を次に置き換える：`tools == 0` かつ `wood < 2` なら 400、`tools ≥ 1` かつ `wood < 2` なら `S`、それ以外 0。効用の式は変えない |
| 鉱山で採掘 `"mine:x,y"` | `No` を次に置き換える：`tools == 0` かつ `ore < 1` なら 400、`tools ≥ 1` かつ `ore < 1` なら `S`、それ以外 0。効用の式は変えない |
| 転売のために買う `"trade:r:s:u"` | 数量 `q` の `coin` を `spendable` に置き換える：`q = min(maxTradeQty, spendable div ask_b(s, r), askDepth_b(s, r), bidDepth_b(u, r))`。効用は変えない |

次の 2 種を加える。

| 候補 | キー | 成立条件 | 効用 `U` | 作用・経路 |
|---|---|---|---|---|
| 売るために作る | `"craftsell:x,y"` | `M ≥ 1`、`wood ≥ 2`、`ore ≥ 1`、窓の中の集落中心 `(x, y)` に到達可能（M2 の「道具を作る」と同じ場所の集合と歩数 `dist`） | `200 + S − stepCost × dist` | `CRAFT tools`。経路は窓の中（M2 §6.3） |
| 材料を買う | `"buymat:r:s"` | 売るための製作が開いている（`M` は 1 未満でもよい）、`wood < 2` または `ore < 1`、`s` の信念がある、`travel(s)` が到達可能、`Ms ≥ 1`、`lack ≥ 1`、`q ≥ lack` | `200 + min(600, 20 × Ms) − stepCost × travel(s)` | `BUY r q`。経路は地図全体（M3 §7.3）、目的地は `s` の中心 |

`buymat` の値：

- `Ms = bestBid(tools) − 2 × ask_b(s, wood) − ask_b(s, ore)`。
- `r` は `wood`、`ore` の順に見る。`lack` は、`wood` なら `2 − wood`、`ore` なら `1 − ore`。
- `q = min(maxTradeQty, askDepth_b(s, r), spendable div ask_b(s, r))`。

**変えないもの。**

- 畑で採取、製作（`tools == 0` の `"craft:x,y"`）、余剰を売る、食料を買う、道具を買う、休む。
  食料を買う・道具を買うは従来どおり `coin` を使い、`spendable` を使わない。
- 運搬への専念（M4 §8b）：売りの可能な意図を持つ運び手の候補は、従来どおり約束した売りだけ。新しい候補も加わらない。
- 選択の並べ方（`U` の降順、draw、キーのバイト列）、命令の組み立て、上限への切り詰め、意図の設定（`trade` を選んだときだけ）。

## 5. 表集合

変更なし。台帳の源泉・吸収の名前も変えない（道具の製作は従来の `craft`）。

## 6. golden とシナリオ

g2 のシナリオと golden はすべて g2 version 8／r10 で作り直す。g1 の 14 件は変えない。次を加える。

| 名前 | 確かめること |
|---|---|
| `g2-craftsell` | K の境界（`tools − keep[tools] = bidDepth_b(mt, tools)` で閉じ、1 少なければ開く）。`mt` の同値（同じ最高買値の 2 市場で `settlementId` の順）。`M ≥ 1` で `craftsell` が選ばれて CRAFT する。`S` による伐採・採掘の後押し |
| `g2-buymat` | `q = lack − 1` では候補なし、`q = lack` で候補あり。`spendable` が `keep.coin` ちょうどのとき 0。木材と鉱石の両方が不足するときの順序 |
| `g2-trade-spendable` | 転売の数量が `spendable` で抑えられる（`coin` では抑えられない場合） |
| `g2-head-tax-zero` | 人頭税 0 で、資産税だけが移る。`coin` が 50 未満の者は 0 を払う |

## 7. 性質試験と計測

- `craftsell` を選んだ NPC は、選んだ時点で K の条件を満たす。
- `buymat` の `BUY` は、`spendable` を超える代金を払わない（仮実行の時点の保有で）。
- 計測：G2 の 3 seed × 3 年（`packages/core/cli/economy-bench.ts`）で、`phase2-economy.md` §5.4 の採用時の値と同じ範囲であること。値は較正の 4 巡目の F + A（K）+ A2（R）+ G10 の結果。

## 8. 裁定記録

| 論点 | 裁定 |
|---|---|
| `buymat` の資源 | 条件を満たす `r`（`wood`・`ore`）ごとに 1 つずつ候補を作る。両方が候補になれば効用は同じで、draw が順を決める。「`wood`、`ore` の順に見る」は列挙の順だけを言う |
| `bestBid`・`mt` の範囲 | 信念のあるすべての集落（到達できない集落も含む）。到達可能性は `sell`・`trade`・`buymat` の候補の条件で見る |
| `buymat` の数量 | 文面どおり `q = min(maxTradeQty, askDepth_b, spendable div ask_b)`。`lack` を超えて買ってよい（`q ≥ lack` は成立条件だけ） |
| `Ms` の価格 | 同じ集落 `s` の `ask_b(s, wood)` と `ask_b(s, ore)` を、どちらの `r` にも使う |
| §7 の `buymat` の性質 | 思考の時点で `q × ask_b(s, r) ≤ spendable`（作り方により成り立つ）とする。実行時は従来の BUY の判定だけ（その間の日の始めで価格や税が変わりうる） |
| `keep.coin` | `g2-params-v8` の必須のキー。`keep` に `coin` がなければ Parameters を拒否する |
| 運び手と §3 の項 | 項は毎回求めるが、売りの可能な意図を持つ運び手の候補は約束した売りだけなので、効果はない（意図どおり） |
| §7 の計測の「同じ範囲」 | g2 version 8 の地図の draw と r10 の心の draw がダイジェストで変わるので、値は一致しない。同じコードを旧ダイジェスト（g2 v7／r9）で動かすと、較正の 4 巡目の値と 3 seed とも日ごとに完全に一致した（1,080／1,080）。v8／r10 では同じ範囲にある（E1 は 48〜83%、E2 は 100%、穀物の E4 は 70〜80%） |
| G2 の地図の変化 | g2 version 8 の基準 fixture の地図では、s/0 に森がなく、s/2 に 1 つ、s/1 に 26 ある。木材は s/1 から来る。較正は v7 の配置で行った。次の較正では配置による差を見る |
| 0 日目の道具の買い占め | 初めの貨幣が 100 になり、道具のない NPC が 0 日目に市場の道具をすべて買う。市場が補充されるまで人口は半分の効率で働く。規則どおりで、両実装の golden も一致 |
