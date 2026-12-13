---
artifact: phase3_rules_m1b
status: NORMATIVE（Phase 3 M1b の実装プロファイル / 概念設計上は PROPOSED）
base: phase3-rules-m1.md（とその裁定）と、それ以前の規範
language: ja
---

# Phase 3 M1b 規範 — 委任と担保の改良（規則束 r12、生成器 g2 version 9 のまま）

M1 の実装者 3 人の評価（2026-12-13）で、LLM の Muse に渡す前に直すべき点として、次の 4 つが挙がった。本書はこれを直す。

- 指揮の委任は財布ごと渡すのに近い（受け手が譲渡・売買で持ち物をすべて使える）。
- 違反の代償が軽い（借りて返さなければ借りた分が手元に残る）。
- 委任の取消が 1 tick 遅れて効く。
- 委任の受け手に自分の命令の結果が届かない。

本書に書いていないことは `phase3-rules-m1.md` とその裁定に従う。r11 のコードは残さず置き換える。

**生成器は変えない。** Parameters と genesis は g2 version 9 のまま（`g2-params-v9`、地図も同じ）。規則束だけを r12 にする。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | 変更なし（g2 version 9） |
| `rulesDigest` | `H("rules-v1", {"id":"r12","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r12","version":"2"})` |

registry の族は g1 → r2、g2 version 9 → r12。r11 は未登録。

## 2. 労働だけの権限 `work`

### 2.1 権限の語彙

`authority.ops` の語彙に `"work"` を加える（`"cancel"`・`"command"`・`"work"`）。
**労働の計画**とは、すべての stage のすべての op が `MOVE`・`WORK`・`CRAFT`・`SAY` のどれかである計画をいう（`TRANSFER`・`SELL`・`BUY` を含まない）。

### 2.2 判定

v2 §6.4 の 3（command の受理）と v2 §7 の 2（stage job の権限）で、`"command"` を持つことの代わりに次を判定する。

- `"command"` を持つ、または
- `"work"` を持ち、その order の計画が労働の計画である。

`fromTick`・`untilTick` の判定は変えない。計画は受理の後に変わらないので、2 つの判定は同じ結果になる。

### 2.3 委任の条項

`grant` の `ops` は `["cancel","command","work"]` の空でない部分集合（バイト順、重複なし）とする。
`"command"` と `"work"` を両方持つ委任は `"command"` と同じに働く。

## 3. 違反のときの払い（担保）

### 3.1 条項の形

`pay` の条項に `"onBreach"` を加える。

```
{"kind":"pay","to":Id,"resource":R,"qty":IntString,"after":IntString,"onDelivery":IntString|null,"onBreach":IntString|null}
```

構造の検査（`phase3-rules-m1.md` §4.2）に次を加える。

- `onBreach` は null か、`deliver` の条項の番号。
- `onDelivery` と `onBreach` の少なくとも一方は null。どちらかが null でなければ `after == "0"`。
- 資源の保存の 2 つ目の式を、「`onDelivery` と `onBreach` がともに null の `pay` の合計 ≤ `deposit` の合計」とする。1 つ目の式（全 `pay` の合計）は変えない。

### 3.2 処理（`phase3-rules-m1.md` §5.3 の変更）

- **c. 納める**：納められた `deliver` の番号を `onBreach` に持つ `open` の `pay` を `void` にする。
  `onDelivery` の払い（従来どおり）の後に、条項の順に行う。
- **e. 納期**：`deliver` を `breached` にした後、その番号を `onDelivery` に持つ `open` の `pay` を `void` にする（従来どおり）。
  続けて、その番号を `onBreach` に持つ `open` の `pay` を条項の順に払う（§5.2 の先入れ先出し。lot が足りなければ `void`）。
- **b. 合意解約**：`onBreach` の `pay` も `void` にする（従来どおり、`open` の `pay` はすべて `void`）。

**例（担保つきの貸し借り）。** 貸し手 A、借り手 B。

| 番号 | 条項 |
|---|---|
| 0 | `deposit` A coin 100 |
| 1 | `pay` → B coin 100、`after 0` |
| 2 | `deposit` B grain 50（担保） |
| 3 | `deliver` B coin 110、`within 20` |
| 4 | `pay` → A coin 110、`onDelivery 3` |
| 5 | `pay` → A grain 50、`onBreach 3` |

- B が納めれば、条項 5 は `void` になり、担保は終わりに B へ返る。
- 納めなければ、担保が A へ渡る。

## 4. 委任の取消は受理の時に効く

`revoke-v1` の受理の効果を次に置き換える（`phase3-rules-m1.md` §4.5、§5.3 の f）。

- 受理の同じ commit で次を行う。
  - その `grant` の条項が `granted` なら、`authority` 行を消して `revoked` にする。
  - `open` なら `revoked` にする。
- `revoked` の経験（§7 の表）を、受理の commit で全当事者に書く（tick は受理時の `clock.tick`）。
- `contract` 行の `"revoke"` の列を削る。§5.3 の f は取消を扱わない。

`authority` は control の表なので、取消は Δ を作らない。取消の後の最初の tick（`E`）から、受け手の order の stage は `NOT_AVAILABLE` で落ちる。
同じ受理の時点で付与の期日がまだ来ていなければ、以後も付与しない。

## 5. 委任の受け手への命令の結果

### 5.1 `order` の項目の形

経験の項目 `"order"`（`phase2-rules-m1.md` §4.2）に `"actor"`（その order が動かした身体）を加える：

```
{"kind":"order","actor","orderKey","routine","status","reason","pc"}
```

### 5.2 書く先

order が終わったとき（同 §4.3）、従来の項目（動かした身体 `a` へ。`issuer[0]` が `a` の持ち主でなければ `orderKey: null`）に加えて、次を行う。

- `issuer[0]` が `sys/` で始まらない主体 `q` で、`q ≠ muse[a].owner` のとき、`muse[b].owner == q` である各身体 `b`（`actorId` の順）に項目を書く。
  - 項目は `{"kind":"order","actor": a,"orderKey": issuer[1],"routine": false,"status","reason","pc"}`。
  - 水準は `b` の `attention`（`orderDone`／`orderFailed`）による。

## 6. 申込の項目の水準

`offered` の項目の水準は、`attention.contract` を一段上げたものとする（`low` → `notify`、`notify` → `wake`、`wake` → `wake`）。
承諾には期限があり、気づかれないまま過ぎるのを防ぐため。ほかの契約の項目は `attention.contract` のまま。

## 7. 実装の注意（規範ではない。結果を変えない）

- 生存中の契約は、次に処理の要る tick（成立、期日の払い、納期、付与・終了、`fulfil`・`withdraw` の申し出、申込の期限）で予定してよい。
  何も起きない契約を毎 tick 調べる必要はない。結果は §5.3 の文面と同じでなければならない。
- 構造の拒否の `detail` は、どの条項のどの規則に反したかを書く（例：`terms[3]: within exceeds maxTicks`、`conservation: coin pays 210 > deposits 100 + delivers 100`）。
  文言は規範でないが、主体自身の入力についての情報だけを書く（v2 §8.3）。

## 8. golden とシナリオ

g2 のシナリオと golden はすべて r12 で作り直す（地図は g2 version 9 のまま）。g1 の 14 件は変えない。

| 名前 | 確かめること |
|---|---|
| `g2-contract-grant`（改訂） | `["cancel","work"]` の委任で、受け手の労働の計画は通り、`TRANSFER`・`SELL`・`BUY` を含む計画は受理で `NOT_AVAILABLE`。受理の時の取消で、次の tick の stage が落ちる。受け手の身体に `actor` 付きの `order` 項目が書かれる |
| `g2-contract-collateral` | §3 の例：期日内に納めて担保が返る場合と、納期で担保が貸し手へ渡る場合 |
| `g2-contract-offer-attention` | `offered` の水準が一段上がる（`notify` → `wake`、`low` → `notify`） |

ほかの契約のシナリオは、`order` の項目の `actor` と、取消の時点の変更に合わせて作り直す。

## 9. 裁定記録

| 論点 | 裁定 |
|---|---|
| `onBreach` は必須か | 必須（v2 §6.4 のスキーマ完全一致）。`pay` の条項は `onDelivery` と `onBreach` を両方持ち、使わない方は `null` |
| 入口の委任の確認 | 入口だけの規則（核は変えない）。自分の身体を `from` とする `grant` を含む申込・承諾は、`allowGrant: true` がなければ入口が `INVALID_DECLARATION`（`reason:"HANDS_OVER_BODY"`）で拒否し、世界に何も送らない。旗は封筒に含めない |
| **期日の払い（§5.3 の d）と `onBreach`** | **規範の書き漏れの訂正。** d で払うのは、`onDelivery` と `onBreach` が**ともに** null の `pay` だけ。`onBreach` の `pay` は e（納期の違反）でだけ払う |
| 取消で終わる契約 | 受理の commit で取消が最後の条項を終わらせても、契約の終わり（§5.3 の g、返還と `endTick`）は次の tick の契約の段階で行う |
| 受け手への `order` 項目の条件 | 動かした身体 `a` に `muse` 行が必要（持ち主を知るため）。g2 では主体が権限を持つのは外部の身体だけなので常に満たす。身体を持たない主体（例：`g2-routine` の pB）には項目を書かない |
| `work` の範囲 | `config-v1`（定型・注意）は従来どおり `command` と持ち主であることが要る。定型の order は持ち主の `command` で動く。`work` は主体の command にだけ効く |
| `onBreach` の資源の上限 | 1 つ目の保存の式（全 `pay` ≤ `deposit` + `deliver`）だけで抑える。違反の払いは納められた分を使えないので、預託の裏付けのない担保の払いは構造の検査を通り、違反の時に lot が足りず `void` になる。Skill で注意する |
| `order` 項目の列の順 | golden は値として比べる。読みやすさのため `kind`・`actor`・`orderKey`・`routine`・`status`・`reason`・`pc` の順 |
| 受け手の項目を書く身体 | `q` が持ち主であるすべての身体（死んだ身体も含む）に書く（文面どおり）。生きている身体だけ、または最も新しい身体だけにするかは、転生を扱う段階で見直す |
| 規則束の切替による取消と受け手の項目 | 切替（`RULES_SWITCHED`）で order が終わるときも、§5.2 の項目を書く |
| 構造の拒否の `detail` の中身 | 要求元自身の入力と、Parameters の名前と値、`E` を含めてよい（世界に公開の値であり、他の主体の情報ではない） |
| `cancel` と `work` を持つ受け手の取消 | 受け手は、計画の中身によらず、自分が出した order を取り消せる（v2 の `cancel` の判定のまま） |
