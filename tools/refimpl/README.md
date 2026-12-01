# Muse World Phase 0 + Phase 1 (M1, M2) — reference implementation (Python)

An independent implementation of `docs/design/phase0-profile-v2.md` (generator g1 version 2,
rules r2) and of `docs/design/phase1-rules-m1.md` with `docs/design/phase1-rules-m2.md`
(generator g2 version 2, rules r4), written from the text alone. It exists so that its digests
can be compared with the production implementation: agreement means the documents are
unambiguous and both sides follow them. There are no profile v1 code paths (profile §13.3) and
no M1 (g2 version 1 / r3) code paths (M2 preamble); earlier versions are in git history.

Requires Python 3.10 or newer, standard library only. Run everything from the repository root.

| File | Purpose |
|---|---|
| `mwref.py` | C1 canonical JSON, strict parser, `H`, R1 draws, G1 and G2 genesis, tables and hash tree, change items, accept, tick (daily system job, mind orders, think phase), WORK/CRAFT, the NPC Controller, delta and commit records, public receipt |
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

## Phase 1: generator g2 version 2, rules r4 (M1 + M2)

`params.schema` selects the generator: `g2-params-v2` is g2 version 2 (rules r4); any other
`g2-params-*` schema (for example the M1 `g2-params-v1`) is rejected with stage `params`;
anything else is g1 (rules r2, profile v2). No M1 code path is kept (M2 preamble): g2
version 1 and r3 are not registered. The registry is chosen by the generator: a g1 world
registers r2 v1 and r2 v2, a g2 world r4 v1 and the M2 test alias r4 v2
(`H("rules-v1", {"id":"r4","version":"2"})`); `switchRules` to any other digest is
`UNSUPPORTED_VERSION`.

What Phase 1 adds, in `mwref.py`: `validate_params_g2` (M1 §2, §10; M2 §2), `g2_terrain` /
`g2_settlements` (M1 §3.1, §3.3), `World._genesis_g2` (M1 §3.2–§3.7, M2 §3: `settlement`,
`npc` with traits, `vital.fatigue`, control table `mind`), `Calendar` (M1 §4), `site_avail`
(M1 §5), `_apply_work` / `_apply_craft` (M1 §6, fatigue M2 §4), `_run_daily` (M1 §7, fatigue
recovery M2 §4), mind orders in `tick` / `_run_stage` (M2 §5) and the Controller
`perceive` / `bfs` / `desires` / `candidates` / `mind_draw` / `think` / `_think_phase`
(M2 §6). `World.think(state, actor, T, rules)` reads its `state` argument only through
`perceive`, so the selfcheck can call it on a perturbed copy.

Golden files of g2 scenarios add `genesis.cells` (one string of terrain letters
`w`/`p`/`f`/`h`/`m` per row `y`) and `genesis.settlements`, and `final.ledger`,
`final.sites`, `final.vital` (with `fatigue`), `final.npc`, `final.mind`,
`final.settlements`; `final.balances` is actor → resource → qty and `final.orders` includes
the mind orders. A scenario whose Parameters are rejected has the golden
`{"name", "genesisError": "INVALID_PARAMS", "stage"}` only; its scenario file has `"steps": []`.

The M1 rulings (`phase1-rules-m1.md` §10) and the M2 rulings (`phase1-rules-m2.md` §11) are
implemented as written there. In particular:

- **Plan truncation (M2 §6.7).** After a mind plan is built, its last stage is removed while
  `cost(0) > tickBudget`, `rootCost > rootBudget` or `Σafter > maxSpanTicks`; an empty plan is a
  rest (`thinkAt = T + restTicks`). So a mind order's stage 0 always fits the tick budget; tick
  semantics are the profile's (only a job that gets budget is checked for expiry).
- **Reserved `sys/` principals (profile §6).** A `principals` key starting with `sys/` is
  rejected (g2: `INVALID_PARAMS` stage `params`; g1: the Parameters are rejected); an input from
  such a principal is `NOT_AVAILABLE`, after the structure check, like any principal without
  authority.
- **switchRules (M2 §11).** Quiescence counts only orders whose `issuer[0]` does not start with
  `sys/`. On success the same `rules` commit cancels every live mind order (`status:
  "cancelled"`, `reason: "RULES_SWITCHED"`, `resultTick = tick`), cancels its pending stage
  jobs, and sets that NPC's `mind.thinkAt = tick + 1`.
- Mind orders are identified by `issuer[0] == "sys/mind"`; draws use the rules digest in effect;
  traits use the generation draw; the think phase runs after every job (budget cut-off and
  daily job included) and an NPC whose order ended thinks again in that tick.

### Readings where the text is still silent

1. Where the reserved-principal check sits in the acceptance order (profile §6.4): after the
   structure check (a malformed body is still `INVALID_DECLARATION`). With Parameters unable to
   name a `sys/` principal it has neither inbox nor authority rows, so the literal steps give the
   same answers.
2. A truncated plan keeps the key and utility of the chosen candidate; when everything is cut it
   is a rest for every purpose (`thinkAt = T + restTicks`), not the next-best candidate.
3. The switch's cancellation leaves the cancelled jobs' `outcome` null and the order's `pc` and
   `budgetUsed` as they were, like a profile §7 cancel job; it does not touch NPCs without a live
   mind order (their `thinkAt` is kept).
4. One world cannot exercise the three truncation causes: the limits are world-wide, and a
   truncation to rest needs `tickBudget` or `rootBudget` below 4, which cuts every plan. Hence
   three scenarios.

### g2 scenarios

| Scenario | Parameters | What it pins |
|---|---|---|
| `g2-genesis` | G2 (`fixtures/g2`) | M1 §3, M2 §3 at full size: centres (41,6) (6,20) (25,14), 317 sites, settlement / npc / mind rows, traits |
| `g2-terrain-a`…`d` | 8×8 L2, 12×9 L4, 9×12 L3, 11×10 L3 | lattice that does / does not divide the size, width ≠ height, centre at `x == radius`, a pick at exactly `minSpacing` and skips below it |
| `g2-terrain-fail` | 12×9 L4, 2 settlements, spacing 5 | 11 candidates, none 5 apart: stage `settlements` |
| `g2-terrain-params` | as `-b` with `minSpacing = 2·radius` | stage `params` |
| `g2-work` | 10×10, `ticksPerDay` 4, toolLife 3 | field / woodlot / mine, with and without a tool, tool worn out, DEPLETED (dry run, stage 1, same day, mine), malformed sites, fatigue and recovery |
| `g2-growth` | `ticksPerDay` 2, 6-day year, seasons 0 and 2 grow | growth across a non-growing season and a year boundary, caps, unacted sites never rewritten, dry run at the current tick |
| `g2-daily` | `ticksPerDay` 3, `hungerMax` 2, `tickBudget` 4 | meals, hunger to the cap and back, the daily job first and outside the budget, an empty daily delta |
| `g2-craft` | two settlements 3 apart | CRAFT at the own and the other centre (settlement table), not at a centre, wood < 2, ore < 1, all-or-nothing `[CRAFT, CRAFT]`, cross-settlement WORK |
| `g2-ledger` | two settlements, 42 ticks, all persons external | harvest, craft, transfer, meals, wear, a cancel, `switchRules` to r2 refused, to the r4 alias and back, a `gold` transfer |
| `g2-mind-basic` | one internal NPC, sight 2 | harvest, mine, chop, craft and rest each chosen (seven thinks derived by hand) |
| `g2-mind-path` | sight 2, `maxStages` 3 | detour around mountains, move-only orders and re-thinking, an out-of-window mine not a candidate |
| `g2-mind-tie` | sight 1 | an exact tie (682) decided by the draw against byte order |
| `g2-mind-tie-alias` | switch to the r4 alias at tick 0 | an exact tie (542) decided by the alias's draw (r4 v1 would choose the other) |
| `g2-mind-fail` | two internal NPCs, `tickBudget` 14 | congestion makes both mind orders expire; both re-think, choose the same woodlot, the later fails DEPLETED and re-thinks |
| `g2-mind-external` | the `-basic` world | an external body moved by its principal only; no authority over the internal NPC; a cancel cannot name a mind order; two `switchRules` while NPCs are busy cancel their mind orders (`RULES_SWITCHED`) and the NPC thinks again at tick + 1 |
| `g2-mind-limits` | the `-basic` world, `tickBudget` 6 | every plan cut to one stage (a move and its WORK become two orders) |
| `g2-mind-limits-span` | `ticksPerStep` 5, `maxSpanTicks` 5 | two-stage plans fit; the three-stage plan loses its WORK |
| `g2-mind-limits-rest` | `tickBudget` 3 | every plan cut to nothing: a rest |
| `g2-year-small` | 6 internal NPCs, no principal, 96 ticks | an autonomous year: all candidate kinds, ties, crafts at the other centre |

`selfcheck.py` derives the terrain a second time without `mwref` (`IndepMap`) and every think
a second time without `mwref` (`indep_think`: view, BFS, desires, utilities, draw, order).
After every commit of every g2 scenario (on the replayed rows) it checks the ledger invariant
of M1 §3.6, no negative balance, stock caps, `toolWear < toolLife`, `hunger ≤ hungerMax`,
`fatigue ≥ 0`, one mind row per internal NPC, at most one live mind order per NPC and none
for an external NPC; and that exactly the NPCs allowed by M2 §6.1 think, that each think
equals `indep_think`, and that the engine's `think` on a copy of the state in which
everything outside the NPC's view differs (other actors' balances, vitals, bodies and npc
rows, cells and sites outside the window, settlement radii, the ledger, unperceived own body
fields) builds the same order (M2 §9); and that no mind order exceeds `maxStages`, `tickBudget`,
`rootBudget` or `maxSpanTicks`, and that a rules commit cancels exactly the live mind orders. Every g2 history is replayed from its before-rows and
re-executed from its records.

The M2 §9 determinism test over a full G2 year (51,840 ticks) is not part of the selfcheck:
this implementation recomputes both roots from scratch at every commit (about 0.3 s per G2
tick). One G2 world day (144 ticks) run twice gives identical roots at every tick.
