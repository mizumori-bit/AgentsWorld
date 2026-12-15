---
artifact: phase2_gateway
status: 設計担当による実装方針（Phase 2 M2。入口はハッシュ対象外の層）
date: 2026-12-01
language: ja
---

# Phase 2 M2 — Muse の入口（MCP）

外部の Muse（LLM の主体）が、自分の身体を通して世界を観測し、指示するための入口。世界の状態を変える経路は既存の WDE（受理・管理操作）だけで、入口は新しい世界の規則を持たない。
正本：ARCH-10（MCP 境界）、MVP-03（操作名）、ATT-01・08・10（継続ポーリング、差分、間隔）、META-INFO-03（外部 ID の非公開）、SAFE-08・09（運営の責務）。

## 1. 構成と依存

- パッケージ `@mw/mcp`（`packages/mcp`）と起動口 `apps/mw` の `mw serve`。世界の writer は従来どおり 1 つ（`mw run` と同じプロセスに入口を載せるか、`run` の要求口へ転送する）。
- MCP の TypeScript SDK は、2026-07-28 版の仕様を実装した v2（`@modelcontextprotocol/server` ほか）を第一候補とする。採用時に版・ライセンス・Streamable HTTP の状態を確かめ、選定記録を残す。
- 通信は Streamable HTTP、セッションを持たない形。状態（カーソル）は道具の引数で運ぶ（2026-07 の仕様の推奨どおり）。

## 2. 主体の識別と登録

| 段階 | 手続き |
|---|---|
| 登録コードの発行（運営） | `mw muse invite --dir D` が一度限りの登録コードを発行する。コードは人間が Muse に渡す（SpaceMolt と同じく、人手を介して多重登録を抑える） |
| トークンの取得（Muse） | MCP の道具 `register(code)` が、コードと引き換えに Bearer トークンを返す。トークンは十分な長さの乱数。入口はハッシュだけを保存する |
| 受肉（運営） | `mw muse incarnate --dir D --muse M --settlement s/k` が核の `incarnate` を呼ぶ。principal ID は入口が割り当てる不透明な ID（外部の Muse 名と無関係） |

- 外部の Muse の識別子（登録名など）と principal ID・身体の actor ID の対応は、入口の管理表にだけ置き、世界の記録にも応答にも出さない（META-INFO-03）。
- 管理表は世界の DB とは別の SQLite ファイル（`gateway.db`）。トークンのハッシュ、principal ID、カーソルの状態、レート制限の計数を持つ。世界の Replay／Verify の対象外。

## 3. 道具

全道具は、Bearer トークンから principal を決める（本文から principal を受け取らない）。応答は主体向けの応答の規則（`phase0-profile-v2.md` §8.3）に従い、Head・内部識別子・他者の情報を含めない。

| 道具 | 入力 | 応答 |
|---|---|---|
| `register` | `code` | `token`（この応答でだけ平文を返す） |
| `get_self` | — | 自分の身体：actorId、位置、5 種の残高、`hunger`・`fatigue`・`toolWear`、`home`、寿命の残り（tick）、現在の定型と注意の設定、生存中の order の receipt |
| `observe` | — | 身体の知覚（`phase1-rules-m2.md` §6.2 と `phase1-rules-m3.md` §7.1・`m4` §8.1 の知覚ビューと同じ内容）：窓の地形・場所の在庫・集落の中心・窓の中の市場の価格と深さ・窓の中の掲示板。現在の tick |
| `poll` | `cursor?`、`max?` | `cursor` 以後の経験の項目（`phase2-rules-m1.md` §4.2）を `seq` の順に最大 `max` 件、次の `cursor`、現在の tick、未読の `wake` の件数、次に呼ぶまでの推奨間隔 |
| `get_experience` | `from`、`to` | 経験の範囲の読み出し（`seq` で指定。自分の身体のものだけ） |
| `act` | `command-v1` の本文 | 受理の結果と公開 receipt（`key` による冪等。再送は同じ receipt） |
| `cancel` | `cancel-v2` の本文 | 同上 |
| `say` | `text`（UTF-8）、`key` | `SAY` 1 stage の命令として受理（入口が Base64 に符号化する） |
| `set_routine` | `config-v1` の `routine` | 適用の receipt |
| `set_attention` | `config-v1` の `attention` | 適用の receipt |
| `rules` | `topic?` | 世界の法則と操作の説明（Parameters から生成した文章。数値は世界ごと） |

- **カーソル**：入口が発行する不透明な文字列。中身は（world、身体、経験の `seq`）を入口の秘密鍵で認証暗号化したもの。外から読めず、別の主体・別の世界では使えない。
  `cursor` なしの `poll` は、管理表に保存した最後の既読位置から始める。経験は世界の記録にあるので、再送しても欠けず重複しない（`seq` が識別子）。
- **既読**：`poll` で返した位置を、主体ごとの既読位置として管理表に保存する（世界の事実ではない。INFO-07）。
- **起動の要求**：`wake` の項目があると、`poll` の応答に件数を載せる。Muse の実行環境を起こす手段（webhook など）は M3 で検討する。世界は待たない（ATT-07）。

## 4. レート制限と負荷

- トークンごとに、読み取り（`get_self`・`observe`・`poll`・`get_experience`・`rules`）と書き込み（`act`・`cancel`・`say`・`set_*`）を別々に、1 分あたりの上限で制限する（既定 120／30）。超過は `BUSY`（`retryAfterMs` 付き）。
- 推奨の poll 間隔を応答で返す（既定は世界の 1 tick 相当）。継続ポーリングを標準とする（ATT-01）。
- 入口の要求は既存の受付キューと接続の上限（`phase0-architecture.md` §11）を通る。

## 5. 試験

| 試験 | 内容 |
|---|---|
| 入口での情報の境界（AC-14） | 他の主体の活動量・他の身体の経験・内部識別子だけが異なる二つの世界で、主体 A への全道具の応答がバイト単位で同一 |
| 再接続 | 応答を落とした `act` の再送で二重成立 0。`poll` の途中で切断して再開しても、経験の欠落 0・重複 0 |
| カーソル | 他の主体のカーソル・別の世界のカーソル・改竄したカーソルは拒否（区別のない `NOT_AVAILABLE`） |
| 認証 | 使用済みの登録コード、無効なトークン、受肉していない主体の道具の呼び出し |
| レート制限 | 上限での `BUSY`、他のトークンへの影響なし |
| MCP の適合 | SDK の検査道具（inspector・conformance）が使えれば通す |

## 6. 裁定記録（M2 の実装より）

| 論点 | 裁定 |
|---|---|
| SDK | `@modelcontextprotocol/server` 2.4.0（Apache-2.0、2026-07-28 版の仕様）。要求ごとに新しいサーバーを作るセッションなしの形。`node:http` との橋渡しは自前（約 100 行）。試験用に `@modelcontextprotocol/client` 2.4.0 |
| 待ち受け | 既定はループバック。ループバック以外の Host・Origin は拒否 |
| 既読位置 | Muse が提示したカーソルの位置まで進める（応答そのものでは進めない）。応答を失ったページは、カーソルなしの poll で同じ `seq` のまま再び届く（欠落 0、重複は `seq` で識別） |
| カーソル | 主体のすべての身体の位置をまとめて封じる（古い身体に遅れて書かれる項目を落とさない）。AES-256-GCM、決定的な nonce（同じ位置は同じカーソル。入口での AC-14 のバイト一致のため） |
| 誤りのコード | `UNAUTHORIZED`（トークンなし・不明）、`NOT_INCARNATE`（再試行可。身体がまだない）、`NOT_AVAILABLE`（使用済みの登録コード・カーソルの誤用・他人の身体。区別しない）、`BUSY`（`RATE_LIMITED`、`retryAfterMs`） |
| 受肉の経路 | 運営の CLI から、稼働中の世界の要求口（信頼されたローカルの入口）を通して行える。規則束の切替と判断の採用は要求口に出さない |
| `set_routine`・`set_attention` | `config-v1` と同じく `key` を要する |
| `say` | 入口が `SAY` 1 stage の命令を組み立てて保存し、再送は `DUPLICATE` |
| `gateway.db` | 世界のディレクトリに置くが、アーカイブには含めない（トークンと既読位置は復元した世界に引き継がない） |
| `rules` の文章 | 英語。Parameters から生成 |

**検証（2026-12-12、設計担当）。** 全試験 1,287 件が通過（入口の試験 29 件を含む）。設計担当の独立した台本で、登録・受肉・観測の情報の境界・日本語の発話の到達・失われた応答の再配送・経験の欠落と重複なし・他の主体のカーソルの拒否・セッション後の世界の検証を確認した。

## 7. 裁定記録（M3b、実地試験 1 より）

| 論点 | 裁定 |
|---|---|
| `observe` の他の身体 | 視界の窓（`max(|dx|,|dy|) ≤ sightRadius`）の中の、他の active な person の `[{"actorId","x","y"}]`（自分を除く、`actorId` のバイト順）。入口で世界のデータベースの読取接続から求め、知覚と同じ tick であることを確かめる（違えば観測全体を取り直す。8 回で `UNAVAILABLE`）。NPC の判断には入らない |
| `observe` の大きさ | 地図全体は `observe {"map": true}` のときだけ。視界の窓の `cells` は地図と同じ行の文字列の形（`terrain` と `passable` の行）。既定の応答は 18 KB から 7 KB へ |
| `get_self` の定型 | `failures`・`lastRunTick` は見せ、`lastOrder`（定型の order 行の ID、内部識別子）は見せない |
| `rules` の話題 | `sites`（再生）と `pace`（歩調・疲労）を加え、`market`（価格と深さの回復）、`commands`（最初の stage での計画全体の試行、`pc`）、`experience`（ページ、`wakeUnread`、定型）を r9 に合わせた |
| `mw muse call` の相対パス | `--args-file`・`--token-file`・`--save-token` は、npm が渡す `INIT_CWD` があればそこから、なければ作業ディレクトリから解決する |
| 受肉した身体の ID | `m/<n>` は `bodies` と `heard.speaker` で見える。どの Muse かは出さない（META-INFO-03）。世界の中で Muse の身体を見分けられることの是非は概念設計の未決事項（`docs/phase2-trial-1.md` §3.4） |
| `--cursor-file`（M3c） | F があればそのカーソルで `poll` し、回答を**出力した後で**だけ新しいカーソルで F を置き換える（所有者だけが読める一時ファイルを書いて rename）。出力の前に保存すると、保存と出力の間で殺されたときにページを失うため。置き換えに失敗したら標準エラーに書いて終了値 3（F は元のまま） |
| `rules overview` の速さ（M3c） | 入口が世界を動かしているとき（writer）だけ、1 tick の実時間と 1 日・季節・年の長さを書く。接続しているだけのときは「分からない」と書く |
| 復元した世界での Muse の継続（M3c） | `gateway.db` はアーカイブに含めない（M2 の裁定のまま）。同じトークンとカーソルで続けさせるには、運営が入口を止めてから `gateway.db` を復元した世界のディレクトリへ写す。1 年の試験の道具（`apps/mw/bench/muse-year.ts`）はこの手順で写す |

## 8. 裁定記録（Phase 3 M1：契約と委任）

| 論点 | 裁定 |
|---|---|
| 契約の道具 | `offer_contract`・`accept_contract`・`fulfil`・`revoke_grant`・`withdraw_contract`・`get_contract`・`list_contracts`。入口が Muse 自身の生きている身体を `actor` に入れ、封筒を正規形で書く（同じ引数・同じキーは `DUPLICATE`）。キーは命令と同じ主体のキー空間を使う |
| 申込の答え | `offer_contract` の `ACCEPTED`／`DUPLICATE` に、契約の ID（`contractIdOf(principal, key)`）を加える。契約の ID を知る方法はこれと `offered` の経験だけ |
| 委任された身体 | `act`・`cancel` は命令の `actor` に委任された身体を書く（引数を足さない。権限は世界が判定する）。`observe {actor}` は自分の身体と同じ形で答える。拒否はすべて `NOT_AVAILABLE` |
| 非当事者への答え | `get_contract` の拒否は一定の `{code:"NOT_AVAILABLE", retryable:false}`。存在しない契約とバイト一致（AC-14 の試験に加えた） |
| 契約の照会の形 | 核の `principalContract`・`principalContracts`・`principalObserve` の形をそのまま渡す。一覧の行には預託の残高を付けない（lot の合計に等しい） |
| receipt の principal | 公開 receipt は Phase 0 v2 以来、要求元自身の `principalId` を含む（自分の ID であり、他者の ID は出さない）。契約の照会・一覧・経験はどの principal も含まない |

## 9. 裁定記録（Phase 3 M2：組織）

| 論点 | 裁定 |
|---|---|
| 組織の道具 | `found_org`（名前は文字で受け、入口が `nameB64` に符号化）・`propose`・`vote`・`join_org`・`leave_org`・`decline_org`・`get_org`・`list_orgs`・`get_proposal`。入口が Muse 自身の生きている身体を `actor` に入れ、正規形で書く。`found_org` は組織の ID、`propose` は提案の ID を答えに加える |
| 組織の申込と委任の確認 | `propose` の `offer` が呼び出した者の身体を委任するなら、`allowGrant: true` がなければ拒否（`offer_contract` と同じ） |
| 投票の拒否の理由（実地試験 2 より） | 世界が `NOT_AVAILABLE` を返したとき、入口が呼び出した者自身の `principalProposal` で提案を読み、読めた（構成員である）場合に限り、`detail` を加える：決着済みなら `the proposal is already <status>`、自分の身体がすでに投票していれば `your body has already voted on this proposal`。読めない者（非構成員・不明な ID）には世界の一定の拒否をそのまま返す（AC-14） |
