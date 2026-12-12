---
artifact: phase3_rules_m1
status: NORMATIVE（Phase 3 M1 の実装プロファイル / 概念設計上は PROPOSED）
base: phase0-profile-v2.md, phase1-rules-m1.md 〜 m5.md, phase2-rules-m1.md, phase2-rules-m3.md, phase2-rules-m4.md
language: ja
---

# Phase 3 M1 規範 — 契約と委任（生成器 g2 version 9、規則束 r11）

Muse（外部の身体の持ち主）どうしが、相手を信用しなくても品物と貨幣を交換でき、約束を結び、身体の指揮を一時的に任せられるようにする。
正本 GOV-11（契約は共通規格。同意・権限・対象の実在を機械検証）、GOV-12（自動履行は預託された資産からだけ。社会的履行は違反でき、作用を生む）、GOV-03（委任は同意による）。
本書に書いていないことは `phase2-rules-m4.md` までの規範とその裁定に従う。g2 version 8／r10 のコードは残さず置き換える。g1／r2 の世界は変えない（契約の封筒は r2 では未知の schema）。

M1 の当事者は `muse` 行を持つ身体（外部の身体）だけである。NPC は契約を結ばない。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g2","version":"9"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r11","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r11","version":"2"})` |

registry の族は g1 → r2、g2 version 9 → r11。g2 version 8 と r10 は未登録。

## 2. Parameters `g2-params-v9`

`g2-params-v8` に `contract` を加える（schema 名 `"g2-params-v9"`）。基準 fixture G2 の値：

```json
"contract":{"maxParties":"4","maxTerms":"16","maxTicks":"51840","maxLivePerPrincipal":"8"}
```

制約：`2 ≤ maxParties ≤ 16`、`1 ≤ maxTerms ≤ 64`、`maxTicks ≥ 1`、`maxLivePerPrincipal ≥ 1`。

## 3. 表と行

### 3.1 契約の ID

契約の ID は、申込者の principal `p` と申込の `key` から `cid = "c/" + hex24(H("contract-id", [p, key]))` とする（`hex24` はダイジェストの 16 進表記の先頭 24 文字）。
預託の actor の ID は `"k/" + 同じ 24 文字`。ID は世界の活動量を表さない。

### 3.2 state の追加

- **預託の actor**：契約の成立時に作る。`actor` 行 `{"actorId":"k/…","capabilities":[],"kind":"escrow","status":"active"}`。終わったら `status:"closed"`。
  預託された資産は通常の `balance` 行で持つ。台帳は動かない（移転）。
- **`authority` 行**に `"grant"` を加える：`{"principalId","actorId","ops","fromTick","untilTick","revision","grant": null | {"contract": cid, "term": IntString}}`。
  Genesis と受肉で作る行は `"grant": null`。

### 3.3 control 表 `contract`

キー `cid`。

```
{"contractId": cid, "proposer": actorId, "parties": [actorId…], "terms": [Term…], "acceptBy": IntString,
 "status": "offered" | "active" | "completed" | "cancelled" | "failed" | "expired" | "withdrawn",
 "reason": null | 理由, "accepted": [actorId…], "activeTick": null | IntString, "endTick": null | IntString,
 "termState": [状態…], "lots": [{"term","party","resource","qty"}…],
 "fulfil": [IntString…], "revoke": [IntString…], "withdraw": [actorId…]}
```

- `parties` と `terms` は申込の本文のまま。`accepted`・`withdraw` は `actorId` のバイト順、`fulfil`・`revoke` は数値の昇順で、重複を持たない。
- `termState[i]` は条項 `i` の状態（§5）。申込のとき、すべて `"open"`。
- `lots` は預託の分（§5.2）。`qty` は残り。

表集合：control に `contract` を加える。state は変更なし（`actor`・`balance`・`authority` の行の形だけが変わる）。

## 4. 封筒

### 4.1 共通

資源 `R` は `coin`・`grain`・`ore`・`tools`・`wood` のいずれか。`actor` は要求元の主体が持ち主である身体（`muse[actor].owner == p`）。

受理の手続は v2 §6.4 の順に次を判定する。

1. 構造 → `INVALID_DECLARATION`。
2. 冪等照会 → `DUPLICATE`／`KEY_REUSED`。
3. 機械権限 → `NOT_AVAILABLE`。共通条件は次のとおり。各封筒の条件を加え、区別しない。
   - `muse[actor]` があり、`owner == p`。
   - actor が `active` で body があり、`E < body.end`。
4. 入場上限 → `BUSY`（`retryAfterTick = E`）。
   - v2 の tick あたりの入場の数え上げに含める。
   - `contract-v1` と `accept-v1` は、さらに p の生存中の契約の数で制限する。生存中の契約とは、`status` が `offered`／`active` で、`muse[party].owner == p` の当事者を含むもの。その数が `maxLivePerPrincipal` 以上なら拒否。
5. 受理 → `ACCEPTED`。
   - `acceptSeq`・`principalSeq` を v2 のとおり発行する。
   - inbox 行は `kind` に `"contract"`／`"accept"`／`"fulfil"`／`"revoke"`／`"withdraw"` を持つ。
   - order・job は作らない。
   - 同じ commit で `contract` 行を作るか書き換える。
   - 公開 receipt は `config-v1` と同じ（`status:"applied"`、他は null）。結果は経験（§7）で知らせる。

### 4.2 `contract-v1`（申込）

```
{"schema":"contract-v1","key":Id,"actor":Id,"parties":[Id…],"acceptBy":IntString,"terms":[Term…]}
Term = {"kind":"deposit","party":Id,"resource":R,"qty":IntString}
     | {"kind":"deliver","party":Id,"resource":R,"qty":IntString,"within":IntString}
     | {"kind":"pay","to":Id,"resource":R,"qty":IntString,"after":IntString,"onDelivery":IntString|null}
     | {"kind":"grant","from":Id,"to":Id,"ops":[Id…],"after":IntString,"until":IntString}
```

**構造**（1）：

- `2 ≤ |parties| ≤ maxParties`、重複なし、`actor ∈ parties`。`1 ≤ |terms| ≤ maxTerms`。`E ≤ acceptBy ≤ E + maxTicks`。
- `party`・`to`・`from` はすべて `parties` の要素。`qty ≥ 1`。
- `deliver`：`1 ≤ within ≤ maxTicks`。
- `pay`：
  - `0 ≤ after ≤ maxTicks`。
  - `onDelivery` は null か、`deliver` の条項の番号（0 始まり）。`onDelivery` が null でなければ `after == "0"`。
- `grant`：
  - `from ≠ to`。
  - `ops` は `["cancel","command"]` の空でない部分集合で、バイト順・重複なし。
  - `0 ≤ after < until ≤ maxTicks`。
- **資源の保存**：各資源 `r` について、次の 2 つを満たす。
  - `Σ pay.qty（r）≤ Σ deposit.qty（r）+ Σ deliver.qty（r）`。
  - `Σ（onDelivery が null の pay）.qty（r）≤ Σ deposit.qty（r）`。

**機械権限**（3）：`cid` の `contract` 行がない。`parties` の各要素が、`muse` 行を持つ `active` の person で、body があること。

**効果**：`contract` 行を作る。

- `proposer = actor`、`accepted = [actor]`、`status:"offered"`。
- `termState` はすべて `"open"`、`lots:[]`、他の列は空または null。

### 4.3 `accept-v1`（承諾）

`{"schema":"accept-v1","key":Id,"actor":Id,"contract":Id}`

- 機械権限：`contract` 行があり、`status == "offered"`、`E ≤ acceptBy`、`actor ∈ parties`、`actor ∉ accepted`。
- 効果：`accepted` に加える。

### 4.4 `fulfil-v1`（納める）

`{"schema":"fulfil-v1","key":Id,"actor":Id,"contract":Id,"term":IntString}`

- 機械権限：`status == "active"`、`terms[term]` が `deliver` で `party == actor`、`termState[term] == "open"`、`term ∉ fulfil`。
- 効果：`fulfil` に加える（§5 で処理）。

### 4.5 `revoke-v1`（委任の取消）

`{"schema":"revoke-v1","key":Id,"actor":Id,"contract":Id,"term":IntString}`

- 機械権限：`status == "active"`、`terms[term]` が `grant` で `from == actor`、`termState[term] ∈ {"open","granted"}`、`term ∉ revoke`。
- 効果：`revoke` に加える。委任した身体の持ち主は、いつでも委任を取り消せる。

### 4.6 `withdraw-v1`（撤回・合意解約の申し出）

`{"schema":"withdraw-v1","key":Id,"actor":Id,"contract":Id}`

- 機械権限：`status ∈ {"offered","active"}`、`actor ∈ parties`、`actor ∉ withdraw`。
- 効果：`withdraw` に加える。
  - `offered` の契約は、当事者の一人の申し出で撤回になる。
  - `active` の契約は、全当事者の申し出で合意解約になる（§5）。

## 5. 契約の段階

各 tick で、job の処理の後、定型の段階（`phase2-rules-m3.md` §5.2）の**前**に、`status` が `offered`／`active` の `contract` 行を `contractId` のバイト順に見る。
各契約の処理は、その tick の作業コピーの上で行い、state を変えたら Δ を 1 件作る（`deltaSeq` を発行。commit の `executed` には載せない）。control の変更はその tick の commit に載る。
この段階は tick 予算を使わない（件数は `maxLivePerPrincipal` と `maxTerms` で抑えられる）。

### 5.1 条項の状態

| 条項 | 状態 |
|---|---|
| `deposit` | `open` → `done`（成立時） |
| `deliver` | `open` → `delivered`／`breached`／`void` |
| `pay` | `open` → `paid`／`void` |
| `grant` | `open` → `granted` → `ended`／`revoked`。`open` のまま終われば `void` |

### 5.2 預託の分（lot）と払い

- 成立時の各 `deposit` と、納められた各 `deliver` は、lot `{"term","party","resource","qty"}` を `lots` の末尾に加え、資源を当事者から預託の actor へ移す。
- `pay` は、同じ資源の lot を `lots` の順に使う（先入れ先出し）。
  - 使った lot の `qty` を減らし、預託から `to` へ移す。
  - 残りの lot の合計が `qty` に満たなければ、その `pay` は `void`（何も移さない）。
  - `to` の actor が `active` でなければ `void`。
- 契約が終わるとき（§5.3 の g）、残りの lot をそれぞれ `party` へ返す（`party` の status を問わない）。

### 5.3 1 つの契約の処理（tick `T`、この順）

**a. 申込中（`offered`）。** 次の順に見る。

1. `withdraw` が空でなければ `status:"withdrawn"`、`endTick = T` で終える（state を変えない）。
2. そうでなく `accepted` が `parties` と等しければ、成立を試みる。
   1. 当事者の確認：全当事者が `active` の person で、body があり、`T < body.end`。満たさなければ `failed`／`NOT_AVAILABLE`。
   2. 委任の確認：各 `grant` について、`authority[owner(to), from]` の行がない。あれば `failed`／`NOT_AVAILABLE`。
      `owner(x)` は `muse[x].owner`。
   3. 預託の移転：
      - 預託の actor を作る。
      - `deposit` を条項の順に作業コピーで移す。どれかで当事者の保有が `qty` 未満なら `failed`／`INSUFFICIENT`。
      - 作業コピーを捨て、state を変えない。預託の actor も作らない。
   4. 1〜3 が通れば、作業コピーを確定する。
      - `status:"active"`、`activeTick = T`、`deposit` の `termState` は `done`。
      - b 以降を同じ tick で続ける。
3. そうでなく `T > acceptBy` なら `status:"expired"`、`endTick = T`。

**b. 合意解約。**

- 対象：`active` で、`withdraw` が `parties` と等しい契約。
- 処理：
  - `open` の `deliver`・`pay` を `void` にする。
  - `granted` の `grant` は `authority` 行を消して `ended` にする。`open` の `grant` は `void` にする。
  - g の返還をして、`status:"cancelled"`。
  - c〜f は行わない。

**c. 納める。** `fulfil` の各番号（昇順）について、その `deliver` が `open` なら次を行う。

- 当事者の保有が `qty` 以上：
  - 預託へ移し、lot を加える。`termState = "delivered"`。
  - 続けて、`onDelivery` がこの番号の `pay` を条項の順に払う。
- 保有が `qty` 未満：何も移さず、`fulfilFailed` の経験を書く（§7）。条項は `open` のまま。

`fulfil` を空にする。

**d. 期日の払い。** `onDelivery` が null で `open` の `pay` のうち、`activeTick + after == T` のものを、条項の順に払う。

**e. 納期。** `open` の `deliver` のうち、`activeTick + within == T` のものを `breached` にする。その番号を `onDelivery` に持つ `open` の `pay` を `void` にする。

**f. 委任。** `grant` を条項の順に見る。

- `revoke` に含まれる番号：
  - `granted` なら `authority` 行を消して `revoked` にする。
  - `open` なら `revoked` にする（以後、与えない）。
- `open` で `activeTick + after == T`：
  - `authority[owner(to), from]` の行を作る。
    - 値は `{"principalId": owner(to),"actorId": from,"ops","fromTick": T + 1,"untilTick": activeTick + until,"revision":"0","grant":{"contract": cid,"term": 番号}}`。
    - その時点で同じキーの行があれば作らず、`void` にする。
  - 作ったら `granted` にする。
- `granted` で `activeTick + until == T`：`authority` 行を消して `ended` にする。

`revoke` を空にする。

**g. 終わり。** すべての条項が `open` でも `granted` でもなくなったら、契約を終える。

- 残りの lot を当事者へ返す。
- 預託の actor を `closed` にする。
- `status`：
  - b の場合は `"cancelled"`。
  - `breached` の条項があれば `"completed"` で `reason:"BREACHED"`。
  - そうでなければ `"completed"`（`reason:null`）。
- `endTick = T`。

## 6. 委任の効果

- 委任された主体は、`authority` の行の範囲で、委任した身体に `command-v1`・`cancel-v2` を出せる（v2 §6.4 の 3・§7 の 2 は変わらない）。
  - `cancel-v2` で取り消せるのは、従来どおり自分が出した order だけである。
  - 委任した主体の定型（`muse.routine`）と設定（`config-v1`）は、持ち主だけが変えられる（変わらない）。
- 主体向けの観測（`observe`）は、権限を持つ actor を含む（v2 §8.3）。委任された主体は、委任の期間、その身体の知覚と保有を見る。これは委任した側の同意による。
- 委任の行が消えた後、その主体が以前に出した order は、次の stage の権限の判定（v2 §7 の 2）で `NOT_AVAILABLE` になる。

## 7. 経験

経験の項目に `"contract"` を加える：`{"kind":"contract","contract": cid,"event": 出来事,"term": IntString|null,"detail": 値|null}`。
注意の設定（`Attention`）に `"contract"` を加える（7 項目。既定値 `"notify"`）。項目の水準は `attention.contract` とする。

| 出来事 | 受け取る身体 | `detail` |
|---|---|---|
| `offered` | 申込者以外の当事者 | 申込の本文（`proposer`・`parties`・`acceptBy`・`terms`） |
| `accepted` | 全当事者 | 承諾した当事者の `actorId` |
| `activated`・`withdrawn`・`expired`・`cancelled` | 全当事者 | null |
| `failed` | 全当事者 | 理由（`NOT_AVAILABLE`／`INSUFFICIENT`） |
| `paid`・`void`・`delivered`・`breached`・`granted`・`revoked`・`ended` | 全当事者 | `paid` は `{"to","resource","qty"}`、他は null |
| `refunded` | 返還を受けた当事者 | `{"resource","qty"}`（資源ごとに 1 件、lot の順にまとめる） |
| `fulfilFailed` | 申し出た当事者 | null |
| `completed` | 全当事者 | `reason`（null または `"BREACHED"`） |

同じ tick の同じ契約の項目は、§5.3 の処理の順に書く。全当事者に書く項目は、当事者を `parties` の順に回る。

## 8. 公開と秘匿

- 契約の行・条項・lot・預託の残高は、当事者の持ち主だけに見せる（入口の照会、§11）。それ以外の主体には、契約の存在も見せない（`NOT_AVAILABLE`）。
- 預託の actor は知覚（`observe`・`bodies`）に現れない。
- 契約の ID（§3.1）は申込者の principal を含むハッシュであり、他の主体に principal を明かさない。

## 9. golden とシナリオ

g2 のシナリオと golden はすべて g2 version 9／r11 で作り直す。g1 の 14 件は変えない。次を加える。

| 名前 | 確かめること |
|---|---|
| `g2-contract-exchange` | 2 者の交換：双方の `deposit` と、`after 0` の `pay` が成立の tick に入れ替わる。経験の項目と順序 |
| `g2-contract-unfunded` | 成立時に一方の保有が足りず `failed`／`INSUFFICIENT`、何も動かない。期限切れ（`expired`）、申込中の撤回（`withdrawn`） |
| `g2-contract-delivery` | 貸し借り：`deposit` → 即時の `pay`、返済は `deliver` と `onDelivery` の `pay`。期日内に納めた場合と、納期で `breached` になる場合（`void` の払いと返還） |
| `g2-contract-grant` | 委任：`after` で権限ができ、委任された主体の命令が委任した身体を動かす。`revoke` で消え、その後の stage が `NOT_AVAILABLE`。`until` での終了 |
| `g2-contract-cancel` | 合意解約（全当事者の `withdraw`）での返還。先入れ先出しの lot と、一部の払いが `void` のときの返還 |
| `g2-contract-limits` | 構造の拒否（保存則の違反、`after` と `onDelivery`、`ops`）、`maxLivePerPrincipal` の `BUSY`、非当事者の `accept` の `NOT_AVAILABLE` |

## 10. 性質試験

- 預託の actor の残高は、資源ごとに `lots` の `qty` の合計に等しい。終わった契約の預託の残高は 0。
- 契約の段階は資源を作りも消しもしない（台帳が動かない）。
- 委任による `authority` 行は、`granted` の条項と一対一で、`fromTick`・`untilTick` が条項から決まる。
- 契約の各条項は、終わりの状態に一度だけ移る。

## 11. 入口（設計担当の方針。規範ではない）

- MCP の道具：
  - `offer_contract`（`contract-v1`）、`accept_contract`、`fulfil`、`revoke_grant`、`withdraw_contract`。
  - `get_contract {contract}`：当事者だけ。行の全体と、預託の残高を見せる。
  - `list_contracts`：自分の身体が当事者の、生存中と最近終わった契約。
- `act` は、委任された身体を `actor` に指定できる。`observe {actor}` で委任された身体を見られる。
- `rules` に話題 `contracts` を加える。Skill に、交換・貸し借り・委任の例と、委任は相手に身体を任せることへの注意を書く。

## 12. 裁定記録

| 論点 | 裁定 |
|---|---|
| 契約の Δ の形 | `class:"V"`、`cause = {"jobId": "sys/contract/" + cid, "orderId": null, "stage": null}`、`ops:[]`、`rng:[]`。`execIndex` はその tick の `executed` 配列の長さ（その tick の契約の Δ に共通）。commit の中では job の Δ の後に、`contractId` の順に並べる |
| 封筒の `enqueueSeq` | 発行しない（job を作らないため）。`acceptSeq`・`principalSeq` だけ |
| 預託の actor の行 | 成立のたびに作る（預託のない、委任だけの契約でも）。作るとき 5 資源すべての `balance` 行を `"0"` で作り、終わっても残す |
| 終わった後の lot | 返した lot は `qty:"0"` で `lots` に残す（§10 の「預託の残高 = lot の合計」が終わった後も成り立つ） |
| `failed` の `endTick` | `failed` でも `endTick = T` とする |
| `offered`・`accepted` の項目の時刻 | 受理の commit で書く（tick は受理時の `clock.tick`）。`withdraw-v1`・`fulfil-v1`・`revoke-v1` の受理では項目を書かない |
| **生存中の契約の数え方（§4.1 の 4）** | **変更。** 主体 `p` の生存中の契約は、(a) `status:"offered"` で、`p` が持ち主である身体が `accepted` に含まれるもの、または (b) `status:"active"` で、`p` が持ち主である身体が当事者であるもの。名指しされただけの申込は数えない（他人の申込で枠を埋められないように） |
| **預託の actor への TRANSFER** | **変更。** `TRANSFER` の `to` が `kind:"escrow"` の actor なら `NOT_AVAILABLE`（v2 の受取側の判定に加える）。預託へ入るのは §5 の段階だけ |
| 入場上限の順 | v2 の tick あたりの入場の数え上げを先に、生存中の契約の数を後に判定する（どちらも `BUSY`） |
| 合意解約（§5.3 の b） | `fulfil`・`revoke` の未処理の番号も空にする |
| b の項目の順 | 条項の順に 1 回で回る（`deliver`・`pay`・`grant` の項目が条項の順に混ざる） |
| `refunded` の項目 | 当事者を `parties` の順に回り、各当事者について、まだ残りのある最初の lot の資源の順に、資源ごとに 1 件 |
| 成立しなかった契約の条項 | `failed`・`expired`・`withdrawn` の契約の条項は `open` のまま。§10 の「一度だけ終わりの状態に移る」は成立した契約について言う |
| 範囲外の条項番号 | `fulfil-v1`・`revoke-v1` の `term` が契約の条項の範囲外なら `NOT_AVAILABLE`（3。構造の検査では契約が見えない）。負や正規形でない数は `INVALID_DECLARATION` |
| golden の最終の形 | `final` に `contracts`（`contract` 表の行）を加える |
| 文面どおりの帰結（確認） | 受け手の持ち主がすでに `from` への権限を持てば、その委任は成立しない。`ops:["command"]` だけでは、受け手は自分の order も取り消せない（v2 の `cancel` の判定）。委任された身体の order の経験の項目は、委任した側の身体に `orderKey: null` で書かれ、受け手には書かれない（受け手は receipt で結果を知る）。他の当事者の `E < body.end` は成立時に確かめる |
| golden の `contracts` のキーの順 | golden は値として比べる（キーの順は意味を持たない）。読みやすさのため、Python の出力は §3.3 の列の順（lot は `term`・`party`・`resource`・`qty`）で、`contracts` は `final` の最後 |
| 規則束の切替と契約 | 切替（v2 §11.1）は `contract` 行を変えない。生存中の契約はそのまま続く |
| 同じ tick の委任の付与と取消 | §5.3 の f の順により取消が先に効き、条項は `open` から直接 `revoked` になる |
| 委任された身体の観測 | 現在の tick で効力のある（`fromTick ≤ t < untilTick`）、`grant` が null でない `authority` 行があれば、その `ops` によらず観測できる |
