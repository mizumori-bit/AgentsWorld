---
artifact: phase0_profile_v2
status: NORMATIVE (実装プロファイル v2 / 概念設計上は PROPOSED)
supersedes: phase0_profile_v1（git 履歴で参照可能。v1 の規則束を実装するコードは保持しない）
source: muse_world_implementation_spec_phase0_v0.1.1.md §3〜§7
language: ja
---

# Phase 0 実装プロファイル v2 — 規範定義

実装仕様 v0.1.1 が「PROPOSED の実装プロファイル」として残した型・行・順序・ハッシュ対象を、
**二つの独立実装が同じバイト列・同じダイジェストに到達できる粒度**で確定する。
本書と実装仕様が食い違う場合は実装仕様が優先し、本書を直す。ただし §13 に列挙した意図的な相違は本書が優先する。
本書と実装コードが食い違う場合は本書が優先する。

v1 からの変更は §13 にまとめた。要旨：入場上限を主体ごとにする（公平性）、公開面から世界共通の連番を除く（AC-14）、記録の重複を減らす（容量）。

検証済みの基準値：§6 の `payloadDigest(k1) = 5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9`
（`H("request-v1", command)`。`command-v1` は v2 でも不変なので値も不変）。

## 1. 値と正規化 C1

### 1.1 値の領域

C1 値は `null | true | false | 文字列 | 配列 | オブジェクト` のみ。**JSON 数値は領域外**で、ハッシュ対象・永続化対象の論理レコードに現れない。
数量・tick・seq・座標・カウンタはすべて十進整数文字列で表す。

| 型 | 規則 |
|---|---|
| `IntString` | `^(0|[1-9][0-9]*)$`、値域 0 〜 2^63−1 |
| `SignedIntString` | `^(0|-?[1-9][0-9]*)$`、値域 −2^63 〜 2^63−1（`-0` は不正） |
| `Id` | `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$`（大文字小文字を区別する ASCII） |
| `Hex64` | `^[0-9a-f]{64}$` |
| 文字列一般 | 整形式 Unicode（孤立サロゲートなし）かつ NFC |
| オブジェクトのキー | 印字可能 ASCII（0x20〜0x7E）、1 文字以上、オブジェクト内で一意 |

内部演算は任意精度整数で行い、格納前に値域を確認する。

### 1.2 外部入力の厳格パース

外部から受け取るバイト列（コマンド本文、Parameters、アーカイブ内 JSON）は次をすべて満たさなければ拒否する。

- BOM なしの妥当な UTF-8
- RFC 8259 の JSON テキストで、**数値トークンを含まない**
- 重複キーなし（同一オブジェクト内でエスケープ解除後に同じキーが二度現れたら拒否）
- 全文字列・全キーが §1.1 を満たす（`\uD800` 等のエスケープで作った孤立サロゲート、非 NFC を拒否）
- 入れ子の深さ 16 以下。深さは配列・オブジェクトの入れ子数で数え、最上位のコンテナを 1、スカラーは 0 とする（16 重は可、17 重は拒否）

受け入れ側は入力を「直して」受理しない。正規化するのはハッシュ計算のための直列化だけである。

### 1.3 正規バイト列

`C1(v)` は RFC 8785 (JCS) を §1.1 の領域に限定したもの：

- 空白なし。オブジェクトのキーはコード単位の昇順（キーは ASCII なのでバイト昇順と同じ）。配列は与えられた順。
- 文字列は ECMAScript `JSON.stringify` と同じ直列化：`"` と `\` をエスケープ、U+0008/0009/000A/000C/000D は `\b \t \n \f \r`、
  その他の U+0000〜U+001F は `\u00xx`（16 進小文字）、それ以外はそのままの UTF-8。U+007F、U+2028、U+2029 はエスケープしない。
- 結果を UTF-8 でバイト列にする。

`H(domain, item1, …, itemN) = lowercase_hex(SHA-256(C1([domain, item1, …, itemN])))`。

集合・行集合の整列は、各要素の主キー `k` について `C1(k)` のバイト列の辞書順（符号なしバイト比較）。重複キーは不正。

## 2. 局所乱数 R1

```
drawHex(seedHex, ruleDigest, stream, entity, tick, drawIndex)
  = H("draw-v1", seedHex, ruleDigest, stream, entity, tick, drawIndex)
draw64 = drawHex の先頭 16 hex 文字を符号なし big-endian 64 bit 整数として読む
bit    = draw64 の最下位ビット
```

`tick` と `drawIndex` は `IntString`。順序依存のグローバル PRNG は置かない。

## 3. 規則束とダイジェスト

| 名前 | 定義 |
|---|---|
| `genDigest` | `H("gen-v1", {"id":"g1","version":"2"})` |
| `rulesDigest` | `H("rules-v1", {"id":"r2","version":"1"})` |
| `paramsDigest` | `H("params-v1", params)` |
| `payloadDigest` | `H("request-v1", payload)` |
| `rowHash` | `H("row", table, key, row)` |
| `deltaDigest` | `H("delta-v2", deltaRecord)` |
| `commitHash` | `H("commit-v2", prevHash, commitRecord)`、Genesis の `prevHash` は `"0"`×64 |

`canon` 版は `"c1"`、`rng` 版は `"r1"`。地形の draw は `genDigest` を使うので、同じ seed でも v1 と v2 の地形は一致しない。

## 4. Parameters と Genesis（生成器 g1 version 2）

### 4.1 Parameters `g1-params-v2`

既定値の暗黙展開はしない。全フィールド必須。基準 fixture **G1** は次の値と `seed = "0"×64`。

```json
{"schema":"g1-params-v2","width":"3","height":"2","resource":"grain",
 "balances":{"A":"10","B":"0","G":"0"},
 "lifespanEnd":"1000",
 "principals":{"pA":["A"],"pB":["B"]},
 "limits":{"maxStages":"8","maxOpsPerStage":"8","maxSpanTicks":"64","maxCommandBytes":"8192",
           "rootBudget":"128","tickBudget":"128",
           "maxLiveOrdersPerPrincipal":"16","maxAdmissionsPerPrincipalPerTick":"4"}}
```

制約：全階層でフィールド集合は完全一致（未知・欠落は拒否）。`seed` は `Hex64`。`width ≥ 2`、`height ≥ 1`、`width × height ≤ 65536`。`resource` は `Id`。
`balances` のキーはちょうど `A`,`B`,`G` で合計は 2^63−1 以下。`lifespanEnd ≥ 1`。`principals` のキーは `Id`、値は `A`,`B`,`G` の部分集合（空でない配列、重複なし）で、`principals` 自体は空でもよい。
`limits` の各値は 1 以上。違反は世界を生成せず拒否する。
試験用の派生世界は Parameters を変えて作る（例：`tickBudget` を 12 に、`pG` を追加）。G1 自体は回帰 fixture として不変。

### 4.2 Genesis の行

**state 領域**

| 表 | 主キー | 行 |
|---|---|---|
| `cell` | `"x,y"`（例 `"2,1"`） | `{"x","y","passable":bool}`。`y=0` の行はすべて通行可。`y≥1` は `bit(seed, genDigest, "terrain", "x,y", "0", "0") == 0` なら通行可 |
| `actor` | `actorId` | `{"actorId","kind","status":"active","capabilities":[…]}`。A・B は `kind:"person"`, `capabilities:["move","transfer"]`。G は `kind:"org"`, `capabilities:["transfer"]`。capabilities は文字列のバイト昇順 |
| `body` | `actorId` | A：`{"actorId":"A","x":"0","y":"0","born":"0","end":lifespanEnd}`、B：`x="1",y="0"`。G は行なし |
| `balance` | `[actorId, resource]` | `{"actorId","resource","qty"}`。A・B・G の 3 行（ゼロ残高行も保持） |

**control 領域**

| 表 | 主キー | 行 |
|---|---|---|
| `authority` | `[principalId, actorId]` | `{"principalId","actorId","ops":["cancel","command"],"fromTick":"0","untilTick":null,"revision":"0"}`。`principals` の各組に 1 行 |
| `clock` | `"clock"` | `{"id":"clock","tick":"0"}` |
| `counters` | `"counters"` | `{"id":"counters","acceptSeq":"0","enqueueSeq":"0","deltaSeq":"0"}` |
| `decision` | — | Genesis では空 |
| `inbox` | `[principalId, key]` | Genesis では空 |
| `job` | `jobId` | Genesis では空 |
| `order` | `orderId` | Genesis では空 |
| `principal` | `principalId` | `{"principalId","seq":"0"}`。`principals` の各キーに 1 行 |
| `rules` | `"rules"` | `{"id":"rules","gen":genDigest,"rules":rulesDigest,"params":paramsDigest,"canon":"c1","rng":"r1","effectiveTick":"0"}` |

領域ごとの表集合は固定（state：`actor, balance, body, cell`／control：`authority, clock, counters, decision, inbox, job, order, principal, rules`）。空の表もハッシュ木に含める。
`worldId`・`lineageId`・`generation`・壁時計・DB 物理情報・commit 自身の digest は**どちらの領域にも含めない**。

### 4.3 Genesis commit

`commitNo "0"` の commitRecord（§8）は `kind:"genesis"`、`tickBefore`=`tickAfter`=`"0"`、`cutoff:"0"`、
`input:{"seed":seed,"params":params,"gen":genDigest,"rules":rulesDigest}`、`executed:[]`、`deltas:[]`、`control:[]`。
Genesis の行は生成規則から再現するため `control` 差分に列挙しない。

## 5. ハッシュ木

```
rowHash(table,key,row)   = H("row", table, key, row)
bucketIndex(table,key)   = H("bucket", table, key) の先頭 1 byte（hex 2 文字 "00"〜"ff"）
bucketHash(table,b)      = H("bucket-v1", table, b, [[key,rowHash] …])   // C1(key) バイト順、空なら []
tableHash(table)         = H("table-v1", table, [bucketHash("00") … bucketHash("ff")])
root(domain)             = H("root-v1", domain, [[tableName, tableHash] …]) // tableName のバイト昇順
```

`domain` は `"state"` または `"control"`。`stateRoot = root("state")`、`controlRoot = root("control")`。

## 6. 入力封筒

principal は信頼済みの入口が付与する。本文からは受け取らない。 `sys/` で始まる principal ID はシステムの発行者のために予約する（Parameters で使えば `INVALID_PARAMS`、受理では `NOT_AVAILABLE`）。

### 6.1 `command-v1`

```
{"schema":"command-v1","key":Id,"actor":Id,"expiresTick":IntString,
 "plan":[{"after":IntString,"ops":[Op,…]}, …]}
Op = {"kind":"MOVE","toX":SignedIntString,"toY":SignedIntString}
   | {"kind":"TRANSFER","to":Id,"resource":Id,"qty":IntString}
```

SCHEDULE は「次の stage が存在すること」で表す暗黙作用。未知フィールド・未知 `kind`・未知 `schema` は拒否。

### 6.2 `cancel-v2`

`{"schema":"cancel-v2","key":Id,"targetKey":Id}`

対象は、同じ principal が `targetKey` で受理させた command の order。他の principal の order は指せない。`cancel-v1` は v2 では未知 schema として拒否する。

### 6.3 費用

stage `i`（0 始まり、全 `n` stage）の費用：

```
cost(i) = 1 + |ops_i| + (i < n-1 ? 1 : 0) + (i == 0 ? Σ|ops_j| + n : 0)
rootCost = Σ cost(i)
cancel の費用 = 1
```

例：§7 の k1 は `cost(0)=7`、`cost(1)=2`、`rootCost=9`。

### 6.4 受理手続（この順で判定。先に該当した結果を返す）

現在の確定 tick を `t`、`E = t + 1`、要求元を `p` とする。

1. **構造検査** → `INVALID_DECLARATION`：生入力のバイト長 ≤ `maxCommandBytes`（パース前に判定）、厳格パース、スキーマ完全一致、`C1(payload)` のバイト長 ≤ `maxCommandBytes`。
   command の場合：`1 ≤ n ≤ maxStages`、各 `1 ≤ |ops| ≤ maxOpsPerStage`、`plan[0].after == "0"`、`i ≥ 1` で `after ≥ 1`、
   `Σafter ≤ maxSpanTicks`、`qty ≥ 1`、`rootCost ≤ rootBudget`、`cost(0) ≤ tickBudget`。
2. **冪等照会**：`inbox[[p,key]]` が存在し `payloadDigest` が同じ → `DUPLICATE`（現在の receipt を返す、状態変更なし）。
   存在して異なる → `KEY_REUSED`。
3. **機械権限** → `NOT_AVAILABLE`：command は `authority[[p, actor]]` が存在し、`ops` に `"command"` を含み、
   `fromTick ≤ E` かつ（`untilTick` が null または `E < untilTick`）。
   cancel は次をすべて満たすこと：`inbox[[p,targetKey]]` が存在して `kind == "command"`、その order（`"o/"+inbox.acceptSeq`）の status が `pending`/`waiting`、
   その order を対象とする `pending` の cancel job がない、その order の `actorId` に対して同条件で `"cancel"` を持つ。
   対象不在・越権・取消できない状態（終端済み、取消が処理待ち）は区別せず同じ結果。
4. **入場上限** → `BUSY`（`retryAfterTick = E`）。**数えるのは `p` 自身の行だけ**。この順で判定する：
   - command のみ：`issuer[0] == p` で status が `pending`/`waiting` の order の数 ≥ `maxLiveOrdersPerPrincipal`。
   - cancel のみ：`issuer[0] == p` で status が `pending` かつ `dueTick ≤ t` の cancel job（延期中の取消）が 1 件以上ある。
   - command・cancel の両方：`principalId == p` かつ `eligibleTick == E` の inbox 行の数 ≥ `maxAdmissionsPerPrincipalPerTick`。
   他の principal の活動量はどの判定にも入らない。cancel は同時進行の上限に数えない。上限に達した主体も、tick あたりの入場枠の範囲で、延期中の取消がない限り自分の命令を取消して枠を空けられる。
延期は世界共有の tick 予算の混雑で起きるので、混雑時には取消が `BUSY` になることがある（§12「延期と観測」）。

   **未処理の cancel job の上界。** 新しい cancel を受理する時点で、その主体の未処理の cancel job はすべて延期されていない（`dueTick = E`）、つまり同じ tick 枠で受理されたものである。
   したがって主体ごとの未処理の cancel job は常に `maxAdmissionsPerPrincipalPerTick` 件以下であり、order 1 件につき高々 1 件（step 3）。
   延期された取消の対象が先に終端した場合、その取消は次に予算を得た時点で `already_terminal` で終わる。
5. **到達可能性**（command のみ）→ `INVALID_DECLARATION`：`E + Σafter < expiresTick` でなければ拒否。
6. **受理** → `ACCEPTED`：`acceptSeq = ++counters.acceptSeq`、`enqueueSeq = ++counters.enqueueSeq`、
   `principalSeq = ++principal[p].seq`（`principal[p]` がなければ `seq:"0"` で作ってから加算）。以下を作り、`kind:"accept"` の commit を 1 件確定する（tick は進まない）。

1〜5 で拒否した入力は seq を発行せず、いかなる行も変えず、commit も作らない。

受理で作る行：

| 表 | 行 |
|---|---|
| `inbox` | `{"principalId","key","kind":"command"|"cancel","payloadDigest","principalSeq","acceptSeq","eligibleTick":E,"body":payload}`（以後不変） |
| `order`（command のみ） | キー `"o/"+acceptSeq`。`{"orderId","issuer":[principalId,key],"actorId","pc":"0","stageCount":n,"status":"pending","reason":null,"expiresTick","budgetUsed":"0","resultTick":null,"deltaSeqs":[]}` |
| `job` | command：キー `"j/"+acceptSeq+"/0"`、`{"jobId","kind":"stage","orderId","stage":"0","issuer":[principalId,key],"dueTick":E,"enqueueSeq","status":"pending","outcome":null}`。cancel：キー `"c/"+acceptSeq`、`kind:"cancel"`、`orderId` は受理時に解決した対象 order、`stage:null`、他は同形 |
| `principal` | `seq` を加算した行 |

`acceptSeq`・`orderId`・`jobId`・`enqueueSeq` は内部の識別子・順序であり、公開面（§8.3、エラー本文）に出さない。

## 7. tick 手続

`T = clock.tick + 1`、`cutoff = counters.acceptSeq`、`remaining = tickBudget`。
`status == "pending"` かつ `dueTick ≤ T` の job を `(dueTick, enqueueSeq)` の昇順（整数比較）に並べ、先頭から処理する。

並びは tick 開始時に確定する。ただし各 job に到達した時点で `status` を読み直し、同じ tick 内の先行 cancel job によって既に `pending` でなくなった job は
**飛ばす**（費用を消費せず、`executed` にも載せない）。

各 job `J`（費用 `c`）：

0. `remaining < c` なら**ここで打ち切る**。`J` と以降の job は一切変更しない（延期）。そうでなければ `remaining -= c`。

**stage job**（対象 order を `O`、stage 番号 `s = O.pc`）：`O.budgetUsed += c` の上で次を順に判定する。

1. `T ≥ O.expiresTick` → 結果 `expired`、理由 `EXPIRED`。
2. `authority[[issuer.principalId, O.actorId]]` が `"command"` を持ち `fromTick ≤ T` かつ（`untilTick` null または `T < untilTick`）でなければ → `failed` / `NOT_AVAILABLE`。
3. actor が存在し `status == "active"`。`kind == "person"` なら body が存在し `T < body.end`。満たさなければ → `failed` / `NOT_AVAILABLE`。
4. `s == 0` のとき：現状態の作業コピー上で**全 stage の全 op を宣言順に仮実行**する。最初に失敗した op の理由で → `failed`（Δ なし）。
5. 現状態の作業コピー上で stage `s` の op を宣言順に実行する。失敗した op の理由で → `failed`。
6. 全成功 → 結果 `ok`。`deltaSeq = ++counters.deltaSeq` の Δ を 1 件作り、作業コピーを確定候補へ反映。`O.pc += 1`、`O.deltaSeqs` に追記。
   次 stage があれば job `"j/"+acceptSeq+"/"+O.pc` を `dueTick = T + after`、`enqueueSeq = ++counters.enqueueSeq`、`status:"pending"` で作り `O.status = "waiting"`。
   なければ `O.status = "completed"`、`O.resultTick = T`。

`ok` 以外では state 行・`deltaSeq` を変えない。`O.status` を `failed`/`expired`、`O.reason` を理由、`O.resultTick = T` とする。
いずれの結果でも `J.status = "done"`、`J.outcome` = 結果。

**op の成立条件**（作業コピー上で判定）

| op | 失敗理由 |
|---|---|
| `MOVE` | actor が `"move"` を持たない／body がない／目的地が現在位置からマンハッタン距離 1 でない／`cell["x,y"]` が存在しない／通行不可 → すべて `NOT_AVAILABLE`。成立時は body の `x`,`y` を更新（同一マスの共在可） |
| `TRANSFER` | actor が `"transfer"` を持たない／`to` が actor 表にない／`to == actor` → `NOT_AVAILABLE`。`balance[[actor,resource]]` がない、または `qty` 未満 → `INSUFFICIENT`。受取側の加算が値域超過 → `NOT_AVAILABLE`。成立時は送付元 −qty、受取側 +qty（受取側の行がなければ作る） |

**cancel job**（対象 order を `O`）：

1. `authority[[issuer.principalId, O.actorId]]` が `"cancel"` を持ち T で有効でなければ → 結果 `not_available`。
2. `O.status` が `pending`/`waiting` → `O.status = "cancelled"`、`O.reason = "CANCELLED"`、`O.resultTick = T`。
   `O` の `pending` の stage job を `status:"cancelled"`（`outcome` は null のまま）にする。結果 `cancelled`。
3. それ以外 → 結果 `already_terminal`。

いずれも `J.status = "done"`、`J.outcome` = 結果。

全 job の処理（または打切り）後、`clock.tick = T` とし、`kind:"tick"` の commit を 1 件確定する。処理対象が 0 件でも commit は作る（Δ は作らない）。

## 8. 記録

### 8.0 行の変更項目

Δ の `changes` と commit の `control` は、同じ形の変更項目の配列である：

```
{"table","key","before":row|null,"after":row|null}
```

`before` は変更前の行（行がなかったら null）、`after` は変更後の行（削除なら null）。
変更前の基準は、Δ の `changes` ではその Δ の直前の状態（同じ tick の先行 Δ を反映済み）、commit の `control` では commit 開始時の状態。
保存層が state 行へ適用する commit 全体の正味の差分（実装上の `stateChanges`。ハッシュ対象の記録には含まれない）も、commit 開始時の状態を基準にする。
`(table のバイト昇順, C1(key) のバイト順)` で整列、同じ行は 1 要素（最初の変更前と最終の変更後）、変更前と変更後が等しい行は載せない。
Replay は現在の行が `before` と C1 バイト列で一致することを確かめてから `after` を適用する。
（v2 の作業中に変更前の行を `rowHash` に置き換える案を試したが、圧縮後の履歴が約 51% 増えたため採らない。§13.1）

### 8.1 deltaRecord

```
{"deltaSeq","tick","execIndex","class":"V",
 "cause":{"jobId","orderId","stage"},
 "rules":rulesDigest,
 "ops":[stage の op …],
 "changes":[変更項目 …],
 "rng":[]}
```

`execIndex` はその tick の `executed` 配列内の位置（`IntString`）。`changes` は state 領域のみ。`class` は ΔS/ΔV/ΔR を `"S"|"V"|"R"` で表す（Phase 0 は常に `"V"`）。

### 8.2 commitRecord

```
{"commitNo","kind":"genesis"|"accept"|"tick"|"rules"|"decision",
 "tickBefore","tickAfter","cutoff",
 "input": null | object,
 "executed":[{"jobId","outcome","reason":null|string,"deltaSeq":null|IntString} …],
 "deltas":[deltaDigest …],
 "control":[変更項目 …],
 "stateRoot","controlRoot","rules":rulesDigest}
```

- `accept`：`input = {"principalId","payloadDigest"}`、`tickBefore` = `tickAfter` = 現 tick、`cutoff` = 受理後の `acceptSeq`、`executed:[]`、`deltas:[]`。
  受理本文は `control` の中の新しい inbox 行（`before:null`）の `after.body` が運ぶ。本文を `input` に重ねて記録しない。
  Verify はこの inbox 行を取り出し、`H("request-v1", body) == input.payloadDigest` を確かめてから `C1(body)` で受理を再実行する。
- `tick`：`input = null`、`cutoff` = tick 開始時の `acceptSeq`。`executed` は処理した job の順。延期した job は載せない。
  `executed` の各要素は、`ok` なら `reason:null` と `deltaSeq`、`failed` なら理由コードと `deltaSeq:null`、`expired` なら `reason:"EXPIRED"`、
  cancel job（`cancelled`/`already_terminal`/`not_available`）は `reason:null`・`deltaSeq:null`。
- `rules`：規則束の切替（§11.1）。`input = {"rules":新rulesDigest}`。
- `decision`：採用した外部判断の記録（§11.2）。`input = {"principalId":"sys/router","payload":採用封筒}`。`decision` 行は封筒全体を持たないので、本文は `input` に置く。
- `stateRoot`／`controlRoot` は commit 適用後の値。`rules` は適用時点の `rulesDigest`。
- `commitNo` は 0 から 1 ずつ増える。受理だけでも進む。

Head（ハッシュ領域外）：`worldId, commitNo, tick, lastAccept, lastDelta, enqueueSeq, rules, stateRoot, controlRoot, logHead`。`logHead` は最新の `commitHash`。

### 8.3 公開 receipt（投影）

要求元 principal に返す receipt。`inbox` 行と、command は `order` 行、cancel は `job` 行から導出する。
**`acceptSeq`・`orderId`・`jobId`・`enqueueSeq`・`deltaSeq` は載せない。**

```
{"principalId","key","kind":"command"|"cancel","payloadDigest","principalSeq","eligibleTick",
 "status","reason","resultTick","pc","stageCount","deltaCount","targetKey","outcome"}
```

- command：`status` は order の status（`pending` は `"accepted"` と表示）、`reason`・`resultTick`・`pc`・`stageCount` は order 行から、
  `deltaCount` は `deltaSeqs` の件数、`targetKey:null`、`outcome:null`。
- cancel：`targetKey` は本文の値。job が `pending` の間は `status:"accepted"`、処理後は `status:"completed"` と `outcome`（`cancelled`/`already_terminal`/`not_available`）。
  `reason`・`resultTick`・`pc`・`stageCount`・`deltaCount` は null。
- `deferred`：command はその order の `pending` の stage job（高々 1 件）、cancel はその cancel job が、照会時点の `clock.tick` 以下の `dueTick` で残っている場合、
  `status` を `"deferred"` と表示する（`accepted`・`waiting` より優先。行には保存しない）。
- 整数の項目（`principalSeq`・`eligibleTick`・`resultTick`・`pc`・`stageCount`・`deltaCount`）は `IntString`。

開発者専用の `inspect` は内部行をすべて返してよい。

**主体向けの応答**（`submit`・`receipt`・`observe` と、後続 Phase の MCP 入口）に載せてよいのは、結果コード、公開 receipt、現在の `tick`、`retryAfterTick`、
その主体が権限を持つ actor の位置と残高、要求元自身の入力についての `detail` だけである。Head（`commitNo`・`lastAccept`・`lastDelta`・`enqueueSeq`・各 root・`logHead`）は
世界共通の活動量を表すので載せない。`step`・`run`・`switchRules`・`adoptDecision`・`inspect`・`metrics`・`replay`・`verify` は運用者向けであり、この制限の対象外とする
（例えば `NOT_QUIESCENT` が「生存中の order がある」ことを示すのは運用者向けの情報として許す）。

## 9. 公開コード

| コード | 意味 | CLI 終了値 |
|---|---|---|
| `INVALID_DECLARATION` | 受理前の構造・上限違反 | 2 |
| `NOT_AVAILABLE` | 越権・対象不在・非公開前提の不成立（区別しない） | 2 |
| `KEY_REUSED` | 同じキーで異なる本文 | 2 |
| `BUSY` | 受理前の一時的容量不足。§6.4 の主体別上限は `retryAfterTick` 付き。writer ロックの競合、稼働中の世界の受付キュー満杯もこのコード（`retryAfterTick` なし） | 3 |
| `UNAVAILABLE` | I/O 等で確定を確認できない | 3 |
| `CORRUPT_HISTORY` / `UNSUPPORTED_VERSION` | 履歴・規則・互換性の検証失敗 | 4 |
| `INSUFFICIENT` / `EXPIRED` / `CANCELLED` | 受理後の終端理由（receipt の中身。照会自体は終了値 0） | 0 |
| `WORLD_CLOSED` | シーズンの実時間境界を過ぎた世界への受理・tick 要求 | 2 |

成功コード（終了値 0）：`ACCEPTED` / `DUPLICATE` / `TICKED` / `RULES_SWITCHED` / `ADOPTED`。
§11 の管理操作の拒否コード（終了値 2、記録なし）：`NO_CHANGE` / `NOT_QUIESCENT` / `DECISION_MISMATCH` / `NOT_ADOPTABLE`、
および `switchRules` の `UNSUPPORTED_VERSION`（未登録 digest の指定）と `adoptDecision` の `EXPIRED`（期限後の応答）。
後者二つは同じ名前でも、履歴検証の失敗（終了値 4）や order の終端理由とは別の文脈である。

エラー応答の本文（`detail`・`reason`）にも、他の principal の存在・活動量・内部識別子を含めない。

## 10. 相互照合シナリオ

二つの独立実装が同じ入力から同じ出力を得ることを確認するための形式。

**入力** `fixtures/scenarios/<name>.json`：

```json
{"name":"s2-baseline","seed":"00…00","params":{…},
 "steps":[{"op":"accept","as":"pA","payload":{…}}, {"op":"tick","count":"1"}, …]}
```

**出力** `fixtures/golden/<name>.json`：

```json
{"name":"s2-baseline",
 "genesis":{"genDigest","rulesDigest","paramsDigest","stateRoot","controlRoot","logHead"},
 "steps":[{"code","commitNo","tick","stateRoot","controlRoot","logHead"} …],
 "final":{"balances":{"A":"…","B":"…","G":"…"},
          "bodies":{"A":["x","y"],"B":["x","y"]},
          "orders":{"o/1":{"status","pc","reason"}},
          "receipts":{"pA":{"k1":{公開 receipt},…},…}}}
```

`steps` は入力の step と 1 対 1（`tick` の `count:"N"` は N 要素に展開）。`code` は `ACCEPTED / DUPLICATE / KEY_REUSED / BUSY / INVALID_DECLARATION / NOT_AVAILABLE / TICKED` ほか §11 の成功・拒否コード。シナリオは表の 14 件。
各要素の `commitNo` 以降は、その step 処理後の Head の値（拒否・重複では直前と同じ値）。
`final.receipts` は全 inbox 行について §8.3 の公開 receipt を、principal → key の二段で載せる。inbox 行のない principal は載せない（行が 1 件もなければ `{}`）。
シナリオの実行では、registry に r2 version 1 と試験用の別版（§11.1）の両方を登録する。

本文が JSON として不正な入力を扱う step は `{"op":"acceptRaw","as":"pA","utf8":"…"}`（生テキスト）または `{"op":"acceptRaw","as":"pA","hex":"…"}`（生バイト列の小文字 hex。不正 UTF-8・非 NFC の生バイトを表せる）で表す。
`accept` step は `C1(payload)` のバイト列を受け取ったものとして扱う。シナリオ・golden ファイル自体は ASCII のみ・数値なし・重複キーなしで書き、比較はパース後の値で行う。
`final.balances` は `params.resource` について、`final.bodies` は body 行を持つ全 actor、`final.orders` は全 order を載せる。

追加 step（§11）：`{"op":"switchRules","rules":"<digest>"}`（成功コード `RULES_SWITCHED`）、`{"op":"adopt","payload":{…}}`（成功コード `ADOPTED`）、
`{"op":"adoptRaw","utf8":"…"}` または `{"op":"adoptRaw","hex":"…"}`（`adopt` の生入力版。`acceptRaw` と同じ符号化で `as` を持たない。§1.1 の領域外の本文、例えば非 ASCII キーを表すのに使う）。
シナリオ最上位の任意フィールド `"worldId"`（既定 `"w-test"`）を `adopt` の world 照合に使う。world 識別はハッシュ領域外なので、他の出力には影響しない。

シナリオ一覧：

| 名前 | 内容 | 期待（実装仕様の該当箇所） |
|---|---|---|
| `s1-genesis` | G1 を生成するだけ | §3、AC-01 |
| `s2-baseline` | §7 の k1・k2 を受理し 6 tick | tick1 後 7/3/0、tick5 後 5/3/2、k2 は `INSUFFICIENT` |
| `s3-reversed` | k2・k1 の順に受理し 6 tick | AC-04：8 が移り、続く 3 は不足 |
| `s4-overdraw` | 同一 stage に A→B 6・A→G 6／2 stage に分けた版 | AC-06：初回の移転前に全体拒否、Δ 0 |
| `s5-budget` | `tickBudget:"12"`、B にも原資、pA・pB が各 2 stage 命令 | AC-07：先頭 7 が成立、次の 7 は延期、翌 tick に先行再開 |
| `s6-cancel` | 後続 stage の実行前取消／完了後取消／取消の再送／存在しないキー・他者のキーの取消 | AC-13 |
| `s7-move` | 隣接移動、2 マス移動、境界外、通行不可、`T == body.end` | AC-02 |
| `s8-idempotency` | 同一本文の再送、同一キー別本文、数値トークン・重複キー・非 NFC の本文 | AC-05、AC-11 |
| `x1-admission` | 主体ごとの同時進行上限・tick あたり入場上限、判定順 | §6.4 |
| `x2-intake` | 生入力の上限、不正 UTF-8、末尾改行付き Id | §1.2・§6.4 |
| `x3-rules-decision` | §11 | §11 |
| `x4-decision-ascii` | 採用封筒の ASCII 規則 | §11.2 |
| `x5-fairness` | 一方の主体が毎 tick 上限まで取消・命令を送り続けても、他方の主体は毎 tick 受理される。公開 receipt の `principalSeq` は相手の活動量で変わらない（tick 予算に余裕があり延期が起きない範囲で組む） | §6.4・§8.3、AC-14 |
| `x6-cancel-at-limit` | 同時進行の上限に達した主体が、取消で枠を空けて新しい命令を受理させる。終端済みの命令・取消処理待ちの命令への取消は `NOT_AVAILABLE` | §6.4 |

## 11. 規則束の切替と判断の採用

どちらも tick を進めず、state 行・Δ・`acceptSeq` を変えない。拒否時は何も記録しない。

### 11.1 `switchRules(state, env, newRulesDigest)`

この順で判定する。

1. `newRulesDigest` が `Hex64` でない → `INVALID_DECLARATION`。
2. registry に未登録 → `UNSUPPORTED_VERSION`。
3. 現在の `rules` 行の `rules` と同じ → `NO_CHANGE`。
4. status が `pending`/`waiting` の order が 1 件以上 → `NOT_QUIESCENT`。
5. 成立 → `RULES_SWITCHED`。`rules` 行の `rules` を新値、`effectiveTick` を `tick+1` にし、`kind:"rules"` の commit を確定する。
   `input = {"rules":newRulesDigest}`、`tickBefore = tickAfter = tick`、`cutoff = counters.acceptSeq`、`executed:[]`、`deltas:[]`、`control` は `rules` 行の差分、`record.rules` は新値。

切替は**直ちに**効く：`rules` commit より後の commit は、同じ tick 内の受理・採用を含めすべて新しい digest に対応する規則実装で評価し、
`record.rules` と Δ の `rules` も新値になる。`effectiveTick` はその規則束の下で実行され得る最初の tick を示すだけである。
以前に使った digest へ戻す切替も許す。静止点の判定は order だけを数える（`pending` の cancel job は切替を妨げない）。
registry は `env` が保持し、既定は r2 version 1 のみ。
試験用の別版として `H("rules-v1", {"id":"r2","version":"2"})` を定義する。意味は r2 version 1 と同一で、試験と参照実装でのみ登録する。

### 11.2 `adoptDecision(state, env, worldId, rawBody)`

採用封筒（厳格パース、フィールド集合は完全一致）：

```
{"schema":"decision-adoption-v1",
 "request":{"schemaVersion":"1","worldId":Id,"requestId":Id,"use":Use,"role":Id,"subject":Id,
            "observedTick":IntString,"input":C1値,"inputDigest":Hex64,
            "allowedResultType":ResultType,"deadlineTick":IntString},
 "result":{"worldId":Id,"requestId":Id,"inputDigest":Hex64,
           "providerId":Id,"providerVersion":Id,"policyVersion":Id,
           "status":Status,"resultType":ResultType,"value":C1値|null,"evidenceRefs":[Id…]}}
Use        = "exec-condition" | "npc-choice" | "precedent" | "nli" | "classification"
ResultType = "boolean" | "choice" | "score" | "nli"
Status     = "resolved" | "abstained" | "needs_revision" | "unsupported" | "unavailable"
```

`value` の型は `result.resultType` に対して判定する：`boolean` は true/false、`choice` は `Id`、`score` は `IntString`、`nli` は `"entailment"|"neutral"|"contradiction"`。
`status == "resolved"` で null、または `status != "resolved"` で null 以外は `INVALID_DECLARATION`。`evidenceRefs` は空でもよく、重複も許す。
**採用封筒に含まれる全文字列（`request.input` の中の文字列とキーを含む）を印字可能 ASCII（0x20〜0x7E）に限る。** 違反は `INVALID_DECLARATION`。
判定順は、厳格パース → 封筒全体の ASCII 検査 → スキーマ・型。空文字列は ASCII とみなす。検査はエスケープ解除後の文字列値に対して行う。
NFC の判定は実行系の Unicode 版に依存するため、非 ASCII 文字列を確定史に入れると、別の版の実行系で同じ履歴が不正と判定され得る。日本語文を判断入力に使う後続 Phase で Unicode 版を固定してから緩める。
引数 `worldId` は、この世界の World Manifest の `worldId`（入口が付与する。本文からは受け取らない）。

現 tick を `t` として、この順で判定する。

1. 生入力のバイト長 ≤ `maxCommandBytes`、厳格パース、ASCII、スキーマ、`value` の型 → 違反は `INVALID_DECLARATION`。
2. `request.worldId == result.worldId == worldId` でなければ → `NOT_AVAILABLE`。
3. `result.requestId == request.requestId`、`result.inputDigest == request.inputDigest == H("decision-input-v1", request.input)`、
   `result.resultType == request.allowedResultType`、`observedTick ≤ t` のいずれかを満たさない → `DECISION_MISMATCH`。
4. `decision[requestId]` が既に存在 → `DUPLICATE`（内容にかかわらず再適用しない）。
5. `status != "resolved"` → `NOT_ADOPTABLE`。
6. `t + 1 > deadlineTick` → `EXPIRED`。
7. 成立 → `ADOPTED`。`decision` 表（主キー `requestId`）に
   `{"requestId","use","role","subject","inputDigest","resultType","providerId","providerVersion","policyVersion","value","evidenceRefs","observedTick","deadlineTick","adoptedAtTick":t}` を追加し、
   `kind:"decision"` の commit を確定する。`input = {"principalId":"sys/router","payload":採用封筒}`、`tickBefore = tickAfter = t`、`cutoff = counters.acceptSeq`、`control` は `decision` 行の差分。

採用は作用を成立させない。作用は別途 `command-v1` として受理され、現状態で検証される。

## 12. 裁定記録

v1 の相互照合（TypeScript／Python の独立実装が全シナリオ・全ダイジェストで一致）で決めた裁定。v2 で変えたものは §13。

| 論点 | 裁定 |
|---|---|
| ハッシュ項目中の `key` | C1 値そのもの（文字列、または複合キーの配列）を渡す。事前に文字列化しない |
| 取消は対象の stage 0 より先に走れない | 仕様の順序規則（`(dueTick, enqueueSeq)`、先頭延期）の帰結として**意図どおり**。Phase 0 の「実行前取消」は後続 stage の停止を指し、単一 stage 命令の取消は常に `already_terminal`。初回実行を将来 tick に置く命令は後続 Phase で扱う |
| 正味の変化がない成功 stage | Δ を 1 件作り `deltaSeq` を消費する（`changes:[]`）。「空 Δ を作らない」は無変異の tick についての規則 |
| 受理前の拒否 | 記録を残さない。再送は再評価される。仕様の「成功・拒否の双方を記録」は受理後の結果を指す |
| キー空間 | command と cancel は principal ごとに一つのキー空間を共有する |
| `cost(0) ≤ tickBudget` のみ検査 | `cost(0) ≥ cost(i)` が常に成り立つので十分 |
| `budgetUsed` | 失敗・期限切れの試行でも増える。cancel job は加算しない。`rootBudget` との照合は受理時のみ |
| 先頭延期 | 厳密。後続のより安い job を先に走らせない。期限判定は予算を得た job にだけ行う |
| 寿命終端 | `T ≥ body.end` では person の全 op が `NOT_AVAILABLE`。受取側の生死は検査しない。stage 0 の仮実行は将来 tick の条件（期限・権限・寿命）を見ない |
| 失敗理由の優先 | 表の記載順。自己宛 TRANSFER は残高不足でも `NOT_AVAILABLE`。距離 0 の MOVE は `NOT_AVAILABLE` |
| `BUSY` の `retryAfterTick` | 常に `E`。その tick での成功を保証しない |
| principal の型 | `Id`。不正な principal は権限照会で `NOT_AVAILABLE` |
| NFC の Unicode 版 | 実行系の表に依存する。Phase 0 の入力面は全文字列が `Id`・整数・列挙・ASCII に限られるため実害なし。world manifest に実行系の Unicode 版を記録し、後続 Phase で文字列を受け入れる際に固定する |
| 主体向けの応答と Head | Head は内部情報。主体向けの応答に載せない（§8.3） |
| 取消の受理条件（v2 査読） | 取消を同時進行の上限に数えると、上限に達した主体が自分の命令を取消せなかった（取消は枠を空ける唯一の手段）。v2 では取消を同時進行の上限に数えず、代わりに対象を「進行中で取消が出ていない自分の order」に限って未処理の取消の数を抑える |
| 延期と観測 | tick 予算は世界で共有する処理能力であり、他者の活動で自分の job が延期されること、その結果として自分の取消が `BUSY` になることは観測できてよい（混雑は秘密ではない）。AC-14 が守るのは秘密の法則・非公開資産・外部 ID・内部識別子 |

**仕様 §3〜§5 からの意図的な簡略化**（同値または導出可能）：
order 行に `plan`・`rootBudget` を持たず `inbox.body` と受理時検査で代替／Δ に局所 hash・前提参照を持たず `before`・`after` と `cause` から導出／
受理時に job 化するため「期日の来た job」と「受理済み inbox」の二本立てにしない（単一 writer では同値）／同時予約枠は「order ごとに pending の stage job は高々 1 件」で実現し、解放の記帳を持たない。

## 13. v1 → v2 の変更

### 13.1 変更点

| 区分 | v1 | v2 | 理由 |
|---|---|---|---|
| 入場上限 | 世界共通：非終端 order 256 件、tick あたり入場 16 件。取消は非終端上限の対象外 | 主体ごと：非終端 order 16、tick あたり入場 4（取消も数える）。世界共通の上限はない。取消は進行中で取消が出ていない自分の order にだけ受理する | 1 主体が毎 tick 16 件の取消を送るだけで他者を締め出せた（再現済み）。世界共通の上限で `BUSY` になると他者の負荷が見えた |
| 取消 | `cancel-v1 {key, orderId}`。actor への取消権限があれば他者の order も取消せた | `cancel-v2 {key, targetKey}`。自分が受理させた command だけを指す | 内部の `orderId` を公開せずに取消を指定するため |
| 公開 receipt | `acceptSeq`・`orderId`・`deltaSeqs` を含む | 主体ごとの `principalSeq`、`deltaCount`、`targetKey`。世界共通の連番を含まない | 他者の受理が先にあると `acceptSeq`・`orderId` が変わり、他者の活動量が見えた（再現済み、AC-14） |
| 変更項目 | 変更前の行全体と変更後の行 | 変更なし（変更前の行全体と変更後の行） | `rowHash` に置き換える案を実測した結果、生の記録量は 2〜4% しか減らず、gzip 圧縮後の履歴は約 51% 増えた（変更前の行は直前の変更後の行の繰り返しで圧縮がよく効くが、hash は圧縮できない）。長期に残る Cold 層で不利なので採らない |
| 受理の記録 | `input.payload` と inbox 行の `body` の二重記録 | `input` は `payloadDigest` だけ。本文は inbox 行の変更後の行が運ぶ | 記録量。小さな本文では約 84 B/件と効果は小さいが、大きな本文では履歴がほぼ半分になる |
| ダイジェスト | `gen` g1 v1、`rules` r1 v1、`delta-v1`、`commit-v1`、`g1-params-v1` | `gen` g1 v2、`rules` r2 v1、`delta-v2`、`commit-v2`、`g1-params-v2`、control 表に `principal` を追加 | 記録形式と意味の変更を版で区別するため |

### 13.2 実装仕様 v0.1.1 との相違（本書が優先）

- 仕様 §4 の `CancelV1{key,orderId}` は `cancel-v2 {key,targetKey}` に置き換え、取消は発行者本人に限る。組織や代理人による取消は Phase 3 の委任規格で扱う。
- 仕様 §4 の「入場済みの非終端命令は世界 256 件・発行者 16 件」「1 周期の入場は 16 件」は、主体ごとの上限だけにする。世界全体の上限は「登録された主体数 × 主体ごとの上限」で決まる。主体の登録数は Phase 2 の参加手続で制限する。
- 仕様 §7 の `submit` は「accepted と seq」を返すとあるが、返す seq は主体ごとの `principalSeq` とする（仕様 §9「世界共通 seq を公開カーソルにしない」との整合）。

### 13.3 v1 の扱い

正式世界（Canonical World）はまだ存在しないため、v1 の規則束（g1 v1／r1）を実装するコードは保持しない。v1 で作った開発用の世界・アーカイブは
`UNSUPPORTED_VERSION` で拒否される（アーカイブ内の `rules/interpreter/` に v1 の解釈器ソースが残っているので、必要ならその版のコードで検証できる）。
v1 の golden は git 履歴に残る。
