---
artifact: phase3_rules_m2
status: NORMATIVE（Phase 3 M2 の実装プロファイル / 概念設計上は PROPOSED）
base: phase3-rules-m1b.md（とその裁定）と、それ以前の規範
language: ja
---

# Phase 3 M2 規範 — 組織（規則束 r13、生成器 g2 version 9 のまま）

Muse が組織をつくり、資源を金庫に集め、規約に従って決め、決めたことを組織 Pilot が機械的に実行し、組織として契約を結べるようにする。

| 正本 | 内容 |
|---|---|
| GOV-01・GOV-04 | 組織は共通の Actor で、個人と同じ台帳を使う |
| GOV-02 | 組織 Pilot は正式な決定と定型だけを実行する |
| GOV-03 | 構成員の意思を上書きせず、離反を許す |
| GOV-06 | 投票には期限があり、無応答で止まらない |
| GOV-13 | 創設者から独立して存続する |

本書に書いていないことは `phase3-rules-m1b.md` までの規範とその裁定に従う。r12 のコードは残さず置き換える。

**生成器と Parameters は変えない**（g2 version 9、`g2-params-v9`、地図も同じ）。組織の上限は規則束の定数とする（§2）。
M2 の構成員は `muse` 行を持つ身体（外部の身体）だけである。NPC は組織に入らない。

## 1. ダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | 変更なし（g2 version 9） |
| `rulesDigest` | `H("rules-v1", {"id":"r13","version":"1"})` |
| 試験用の別版 | `H("rules-v1", {"id":"r13","version":"2"})` |

registry の族は g1 → r2、g2 version 9 → r13。r12 は未登録。

## 2. 規則束の定数

| 名前 | 値 | 意味 |
|---|---|---|
| `orgMaxMembers` | 16 | 1 つの組織の構成員の上限 |
| `orgMaxPerPrincipal` | 4 | 主体の身体が構成員である、生きている組織の数の上限 |
| `orgMaxOpenProposals` | 16 | 1 つの組織の未決の提案の上限 |
| `orgMaxWages` | 16 | 1 つの組織の定めた支払いの上限 |
| `orgMaxNameBytes` | 64 | 組織の名前（UTF-8）のバイト数の上限 |
| `orgMaxLiveContracts` | 8 | 組織が当事者である、生きている契約の上限 |

時間の上限は `contract.maxTicks`（Parameters）を使う。

## 3. tick の段階（規範。この順に行う）

| 順 | 段階 | 正本 |
|---|---|---|
| 1 | 日次処理（日の始まりの tick だけ） | `phase1-rules-m1.md` §7 と以後の変更 |
| 2 | job（order の stage、cancel） | v2 §7、`phase2-rules-m1.md` §3 |
| 3 | 契約の段階 | `phase3-rules-m1.md` §5、M1b |
| 4 | **組織の段階** | 本書 §6 |
| 5 | 定型の段階 | `phase2-rules-m3.md` §5.2 |
| 6 | 思考の段階 | `phase1-rules-m2.md` §6 と以後の変更 |

各段階は、前の段階が確定した作業コピーの上で行う。実装はこの一覧を段階の宣言として持ち、段階ごとの継ぎ足しで表さないことを推奨する（規範ではない）。

## 4. 表と行

### 4.1 ID

- 組織の ID：`orgId = "g/" + hex24(H("org-id", [p, key]))`。`p` と `key` は設立の封筒（§5.2）のもの。
- 提案の ID：`proposalId = "q/" + hex24(H("proposal-id", [p, key]))`。`p` と `key` は提案の封筒のもの。

いずれも世界の活動量を表さない。

### 4.2 state：組織の actor

設立の成立時（§6.1）に作る。

- `actor` 行：`{"actorId": orgId,"capabilities":[],"kind":"org","status":"active"}`。解散で `"dissolved"`。
- `balance` 行：5 資源すべてを `"0"` で作り、解散しても残す。

**口座の actor。** M1 の預託（`kind:"escrow"`）と組織（`kind:"org"`）を合わせて、口座の actor と呼ぶ。身体を持たず、知覚（`observe`・`bodies`）に現れない。

- 組織への `TRANSFER` は許す。構成員も他者も、品物と貨幣を金庫へ入れられる。
- 解散した組織への `TRANSFER` は `NOT_AVAILABLE`。v2 の受取側の判定に、預託の判定（M1 §12）と並べて加える。

### 4.3 control 表 `org`

キー `orgId`。

```
{"orgId","nameB64","founder": actorId,"status":"founding"|"active"|"dissolved",
 "charter":{"decision":"head"|"majority","votingTicks": IntString},
 "head": actorId | null,
 "members":[{"actor","joinedTick"}…],
 "invited":[actorId…],
 "wages":[Wage…],
 "createdTick": IntString | null,"endTick": IntString | null}
Wage = {"wageId": IntString,"to": actorId,"resource","qty","everyTicks","nextTick","untilTick"}
```

**順序。** `members` は加わった順。`invited` は `actorId` のバイト順で、重複を持たない。`wages` は `wageId` の昇順。

**`wageId`。** その組織で 0 から順に振る。行の中で数えるので、世界の活動量を表さない。

### 4.4 control 表 `proposal`

キー `proposalId`。

```
{"proposalId","org","proposer": actorId,"action": Action,"openedTick","closeTick",
 "status":"open"|"passed"|"rejected"|"executed"|"failed",
 "reason": null | 理由,"votes":{actorId: "yes"|"no", …},"passedTick": null | IntString}
```

### 4.5 その他の行の変更

- 経験の項目に `"org"` を加え、`Attention` に `"org"` を加える（8 項目）。詳細は §7。
- 契約の当事者に組織を許す（§8）。

**表集合**：control に `org`・`proposal` を加える。

## 5. 封筒

### 5.1 共通

受理の手続は `phase3-rules-m1.md` §4.1 と同じ（構造 → 冪等 → 機械権限 → 入場上限 → 受理）。

- 要求元 `p` は `actor` の持ち主（`muse[actor].owner == p`）である。actor は `active` で、body があり、`E < body.end`。
- inbox の `kind` は schema の名前から `-v1` を除いたもの。
- order・job は作らない。`acceptSeq`・`principalSeq` を発行し、`enqueueSeq` は発行しない。
- 公開 receipt は `config-v1` と同じ（`status:"applied"`）。
- 入場上限は、v2 の tick あたりの数え上げに加えて、各封筒に書いたものを判定する（`BUSY`）。

**構成員**とは、`org.members` に `actor` がある身体をいう。

### 5.2 `org-found-v1`（設立）

`{"schema":"org-found-v1","key":Id,"actor":Id,"nameB64":String,"charter":{"decision":"head"|"majority","votingTicks":IntString}}`

- 構造：
  - `nameB64` は正規の Base64 で、復号した UTF-8 が 1〜`orgMaxNameBytes` バイト。
  - `1 ≤ votingTicks ≤ maxTicks`。
- 機械権限：`orgId` の行がない。
- 入場上限：`p` の生きている所属（§5.9）が `orgMaxPerPrincipal` 以上なら `BUSY`。
- 効果：`org` 行を作る。
  - `founder = actor`、`head = actor`、`members = [{"actor","joinedTick": E}]`、`status:"founding"`。
  - その他の列は空または null。

### 5.3 `org-propose-v1`（提案）

`{"schema":"org-propose-v1","key":Id,"actor":Id,"org":Id,"action":Action}`

```
Action = {"kind":"pay","to":Id,"resource":R,"qty":IntString}
       | {"kind":"admit","actor":Id}
       | {"kind":"expel","actor":Id}
       | {"kind":"wage","to":Id,"resource":R,"qty":IntString,"everyTicks":IntString,"untilTick":IntString}
       | {"kind":"stopWage","wageId":IntString}
       | {"kind":"charter","decision":"head"|"majority","votingTicks":IntString}
       | {"kind":"head","actor":Id}
       | {"kind":"dissolve"}
       | {"kind":"offer","contract":ContractBody}
       | {"kind":"accept","contract":Id}
       | {"kind":"fulfil","contract":Id,"term":IntString}
       | {"kind":"withdraw","contract":Id}
```

**構造。**

- `qty ≥ 1`。`wage`：`1 ≤ everyTicks ≤ maxTicks`、`untilTick ≥ E`、`untilTick − E ≤ maxTicks`。`charter`：§5.2 と同じ。
- `offer` の `ContractBody` は `contract-v1` から `schema`・`key`・`actor` を除いたもの（`{"parties","acceptBy","terms"}`）。M1／M1b の構造の検査を、組織を申込者として行う（§8）。

**機械権限。**

- 組織が `active` で、`actor` が構成員。
- 動作ごとの条件：
  - `pay`・`wage` の `to` は存在する actor。
  - `admit` の `actor` は `muse` 行を持つ `active` の person で、構成員でも招待中でもない。
  - `expel`・`head` の `actor` は構成員。
  - `stopWage` の `wageId` は `wages` にある。

その時点で成り立たなくなった条件は、実行時（§6.2）に改めて判定する。

**入場上限。** 組織の `open` と `passed` の提案の数が `orgMaxOpenProposals` 以上なら `BUSY`。

**効果。**

1. `proposal` 行を作る。
   - `proposer = actor`、`openedTick = E`、`closeTick = E + charter.votingTicks`、`status:"open"`、`votes = {actor: "yes"}`。
   - 提案者は賛成を投じたものとする。
2. 続けて §6.3 の決定の判定を、この受理の時点で行う。
   - `head` の規約で提案者が長なら、その場で `passed`（`passedTick = E`）になる。

### 5.4 `org-vote-v1`（投票）

`{"schema":"org-vote-v1","key":Id,"actor":Id,"proposal":Id,"vote":"yes"|"no"}`

- 機械権限：提案が `open` で、`actor` がその組織の構成員で、`votes` に `actor` がない。
- 効果：`votes` に加える。続けて §6.3 の決定の判定を、この受理の時点で行う。

### 5.5 `org-join-v1`（加入）

`{"schema":"org-join-v1","key":Id,"actor":Id,"org":Id}`

- 機械権限：組織が `active` で、`actor ∈ invited`。
- 入場上限：§5.2 と同じ。
- 効果：
  - `invited` から除き、`members` の末尾に `{"actor","joinedTick": E}` を加える。
  - `members` が `orgMaxMembers` を超えるなら、機械権限で `NOT_AVAILABLE` とする（受理しない）。

### 5.6 `org-leave-v1`（脱退）

`{"schema":"org-leave-v1","key":Id,"actor":Id,"org":Id}`

- 機械権限：組織が `active` か `founding` で、`actor` が構成員。
- 効果：`members` から除く。いつでも脱退できる（GOV-03）。
  - 脱退する構成員が長なら、残る構成員の最初の者（`members` の順）が長になる。残りがいなければ `null`。
  - 脱退した構成員の `open` の提案はそのまま残り、票も残る。決定の判定（§6.3）は、その時点の構成員の票だけを数える。

### 5.7 `org-decline-v1`（招待を断る）

`{"schema":"org-decline-v1","key":Id,"actor":Id,"org":Id}`

- 機械権限：`actor ∈ invited`。
- 効果：`invited` から除く。

### 5.8 経験の項目を書く時点

受理の効果で、§7 の項目を書く（tick は受理時の `clock.tick`）。

### 5.9 生きている所属

主体 `p` の生きている所属は、`status` が `founding`／`active` の組織のうち、`p` が持ち主である身体が構成員であるものの数とする。

## 6. 組織の段階

各 tick で、契約の段階の後、定型の段階の前に行う（§3）。

**処理の順。**

1. `status` が `founding` の組織を `orgId` のバイト順に（§6.1）。
2. `active` の組織を `orgId` のバイト順に見て、各組織で §6.2 → §6.3 → §6.4 → §6.5 を行う。

**Δ の形。** state を変えた組織ごとに Δ を 1 件作る。

- `class:"V"`、`cause = {"jobId": "sys/org/" + orgId, "orderId": null, "stage": null}`、`ops:[]`、`rng:[]`。
- `execIndex` は、その tick の `executed` 配列の長さ（その tick の組織の Δ に共通）。
- commit の中では、契約の Δ の後に、`orgId` の順に並べる。

control の変更（`org`・`proposal`・`exp` の行）は、その tick の commit に載る。この段階は tick 予算を使わない（件数は §2 の定数で抑える）。

### 6.1 設立の成立

`founding` の組織について、次を行う。

- 創設者の身体が `active` で、body があり、`T < body.end`：
  - 組織の actor と 5 つの `balance` 行を作る（Δ）。
  - `status:"active"`、`createdTick = T`。
- そうでなければ：`status:"dissolved"`、`endTick = T`、`reason` はなし（actor は作らない）。

### 6.2 構成員の確認

構成員の身体のうち、`active` でない、body がない、または `T ≥ body.end` のものを、`members` から除く（`left`、理由 `NO_BODY`）。

- 長を除いたら、§5.6 と同じ規則で長を移す。
- 構成員が 0 人になった組織は `active` のまま残る（資産は金庫に残る。GOV-13）。提案と投票はできない。

### 6.3 決定の判定（受理の時点と、組織の段階で）

`open` の提案について、次を判定する。

- 構成員の数を `n`（その時点の `members`）、構成員の `yes` の票の数を `y`、`no` の票の数を `x` とする。
- 規約が `head`：
  - 長が `yes` を投じていれば `passed`。
  - 長が `no` を投じていれば `rejected`。
- 規約が `majority`：
  - `2 × y > n` なら `passed`。
  - `2 × x ≥ n` なら `rejected`。
- **組織の段階だけで**行う判定：まだ `open` で、`T ≥ closeTick` なら `rejected`（理由 `EXPIRED`）。
- `passed` にしたら `passedTick` を、受理の時点では `E`、組織の段階では `T` にする。

規約の変更（`charter` の実行）は、その後に判定する提案に効く。すでに `passed` の提案には効かない。

### 6.4 実行

`passed` の提案を `(passedTick, proposalId)` の順に実行する。実行の時点の条件を改めて判定し、成り立たなければ `failed`（理由）にする。

| 動作 | 実行（成功で `executed`） | 失敗の理由 |
|---|---|---|
| `pay` | 金庫 → `to` へ移す | 金庫の不足は `INSUFFICIENT`。`to` が `active` でない、または解散した組織は `NOT_AVAILABLE` |
| `admit` | `invited` に加える | `actor` が `muse` 行を持つ `active` の person でない、すでに構成員、すでに招待中は `NOT_AVAILABLE` |
| `expel` | `members` から除く（長なら §5.6 で移す） | 構成員でない |
| `wage` | `wages` に加える（`wageId` は組織で次の番号、`nextTick = T + everyTicks`） | `wages` が `orgMaxWages` に達した |
| `stopWage` | `wages` から除く | ない |
| `charter` | 規約を置き換える | — |
| `head` | 長を置き換える | 構成員でない |
| `dissolve` | §6.6 | — |
| `offer`・`accept`・`fulfil`・`withdraw` | §8 | §8 |

`failed` の理由は `INSUFFICIENT` か `NOT_AVAILABLE`。

### 6.5 定めた支払い

`wages` を `wageId` の順に見て、`nextTick ≤ T` のものについて次を行う。

1. `T > untilTick` なら、その支払いを `wages` から除く（`wageEnded`）。
2. そうでなく、金庫に `qty` 以上あり、`to` が `active` なら、移す（`wagePaid`）。
   - 満たさなければ移さない（`wageUnpaid`。借りは記録しない）。
3. `nextTick += everyTicks`。

### 6.6 解散

金庫の残りを、資源ごとに、その時点の構成員へ等しく分ける。

- 各構成員へ `qty div n` を、`members` の順に移す。
- 余り `qty mod n` は、`members` の順に 1 ずつ配る。
- 構成員が 0 人なら移さない。
- 組織の生きている契約（§8）はそのまま続く。組織が受け取る分は金庫に入り、解散した組織にはそれ以上の判断ができない。

その後、`status:"dissolved"`、`endTick = T`。actor 行の `status:"dissolved"`。`open` の提案はすべて `rejected`（理由 `DISSOLVED`）にする。

## 7. 経験

経験の項目に `"org"` を加える：`{"kind":"org","org": orgId,"event": 出来事,"proposal": proposalId|null,"detail": 値|null}`。
`Attention` に `"org"` を加える（8 項目。既定値 `"notify"`）。

| 出来事 | 書く先 | `detail` |
|---|---|---|
| `invited` | 招待された身体 | `{"nameB64","charter","members"}`（構成員の `actorId` の配列） |
| `proposed` | 全構成員 | 提案の `action` |
| `voted` | 全構成員 | `{"actor","vote"}` |
| `passed`・`rejected`・`executed`・`failed` | 全構成員 | `rejected`・`failed` は理由、他は null |
| `joined`・`left`・`declined` | 全構成員（`left` は去った身体にも） | `{"actor"}`。`left` は `{"actor","reason"}`（`LEFT`・`EXPELLED`・`NO_BODY`） |
| `founded` | 創設者 | null |
| `wagePaid`・`wageUnpaid`・`wageEnded` | 全構成員と、受け取る身体（構成員でなくても `muse` 行があれば） | `{"wageId","to","resource","qty"}` |
| `dissolved` | 解散の時点の全構成員 | 各構成員へ移した量 `{resource: qty}` |

**水準。**

- `invited` と、構成員自身の投票が要る `proposed`（規約が `majority`）は、`attention.org` を一段上げる。
- 他は `attention.org` のまま。

**書く順。** 全構成員に書く項目は、`members` の順に回る。

## 8. 組織と契約

組織は契約の当事者になれる（M1 の「当事者は `muse` 行を持つ身体」を、「`muse` 行を持つ身体、または `active` の組織」に広げる）。組織の契約の行為は、すべて決定（提案の実行）を通す。

### 8.1 組織が申込む（`offer` の実行）

`ContractBody` を、組織を申込者として受理したものとして扱う。

- `cid = "c/" + hex24(H("contract-id", [orgId, proposalId]))`。
- `proposer = orgId`、`accepted = [orgId]`。
- 機械権限・上限（M1 §4.2・§4.1 の 4）：
  - 主体の数え上げの代わりに、組織の生きている契約が `orgMaxLiveContracts` 以上なら `failed`（`NOT_AVAILABLE`）。
  - その他の条件を満たさなければ `failed`（`NOT_AVAILABLE`）。

### 8.2 その他の行為

| 動作 | 実行 | 失敗 |
|---|---|---|
| `accept` | 組織を `accepted` に加える | 契約が `offered` でない、組織が当事者でない、すでに承諾済み、期限切れ → `NOT_AVAILABLE`。上限は 8.1 と同じ |
| `fulfil` | 組織の `deliver` を `fulfil` の列に加える（M1 §4.4 と同じ。納めるのは金庫から） | 条件を満たさない → `NOT_AVAILABLE` |
| `withdraw` | 組織を `withdraw` の列に加える | 条件を満たさない → `NOT_AVAILABLE` |

M1 の封筒（`accept-v1` など）は、組織の当事者には使えない（`actor` は身体だけ）。

### 8.3 組織が当事者の契約の扱い

- **預託と払い。** 組織の預託は金庫から、組織への払いと返還は金庫へ移す。
- **委任。** `grant` の `from`・`to` は身体だけとする（組織への委任は扱わない。構造で `NOT_AVAILABLE`）。
- **経験。** 組織が当事者の契約の項目（M1 §7）は、組織の全構成員の身体に書く。
  - 当事者を指す欄には `orgId` を書く。
  - 項目の水準は、それぞれの身体の `attention.contract`（`offered` は一段上げる）。
- **見える者。** 組織の契約は、組織の構成員の持ち主にも見せる（M1 §8 の当事者の持ち主に加えて）。

## 9. 公開と秘匿

- 組織の行・提案・金庫の残高は、構成員の持ち主だけに見せる。招待された身体の持ち主には、招待の項目（§7）の範囲だけを見せる。
- 組織の actor は知覚に現れない。組織の ID は活動量を表さない。
- 非構成員の照会は、存在しない組織と同じ答え（`NOT_AVAILABLE`）。

## 10. golden とシナリオ

g2 のシナリオと golden はすべて r13 で作り直す（地図は g2 version 9 のまま）。g1 の 14 件は変えない。次を加える。

| 名前 | 確かめること |
|---|---|
| `g2-org-found` | 設立（`founding` → `active`）と金庫の actor。招待 → 加入、招待を断る、脱退で長が移る。体の終わりで `NO_BODY` |
| `g2-org-vote` | 規約 `head`（長の提案は即決、他の提案は長の票）と `majority`（過半の賛成で可決、半数以上の反対で否決、期限で `EXPIRED`）。規約の変更が後の提案だけに効く |
| `g2-org-treasury` | 構成員の `TRANSFER` で金庫へ。`pay` の成功と `INSUFFICIENT`。定めた支払いの `wagePaid`・`wageUnpaid`・`wageEnded`。解散での等分と余り |
| `g2-org-contract` | 組織の申込・承諾・納める・撤回。組織の預託が金庫から出て、払いが金庫へ入る。項目が全構成員に届く |
| `g2-org-limits` | 構造の拒否、`orgMaxPerPrincipal`・`orgMaxOpenProposals` の `BUSY`、非構成員の提案・投票の `NOT_AVAILABLE`、解散した組織への `TRANSFER` の `NOT_AVAILABLE` |

## 11. 性質試験

- 組織の段階は資源を作りも消しもしない（台帳が動かない）。
- 各提案は一度だけ `open` を出る。`passed` は一度だけ `executed` か `failed` になる。
- 構成員の数は `orgMaxMembers` を超えない。長は構成員であるか `null`。
- 解散した組織の金庫には、解散の後に組織の行為で入ったものしかない。

## 12. 裁定記録

| 論点 | 裁定 |
|---|---|
| `rejected` の理由 | **規範の補い。** 票による否決（§6.3 の `head` の長の `no`、`majority` の `2 × x ≥ n`）は `"VOTED_DOWN"`、期限は `"EXPIRED"`、解散は `"DISSOLVED"`。`proposal.reason` と `rejected` の項目の `detail` に入れる |
| 組織の契約の ID | §8.1 のとおり `"c/" + hex24(H("contract-id", [orgId, proposalId]))`。入口はこの式で求めてよい |
| `founded` の項目の時点 | 設立の受理の commit で書く（§5.8） |
| **設立の成立と創設者（変更）** | §6.1 で、創設者の身体の条件に加えて、創設者がまだ構成員であることを要する。脱退していれば `status:"dissolved"`（actor は作らない） |
| 組織の Δ の順 | 設立の成立と `active` の組織の処理を問わず、Δ とその `deltaSeq` は `orgId` の順 |
| 同じ tick に成立した組織 | その tick の §6 の 2（`active` の処理）では扱わない |
| 判定の順 | 組織の段階の §6.3 は `proposalId` のバイト順。受理の時点の判定は、その封筒の提案だけ |
| 解散の後に残った `passed` | 同じ実行の巡で、解散の後の `passed` の提案は `failed`（`NOT_AVAILABLE`） |
| 解散した組織の支払い | 同じ段階で先に解散した組織の定めた支払いは行わない |
| 実行の項目の順 | 効果の項目（`invited`・`left`・`dissolved`・`rejected`）を先に、`executed` を後に書く。`invited` と `left`（`EXPELLED`）は `proposal: null`（非構成員に提案を見せない） |
| `proposed` の水準と提案者の票 | `majority` では提案者以外の構成員に一段上げる。`head` では上げない。提案者の暗黙の賛成は `voted` の項目を書かない |
| **`wageId`（変更）** | `org` 行に `"wageSeq"`（`IntString`、設立時 `"0"`）を加え、`wageId = wageSeq`、その後 `wageSeq += 1`。番号は再利用しない |
| **`pay`・`wage` の宛先（変更）** | 提案の受理でも実行でも、`to` は `kind` が `person` の actor か、`org` 行を持つ組織でなければならない（預託や集落は不可）。満たさなければ受理で `NOT_AVAILABLE`、実行で `failed`（`NOT_AVAILABLE`）、定めた支払いは `wageUnpaid` |
| `pay` の失敗の順 | 受取側の `NOT_AVAILABLE` を先に、金庫の `INSUFFICIENT` を後に判定する（v2 の TRANSFER の順） |
| 解散した組織への契約の払い | §6.6 により、組織が受け取る契約の払いと返還は、解散した組織の金庫にも入る（M1 の「`to` が active でなければ void」の例外） |
| 組織の生きている契約 | M1 §12 の主体の数え方と同じ：`offered` で組織が `accepted` にある、または `active` で組織が当事者 |
| 組織の承諾の期限 | 組織の段階（tick `T`）で `T ≤ acceptBy` を要する。成立は `acceptBy + 1` になりうる |
| **組織の申込の期限（変更）** | `offer` の実行の時点でも `T ≤ acceptBy` を確かめ、過ぎていれば `failed`（`NOT_AVAILABLE`） |
| 組織への委任 | 構造の検査では組織と身体を区別できないので、`contract-v1` は機械権限で、組織の申込は実行で `NOT_AVAILABLE` |
| 集落の actor | 集落の actor も `kind:"org"` だが、本書の組織の規則（契約の当事者、解散した組織への TRANSFER）は `org` 行を持つ組織（`g/…`）だけに効く |
| **構成員 0 人の組織（変更）** | `n = 0` のときは票による否決をせず、`open` の提案は期限で `EXPIRED` になる |
| golden の `final` | `contracts` の後に `orgs`・`proposals` を加える。`votes` は `actorId` のバイト順 |
| `dissolved` の項目と招待を断る | `dissolved` の `detail` は正の分配だけ（なければ `{}`）。`org-decline-v1` は組織の状態を問わない（解散した組織の招待も断れる） |
| 照会の「最近」 | 決着した提案は `passedTick` か `closeTick` が `tick − ticksPerDay` 以上、解散した組織は `endTick` が同じ範囲。招待は `active` の組織のものだけ（どの身体が招待されたかは載せない。複数の身体を持つ主体が必要になれば入口で `actor` を加える） |
| 組織自身への `pay`・`wage` | 許す（`org` 行を持つ組織）。何も動かない（`executed`／`wagePaid`） |
| §6.1 の身体の条件 | 受理で `E < body.end`、成立は `T = E` なので、身体の条件で不成立になることはない（文面は残す）。実際に効くのは創設者の脱退だけ |
| 設立中の構成員の確認 | §6.2 は `active` の組織だけに行う。設立中の組織の構成員の死は、成立の後の最初の段階で扱う |
| 解散した組織の契約を見る者 | 解散の時点の最後の構成員の持ち主が、組織の契約を引き続き見られる |
| 設立中の組織への支払い | 提案の受理では、`org` 行を持つ設立中の組織も宛先として受け付ける。実行の時点で組織が `active` でなければ、`pay` は `failed`（`NOT_AVAILABLE`）、定めた支払いは `wageUnpaid` |
