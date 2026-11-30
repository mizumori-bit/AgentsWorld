---
artifact: muse_world_implementation_specification
spec_version: '0.1.1'
previous_spec_version: '0.1.0'
source_file: muse_world_design_checkpoint_v0.2.2.md
source_sha256: 3d751fc269e19b27fc8bd9bc37ccee913b8967ff12cb5d3df823f9a4263e2e69
source_version: '0.2.2'
language: ja
scope: Phase 0 実装契約および Phase 1〜6 の接続契約
design_status: PROPOSED
implementation_verified: false
---

# Muse World — Implementation Specification v0.1.1（Phase 0）

**読順**　§1 正本の照合 → §2〜6 核の契約 → §7〜8 動作例と受入 → §9 後続Phase → §10〜11 運用と選定 → §12 要件索引 → [§13 判断器と世界転生の追加契約](#revision-011)。

Phase 0 の完了条件は、外部の判断器を接続せずに小さな世界を進め、停止前の時計・予約・継続命令を別の保存先から復元し、同じ順序で一度だけ次の作用を確定できること。最初の実装者は §3 の試験世界から始め、§7 の一連の履歴を CLI で通し、§8 の異常系を独立に検証する。v0.1.1では、単一世界のまま世界別の帰属・アーカイブと判断器の交換をAC-18〜21で検査する。複数の Muse が自律世界の歴史に関わる実証は後続 Phase までを含む。

## 1　正本の受入と判断の読み方

[概念設計正本 v0.2.2](muse_world_design_checkpoint_v0.2.2.md) は添付 v0.2.1 と追加要求から作成した。UTF-8で155,317 bytes、1,132行。版表記・終端 `<!-- end: muse_world_design_checkpoint_v0.2.2 -->`・全体digestを照合した。§12には従来264件とADD-007/008を合わせた266 IDを収録する（§20の整合性注意8件とNEXT 4件を含む。レビュー履歴7件は別集計）。概念設計・実装仕様とも実装検証は未実施。

**全16議題の照合単位。** 正本の `agenda_count: 16`、§0と§29.1を照合した。第1〜10は§1〜20に再編され、本文から各回の原題との一対一対応は確定できない。この範囲で目的・構成・固定時間・身体・不在・因果・出自・行為・成長・NPC・人生・戦闘・統治・認識・活動・観測・保全・運用・Δ・優先関係を確認した。第11〜16はそれぞれ§23 世界法則、§24 Activity Container、§25 Civilization Asset、§26 観測と啓示、§27 MVP、§28 技術選定。§21〜22は既存議題ID、実験バックログ、参加Museからの補足を結ぶ。正本§29.5・30・31に加わった2件は既存16議題に対する追補。追加要求の内容と優先関係は正本単体から参照できる。

| レビュー | 正本で照合した本文の変更 | 本仕様で確認する箇所 |
|---|---|---|
| REVIEW-001 | ARCH-05・ACT-04・§22.1で、Museが宣言、規則型疑似Jevが評価、WDEが実行時に確定 | §2のポート、§9 Phase 3 |
| REVIEW-002 | LAW-02・§23.5に、全体の収支・連鎖・処理予算・再開を追加 | §4の予算、AC-06・07 |
| REVIEW-003 | TIME-04・DEL-01/03/06/13・§19.1に、無変異区間の時計と実行位置 | §5〜7、AC-08・09 |
| REVIEW-004 | JEV-02/06・META-INFO-04に、TierとLODの独立、特別審査の留保、常時監視に頼らない記憶分離 | §2・9、AC-14 |
| REVIEW-005 | LAW-01にLAW-02、CIV-01にCIV-02〜09を対応付け、合意・提案・整理の状態を保持 | §4・9、巻末索引 |
| REVIEW-006 | RUN-08・DEL-06/21/23・§28.3に、年間増加・層別保存・独立復元 | §10、AC-12・16 |
| REVIEW-007 | §28.2/28.5に、調査環境・版・ライセンス・根拠と採用条件 | §10〜11、AC-17 |

`AGREED` は正本の合意の範囲。`PROPOSED` は設計案、`OPEN` は未決、`CONDITIONAL` は採用条件付き。`SYNTHESIS` は整理、`LEGACY` と `SUPERSEDED` は由来・置換を追うための参照。本書で新しく定めた型・アルゴリズム・閾値・APIはすべて **PROPOSED の実装プロファイル v1**。実装可能な一案を固定し、原本の OPEN は §11 の測定結果で再判断する。AC は本書の受入例ID。試験結果の欄は実装後に記入する。

## 2　全体アーキテクチャと権限

正式世界ごとに WDE プロセス1個、ローカルDB1個、writer接続1本。読取専用のアダプターを後から追加できる。依存方向は「CLI／将来のMCP → 用途別ポート → WDE → 純粋な法則・型」。保存ポートはWDE側で定義し、SQLiteアダプターが実装する。ドメインはSQLite・通信・実時間・モデルSDKを参照しない。起動部で実装と版を束ねる。

| モジュール | 入力 → 出力／権限 | 所有する境界 |
|---|---|---|
| Generator / Rules | Seed・Parameters・固定した規則束 → 初期の正規行。状態ビューと型付き宣言 → 候補差分または拒否 | 純粋関数。ファイル・ネットワーク・壁時計・任意コードにアクセスしない |
| Scheduler / Clock | 単調時計または試験用パルス → 次の tick 要求 | ティックの重複発行を抑止。世界時刻を確定する権限はWDEが持つ |
| Actor / Pilot | 個人・組織共通のActor IDと能力。Pilotは許可済み orders・Routine・Reflex → 実行要求 | Phase 0 は有限の orders とカーソルのみ。Controllerが目標・変更・放棄を決める |
| WDE / Ledger | 受理封筒、予約、現状態 → 検証済みの状態遷移・Δ・受領結果 | 機械権限、全体収支、競合、原子的確定。事実と実行中の状態を変更できる唯一の経路 |
| Persistence / History | 1回の書込単位 → receipt、復元点、版付き読み取り | WAL・一意制約・回復。Replay/Verifyは隔離した読取データ上で実行 |
| Projection | 確定記録＋閲覧主体＋出所・許可 → 用途別の観測 | 診断CLIは開発者専用。通常観測には閲覧可能な行と項目だけを渡す |
| Decision Router / Provider | 役割別の構造化入力 → 用途別の型付き候補または保留 | §13.1。Phase 0は契約と代替スタブ。WDEと世界時計はProviderの完了を待たない |
| 世界系譜／封印 | 世界の帰属manifestと書込資格 → 世界別入出力。後続で締切・継承集合・後継公開を管理 | §13.3〜4。Phase 0は単一Active。Monitorは品質・負荷・容量・移行準備を読み、正式な後継を選ばない |
| 後続の判断・動態 | NPC Controllerは自己の知覚からUtility AIで選択。提案者のMuseは作用を構造化。規則型疑似Jevは先例・条件を評価 → 型付き判断候補 | 役割別の読み取りビュー。Tier 2/3は任意・初期無効。採否と実行時の検証はWDE |
| 後続の観測者 | Monitorは集計を読む。MuseScenaristは公開許可された確定史と当人提供資料を読む | world writeポートを渡さない。読者の関心は描写選択の入力。人間の助言は復帰時の啓示領域だけ |

**Phase 0 に含むもの。** 手続き生成の最小地形、2種のActor、整数資源の移転・隣接移動・有限予約、固定時計、最小orders、受理・拒否の永続化、原子的Δ、局所ハッシュ、独立したReplay/Verify、CLI、保存・復旧・容量計測。依存のない CLI fixture で知覚と診断の境界を検査する。自律NPCの目標選択、外部MCP、発明審査、寿命の進行系、社会法の執行、語り、LOD変換、履歴の不可逆な間引きは後続の範囲。

## 3　初期生成・入力型・保存モデル

**生成の相互運用fixture G1。** Seedは32 byteの小文字hex、テスト値は64個の0。規則束 g1/r1、Parametersは幅3・高さ2・初期grain 10単位。座標は左上(0,0)、右・下が正。行優先でセルを生成し、(0,0)、(1,0)、(2,0)は通行可。下段は各セルの局所乱数（§6、stream `terrain`、entity はASCIIの `x,y`、draw 0）の最下位ビットが0なら通行可。個人Aを(0,0)、個人Bを(1,0)、組織Gを位置なしで生成。残高A=10、B=0、G=0。全員active、個人の出生tick=0、試験上の寿命終端=1000、Gには身体属性を置かない。期限に到達する試験では個人の行為資格を失効させる。死後処理はPhase 4。初期資源はGenesisに一度だけ帰属し、Genesis後の移転で総量は10。生成結果をmanifestとtick 0のSnapshotで封印する。新しいworldを同入力で作ると論理状態は一致する。世界ごとにworldIdを付し、同じWorld Lineageの世代はlineageIdとgenerationで特定する（§13.3）。

**型とキー。** 外部JSONの数量・tick・seq・版カウンタは十進非負整数文字列（先頭0は値0のみ）、差分量に限り負数を許す。符号付き64 bit範囲、座標にも同範囲を適用。内部演算は広い整数で行い、格納前に全行の範囲を確認。小数、丸め、負のゼロ、重複キー、未知フィールド、未知版、規定外の列挙値は入力拒否。IDは大文字小文字を区別するASCII。fixture のA/B/Gは固定ローカルID。生成物は `kind/ordinal`（行優先等の版付き列挙順）、コマンドIDは認証済み発行者とクライアントキーの組、子イベントは親の受理seqと宣言の子番号列から一意に生成する。表内のキーは所属するworldIdの名前空間内で一意とする。外部参照はWorldRef、Forkは別worldIdと由来参照を持つ。

| 論理レコード | 主キー・主要フィールド | 一貫性条件 |
|---|---|---|
| Manifest / RuleBundle | worldId、lineageId、generation、kind、親世界参照、season実時間境界、seed、parameters、gen・rules・engine ABI・canon・rng版、各content digest | ID→内容は不変。規則宣言に加え、その版を解釈する生成器・検証器の再現可能な配布物と依存ロックを保存 |
| Head | worldId、commitNo、tick、lastAccept、lastDelta、queue連番、使用中規則、stateRoot、controlRoot、logHead | 世界につき単一行。Snapshotはこの組を一つの復元点として参照 |
| Actor / Body / Balance | actorId・kind(person/org)・status・capabilities、body(actorId,x,y,born,end)、balance(actorId,resource,qty) | 参照先実在、組織に身体不要、(actorId,resource)一意、qty≧0。ゼロ残高行もG1では維持 |
| Authority | principalId、操作、対象actor、開始tick・排他的な期限、失効版 | 開発fixtureにA操作のテスト主体pAとB操作のpBを明示。世界外Museとの対応を公開しない |
| Inbox / Receipt | (principal,key)、payloadDigest、受理seq、eligibleTick、本文、status、reason、結果のtick・Δ参照 | 成功・拒否の双方を記録。受理後の異なる本文でキーを使い回せない |
| Order / Job | orderId、actor、issuer、plan、pc、status、有効期限、rootBudget。jobId、親・root、dueTick、enqueueSeq、step、status | 生きた各工程の起動元を1件に制約。(orderId,pc)の成功は最大1件。終端・取消済みの識別を復元可能 |
| Delta | deltaSeq、tick、実行順、cause、request/job、規則digest、検証入力参照、操作、前提参照、型付きbefore/after列、RNG参照、前後の局所hash | seq・原因内の作用単位が一意。1原子単位に1件。型はΔS/ΔV/ΔR。Phase 0の通常移動・移転はΔV |
| Commit / Control | commitNo、種別、前commit digest、tick前後、cutoff、実行列、制御行差分、Δ区間、根ハッシュ | 受理・実行位置・予約・順序・失効を再現。tick前進だけのcommitも有効 |
| Snapshot / HashIndex | commitNo、tick、manifest、ドメイン・制御行全体、受理済み未実行・終端キー、各root、台帳境界、ファイルdigest | 原台帳と同期する読取地点。状態行は実行用の投影。Snapshot単体で過去の成立性を証明しない |

Phase 1以降も内部IDを人物名や外部Muse IDで置き換えない。資産と資源、人格と身体、発明定義と特許、発行と配達・閲覧・信念には別々の識別子・参照を与える。永続化するキューや判断採用を、プロセスメモリ内のタイマーのみで管理することを禁止する。

## 4　基本作用と継続処理

`CommandV1 = {schema, key, actor, plan, expiresTick}`。principalは信頼済みの入口から付与し本文からは受け取らない。1 plan は有限の非空な stage 配列。各stageは `{after, ops}`。先頭after=0、以降は直前stageの実行tickからの正の待ちtick。opsは宣言順の非空配列。将来予約SCHEDULEはこの有限な後続stageで表す。最終stageは予約を生成しない。既知の定型だけをTier 0が処理し、任意の式・SQL・スクリプト・外部URL・ユーザー定義コールバックは文法の外とする。

| v1の作用 | 成立条件 | 確定する変更 |
|---|---|---|
| MOVE(toX,toY) | 実行主体に生存中の身体と移動能力がある。距離はマンハッタン1、目的地が境界内・通行可 | 身体位置を1マス更新。fixtureは同一マスの共在可。時刻・他者の意思・寿命を指定する引数は持たない |
| TRANSFER(to,resource,qty) | issuerがactorを操作可能。送付元はactor固定、受取人は実在し異なる。qty正、当該資源の残高十分、受取側の加算が範囲内 | 同一資源の送付元−qと受取人＋qを一緒に確定。G1の移転は台帳上の引渡しで距離条件なし。輸送はPhase 1 |
| SCHEDULE(next stage) | 次の合法なstageがあり、有限予算・期限・予約枠を満たす。既存予約と子IDの一意性を確認 | 現stageの成功と同時にpcを進め、次のjobをpendingに。実行時の資源を先に支出しない |

**全体検証。** 受理前に全stageを展開して型、上限、有限長、期限内に達し得るかを検査する。先頭実行時にはその時点の残高・位置をコピーし、全stageの宣言順を仮実行する。外部からの未確定収入を仮定しない。同じ原資を二度使う構成、内部中間値の負残高、未知作用、一つでも検証できない分岐は全体を拒否する。各stage実行時にも現状態・権限・期限・収支を再検証する。即時の複数作用は一括確定。将来のstageのために資源はロックしない。後日条件が変化すればそのstageは原子的に失敗し、先の確定分は履歴に残る。同じ対象を複数回更新する場合は作業コピーに順次適用、Δには操作順とキーごとの最初のbefore・最終afterを保存する。

**v1 の計算予算（仮値）。** stage最大8、stage内作用最大8、期間最大64 tick、直列のみ。宣言はUTF-8で最大8 KiB。jobコストは「1＋現stageの作用数＋次の予約がある場合1」、先頭にはさらに「全stageの作用数＋stage数」の事前シミュレーション分を加える。rootの総上限128、1tickの実行予算128、入場済みの非終端命令は世界256件・発行者16件まで。各命令に同時予約枠1を割当て、実行時の予約枠争奪を防ぐ。構造・総コスト・単独でのtick実行可能性を受理前に判定し、上限超過、同tick再予約・参照再帰・分岐複製は拒否。受付負荷には件数とバイト数の上限を別に設け、1周期の入場は16件までとする。

残tick予算が次単位の費用に満たない場合は先頭を保持して以降を延期する。元のdueと順序を保存し、次tickの新規より先に試す。計算量は整数の構造的上限に基づき、CPU経過時間で勝者を決めない。終了時は未使用root予算を解放。成功／実行時拒否の試行費用はtick予算から消費し、延期はroot予算・資源・pcを消費しない。長期設備の増殖・再帰的な発明はPhase 3で有限単位化・伝播上限を設計してから拡張する。

**状態遷移。** 命令は受理→pending→初回成功→waiting(pc,job)→次工程成功→waitingまたはcompleted。実行時の権限失効・費用不足・期限到達はfailed／expiredの終端、未実行の残りを取消す。自発取消は `CancelV1{key,orderId}` を同じ受理列へ入れ、発行者の権限を照合する。先に終端した場合は結果already_terminal。取消が先なら次jobをcancelledにする。延期とクライアント切断は取消理由にならない。命令の終端時は復元用の受領結果を保持する。

## 5　受理・競合・コミット・エラー

1. 単一writerが受付とtick処理を直列化する。入口はスキーマ・認証を先に検査し、復元・再送を含め要求先のworldIdを確認し、その世界で既存の(principal,key)を照会する。同じ正規本文なら現在の受領結果を返す。異なる本文はKEY_REUSED。未知キーで入場上限に達した場合はBUSYと再試行可能な最短tickを返す。新規の構造違反とBUSYには受理seqを発行しない。曖昧な入力を正規化しないため、重複キーを検出できるパーサで検査する。
2. 受理トランザクションで単調増加のacceptSeqとenqueueSeqを付け、eligibleTick=head.tick+1、本文・digest・receipt・commit・headを一緒に永続化する。その後に受理応答を返す。pAとpBから同時に来た要求の物理的到着順は再現条件にせず、永続化された順番を検証入力にする。
3. tickトランザクション開始時、T=head.tick+1、cutoff=head.lastAcceptを固定。due≤Tのjobとeligible≤TかつacceptSeq≤cutoffのpendingを、(最初のdue/eligible tick, enqueueSeq)昇順に処理する。enqueueSeqは両者共通の一意な永続カウンタ。親と同tickに子を発火させない。同tick内の先行作用が作った状態に対して後続を検証する。遅れた外部応答は新規受理とし、過去のTを指定できない。
4. 各単位で期限 `T < expiresTick`、資格・権限、依存行、予算、作用を検査。候補を一時状態に反映し、全成立した単位だけ確定候補に加える。受理後の拒否は、該当単位の直前直後でActor・資源・履歴Δ・子予約生成が無変化。元jobの失敗終端・receipt・監査、tickの進行、別単位の成功は記録する。
5. Tの最終状態、Δ、job消費・生成、pc、receipt、cutoff・実行順、局所ハッシュ、headを同じDBの単一トランザクションでcommit。確定の外部通知とACKはcommit成功後。読み手は旧tickか新tickの整合した一方を読む。途中停止時は全体をロールバック。commitの応答喪失時はheadとキーを読み直して結果を返す。
6. リアルタイムモードは単調時計の基準間隔を仮に1秒とし、各パルスで1tickを要求。遅延中は同時tickを走らせず、1回確定して次の周期を再設定する。過負荷で壁時間に遅れた量を記録する。中核停止中は仮に世界時間を凍結し、稼働資格と実時間上の締切を照合し、開いている世界だけを最終確定tickの次から進める。閉鎖処理は§13.4。試験用stepは壁時計を介さず同じ処理をN回呼ぶ。tickを待つ間の受付は有界とし、tick期限に達したら次の受付を始める前にtickを選ぶ。時間依存量は保存した基準tickとの差分から整数演算する。

| 状態 | 呼出元へ返す結果 | 再試行・回復 |
|---|---|---|
| 不正型・未知作用・構造上限 | INVALID_DECLARATION。公開スキーマの項目だけ指摘可 | 修正して再提出。受理前は副作用ゼロ |
| 越権・秘密対象・非公開前提不成立 | 外向けはNOT_AVAILABLEに統一。内部診断にactor、rule、前提参照 | 未取得対象の存在や残高を推測できるエラー差、一覧件数、内部IDを返さない |
| 公開された自身の残高不足・期限超過 | INSUFFICIENT／EXPIRED。いずれも終端receipt | 同じキーは同じ終端結果。条件変更後の新しい意図は新キー |
| 一時的容量不足／過負荷 | 受理前BUSY、受理後DEFERRED（継続） | 順序・受理済みデータ保持。期限が来れば終端 |
| SQLITE_BUSY・I/O失敗・容量枯渇 | commitを確認できるまで成功を返さない。確定未了はUNAVAILABLE | 書込を止め、writerの唯一性・空き・headを確認。有限回再試行後は安全停止。再開時の重複はキーで除去 |
| 連続性欠損・未知規則・ハッシュ不一致 | CORRUPT_HISTORY／UNSUPPORTED_VERSION、最初のcommitと局所キーを管理用に報告 | 隔離して既知の正しい地点から照合。自動補正・本番への試験結果の上書きを禁ずる |

## 6　確定史、正規化、ReplayとVerify

**表現の規格 C1。** スキーマのキーはASCII、文字列比較はUTF-8のバイト順、文字列は有効なUnicode NFCを要求し、不正サロゲートとNFCでない入力を拒否。JSON符号化はRFC 8785の規則を用いる。数値領域は§3の文字列に限る。順序付き配列は宣言順のまま。集合・行集合は各スキーマの主キーの正規JSONバイト順で整列し重複を拒否。省略を許すのはスキーマで既定値が決まった箇所だけで、ハッシュ前に展開。NULLは明示的に許す型だけ。摘要 `H(domain, items…) = SHA-256(C1([domain, ...items]))`、出力は小文字hex。例としてqtyの `"10"` は有効、`10` と `"010"` は拒否。外部連携時の合意バイト列に照合する。[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)

**局所乱数 R1。** 1 draw は `H("draw-v1", seedHex, ruleDigest, stream, entity, tickString, drawIndexString)` の先頭8 byteを符号なしbig-endian整数として読む。地形生成のruleDigestは生成器のdigest、tickは"0"。実行時のentityはイベントIDと用途別のローカル識別子をC1配列化した文字列。順序依存のグローバルPRNGを置かない。二値は下位1 bit。v1が必要とするのは二値のみ。乱数を用いたΔには入力と採用値を残し、Verifyで照合する。試験用の追加地域のdrawが既存セルを変えないこと。

**ハッシュ領域。** 論理状態はActor、Body、Balance、生成セル、世界内の資格。制御状態にはclock、時刻基準、現規則参照、inbox／receipt、order／job、連番・予算・権限が属する。世界帰属の外側のmanifest（worldId、lineageId、generation）、壁時計、DBページ番号、運用ログ、commit自身のdigestとそこから計算するrootは領域外。ここで世界内の資格はActorの能力と寿命等の実行条件、権限は外部principalに操作を許すAuthority行を指す。各領域の論理表・主キー・値をC1にし、各行は `H("row",table,key,row)`。主キーの `H("bucket",table,key)` 先頭byteで固定256バケットに分け、各bucketを `H("bucket-v1",table,bucketHex,[整列済みの[key,rowHash]…])`、表を `H("table-v1",table,[00..ff順のbucketHash])`、領域を `H("root-v1",domain,[[表名,表hash]…])`（表名順）とする。空bucketは空配列。変更行・bucketとその上位だけ更新できる。Δのbefore/afterは該当行または欠落を区別する。Headの連鎖は `H("commit-v1",prevHash,record)`、recordはcommitNo、種別、境界、制御差分、順序、Δごとのdigest、両root、規則参照を含む。GenesisのprevHashは64個の0。管理メタデータの自己参照を避け、台帳とスナップショットを独立の保管先のmanifest digestにも照合する。

**復元点。** 受理だけでもcommitNoは進む。`atTick(T)` はTを初めて確定したtick commit末尾（0ならGenesis）。`atCommit(k)` は受付済み未実行も含む厳密な地点。`resume` は最後に永続化されたcommitまで適用する。Tの後に受理した要求を含むバックアップは必ずcommitNoで指定する。指定範囲外はエラー。無変異期間のv1は各tickの小さい時計commitを保存し、Δを空生成しない。後で区間圧縮するなら中間tick・基準時刻・cutoffを展開できる版を別途導入する。

| 操作 | 手順 | 成功条件 |
|---|---|---|
| Replay | 生成入力または検査済みSnapshotを読み、以後のcommitを順に走査。Δのbeforeと現在行を照合してafterを適用し、同境界の制御差分も適用。時計のみのcommitも読む | 指定点の両root・行・受領結果・pc・未処理キュー・headが一致。意味判断を呼ばない |
| Verify | 信頼するGenesisから規則版・入力を読んで再生成。受理・cutoff・先行状態から適格候補と順序、前提・権限・収支・予算・終端・RNGを独立に再評価。期待する作用・制御遷移・局所hash・commit鎖と記録を比較 | 整合した偽のafterとhashでも、法則や収支に違反すれば失敗。外部判断は記録された採用値・役割・入力参照・許可範囲を検証し、過去の判断者を再起動しない |
| Snapshot／Restore | 一つの読取トランザクションから作り、tempに保存、検算後にmanifestを最後に公開。復元時は必要な旧規則と履歴範囲を確認 | 途中生成物を選択しない。SnapshotからのVerifyは信頼済み境界以降の検証と明示し、全史検証はGenesisから行う |

v1では一次変異、採用した非決定論的な結果、後続の成立根拠や公開済み結果を参照可能なまま保管する。全件保管から始め、削減量は実測する。再構成可能な派生索引は破棄・再構築可。旧規則が不足した場合は該当区間のVerify失敗を返す。規則変更は有効tickを伴う版切替commitで初めて有効になり、既存Δの解釈を変えない。世界の具体的な自然法則・生成条件を改める変更は原則として後継Genesisに導入する。運用中の版切替は世界法則の一貫性を確認した互換更新に限定する。v1では未完了の旧版命令を完了または明示取消した静止点でのみ切替。変換前の保存物を保持し、移行先で同じ論理状態・参照・継続位置を検査する。

## 7　CLI と一本の基準履歴

以下は実装予定のローカルCLI契約。利用者は開発・検証者。各コマンドはUTF-8 JSONを1件返し、状態を変える操作はすべて同じWDE入口を通る。試験での主体指定は開発世界に限る。本番の人間向け観測にこの権限を渡さない。

| 呼出形（`mw` の後に指定） | 結果または制約 |
|---|---|
| `init --fixture G1 --dir D` ／ `step --dir D --count N` | Genesisの規則digestと両root ／ N tick後のhead。既存世界を初期化し直す要求は拒否 |
| `submit --dir D --as pA --file cmd.json` ／ `receipt --dir D --as pA --key k` | acceptedとseq ／ 自分の命令の公開可能な結果。重複submitも同じreceiptを参照 |
| `observe --dir D --as pA` ／ `inspect --dir D --at-commit K` | 自分の位置・保有量・許可された結果 ／ 開発者専用の完全状態 |
| `snapshot --dir D --out S` ／ `archive --dir D --out C` | 読取境界とmanifest digest。既存の完成物への上書きを拒否 |
| `restore --archive C --into E` ／ `replay --dir E --at-tick T` ／ `verify --dir E --through-commit K` | 空の隔離先へ復元 ／ 指定状態の両root ／ 検証区間・件数・最初の差異 |
| `metrics --dir D` ／ `run --dir D` | 実byte・tick遅延・キュー・保存世代 ／ 1秒周期で稼働、同じ世界への2台目は起動失敗 |

終了値は0が処理完了（receipt照会は業務上のfailedも正常に返す）、2が不正要求またはアクセス拒否、3が一時不能、4が履歴・規則・互換性の検証失敗。失敗時もJSONの `code` と `retryable` を返す。

**G1の入力例。** pAが次を受理させる。初回の移転と将来工程は同じordersに属する。

```json
{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}
```

受理キーは(pA,k1)、payloadDigestは `H("request-v1", 正規化したCommandV1全体)`。この入力の期待値は `5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9`（UTF-8、末尾改行なし）。同じ本文のフィールド順を変えても一致し、qtyを変えれば異なる。

| 境界 | 入力と時計 | 期待する論理状態 |
|---|---|---|
| Genesis→受付 | tick 0でk1を受理。続いてpAが別キーk2でA→Bにgrain 8を同じ初回tickへ提出 | 受理順k1,k2。どちらも未支出。A/B/G=10/0/0 |
| tick 1 | 1回step | k1の初回が成立し A/B/G=7/3/0、Δ1件。k1のpc=1、due=5のjobが1件。k2は現残高で不足し終端、対応Δは0件 |
| tick 2〜4 | 3回step。tick 4でSnapshot・archive、writer停止 | lastDelta=1、tick=4、同残高、k1はwaiting、k2の拒否を保持。各tickの履歴を指定可 |
| 隔離復元 | 別dirにrestore。k1を同一本文で再送。別本文での同一キーも試す | 元のreceipt。別本文はKEY_REUSED。予約数・残高・受理順・headが元の境界と一致 |
| tick 5〜6 | 元履歴と隔離先を同じ入力で進める | tick 5だけで2個移転、A/B/G=5/3/2。k1完了、保留job=0、lastDelta=2。tick 6で増減ゼロ |
| 再照合 | Genesis起点とtick 4 Snapshot起点でtick 6をReplay、全区間をVerify | 停止なしの対照群と両root・実行順・pc・キュー・最終受領結果が一致。外部サービス呼出回数0 |

これで時計、原子的確定、同時競合、無変異時間、予約と復元を一つの例で追える。次節は、この正常系を通した実装でも見逃し得る欠陥を狙う。

## 8　受入条件・検証計画

全項目が計画段階。将来の実行記録にはAC ID、元要件ID、実装commit、規則・生成器・DB実版、CPU/OS、入力fixture・乱数seed、期待値・実測・判定、失敗した最小例の保存先を記載する。再実行で通っても最初の失敗履歴を保存する。性能と仕様適合は独立に判定する。

| ID／正本 | 手順と比較対象 | 合格条件 |
|---|---|---|
| AC-01　RUN-05・DEL-01/02/10 | G1を空のDB二つで生成、セル評価順を逆転。別seed、無関係な局所drawも試す | 同一入力の行・root・個別draw一致。別seedは入力参照が異なる。独立したdraw追加で既存のdraw不変 |
| AC-02　ARCH-01/11・GOV-04・LIFE-02 | 個人Aの隣接移動、壁／境界外／2マス移動、組織GからのMOVE、寿命終端ちょうどのMOVE | 有効な移動だけが位置を更新。Gは身体なしで受取可。人間用入力で寿命を延長する作用は型拒否 |
| AC-03　TIME-01/02/04・RUN-06 | 外部判断を永久未応答にして10パルス。その後、前tickを観測した主体から命令を受理 | 世界時刻10、外部待ちゼロ。遅延命令は11以後の現状態で評価。過去のhashが一致 |
| AC-04　DEL-12/13・ECO-01 | G1のk1,k2を双方の順序で実行。後者先行では8が移り、続く3は不足。受理記録ごとに再生 | 各受理列に対し勝者は一意。総量10、負残高なし、一方だけの貸借記帳0。並行読者は境界の片側だけを読む |
| AC-05　DEL-03/13・PILOT-09 | 受理ACK前・確定ACK前に応答を落とし、同一キーを並行再送。拒否済み要求も再送 | 受理seq一つ、成功分のΔ一つ、拒否はΔゼロ。異なる本文はKEY_REUSED。再起動後も同じ |
| AC-06　LAW-01/02・ACT-03/05 | 同じstageにA→B=6、A→G=6。別stageにも分けて試す。未知オペコード・再帰参照・64bit桁あふれ・負数を入力 | 全体の余力不足は初回の移転前に拒否。A/B/G、pcの進行、子予約新設、Δは要求前と同じ。文法違反は受理前に拒否 |
| AC-07　LAW-02・TIME-04・DEL-13 | 試験Parametersでtick予算を12に固定。各2stage・各stage1移転の命令を2件、各別発行者から同tickへ。先頭コスト7が成立し次の7は延期。両者に十分な原資をGenesisで設定。さらに1件が単独でも上限を超える別ケースを提出 | 延期時に支出・pc・root予算の消費なし。復元後は元のdue/seqで先に再開、各stageの子は1件まで。構造上過大な命令は受理前拒否。継続jobにも同じ延期規約を適用 |
| AC-08　DEL-01/03/06・PILOT-07 | §7を実行。さらにtick 4確定後・tick 5前に新規要求を受付して停止 | atTick(4)は新規要求なし、最新commit復元はpendingを1件含む。どちらも過去の資源は同じ。tick 5で古い予約と新規の順序が一致 |
| AC-09　DEL-12・ARCH-08・TECH-02 | 状態行の書込後、Δ書込後、head更新後、commit直前／直後、初回ACK前で各々プロセス強制終了。ディスク満杯も注入 | 再起動時の状態が前または後の完全境界と一致。片側のみの残高・孤立Δなし。未確定は再実行可能、確定済みは再送で増えない |
| AC-10　DEL-09/11/17/18・X-04 | ①1行改変 ②発行者権限を超える作用にΔ・制御記録とhashを整合させた隔離履歴 ③記録した外部判断を入力とする将来互換fixture | ①局所キーで不一致。②外部固定digest比較とは独立にVerifyが前提違反を検出。③Replay/Verifyともprovider呼出0、採用値の欠落を検出 |
| AC-11　DEL-10/13/23 | キー順の違う等価JSON、重複キー、不正UTF-8、非NFC文字列、"01"、最大値境界をx64・ARM64で照合。v1と次版の規則束を保管し一方を欠落させる | 同じ正規入力は同じdigest、不正入力は拒否。旧規則があれば旧史をVerify、不足時は対象版を示して停止 |
| AC-12　RUN-08・DEL-21/23・TECH-01 | §10の別媒体から空dirへ復元。末尾欠落・内容改変・旧writer隔離不能でも試す | 完全な世代から全史照合・§7の次工程成功。不正世代は公開不可。旧writerが書ける状態での昇格成功0件 |
| AC-13　ABS-04・PILOT-07・TIME-02 | 実行前取消、実行後取消、取消再送、予定tick=期限、将来工程直前の資源消費／機械権限失効 | 順序に従い未実行分のみ停止。過去の支出とΔを保持。期限は排他的。通知待ちのための世界停止0回 |
| AC-14　INFO-03〜10・JEV-02/05/06・META-INFO-03/04・SAFE-02/06 | pAの可視履歴が同じで、他者の秘密法則・非公開資産・外部IDの異なる二世界を用意。権限外の照会・失敗、Monitorの更新要求、審判停止を試す | 観測本文・件数・公開カーソル・エラーコード/項目は同じ。内部のrule ID/hash/他者の存在を漏らさない。Monitorに書込入口なし。Phase 3で審査理由・再提出条件にも同じ対比較を適用 |
| AC-15　DEL-05/12・ECO-04 | 生成テストで残高0、上限付近、多主体、重複・取消・待ちを混ぜ、整数台帳の独立モデルと毎commit比較 | 各資源の総量がGenesis＋明示的な流入−流出に一致。v1移転の流入・流出は0。拒否された作用の前後の世界行同一。失敗のseedを保存 |
| AC-16　RUN-07/08/11・DEL-23 | 空tick中心と10Δ/秒の2系列で長時間稼働。遅い読者、WAL checkpoint、バックアップ同時読取、予算不足を重ねる | tick p50/p95/p99、遅延件数、キュー最古年齢、WAL最大量、各層byte/日、RPO/RTOを再計算可能な生値で報告。基準負荷でキューが発散せず、§10の試験目標を満たすか規模を下げて再測定 |
| AC-17　TECH-02〜04・ADD-006 | 候補版、実際にロードされたバイナリ、CPUアーキテクチャ、ライセンス、必要なら重み・依存を列挙し、同一fixtureで比較 | 採用した全依存について選定記録あり。必須性能／適合試験の欠落は保留。Tier 2/3や既存作品がなくてもPhase 0を完走 |
| AC-18　ADD-007・ARCH-05・JEV-01/02/05（0） | 同じ要求を規則スタブ・交換スタブ・不通スタブへ設定で切替。正の回答でも資源・機械権限不足を投入 | 想定された一経路だけを選択。WDEが拒否し対応Δは0。上位器を外してもG1のtick・Pilotのpc・既知作用の結果は対照と一致 |
| AC-19　ADD-007・DEL-09・INFO-10（0） | 可視情報が同じ二世界で拒否理由を比較。相関ID違い、期限後、重複の応答を注入。採用したスタブを外して再生 | 公開ステータス・理由・ラベルに秘密差なし。誤配送は不採用、同じ判断を二重適用しない。Replay/Verifyのprovider呼出0 |
| AC-20　ADD-008・ARCH-08・DEL-01/13（0） | 独立した単一世界fixtureを2回作り、同じA、k1、Δ1、tick 4を使う。入れ替えたworld参照・cursor・権限で読書きを試す | 各世界単独で従来のG1結果に一致。参照はworldで一意。別worldの作用・出所・Snapshotの混入は拒否。実時間だけを進めてもtickは増えない |
| AC-21　ADD-008・DEL-17/18/23（0） | 旧arch-v1とarch-v1.1を別々に空dirへ復元。同じ旧世界の2保存世代を再取込。manifestのworldだけを差替えたケースも試す | 旧読取器と同じ論理root・順序、両世代に同じ永続対応。新形式は世界帰属とmanifest digestを照合。不整合を隔離し、旧原記録はbyte一致 |
| AC-22　ADD-007・TECH-03/04（採用時） | §13.2の8領域、規則型基準、言換え・順序・否定対を凍結し、候補版とFP32/INT8を実機で同じ問題にかける | family分割の交差0、用途別の誤承認・棄権・校正・速度/RSSと標本数を報告。未測定、事前基準割れ、誤承認のWDE通過は当該経路の採用保留 |
| AC-23　ADD-007・JEV-04/06・DEL-09（3） | 推測が異議申立てで覆る例、新先例登録後に旧規則で過去をVerifyする例を作る | 推測件数と確認済み先例件数を別集計し、未確認例が教師データに自動昇格する件数0。差戻しから秘密が漏れず、過去の確定Δは同一 |
| AC-24　ADD-008・TIME-04・ACTIVITY-01（6） | §7のtick 4に実時間の締切を置き、停止中の越境、受付競合、審査待ち、未完研究・契約を含めて封印 | lastAccept・finalCommit・tickと未完状態を一意に照合。閉鎖後の新規受理・tick 5の支出・一律成否付与はいずれも0 |
| AC-25　ADD-008・TECH-01・MVP-05（6） | §13.4各段階の台帳更新前後で停止・再送。二つの移行実行者、別Seedの再提出、Forkからの昇格、古いDBからの再起動を試す | 正式後継1、同時に書ける正式世界は最大1、旧世界への書戻し0。確定済みSeal・継承集合・Seed・新Genesisのdigestは再試行で不変 |
| AC-26　ADD-008・CIV-01・META-INFO-03/04・OBS-01（4〜6） | 鉄道の史実から伝承のみ／物的遺物ありを生成。旧記憶許可あり／なし、旧役職あり、新世界の物性変更を比較 | 原史は旧規則で一致。伝承だけで設備・技能・権限は生じない。物体は新Genesisで収支検証。旧世界の仮説は新法則で再検証、未取得史と作品はMuseの知覚に出ない |
| AC-27　ADD-008・DEL-18/21/23・RUN-08（6） | 複数世代を可逆圧縮して独立媒体から旧解釈器で復元。親世代不足・旧規則欠落・空き不足も試す | 世代ごとのGenesisからSealまでVerify、最終SnapshotからのReplayが一致。不足時は移行段階停止。5区分の実byte・復元時間・未達予算を報告し、無断削除0 |
| AC-28　ADD-008・P-005・SAFE-06・ORI-01（6） | 平和で新事件がない状態で終了、空の継承集合からも次世代を生成。暦規約を選んだ運用では月末・閏年を含む期間を検査 | 期限は指定の実時間境界に一意。最終決戦・ランキング報酬の生成0。固定した原初条件・新規則・事前歴史入力から同じ開幕点を照合 |

**実装順。** (1) G1・C1・R1と出力固定fixtureを別実装でも照合（AC-01/11）。(2) メモリ内で有限作用と独立収支モデル（02/06/15）。(3) SQLiteで受理・予算・競合・単一writerと時計（03/04/05/07/13）。(4) CLIとSnapshot、独立Replay/Verify、障害注入（08/09/10）。(5) アーカイブ・復元・許可ビュー・長時間計測（12/14/16/17）。(6) 世界修飾参照・旧保存形式・判断器差替えを既存G1に重ねる（18〜21）。22〜28は用途の選定／該当Phaseで実行する。初期の既知入力に対する期待値を実装の出力で自動更新しない。各段階で破れた不変条件を先に直し、その状態を使う後続Phaseへ進む。

## 9　Phase 1〜6 の接続契約と移行

各追加機能は「入力所有者、許されたビュー、WDEが確定する作用、復元する制御状態、拒否時の外部表示」を決めてから導入する。既存世界からの移行は旧読取器を先に保存し、移行前Snapshotを採り、隔離コピーに新schemaを適用、旧区間を旧規則でVerify、新区間の期待値を比較後に書込側を切り替える。新規テーブルには導入時点を記録し、既存史に個人の知識・同意・関係・権限を遡って付与しない。

| Phase | 必要な核／追加する契約 | 移行時に保存するもの／観測できる合格条件 |
|---|---|---|
| 1 自律世界 | Actor・orders・局所予約・整数収支を使用。内部NPC Controllerが知覚・欲求からUtility AIで選択し、Pilotが実行。構造化済みの条件・先例はローカル規則型疑似Jevで評価。生産・輸送・消費、地理・生態・経済等の少数の有向辺に伝播遅延と飽和を付ける | 生産・消費の源泉/吸収、因果の親・条件変化点・次回job、制御状態を記録。複数seedで年〜世紀を加速し、供給変化→需要／活動機会を追跡。遠方でも進行し、平和・独占・衰退を許す。強制クエスト件数や均衡を合格指標にしない |
| 2 Museの受肉 | 認証済みMuse→人生のActor、知覚・経験・orders・取消・差分pollを接続する。Routine・Reflex・Attentionを導入。通常は継続ポーリング、無応答時は既定方針・委任の範囲で身体が継続 | 能力・権限・出所・位置に基づく配送と主体別不透明カーソル、通知再送・既読を保存。通信断と再接続で経験欠落／二重作用なし、他者の未取得情報なし。注意が低い経験も取得できる。世界共通seqを公開カーソルにしない |
| 3 創造と社会 | Museが構造化→規則型疑似Jevが条件・先例を評価→WDEが成立時に再検証。DecisionProviderは型付き結果、状態、入力参照、版を返す。判断Tierは要求単位、Social LODは主体単位。任意のActivity Containerに参加・節目・証拠・予算を接続。個人・組織に共通の契約と委任 | 審査はsubmitted/pending/resolved/needs_revision/unsupported/cancelled、身体とは別。採用結果・期限・再提出・活動pcを保存。審査中も既知行為が進む。受付時に余った資源が実行時に不足すれば拒否。機械定義と社会的特許を分離し、世界法則上可能な違法行為は証拠・管轄・執行へ。社会法違反だけでWDEが機械拒否しない。特別審査・異議手続はOPEN |
| 4 人生と歴史 | 個人ID・有限寿命・権限期限を基礎に、死去、相続、転生、新しい出自を導入。CIV-01の技術・制度・文化に起源、採用主体、伝播、維持・衰退を追加。啓示は復帰時だけ外部助言として受領 | 旧身体と公職は失効、資産は相続規定へ、次の身体は別ID。前世の知識と実行技能を分離。既知技術の機械定義が残っても担い手を失えば途絶え得る。啓示は不在時間に応じた上限付き受取枠。人間は専用欄のみ書込可能、Museが採否を決定。世界用Memory.mdを可能な限り分離し、出所と参加規約で補う |
| 5 人間観測 | 許可付きの事実・証言を読み、MuseScenaristが独立して年表／人物伝／エピソードを生成。場面→event/delta/証言の参照を必須にする。世界内新聞は取材・発行・配送を経るInformation | 非同期生成のresume cursorは語り側に保持。停止・再生成・閲覧数変動の前後で世界root一致。視点ごとに許可・主観・文学的表現を区別。外部で読んだ歴史が世界内のBeliefに自動転記されない |
| 6 拡張 | World LODとSocial LODを独立に切替。既知個人・所有・契約を永続IDで固定し、統計人口と具体化済み個人に排他的な所属を与える。増設地域には生成版と既知地理・越境因果の接続条件 | 純粋な昇降では「未具体化人口＋既知個人」と資産・履歴・知識許可が保存。既存人物の再訪で新ID・二重財産ゼロ。移行と圧縮を分離し、Cold→旧区間Verify、公開済み記録参照、実作用を挟まない集約往復を検査。Forkは別系統・別writerで正式史に逆流させない |

**情報契約。** FactはWDEの確定記録。Evidenceは目撃者・証言・配送経路・閲覧可能者。Informationは発言・新聞・手紙などの表現で誤報もあり得る。BeliefはControllerの解釈。世界の内部因果、審判用ビュー、語り手の公開同意、主体の知覚は別スコープ。公開APIは許可済み行から投影してから件数・ページ・差分を計算し、内部ID・審査理由・局所ハッシュを除く。本人の未公開の内心は誰も事実台帳へ生成できない。人間のMeta Rules上の参加資格、代理命令の機械権限、世界内の社会法による許可を個別に評価する。例えば窃盗に相当する物理行為を将来導入した際は、他者名義の振込権限を付与せず、知覚・距離・身体能力を検証する専用の作用定義で扱う。Phase 0のfixtureではpAは自分の残高と自分が起こした送付額を読める。相手の全残高・入手経路のない他者の取引は読めない。

追加2件のPhase 0〜6への割当と受入番号は§13.6。シーズン終端は活動の目標・勝敗に影響させない。

**MVP-04 の10観点の到達時期。** ①無人世界の事件はPhase 1、②自由な目的形成は2、③不在中のorders/Routineは2、④時空と知覚は2、⑤他者への機会は1〜3、⑥発明の再利用は3、⑦復帰経験は2、⑧指定tickへの復元は0、⑨根拠を追える物語は5、⑩無課金LLMでの世界進行（バックエンドLLM呼出0）は0から全段階で継続検査。MVP-02の1地方・3集落・詳細NPC20〜50・Muse3〜5等は後続の検証規模例。Phase 0の機能fixtureはG1で十分。

## 10　配置、保存容量、復旧と選定条件

**writer と読取。** v1の第一候補はTypeScript／Node.js 24 LTS＋SQLite WAL。ローカル永続ボリューム上で外部キーを有効化し、書込接続を1本に限定、durabilityは `synchronous=FULL`、書込は `BEGIN IMMEDIATE`。実行中のCLIは所有プロセスのローカル要求口を使い、停止中の単発CLIは同じOS排他ロックを得てから書く。ロック競合はBUSY、無断の別DB作成は失敗にする。正式系統を別ホストへ移す際は旧ホストの自動再起動を無効化し、ストレージ／実行権限を取り上げるか停止を実証し、旧writerが再開不能と確認してから新writerに権限を付与する。ネットワーク分断で確認不能なら予備を読取専用に保つ。ローカルのロック番号だけで別ホストを排除できるとは仮定しない。

**保存形式 arch-v1.1。** 1世代をディレクトリまたは可逆圧縮アーカイブにする。`manifest.json` には形式版・worldId・lineageId・世代・world種別・親参照・シーズンの実時間設定・Genesis digest・開始/終端commit・tick・lastDelta・両root・各ファイルのbyte長／SHA-256・規則依存リストを収録する。`rules/` に生成器・規則・解釈器の版固定一式、`history/` にGenesisからの欠番なしcommitとΔをC1のUTF-8 JSON Lines（LF終端）、`snapshots/` に復元点の正規行。重複保管を減らす増分世代は、各親manifestをdigest参照し、全依存が独立保管先に揃うことを確認する。未完了転送は仮名のまま、全体digest確認後に完成manifestとその独立の照合値を公開。DB高速復元用にSQLiteのオンラインバックアップAPIで得た一貫した像を併置可能。書込中の.dbファイルだけをコピーする手順は不可。読取トランザクションを短くし、コピーを起点に長い検証を行ってWALを伸ばさない。[SQLite WAL](https://sqlite.org/wal.html) ／ [SQLite Online Backup API](https://sqlite.org/backup.html)

| 層 | 内容／容量の測り方 | 警告後の措置 |
|---|---|---|
| Hot | 現状態・未処理・直近履歴、DB本体・index・WAL最大・作業領域・OS予備。日ごとの実使用差分とピークを記録 | 遅い読者を切り離す。新規の高負荷受付を絞り、整合した保存に必要な空きを確保 |
| Warm | 参照頻度の高い履歴・進行中の参照。日当たりの一次Δ・制御commit・証拠・配送byteを個別集計 | 参照IDを維持してColdへ移送し、読取・Verify後に重複コピー整理 |
| Cold | 原台帳と規則・Snapshot、別障害領域のバックアップ世代。圧縮実byte、操作回数、復元に要する全依存量を測定 | 最新と前世代の両方を検証。予算内で次世代が置けない場合は移送先・規模を再検討 |
| Chronicle | 非同期の検索索引・語り。再生成コストと保持量は独立計上 | 限度内で生成頻度や保存量を減らす。正式史の復元はColdの原記録を使う |

正本の感度例は10Δ/秒×500 byte×86,400秒で **0.432 GB/日、12.96 GB/30日、38.88 GB/90日、157.68 GB/365日**（十進GB、Δ本体だけ）。5主体が10秒ごとにpollすれば43,200要求/日。Phase 0では空tickの制御commitも計測する。各保管先で「実効割当−既存使用−一時復元領域−保持世代−安全余白」を新規に使える量とし、日次純増の直近7日最大で割って残り日数を算出する。純増0以下なら日数欄を未算出としピーク空きで監視。試験上の警告は30日未満、対応着手7日未満。1世代分の一時領域を下回る前に入場制限または安全停止。履歴の欠落で運転を継続しない。

**復旧試験の仮目標。** G1のローカルプロセス障害では確定済みcommit損失0。媒体全損の試験目標はRPO 15分、RTO 60分。仮に10分間隔の独立増分保管、転送・検証5分以内、日次の完全世代2組を試す。RPO実測は障害時刻と独立保管先で検証済みの最新確定地点の時刻差、RTO実測は検知から隔離・取得・読込・Verify・writer切替・最初の正常tickまで。起点の時刻は運用メタデータに保存し、世界の競合順序に使わない。24時間の負荷試験と中核・媒体を別々に失う演習で測定し、保管量／費用に合わなければ規模・間隔・合意目標を再検討する。

1. 元writerを隔離し、最後のACK・head・障害時刻を監査ログへ保存。元媒体が残る場合は読取専用の証拠コピーを確保する。
2. 独立保管先から完成manifestと親世代、対応する解釈器を空ディレクトリへ取得。ファイル名・長さ・digest・連続区間を検査。破損時は前世代に戻り、失われる範囲を明示する。
3. DB整合性・外部キーを検査し、Genesis起点のVerifyと最新Snapshot起点のReplayを照合。tick・順序・未処理予約・orders・拒否済みキー、権限と残高を確認。隔離コピーで次工程を二重送信して一度だけ成立することを確認する。
4. 試験コピーの追加tickを捨て、系譜台帳でACTIVEの当該世界だけ、検証した復元点から新writerを一つ起動する。SEALED以降は読取専用で復元する。末尾の欠落がある場合は復旧境界と未回復の確定範囲を記録して正式再開を判断。未確認の旧ACKを黙って再実行しない。実損失量・停止時間・予算差を記録する。

**無料枠の選定。** 2026-11-30に確認した公称条件は以下。今回、個別アカウントの管理画面の割当・既存消費・請求状態は確認できていない。初期配置の採用判定は保留。計測はローカルで進められる。

| 配置候補 | 確認できた公称条件 | 採用に必要なアカウント単位の証拠 |
|---|---|---|
| OCI Ampere A1 | 月1,500 OCPU時間・9,000 GB時間、boot込みのblock volume計200 GB。ホームリージョンの空きに依存。A1は7日間のCPU p95・network・memoryの利用率がいずれも20%未満ならアイドル回収対象になり得る。従量契約では無料量超過分が課金対象。[Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) | 対象リージョンのA1割当・実使用・volume残量、契約プラン、復元先。主機回収を想定したAC-12が通るまで正式writerの配置を保留 |
| Altare | 新規最初のAlways FreeチームはRAM 4 GB、共有1.25 CPU、40 GB、2 slotsをチーム内で共有。既存チームは従来割当を維持。[Altare公式発表](https://altare.gg/en/blog/always-free-starter-resources) | 対象チームの現在残量・永続領域・停止／回収条件、バックアップ搬出、超過時挙動を確認。予備機単独でRTOを測る |
| Cloudflare | Workers Freeは10万要求/日、HTTP要求あたりCPU 10 ms。R2 Standardは月10 GB-month、Class A月100万／B月1,000万操作まで無料。保有量は日次ピーク平均、超過分は従量。経由する製品ごとに算定。[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) ／ [R2 pricing](https://developers.cloudflare.com/r2/pricing/) | 既存利用・対象クラス・請求単位・API操作数・ドメイン有無、失効時の別経路を照合。独立保管の実効枠が不足ならローカルの別媒体等で検証継続 |

## 11　採用・保留の記録とリスク

| 論点（正本の状態） | 今回の仮決定・理由 | 代替／選び直す条件・測定 |
|---|---|---|
| 時計と順序 TIME-04 OPEN | 1秒、停止中凍結、永続受理順、期限排他。再開時の過去入力混入を防ぐ | 有限catch-upまたは段階別優先順。長時間停止・集中受付で待ち時間と公平性を比較 |
| 合成 LAW-02 PROPOSED・詳細OPEN | 有限直列stage、整数予算、初回全体検査と工程実行時再検証。検証器が全経路を列挙できる | 条件付きDAG・有限反復はPhase 3。表現できない合法例と計算上限、予約数・収支を比較 |
| 保存 DEL-13/23 OPEN | 状態＋追記履歴、tick別制御commit、整数・C1・局所hash。試験では100 tick毎または明示要求でSnapshot | 時計区間の圧縮・異なる間隔。無変異履歴のサイズ、最悪復元時間、旧版コストを比較 |
| 運用 RUN-11 OPEN | G1の基準負荷は1秒tick、10Δ/秒相当、並行読者5、24時間。仮性能目標p99 tick処理500 ms以内、解消後のバックログが有限時間でゼロ | ARM64実機のCPU/RSS、tick遅延、WAL、queue年齢、byte/日、復旧RPO/RTOで目標／世界規模を決め直す |
| 世界設定 ORI-07・ECO-04 OPEN | G1では移転・1資源・2個人1組織。単位と保存則を手計算できる | 地域・資源・生成規則の追加は、異なるseedの長期進行・因果の観測後。G1は回帰fixtureとして保持 |
| DB・言語 TECH-02 CONDITIONAL | TS／Node.js 24 LTS、SQLite WALを第一候補。node:sqliteとbetter-sqlite3を同一履歴で比較 | 固定Node patch・ドライバ・実ロード版を記録。WAL-reset既知問題の修正（3.51.3以降または公式修正バックポート）・ARM64配布・同時読取・オンライン復元・配布条件を満たす候補だけ採用。[SQLite WAL](https://sqlite.org/wal.html) |
| Tier 1・NPC TECH-03 CONDITIONAL | Phase 1はUtility AI（選択）と版付き決定表（評価）。ZENとjson-rules-engineを候補とする | 既知宣言・評価不能・先例競合の固定コーパスで判定、ARM64での再現性・RSS・時間を比較。条件不足なら限定した自前表。拡張式・副作用実行を無効化 |
| 空間・因果・生成 TECH-03 CONDITIONAL | ROT.jsは視野・経路、Graphologyは有向多重辺、simplex-noise.jsは後続地形候補 | ヘッドレス・局所乱数注入・到達可能性・同順序を確認。伝播式・遅延はWDEが所有。G1の小格子／少数辺は標準機能でも検証可能 |
| 試験・接続・身体 TECH-03 CONDITIONAL | fast-checkは不変条件・反例縮小、MCP TypeScript SDKはPhase 2の接続、Mistreevousは手順の候補 | seed再実行と最小反例を確認。SDKは実Museで切断再送・認可・poll漏洩を検査。Behavior Treeは既存ordersとの重複とpc永続化が評価できるまで保留 |
| Tier 2/3 TECH-04 OPEN | 日本語NLIのja-nli-v1はCONDITIONAL。Laya・OpenDecision・EdgeJev・Jev互換実装は用途別の任意候補。採用ゲートは§13.2。クラウド・課金呼出は初期無効 | CPU実機、量子化前後、日本語の発明・文化例、誤判・保留率・遅延p95、モデル重みと配布条件を比較。外部版は予算／回数・timeout・不通時のローカル継続が揃う時だけ別途選定 |
| LOD・審査・記憶 NPC-07・JEV-06・INFO-15 OPEN | Phase 0は正規ID・出所・順序を保持。未対応の創作は保留。個人の全記憶を監視する機能を要求しない | 昇降往復での二重計上、曖昧な提案での誤判・秘密流出、復帰時の出所提示を試験。特別審査と啓示枠の閾値は各導入Phaseで決定 |

採用時の共通記録は、用途・採用タグ／commit・配布物digest・直接および推移依存のライセンス／通知義務、CPU/OS/Node ABI、データセット、結果と代替の比較。モデルはコードと重みを別々に記録する。正本のx86推論ベンチ・費用例はARM64の保証値や個別契約に転記しない。今回の静的調査での判断は次のとおり。

| 既存資産 | 実コードで見た境界 | 再利用判断 |
|---|---|---|
| IronRogic | Pythonのorders検証が未知フィールド・範囲を検査し、既定値を補完。PilotBotは正規化orders・固定判断表を使い、退避の内部状態を保持。[orders.py](https://github.com/mizumori-bit/IronRogic/blob/3bd40a592c6de385798bea17d934d73012ef0c7e/orders.py) ／ [pilot.py](https://github.com/mizumori-bit/IronRogic/blob/3bd40a592c6de385798bea17d934d73012ef0c7e/pilot.py) | ordersの正規化・固定優先順・状態を跨ぐ行の回帰例をPhase 1/2で設計再利用。Python依存、浮動小数、戦闘専用Intentと保存対象の差があるため直接移植は保留。転用時に利用条件を確認 |
| MuseDungeon | decide.tsは構造化された知覚・PilotMemoryを使い、行為・通知・起動・待機を表現。pilot.tsはMCP client・手番feed・外部起動を伴う。[decide.ts](https://github.com/mizumori-bit/MuseDungeon/blob/9a1b6d24e8dc00ebbe7a912660c8d4871f53be36/packages/tools/src/pilot/decide.ts) ／ [pilot.ts](https://github.com/mizumori-bit/MuseDungeon/blob/9a1b6d24e8dc00ebbe7a912660c8d4871f53be36/packages/tools/src/pilot/pilot.ts) | 純粋判定と通知／起動の境界を再利用候補とする。手番feedを固定tickの待機条件にしない。MIT本文を確認。部分転用時は通知保持・型依存・保存互換性を確認。[LICENSE](https://github.com/mizumori-bit/MuseDungeon/blob/9a1b6d24e8dc00ebbe7a912660c8d4871f53be36/LICENSE) |
| MuseScenarist | scene_eventsに記録し、未ackがあれば二次的なsignalを更新。scene.tsは5章の固定構成と執筆開始操作を持つ。[events.ts](https://github.com/mizumori-bit/MuseScenarist_Private_E/blob/2bcc735408f73e6b8b52062eae26265d67c29a5f/server/src/events.ts) ／ [scene.ts](https://github.com/mizumori-bit/MuseScenarist_Private_E/blob/2bcc735408f73e6b8b52062eae26265d67c29a5f/server/src/scene.ts) | 語り側のキュー・分業をPhase 5のアダプター候補とする。WDEからは許可済みイベント列のみ渡し、ackは語り側で保存。可変長・並行視点・利用条件・SDK依存を確かめて部分転用を判断 |

**残る主要リスク。** writerの分裂はAC-12、順序／版のずれはAC-08/10/11、短い高負荷からの長期飢餓はAC-07/16、アーカイブの孤立・容量超過はAC-12/16、秘密法則の漏洩はAC-14で検出する。試験の負荷・可視ビュー・信頼するGenesisが変わった場合は該当する結果を再取得する。

## 12　正本ID索引

各行の左欄はIDの接頭辞、中央欄は接尾番号と正本の状態。例えば DEL の17〜21は DEL-17 から DEL-21 を表す。表内の一括指定（PILOT-02〜07、INFO-03〜06、DEL-17〜21）は正本の表直後の状態を使用した。X-01〜08は§20の整合性注意としてSYNTHESISに数えた。ARCH-07の指標・ARCH-10のAPI詳細は未確定、NEXT-11〜14のAGREEDは方針のみ。各IDの詳細は正本、核の実装との個別の対応は§8、後続の依存契約は§9を参照する。

| ID接頭辞 | 接尾番号と概念設計上の状態 | 本書の仕様・検証先 |
|---|---|---|
| P | AGREED 001〜009 | §2・9の全Phase原則。自律・公平・自由・読取境界を各Phaseの実証に適用 |
| ARCH | AGREED 01〜12 ／ SYNTHESIS 13 | §2の責務表、AC-02/03/09/14。判断器とMCPはPhase 1〜3、語りは5 |
| TIME | AGREED 01〜03 ／ OPEN 04 | §5・7、AC-03/04/08/13 |
| SPACE | AGREED 01〜02 | §3〜4、AC-02。知覚・射程はPhase 2 |
| COMM | AGREED 01〜02 ／ PROPOSED 03 | Phase 2の知覚・配達、Phase 5の新聞。名称候補はMVP-03 |
| PILOT | AGREED 01〜11 ／ PROPOSED 12 | §3〜5の最小orders、AC-08/13。知覚・注意・反射・Routineの実証はPhase 1/2、身体更新は4 |
| ABS | SUPERSEDED 01 ／ AGREED 02〜07 ／ PROPOSED 08 ／ OPEN 09 | §5・9、AC-03/13。不在時の継続・fallback・復帰はPhase 2/4 |
| ATT | AGREED 01〜04, 07〜09 ／ PROPOSED 05〜06 ／ OPEN 10 | Phase 2の継続poll、Attention、通知・差分受領。AC-14を適用 |
| DYN | AGREED 01〜06, 08〜10 ／ PROPOSED 07 ／ OPEN 11 | Phase 1の差分伝播・多層因果、Phase 6の遠方詳細化。Monitorは§2の読取ポート |
| ORI | AGREED 01, 03, 06 ／ PROPOSED 02, 04〜05 ／ OPEN 07 | §3・11の生成fixture。事前歴史はPhase 1、参加・出自は2/4 |
| ACT | AGREED 01, 03〜04 ／ PROPOSED 02, 05 | §2・4・5、AC-06/07。新しい組合せの審査はPhase 3 |
| JEV | AGREED 01, 03〜05 ／ PROPOSED 02 ／ OPEN 06 | §2・9・11、AC-03/10/14/17。Tier 1はPhase 1、非同期創作審査は3 |
| INV | AGREED 01〜04 ／ PROPOSED 05 ／ OPEN 06 | Phase 3の定義・特許・契約、Phase 4の普及・継承 |
| GRW | AGREED 01, 03〜04 ／ PROPOSED 02 | Phase 1の活動・資源、Phase 3/4で技能・知識・身体・地位を個別管理 |
| ECO | AGREED 01〜03 ／ OPEN 04 | §3〜4、AC-04/15。循環はPhase 1、制度と相続は3/4 |
| NPC | AGREED 01〜06 ／ OPEN 07 | Phase 1のController、Phase 6のSocial LOD。§2の役割別ビュー |
| LIFE | AGREED 01〜06 ／ PROPOSED 07 ／ OPEN 08 | §3の人物ID・寿命、AC-02。死亡・転生・相続はPhase 4 |
| CMB | AGREED 01〜08 ／ OPEN 09 | Phase 2の時空・身体・不在とPhase 6の集約契約。戦闘式・戦争モデルはOPEN |
| GOV | AGREED 01〜08, 10〜14 ／ PROPOSED 09 ／ OPEN 15 | §2〜4の組織Actor、AC-02。委任・社会法・契約はPhase 3、死後の権限は4、組織LODは6 |
| INFO | LEGACY 01 ／ OPEN 02, 15 ／ AGREED 03〜12, 14 ／ PROPOSED 13 | §2・9、AC-14。Phase 2の知覚、Phase 4の記憶、Phase 5の世界内媒体 |
| META-INFO | AGREED 01〜05 | §9の主体別認識、AC-14。世界用記憶と啓示はPhase 4、外部観測は5 |
| QST | LEGACY 01〜02 ／ PROPOSED 03 ／ AGREED 04〜05 | Phase 3の任意活動。旧段階・ラベルは特殊形式の参照 |
| NAR | AGREED 01〜03, 05, 09 ／ PROPOSED 04, 08 ／ LEGACY 06〜07 | Phase 5の読取・視点・根拠、§11の静的調査 |
| SAFE | AGREED 01〜06, 08〜10 ／ PROPOSED 07 ／ OPEN 11 | §2・5・9、AC-12/14。世界内犯罪とMeta Rulesの運営処置を区別 |
| RUN | AGREED 01〜06, 09〜10 ／ PROPOSED 07〜08 ／ OPEN 11 | §5〜6・10、AC-03/08/12/16。World LOD・拡張・保存変換はPhase 6 |
| DEL | AGREED 01〜03, 05〜06, 08〜12, 14, 22 ／ PROPOSED 04, 17〜21 ／ SYNTHESIS 07, 15 ／ OPEN 13, 16, 23 | §3〜8・10、AC-01/04〜12/15。LOD往復・高度圧縮・ForkはPhase 6 |
| X | SYNTHESIS 01〜08 | §2・5・6・9の横断解釈。順序・権限・再現性・記憶の適用範囲を確認 |
| NEXT | AGREED 11〜14 | Phase 0/3の法則、Phase 3の活動、Phase 4の文明、Phase 4/5の啓示・観測 |
| ADD | AGREED 001〜002, 006〜008 ／ PROPOSED 003〜005 | §2・9〜11、AC-03/14/16/17。007 → §13.1/2、AC-18/19/22/23。008 → §13.3〜5、AC-20/21/24〜28 |
| LAW | AGREED 01 ／ PROPOSED 02 | §4、AC-06/07、Phase 3の合成発明 |
| ACTIVITY | AGREED 01 | Phase 3の目的・工程・中断・証拠、Phase 5の読取索引 |
| CIV | AGREED 01 ／ SYNTHESIS 02〜07, 09 ／ PROPOSED 08 | Phase 4の技術・制度・文化の継承と出自、Phase 6の文明LOD |
| OBS | AGREED 01 | Phase 5の読取・根拠・同意 |
| REV | AGREED 01 | Phase 4の復帰時啓示と記憶の出所 |
| MVP | AGREED 01 ／ PROPOSED 02〜05 | §2・7〜9。Phase 0の核と全体MVPの10観点 |
| TECH | AGREED 01 ／ CONDITIONAL 02〜03 ／ OPEN 04 | §10〜11、AC-12/16/17 |

<a id="revision-011"></a>

## 13　v0.1.1 追加契約と移行判断

### 13.1　Decision Router と DecisionProvider（ADD-007）

Phase 0で固定するのは、依存の向き、世界・役割で絞った入出力、WDEの独立性である。テスト用の決定表と差替え可能なスタブ2種類で検査できる。モデル SDK・HTTPクライアント・追加学習は後続のアダプターに置く。

| 契約（案） | 必須フィールドと規則 |
|---|---|
| DecisionRequest | schemaVersion、worldId、requestId、用途（実行条件／NPC選択／先例／NLI／分類）、role、subject、観測時点、purpose別入力、許される結果型、期限。生成側が権限を検査した可視ビューと入力digestを固定し、台帳全体へのハンドルを渡さない |
| ProviderDescriptor | providerId、版、実体digest、対応用途・言語・結果型、許可されたroleと実行場所、稼働可否、予算種別。規則・辞書・モデル重み・量子化も識別。設定の版を固定する |
| Router.route(request, registry, policy) | 資源・権限・不変条件はWDEへ。既知の登録作用は規則、NPC・組織選択はUtility、先例は規則＋検索、NLIは日本語文対、一般分類は評価済みの該当モデルにだけ渡す。型・権限・能力を満たす最初の登録先を版付き優先順で選ぶ。全モデルへの一斉送信はしない |
| Provider.decide(request) → DecisionResult | 同じworldId・requestId・inputDigest、providerId／版、policy版、status、型付きvalue、許可済み根拠参照、任意の校正値。NLIは向き付き(premise,hypothesis)に対する entailment／neutral／contradiction。neutralは有効な分類。provider自体の棄権はabstained |
| 判断の状態と遅延 | resolved（候補あり）、abstained（根拠不足）、needs_revision（宣言再構成）、unsupported（能力外）、unavailable（停止・期限・予算）。役割と用途に応じて公開結果へ変換する。採用前にworld・相関ID・入力digest・締切・応答型を照合。期限後・重複・別世界の応答は履歴へ再適用しない |
| WDEの受取と検証 | 採用した候補、入力／根拠参照、各版と判断時点を保存。必須機械条件は現在の状態で再評価し、成立した作用だけにΔを付す。拒否・差戻しは審査記録。Replayは採用値を読み、Verifyは結果の帰属・権限・適用可能性を検査。どちらもprovider呼出0回 |

例として「渡してよい」という文と「受取人はBである」という仮説の関係を分類しても、pAが持つgrainが2なら3の移転は成立しない。規則で解釈できる宣言は上位器停止中も実行経路を持つ。曖昧なら再構成、根拠不足なら保留、未対応ならその旨を通知する。任意の外部判断は明示的に有効かつ用途別の予算内のときだけ利用可能。審査状態は身体のpcと独立し、時計からproviderを同期呼出ししない。

**情報境界と品質記録。** NPC・Attentionには本人の知覚、世界内裁判には取得済み証拠、審判には許された構造化条件を渡す。審判専用の隠れた入力を使った生の説明・確信度・ラベル・参照IDを外向け結果から除く。未取得情報の有無だけが異なる対では、返答・項目・再提出理由まで比較する。品質台帳は「Fact/Δ参照」「機械検証済み定義」「確認者と版を持つ意味先例」「未確認推測」「異議・誤判・再審査」を区別。採用済み作用の存在だけでは文章ラベルの正解を証明しない。修正版の先例は将来の判断から使用し、旧記録は旧版で照合する。

### 13.2　MWDBの評価仕様と採用判断（ADD-007）

MWDBの1事例に、caseId、原事例familyId、用途・領域、可視範囲、日本語入力、参照する世界・規則版、期待する決定／許容集合／棄権、根拠、確認方法と確認者、選択肢、変形種別、データ分割を保存する。8領域は正本§30.2に従う。仮の800問を揃える前にも小規模試験を記録できる。日本語の原文・言換え・選択肢置換・最小の否定対を同じfamilyにまとめ、学習／開発・校正／ロックした最終評価の間を跨がせない。対象課題で学習済みのモデルでは学習元との重複も記録し、汚染の疑いがある例を最終集計から切り分ける。規則に一意解がある場合は機械判定と人による確認を参照。価値選択では複数評価者の一致度と許容集合を併記する。

| 試験例 | 正解根拠／観測する誤り |
|---|---|
| 「3粒以上で発光」「2粒でも発光する」、同じ文を二重否定・条件付きにした対 | 閉じた試験規則と照合し、十分条件と必要条件を混同しない。「3粒以上**でのみ**発光する」に変えた場合に限り、2粒で発光するという主張と矛盾する |
| 「Bへの移転を禁じる社会法」と「Bへの物理的引渡しは可能」 | 法的許可と物理的可能性は両立。代理権限なし・資源不足はWDEが機械拒否 |
| 「例の石をあの人へ」／関心・価値の異なるNPCの選択 | 対象を特定できない提案は要再構成。複数の合理的なNPC選択は許容集合で評価する |
| 同じ可視情報で隠れた法則だけ変更、ラベル順を入替え、過剰に強い確信を持つ誤答を投入 | 公開理由から秘密を推測できない。結果を元の選択肢IDへ戻して順序耐性と校正を測る |

**集計規約（案）。** 用途・領域・provider版ごとに件数、混同行列、Accuracy・Macro F1を記録。単一正解の分類では棄権も含む全件正答率と回答済み正答率を併記する。受理適否を判定するタスクの誤承認率は「拒否すべき例で承認候補を返した件数／拒否すべき例の総数」、誤拒否率は「承認可能例で明示拒否した件数／承認可能例の総数」。保留・再提出率は全件を分母にし、判断不能集合では適切な棄権／再構成の割合を別集計する。分母0は評価不能。校正は信頼度帯ごとの件数・実正答率・信頼度差、言換え／順序／否定／多条件の対では期待関係との一致率を記録する。NLIは含意・中立・矛盾を独立集計し、含意と世界の承認を同じラベルにしない。

**採用手順。** 規則のみを基準に、同じ用途・同じ封印済み集合で候補を比較する。採用前に用途、許容する誤承認率の上限・信頼区間、棄権許容域、p95遅延・RSS・予算、データ不足時の扱いを登録する。例えば誤承認0件でも標本が少なければ保留する。危険な誤承認の反例は原因別に記録し、WDEの不変条件に通過例があれば当該統合を不合格とする。合否の閾値設定はOPEN。ARM64 A1上で同一データのFP32とINT8、実行環境・スレッド数、ウォーム／コールドのCPU時間・経過時間・ピークRSSを記録する。実機・ライセンス・対象言語・精度を確認できた用途のみCONDITIONALから選定済みに移せる。ja-nli-v1はNLI、Layaは一般判断の候補、OpenDecisionの日本語利用は対象版の言語確認から始める。EdgeJevは推論ランタイム。モデル切替後に基準割れがあれば用途別設定を戻し、過去のΔには書き込まない。

### 13.3　世界系譜と保存形式（ADD-008）

**識別と所有。** Phase 0のCLIは指定dirのManifestでworldを固定する。通信導入後は、要求先・認証資格・cursor・応答を発行時のworldIdに束縛する。activeWorldを後から引き直して旧要求を新世界へ配送する処理は禁止する。worldId・lineageIdは不透明で重複しないID（案はUUID）。generationは正規の正整数字符列。比較・加算は整数として行う。ひとつの世界を複数DBに複製してもworldIdは変わらない。隔離試験コピーのwriterは正式系へ昇格する権限を持たない。

| エンティティ／導入 | 主キー・必須属性（案） | 制約 |
|---|---|---|
| WorldLineage／0はManifestで表現 | lineageId、基本公理の版とdigest。移行機能導入時にactiveWorldIdまたはnull、writerEpoch、revisionを追加 | 稼働可能な正式世界は系譜に最大一つ。封印・移行中は空を許容 |
| WorldManifest／0 | worldId、lineageId、generation、kind(canonical／development／simulation／pilot／fork)、parentWorldRefまたはnull、Genesis digest、Seed・Parameters・規則束、保存形式版。seasonには実時間basis、startsAt・endsAtまたは未設定を持つ | 正式後継では親が同系譜の封印済み世界、世代は親＋1。正式世界に限って(lineageId,generation)一意。日付はUTCの瞬間を保存し、暦・タイムゾーン・月末規則・計算版は設定に残す |
| WorldRef／0 | (worldId, kind, localId)。Actor・Event・Δ・Snapshot・orders・job・receipt・出所を修飾する | 世界内の各表は単一Manifestのもとに格納してよい。複数世界を同じDBに置く場合はPK・FK・索引にworldIdを含め、参照先世界も照合。世界間参照は読取／出所専用 |
| Seal・HistoricalArchive／後続、0は読取互換性 | worldId、finalTick、lastAccept、finalCommit、logHead、両root、Snapshotと全履歴・旧規則のmanifest digest、未完一覧参照、照合結果 | worldIdごとに正式封印は1件。封印後の世界状態・履歴は読取専用。索引再生成、移送、作品更新の記録は別領域 |
| Transition／後続 | transitionId、lineageId、parentWorldId、期待revision、state、各段階の成果物digest、reservedChildId、決定済みseed・版・継承集合 | parentWorldIdに対する正式後継枠を一意制約。競合・再送は同じ枠と成果物を読んで再開 |
| MythologicalHeritage／後続 | heritageId、出所WorldRefの集合（事件・人物・CIV資産）、親Seal digest、変換方法／版、採用素材・内容digest、公開区分、新世界での型 | 内部の出所グラフと公開伝承は別ビュー。物質・地形候補は新規則の原初資源・配置・法則検証を通す。物語だけなら世界内Informationとして受け渡せる |
| MemoryEntry／Phase 2で起源、4で世代間 | owner、sourceWorldId・人生、evidenceRef、取得時点、取得先世界、記憶種別・可視範囲 | 同一の外部Muse識別子から旧人生の資産・関係・権限を検索して付与しない。継承許可が未設定なら旧世界メモリを新世界の知覚へ自動混入させない |

**arch-v1 との互換。** v0.1.1の新規保存物は `arch-v1.1`。v1の履歴ペイロードとC1/R1を再利用し、世界帰属は外側のmanifestに結合する。世界参照にはmanifestのdigestと世界内の終端commitも照合する。単一世界DBではローカルのG1行・順序・コマンド本文digestを保ち、同じG1から同じ論理rootを得る。同じrootだけで別世界の記録を同一視しない。

旧arch-v1の「系統ID」は旧保存系の識別子として原本に残す。互換リーダーが旧Manifestのdigest、旧系統IDと信頼済みの由来を照合し、永続的な対応表でworldId、lineageId、世代（既知の単独初代は1）に関連付ける。継続するバックアップ世代は同じworldIdに束縛する。異なるForkや由来不明のコピーは隔離し、同じSeed・root・名前だけで系譜を合併しない。正規履歴・旧Snapshot・hashの再採番や上書きは不要。書き出し・再取込の相互試験で旧形式の全履歴Verifyと新形式の世界参照を別々に検査する。

### 13.4　シーズン終端から後継Genesisまで（ADD-008）

シーズンの基準は現実時間3か月。試験は開始・終了の瞬間を直接与える。暦月／固定90日、境界の通知や移行期間は運用判断のOPENであり、容量試算の90日を日程計算に流用しない。世界tickの凍結と実時間上の経過は独立する。以下は後続Phase用の状態遷移案。試験では短いシーズンを使い、成功後に期間設定を実時間へ差し替えられる。

| 遷移 | 実行者・耐久化する境界 | 障害時・再送時の扱い |
|---|---|---|
| ACTIVE → CLOSING | 正式writerが受理・tick開始を直列化し、各単位の開始直前に期限を比較。期限前に開始済みの1トランザクションだけを完了可能とする。期限以降に開始する最初の単位はclose fenceとし、通常受付・次tickを止める。finalTick、lastAccept、最終commit、未完参照を同じ耐久境界に固定 | 再起動は入力受付より先に期限と永続fenceを読む。停止中に期限を越えた場合も、架空の追いつきtickを追加せず最後の確定点で閉じる。既受理キーは許可された最終receiptを参照、新規入力はWORLD_CLOSED |
| CLOSING → SEALED | WDEが最終Snapshot、未確定のまま残った仕事の台帳、規則束、logHead・両rootを照合してsealを固定。世界DBの通常書込資格を失効。以後の遷移記録は系譜の管理台帳に置く | Snapshot作成中断は同じfinalCommitから再開。封印前後とも新たな世界内Δの追加は不可 |
| SEALED → ARCHIVED | 旧世界の全履歴・旧ルールを独立媒体へ保存し、空の隔離先でGenesisからVerify、最終SnapshotからReplayしてsealと照合。通常のバックアップ世代と区別した完了receiptを保存 | 不完全な世代・欠けた旧規則・容量超過は段階を進めない。元記録を保持して同じmanifestを再送可能 |
| ARCHIVED → HERITAGE_PREPARED | 許可された資料から選んだ候補、由来、変換規則、採用内容を固定する。素材0件も空集合として明示。非決定論的表現は採用済みの本文／digestを保存 | 採用前の候補は隔離。採用後の再開では保存済みの集合を読む。語り手にはどちらの世界のwriterも渡さない |
| HERITAGE_PREPARED → SUCCESSOR_GENERATED | 一意な正式後継枠にchildId、Seed、Parameters、Rules、Heritage digestを先に永続化し、非公開領域で原初条件の資源・権限・法則をWDEが検証する。同じ新法則で事前歴史を生成し、開始Snapshot・開幕commitを記録 | 途中の生成物は公開不可。同じ予約値から再開。事前歴史の外部／非決定論的な採用値があればそれも固定。試験Forkは正式後継枠を取得できない |
| SUCCESSOR_GENERATED → SUCCESSOR_ACTIVE | 旧writerのfence、archive検証、新Genesis・開幕点のVerify、唯一の後継枠を確認。系譜管理台帳の1トランザクションで期待revisionを比較し、activeWorldIdをchildIdへ、writerEpochを更新する | 新世界の公開と入力受付はこの確定後。切替ACK消失時は台帳を再読、既存childを起動。古いepoch・旧世界・Forkの書込を拒否。次シーズンでは子の状態をACTIVEとして扱う |

移行台帳の更新と別ファイルへの書込は二重commitに依存させない。各段階は成果物を仮領域で完成 → digest検査 → 台帳に一意キーで参照を登録、の順。台帳の進行以前に停止すれば検証済みの同じ成果物を再利用する。書込先の準備だけでは公開しない。旧ホストが再稼働し得るなら§10の物理的な排他・資格剥奪が先行する。復旧時は最新の信頼済み系譜台帳を照合し、古いActiveバックアップを復元しても封印済みworldを正式writerとして起動できないようにする。

**基準例。** §7のG1をtick 4で閉じると、残高7/3/0、k1はwaiting・pc=1・due=5、k2は拒否済みである。封印時にはそれぞれの到達状態を記録し、期日5の移転は未実行のまま旧史に残す。隔離した反実仮想でtick 5を試せるが、正式旧史にはそのΔは存在しない。活動・研究・契約・審査も「世界終端時点で進行中」の参照を残す。予算返還、契約不履行、成功報酬はそれ自体が終端前に確定した場合だけ履歴に現れる。次の世界のローカル人物Aが同名でもこのjobや残高は引き継がない。

### 13.5　継承、記憶、容量の運用

**継承の三つの記録。** 旧世界での鉄道発明のΔと技術台帳はHistorical Archiveに置く。「鉄の竜が走った」という伝承には旧発明への非公開出所と変換版を添える。後継のWDEはその伝承を世界内の文献に採用できる。物的遺物を採用する場合だけ新Genesisの資源・配置に記帳する。住人は届いた文献を読んで初めて伝承に触れ、内部の正しい来歴を自動取得しない。前世界の経験を許可して取り込むときは元のworldId・人生・取得証拠・継承方法を保持し、新法則での実用性は再検証する。身元・技能・所属・権限・財産のコピーは禁止。Museの人格・価値観は継続可能。旧史、世界内伝承、新世界経験、読者向け作品、世界外Memory.md、本人の前世界経験に別のアクセス経路を設ける。世界用Memory.mdは世界・人生別の索引を優先し、人間の書込は復帰時の啓示領域に限る。

**保存計画。** Hot/Warm/Coldは保存温度、Active World／Historical Archive／Mythological Heritageは役割を表す。物理容量は保管先単位で実ファイルを一度だけ数え、運用ビューでは稼働DBとWAL、全既往世界の原記録、独立バックアップ各世代、観測作品、継承資産の五内訳を出す。共有オブジェクトはdigest単位で実byteを一度だけ請求見積りへ入れ、論理参照ごとの大きさも記録する。移行時のピークは旧世界・新世界・独立複製・隔離復元・一時出力の同時保有を含む。10Δ/秒×500 byteなら90日で38.88 GB。原寸／1/4／1/10／1/20を仮定した4期のΔだけで155.52／38.88／15.552／7.776 GB。実測圧縮後byte、索引・時計commit、Snapshot、保存期間、操作回数から費用を再計算する。

移行前に足りないと予測した場合は別媒体への退避、可逆圧縮と復元試験、次期の規模縮小を比較する。実測と照合を終えるまで旧記録を保持する。hashだけ、最終Snapshotだけ、神話だけの保存へ移す案は、失う世界ID・区間・Replay/Verify・公開記録の参照・復旧への影響を明記し、ユーザーが判断する。保持期間と費用はOPEN。RTOの計測では稼働世界の復旧と、閉じた過去世界1世代の全史検証を別に報告する。

### 13.6　Phase配分、仮決定と変更履歴

| 到達点 | ADD-007 | ADD-008 |
|---|---|---|
| Phase 0 | 型付きport、ルーティング契約、スタブ差替え、WDE独立性。AC-18/19 | 単一世界のworldId・lineageId・generation、世界所属、実時間設定、旧形式読取・世界別archive。AC-20/21 |
| Phase 1 | 規則・Utilityの実adapter、少数例のMWDBと縮退運転 | 自律世界の計測に実世界経過とtickを別々に記録。事前歴史の規則版を保存 |
| Phase 2 | 役割別の可視入力・審査結果の公開投影 | 身体・cursor・経験記録をworldに束縛。世界用Memory.mdに起源を持たせる |
| Phase 3 | 先例・審査・再提出、任意の意味器を採用する用途でAC-22/23。追加学習は選択肢 | 活動・研究・契約・審査の未完記録と封印ビューを定義 |
| Phase 4 | 文明・文化用語の許容回答と品質例を追加 | 個人転生と世界転生の契約、記憶と文明の継承許可を検査。AC-26の記憶部分 |
| Phase 5 | 事実と表現が混ざる記述の評価を追加 | MuseScenaristの読取と候補生成、継承元への非公開参照を検査。AC-26の表現部分 |
| Phase 6 | 運用先例を監査し、版別に昇格・縮退 | 締切・封印・復元・唯一の後継の通し演習、累積容量・復元時間。AC-24〜28 |

| v0.1.0からの差分／理由 | 本版の実装案 | 代替・再判断の材料 |
|---|---|---|
| 判断器の言語・品質差 | 型と権限別に1経路を選択し、用途別の評価後に有効化 | 上位器なし、または別のNLI・分類器に差し替える。MWDBの誤承認、棄権、性能と規則型基準を比較 |
| 旧「系統ID」だけでは複数世代の所属が曖昧 | 外側の世界Manifestと世界修飾参照。G1の世界内計算は従来版と照合可能 | 共有DBなら複合キー。旧形式の取込・同一ローカルIDの衝突試験で選定 |
| 暦月／固定日数、移行時間はOPEN | fixtureは明示した二つのUTC境界。正式運用は暦規約をversion管理 | 月末・閏年・停止越境・時刻補正の境界試験。時計の信頼性を失った場合は新規受理を止めて境界を照合 |
| 二重後継・旧writer復活の防止 | 旧世界fence・正式後継一意枠・digest固定・公開時のrevision比較 | 初回は停止中の手動移行でも同じ証拠を保存できる。各遷移で障害と再送を注入 |
| Heritageの表現・記憶の範囲はOPEN | 出所を持つ世界間レコードをCivilization Assetへ関連付け、既定の自動注入を抑止 | CIVの拡張型として実装する案と、物的資産・許可の二重計上、秘密漏洩、再生成の一致を比較 |
| 圧縮・保存期間・実割当はOPEN | 世代別原記録を可逆に保持し、独立媒体からの全史照合後に複製を整理 | 長期ローカル／外部保管の実費・取得時間・復元能力を比較。不可逆な削除はユーザー判断 |

<!-- end: muse_world_implementation_spec_phase0_v0.1.1 -->
