# Muse World Phase 0 + Phase 1 (M1, M2, M3) — reference implementation (Python)

An independent implementation of `docs/design/phase0-profile-v2.md` (generator g1 version 2,
rules r2) and of `docs/design/phase1-rules-m1.md`, `docs/design/phase1-rules-m2.md` and
`docs/design/phase1-rules-m3.md` (generator g2 version 3, rules r5), written from the text alone. It exists so that its digests
can be compared with the production implementation: agreement means the documents are
unambiguous and both sides follow them. There are no profile v1 code paths (profile §13.3) and
no M1 or M2 (g2 versions 1 and 2, r3 and r4) code paths (M3 preamble); earlier versions are in
git history.

Requires Python 3.10 or newer, standard library only. Run everything from the repository root.

| File | Purpose |
|---|---|
| `mwref.py` | C1 canonical JSON, strict parser, `H`, R1 draws, G1 and G2 genesis, tables and hash tree, change items, accept, tick (daily system job with prices, mind orders, think phase), WORK/CRAFT/SELL/BUY, the NPC Controller with beliefs, delta and commit records, public receipt |
| `run_scenario.py` | Runs one scenario file and prints or writes the golden document |
| `make_scenarios.py` | Writes the scenario inputs `fixtures/scenarios/*.json` |
| `make_golden.py` | Runs every scenario and writes `fixtures/golden/*.json` (`--check` only compares) |
| `selfcheck.py` | Known vector, parser and canon checks, hand-derived expectations for every scenario |

## Running

```
python tools/refimpl/selfcheck.py
python tools/refimpl/run_scenario.py fixtures/scenarios/s2-baseline.json
python tools/refimpl/run_scenario.py fixtures/scenarios/s2-baseline.json --out fixtures/golden/s2-baseline.json
```

`selfcheck.py` exits 0 and prints `selfcheck: all N checks passed` on success.

## Regenerating golden files

```
python tools/refimpl/make_scenarios.py     # only if a scenario input changed
python tools/refimpl/make_golden.py
python tools/refimpl/selfcheck.py
python tools/refimpl/make_golden.py --check
```

Golden files are 2-space-indented JSON with LF line endings and a final newline.
Compare them with another implementation's output as parsed JSON, not byte for byte.
Each golden carries `final.receipts` (profile §10): the §8.3 public receipt of every inbox
row, as principal → key.

## Rules

- Files under `fixtures/golden/` are produced **only** by this reference implementation.
  Never edit them by hand and never overwrite them with another implementation's output.
  If the two implementations disagree, settle the question in the profile first, then
  change the code that is wrong.
- The expectations in `selfcheck.py` are reasoned from the profile. Do not update them by
  pasting this implementation's output; a failing expectation means the code or the
  reasoning has to be re-examined.
- This code must stay independent: it does not import, read or copy anything from
  `packages/`, `apps/` or `tests/`.
- `fixtures/g1/params.json` is maintained outside this directory. The scenarios embed the
  profile's G1 Parameters (`g1-params-v2`) themselves; `selfcheck.py` compares the embedded
  copy with hand-typed canonical bytes and with the fixture file.

## What `selfcheck.py` checks besides the scenario expectations

- Digests from hand-typed bytes: `genDigest` (g1 v2), `rulesDigest` (r2 v1), the §11.1 alias
  (r2 v2), `paramsDigest` of G1, the genesis commit, the first accept commit and the first
  delta of `s2-baseline` (domains `commit-v2` and `delta-v2`).
- Replay (§8.0): from the genesis rows, every delta's `changes` and every commit's `control`
  items `{table, key, before, after}` are applied in order; each `before` must be null for a
  new row and otherwise equal the current replayed row by C1 bytes (for a delta: the state
  just before that delta; for `control`: the state at the start of the commit), and both
  roots must match after every commit.
- Verify (§8.2): every commit is re-executed from its record alone; an accept is re-run from
  the body in its new inbox row's after-image, whose `H("request-v1", body)` must equal
  `input.payloadDigest` (the accept `input` is exactly `{principalId, payloadDigest}`).
- Public receipts (§8.3): exact field set, never `acceptSeq`/`orderId`/`jobId`/`enqueueSeq`/
  `deltaSeq(s)`, always the requester's own; responses (§9) name no other principal and no
  internal identifier; `NOT_AVAILABLE`/`KEY_REUSED` carry nothing but the code, `BUSY` only
  `retryAfterTick = E`.
- Cancel invariants after every commit of every scenario (on the replayed rows, §6.4
  step 4 "未処理の cancel job の上界"): per principal, pending cancel jobs ≤
  `maxAdmissionsPerPrincipalPerTick`, all from one admission window (one `dueTick`); per
  order, at most one pending cancel job, and only its owner's.

## Scenarios

`s1-genesis` … `s8-idempotency` are the eight baseline scenarios of profile §10; the others
are `x1-admission` (per-principal live-order limit for commands and per-tick admission limit
for commands and cancels, and the check order structure < idempotency < authority/target <
`BUSY` (live orders, then admissions) < reachability), `x2-intake`
(raw-input cap, invalid UTF-8 via `hex` steps, ids with a trailing newline),
`x3-rules-decision` (§11: `adopt` and `switchRules` steps), `x4-decision-ascii` (§11.2: every
string and object key of a `decision-adoption-v1` envelope must be printable ASCII; uses
`adoptRaw`) and `x5-fairness` (§6.4, §8.3, AC-14: pA sends four inputs per tick — two
commands and their cancels — plus a fifth that is `BUSY`, while pB is admitted every tick;
`selfcheck.py` re-runs it without pA's steps and requires pB's responses and receipts,
`principalSeq` included, to be identical) and `x6-cancel-at-limit` (§6.4 steps 3–4: at the
live-order limit a further command is `BUSY` but a cancel is still admitted, and once it has
run a new command is admitted; cancels of a cancelled or completed order and a second cancel
while one is pending are `NOT_AVAILABLE`; a cancel over the admission limit is `BUSY`; a
same-tick cancel of a single-stage order ends `already_terminal`).

`s5-budget` phase 4 is the deferral case of §6.4 step 4(b): pB's `b5` takes the whole tick
budget and completes, its cancel is deferred, pB's next cancel is `BUSY` until the deferred
one has run (`already_terminal`), and is then accepted unchanged.

`s6-cancel` uses `cancel-v2 {key, targetKey}`. A cancel is accepted only for an own
`pending`/`waiting` order with no pending cancel; another principal's key, a key nobody has,
an own missing key, a cancel's key, an order whose cancel is pending, a completed order and a
cancelled order all give exactly `NOT_AVAILABLE`. A `cancel-v1` envelope is
`INVALID_DECLARATION`; at the end pB's own `k1` is cancelled by the very `x1` input that was
rejected earlier.

Parameter variants (everything else is fixture G1):

| Scenario | Variant |
|---|---|
| `s5-budget` | `limits.tickBudget` = `"12"`, `balances.B` = `"10"` |
| `s7-move` | seed `00…06` (cell `1,1` impassable, `0,1` and `2,1` passable under g1 v2), `lifespanEnd` = `"5"`, principal `pG` → `["G"]` |
| `x1-admission` | principal `pG` → `["G"]`, `balances.B` = `"10"`, `maxLiveOrdersPerPrincipal` = `"3"`, `maxAdmissionsPerPrincipalPerTick` = `"2"` |
| `x6-cancel-at-limit` | `maxLiveOrdersPerPrincipal` = `"2"`, `maxAdmissionsPerPrincipalPerTick` = `"3"` |
| `x2-intake` | `maxCommandBytes` = `"300"` |
| `x3-rules-decision` | top-level `worldId` = `"w-x3"` (params are G1) |
| `x4-decision-ascii` | top-level `worldId` = `"w-x4"` (params are G1) |

In G1 itself (seed `00…00`, g1 v2) the lower row is `0,1` impassable, `1,1` and `2,1` passable.

The rule-bundle registry of this implementation holds r2 version 1 and the §11.1 test alias
r2 version 2 (`H("rules-v1", {"id":"r2","version":"2"})`, identical semantics); `x3-rules-decision`
switches to the alias and back, so any implementation running the scenarios must register it.

## Phase 1: generator g2 version 3, rules r5 (M1 + M2 + M3)

`params.schema` selects the generator: `g2-params-v3` is g2 version 3 (rules r5); any other
`g2-params-*` schema (the M1 `g2-params-v1`, the M2 `g2-params-v2`) is rejected with stage
`params`; anything else is g1 (rules r2, profile v2). No M1 or M2 code path is kept (M3
preamble): g2 versions 1 and 2, r3 and r4 are not registered. The registry is chosen by the
generator: a g1 world registers r2 v1 and r2 v2, a g2 world r5 v1 and the M3 test alias r5 v2
(`H("rules-v1", {"id":"r5","version":"2"})`); `switchRules` to any other digest is
`UNSUPPORTED_VERSION`.

What Phase 1 adds, in `mwref.py`: `validate_params_g2` (M1 §2, §10; M2 §2; M3 §2 market, keep,
stepCost), `g2_terrain` / `g2_settlements` (M1 §3.1, §3.3), `World._genesis_g2` (M1 §3.2–§3.7,
M2 §3: `settlement`, `npc` with traits, `vital.fatigue`, control table `mind`; M3 §3: org
capabilities `["trade","transfer"]` and the market's stock and coin as org balances, person
capability `trade`, state table `market`, control table `belief` with the genesis depth, the
`mind` row's `intent` and `lastOrder`), `Calendar` (M1 §4),
`site_avail` (M1 §5), `_apply_work` / `_apply_craft` (M1 §6, fatigue M2 §4), `_apply_trade`
(M3 §5 SELL / BUY; `bid_of` and `depth_of`, M3 §4), `_run_daily` (M1 §7, fatigue recovery M2 §4, price
adjustment M3 §6), mind orders in `tick` / `_run_stage` (M2 §5) and the Controller `perceive`
/ `bfs` / `map_bfs` / `desires` / `candidates` / `mind_draw` / `think` / `_think_phase` (M2 §6,
M3 §7, `learn_from_failure` §7.2). `World.think(state, actor, T, rules, beliefs, intent,
last_order)` reads `state` only through `perceive` and receives the actor's own memory: its
belief rows (`own_beliefs(control, actor)`), its `mind` row's intent and the row of the mind
order named by `mind.lastOrder`, so the selfcheck can call it on perturbed copies.

Golden files of g2 scenarios add `genesis.cells` (one string of terrain letters
`w`/`p`/`f`/`h`/`m` per row `y`) and `genesis.settlements`, and `final.ledger`,
`final.sites`, `final.vital` (with `fatigue`), `final.npc`, `final.mind`,
`final.settlements`, `final.markets` (settlementId → `{prices}`) and `final.beliefs`
(actorId → settlementId → `{prices, seenAt, x, y}`; M3 §8: depth, intent and `lastOrder` are
not in `final`, only in the control root); `final.balances` is actor → resource →
qty (a market's stock and coin are its org's rows) and `final.orders` includes the mind
orders. A scenario whose Parameters are rejected has the golden
`{"name", "genesisError": "INVALID_PARAMS", "stage"}` only; its scenario file has `"steps": []`.

The M1 rulings (`phase1-rules-m1.md` §10), the M2 rulings (`phase1-rules-m2.md` §11) and the M3
rulings (`phase1-rules-m3.md` §11 and §11.1: depth, quantities capped by believed depth and, for
`buygrain`, by `coin div ask`; learning from a `MARKET_EMPTY` order; the trade intent, set only
when an order is made, one at a time, no trade candidate while it holds, `untilTick = T +
ticksPerDay + ticksPerStep × (travel(s) + D(s,u))`, kept by a rules switch; paths over the whole
map, unreachable `D(s,u)`, beliefs written at every think, exact integer arithmetic, the
fixture's stock = target) are implemented as written there:

- **Plan truncation (M2 §6.7).** After a mind plan is built, its last stage is removed while
  `cost(0) > tickBudget`, `rootCost > rootBudget` or `Σafter > maxSpanTicks`; an empty plan is a
  rest (`thinkAt = T + restTicks`).
- **Reserved `sys/` principals (profile §6).** A `principals` key starting with `sys/` is
  rejected; an input from such a principal is `NOT_AVAILABLE`, after the structure check.
- **switchRules (M2 §11).** Quiescence counts only orders whose `issuer[0]` does not start with
  `sys/`; a successful switch cancels every live mind order (`RULES_SWITCHED`) and its pending
  stage jobs and sets that NPC's `mind.thinkAt = tick + 1`.

### M3 readings where the text is still silent

1. **Which market a failure teaches.** M3 §7.2 names "the centre at the plan's final position".
   The NPC finds it among its own beliefs (the belief whose `x`, `y` equal the last MOVE's target,
   or its own position for a plan without a MOVE), not in the `settlement` table: centres outside
   the window are known only through beliefs (§11). The two agree in every reachable state.
2. **Where the depth comes from.** The belief of a market in the window records the depth of
   that moment (after the tick's jobs, before the think); a missing org balance row counts 0.
3. **Check order of SELL / BUY** is as tabulated in M3 §5, then the overflow of any of the four
   additions is `NOT_AVAILABLE` last. Both use the `market` row at the moment the op runs.
4. **Daily adjustment.** All settlements and resources are adjusted in the one daily delta (one
   `market` change item per settlement whose prices changed).

### g2 scenarios

| Scenario | Parameters | What it pins |
|---|---|---|
| `g2-genesis` | G2 (`fixtures/g2`) | M1 §3, M2 §3, M3 §3 at full size: centres (36,7) (12,21) (5,6), 293 sites, settlement / npc / mind / market / belief rows |
| `g2-terrain-a`…`d` | 8×8 L2, 12×9 L4, 9×12 L3, 11×10 L3 | lattice that does / does not divide the size, width ≠ height, centre at `x == radius`, picks at exactly `minSpacing` and skips below it |
| `g2-terrain-fail` | 12×9 L4, 2 settlements, spacing 5 | 6 candidates, none 5 apart: stage `settlements` |
| `g2-terrain-params` | as `-b` with `minSpacing = 2·radius` | stage `params` |
| `g2-work` | 10×10, `ticksPerDay` 4, toolLife 3, inert market | field / woodlot / mine, with and without a tool, tool worn out, DEPLETED (dry run, stage 1, same day, mine), malformed sites, fatigue and recovery |
| `g2-growth` | `ticksPerDay` 2, 6-day year, seasons 0 and 2 grow | growth across a non-growing season and a year boundary, caps, unacted sites never rewritten, dry run at the current tick |
| `g2-daily` | `ticksPerDay` 3, `hungerMax` 2, `tickBudget` 4 | meals, hunger to the cap and back, the daily job first and outside the budget, an empty daily delta |
| `g2-craft` | two settlements 3 apart | CRAFT at the own and the other centre (settlement table), not at a centre, wood < 2, ore < 1, all-or-nothing `[CRAFT, CRAFT]`, cross-settlement WORK |
| `g2-ledger` | two settlements, 42 ticks, all persons external | harvest, craft, transfer, meals, wear, a cancel, `switchRules` to r2 refused, to the r5 alias and back, a `gold` transfer |
| `g2-mind-basic` | one internal NPC, sight 2 | harvest, chop, mine, craft and rest each chosen; the first `sell` candidate |
| `g2-mind-path` | sight 2, `maxStages` 3 | detour around water, a move-only order and re-thinking, out-of-window mines not candidates |
| `g2-mind-tie` | sight 1 | an exact tie (602) decided by the draw against byte order |
| `g2-mind-tie-alias` | switch to the r5 alias at tick 0 | an exact tie (637) decided by the alias's draw (r5 v1 would choose the other) |
| `g2-mind-fail` | two internal NPCs, `tickBudget` 14 | congestion makes both mind orders expire; both re-think, choose the same woodlot, the later fails DEPLETED and re-thinks |
| `g2-mind-external` | the `-basic` world | an external body moved by its principal only; no authority over the internal NPC; two `switchRules` cancel the live mind orders |
| `g2-mind-limits` / `-span` / `-rest` | `tickBudget` 6 / `ticksPerStep` 5 and `maxSpanTicks` 5 / `tickBudget` 3 | plans cut to one stage / three-stage plans lose their last stage / every plan cut to a rest |
| `g2-market-basic` | external persons at the centre, market coin 20 | SELL at the bid and BUY at the ask, `INSUFFICIENT` before `MARKET_EMPTY`, `MARKET_EMPTY` for stock and for coin, `NOT_AVAILABLE` away from a centre, `coin` / `gold` / qty 0 / qty > `maxTradeQty` refused at acceptance |
| `g2-market-price` | `ticksPerDay` 2, priceMin 1, priceMax 50 | prices rise under the target, fall over it, stop at `priceMin` / `priceMax`, stay at the target; two BUYs of one tick at the same price |
| `g2-belief` | sight 1, ore under its target, market coin 56 | the belief (prices and depth) changes only at thinks with the centre in the window; the NPC decides to sell 5 ore on a belief ten ticks old (bid 7, bidDepth 8); on arrival the price is 14 (bid 12) and 5 × 12 = 60 > 56: `MARKET_EMPTY`; its think there learns bidDepth 4 and it sells 4 |
| `g2-market-learn` | the `g2-belief` world; n/0/0 sells its last 2 grain at T=12 (market coin 56 → 42) | at T=14 n/0/1 decides to sell 5 ore on its stale belief; the stage-0 dry run at T=15 fails `MARKET_EMPTY` (5 × 11 > 42) before any MOVE; the think at T=15 learns bidDepth ore 0 for s/0 (seenAt kept) and rests at T=15 and T=21 instead of rebuilding the plan. The selfcheck shows that without the learning the T=15 think rebuilds the T=14 plan from the same view, and every rebuilt plan would fail |
| `g2-market-depth` | market coin 4, grain surplus 10 | the NPC sells 4 (bidDepth 4), not 10; with bidDepth 0 it has no sell candidate and rests; after another person's purchase brings 4 coin it sells 4 more. The selfcheck shows that the Controller before §11 builds SELL grain 10 (10 > 4: `MARKET_EMPTY`) from the same view twice: it would retry every tick |
| `g2-mind-trade` | one internal NPC with coin, no tool | `buytools`, `buygrain`, then chopping and `sell` of the surplus |
| `g2-arbitrage` | two settlements 4 apart, sight 3, stepCost 25, market coin 300 | n/0/1 learns s/1's higher wood price on the way, buys 10 wood at s/0 for 400 (intent: wood to s/1, untilTick 22 + 2 + 1 × 6 = 30), carries all 10 four steps and sells them at s/1 for 670. Without the intent, selling 8 back at s/0 (304) would beat carrying them (284) |
| `g2-year-small` | 6 internal NPCs, no principal, 96 ticks, markets with stock = target | an autonomous year: 8 sales, 3 tool and 2 grain purchases, 3 trade choices (12 trades executed), one `MARKET_EMPTY` that is learned from and not rebuilt, one intent open at the end |

The M1 ports (`g2-work` … `g2-ledger`) use an inert market (no coin, no stock, every price
1 = `priceMin` = `priceMax`), so their histories are those of M2. `g2-market-basic`,
`g2-belief` and `g2-mind-trade` keep the earlier stock (half the targets) on purpose.

`selfcheck.py` derives the terrain a second time without `mwref` (`IndepMap`) and every think
a second time without `mwref` (`indep_think`: view, beliefs, window and whole-map BFS, desires,
utilities with `stepCost`, the M3 candidates, draw, order, truncation). After every commit of
every g2 scenario (on the replayed rows) it checks the ledger invariant of M1 §3.6 for all five
resources (coin included); no negative balance (markets included); stock caps,
`toolWear < toolLife`, `hunger ≤ hungerMax`, `fatigue ≥ 0`; every price within
`[priceMin, priceMax]`, equal to an independent M3 §6 adjustment of the previous prices and
stock at a day start and unchanged otherwise; every belief `seenAt ≤ T`, held by an internal
NPC, rewritten only by its own think and exactly for the markets in its window, the others
untouched; one mind row per internal NPC, at most one live mind order per NPC and none for an
external NPC, none beyond `maxStages`, `tickBudget`, `rootBudget` or `maxSpanTicks`; that
exactly the NPCs allowed by M2 §6.1 think, that each think (order and belief update) equals
`indep_think`, and that the engine's `think` on copies in which everything outside the NPC's
view differs (other actors' balances, including the stock and coin of markets outside the
window, whose depth is not perceived; vitals, bodies, npc and actor rows; other NPCs' beliefs
and intents plus a belief of a non-existent NPC; sites, market rows and settlement rows outside
the window; settlement radii; the ledger; unperceived own body fields) gives the same order,
the same beliefs (depth included) and the same intent (M2 §9, M3 §10). Each think's intent is
the M3 §7.5 rule typed out (set by a trade choice with `untilTick = T + 2 × ticksPerDay`, ended
when the resource is gone or `T > untilTick`, otherwise kept); every intent in a `mind` row
comes from a recorded trade choice that made an order; with an intent in force no candidate
sells that resource anywhere but at `to` and there is no trade candidate at all, and an order
selling it ends at `to`'s centre. `lastOrder` names the order just made (or is null) and has
ended when its NPC thinks; a belief rewritten outside the window only learns a depth of 0 from a
`MARKET_EMPTY` order (seenAt kept), exactly as typed out; only a think changes `intent` or
`lastOrder`. After the replay, no NPC builds the same failing market order in two consecutive
thinks from an unchanged view (M3 §11, §11.1). On the records: market rows change
only in the daily delta, and a delta of MOVE / TRANSFER / SELL / BUY changes balances and
bodies only (no ledger, no fatigue). Every g2 history is replayed from its before-rows and
re-executed from its records.

`g2-year-small` was also predicted by a separate whole-world model written from the documents
(156 thinks, 8 sales, 3 tool and 2 grain purchases, 3 trade choices, 12 trades, one
`MARKET_EMPTY`, the final prices and intent); the selfcheck pins those numbers.

The M3 §10 determinism test over a full G2 year (51,840 ticks) is not part of the selfcheck:
this implementation recomputes both roots from scratch at every commit. One G2 world day
(144 ticks) run twice gives identical roots at every tick.
