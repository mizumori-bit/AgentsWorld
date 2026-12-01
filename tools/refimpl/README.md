# Muse World Phase 0 + Phase 1 M1 — reference implementation (Python)

An independent implementation of `docs/design/phase0-profile-v2.md` (generator g1 version 2,
rules r2) and of `docs/design/phase1-rules-m1.md` (generator g2 version 1, rules r3), written
from the text alone. It exists so that its digests can be compared with the production
implementation: agreement means the documents are unambiguous and both sides follow them.
There are no profile v1 code paths (profile §13.3); the v1 version of this directory and
its golden files are in git history.

Requires Python 3.10 or newer, standard library only. Run everything from the repository root.

| File | Purpose |
|---|---|
| `mwref.py` | C1 canonical JSON, strict parser, `H`, R1 draws, G1 (g1 version 2) and G2 (g2 version 1) genesis, tables and hash tree, change items, accept, tick (with the M1 daily system job), WORK/CRAFT, delta and commit records, public receipt |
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

## Phase 1 M1: generator g2, rules r3

`params.schema` selects the generator: `g2-params-v1` is g2 (rules r3, M1), anything else g1
(rules r2, profile v2). The registry is chosen by the generator (M1 §1): a g1 world registers
r2 v1 and r2 v2, a g2 world r3 v1 and the M1 test alias r3 v2
(`H("rules-v1", {"id":"r3","version":"2"})`) — so in a g2 world `switchRules` to an r2 digest is
`UNSUPPORTED_VERSION` (used in `g2-ledger`).

Everything M1 does not mention is profile v2. What M1 adds, in `mwref.py`:
`validate_params_g2` (§2), `g2_terrain` / `g2_settlements` (§3.1, §3.3), `World._genesis_g2`
(§3.2–§3.7: cells with `terrain`, sites, orgs `s/k`, persons `n/k/i`, five balances each, `vital`,
`ledger`), `Calendar` (§4, `G(a, b)` by the year cycle), `World.site_avail` (§5),
`_apply_work` / `_apply_craft` (§6) and `_run_daily` (§7).

Golden files of g2 scenarios (M1 §8) add `genesis.cells` (one string of terrain letters
`w`/`p`/`f`/`h`/`m` per row `y`) and `genesis.settlements`, and `final.ledger`, `final.sites`,
`final.vital`; `final.balances` is actor → resource → qty. A scenario whose Parameters are
rejected has the golden `{"name", "genesisError": "INVALID_PARAMS", "stage"}` only, with
`stage` `"params"` (an M1 §2 constraint) or `"settlements"` (§3.3 placement); its scenario file
has `"steps": []`.

### Readings where M1 is silent or self-contradictory

These are implemented as stated; the goldens depend on the starred ones.

1. \* `WORK.site` is "x,y" with two decimal `IntString`s (`(0|[1-9][0-9]*),(0|[1-9][0-9]*)`);
   anything else is `INVALID_DECLARATION`. M1 §6 calls it "the Id grammar", but `Id` has no
   comma. `CRAFT.recipe` other than `"tools"` and unknown op fields are `INVALID_DECLARATION`.
   WORK and CRAFT are unknown ops (`INVALID_DECLARATION`) in a g1/r2 world.
2. \* The daily system job creates no `job` row; it appears only as `executed[0]` and its delta,
   and consumes a `deltaSeq` (so `counters` changes). Its delta has `class: "V"` (profile §8.1
   names no other class for Phase 1).
3. \* `final.sites` lists the sites whose row differs from their genesis row.
4. \* `final.balances` covers every balance row, orgs included; `final.vital` every person.
5. \* A stage-0 dry run evaluates every later stage at the current tick `T` (profile §12), so a
   later-stage WORK settles natural stock as of `day(T)` (`g2-growth` order `g3`).
6. \* WORK has no settlement check: a person may work any site it stands on (`g2-craft` `b3`).
   CRAFT may be done at any settlement's centre. Settlement centres are not in any state row;
   they are recomputed from seed and Parameters.
7. \* `asOfDay` is rewritten to `day(T)` by every successful WORK, mines included.
8. A failed op (DEPLETED included) leaves every row untouched, so a DEPLETED site keeps its
   old `asOfDay` (profile §7: no state change unless `ok`).
9. Parameters: `daysPerYear ≥ 1` (0 is a multiple of `daysPerSeason` but makes `season()`
   undefined); `oreSpan ≥ 1` (`mod 0` is undefined); `growingSeasons` strictly ascending by
   integer value; `principals` may be empty and may name persons only (`s/k` is rejected);
   genesis totals `N × start.grain`, `N × start.coin` and the largest ore stock
   `oreMin + oreSpan − 1` must be `IntString`s (N = count × npcsPerSettlement); a malformed
   seed is stage `params`.
10. Ledger counters that would leave the `IntString` range make WORK / CRAFT
    `NOT_AVAILABLE`, like the receiver addition (unreachable in practice).
11. \* "TRANSFER's resource may be any of the five" does not add an acceptance check: the
    resource stays an `Id` (profile §6.1) and an unknown one ends `INSUFFICIENT` because no
    sender row exists, so no row outside the five can ever appear (`g2-ledger` `a7`).

### g2 scenarios

| Scenario | Parameters | What it pins |
|---|---|---|
| `g2-genesis` | G2 (`fixtures/g2`) | §3 at full size: 1536 cells, centres (26,19) (27,5) (12,15), 290 sites, ledger genesis |
| `g2-terrain-a`…`d` | 8×8 L2, 12×9 L4, 9×12 L3, 11×10 L3 | lattice that does / does not divide the size, width ≠ height, centre at `x == radius`, a pick at exactly `minSpacing` and a skip at `minSpacing − 1` |
| `g2-terrain-fail` | 12×9 L4, 2 settlements, spacing 5 | 7 candidates, none 5 apart: stage `settlements` |
| `g2-terrain-params` | as `-b` with `minSpacing = 2·radius` | stage `params` |
| `g2-work` | 10×10, `ticksPerDay` 4, toolLife 3 | field / woodlot / mine, with and without a tool, tool worn out (also on the 2nd WORK of one stage), DEPLETED (dry run, stage 1, same day, mine), no site at the centre, body elsewhere, malformed sites |
| `g2-growth` | `ticksPerDay` 2, 6-day year, seasons 0 and 2 grow | growth across a non-growing season and a year boundary, field and woodlot caps, unacted sites never rewritten |
| `g2-daily` | `ticksPerDay` 3, `hungerMax` 2, `tickBudget` 4 | meals, hunger up to the cap and back to 0, the daily job runs before order jobs and outside the budget, an empty daily delta |
| `g2-craft` | two settlements 3 apart | CRAFT at the own and the other centre, not at a centre (NA before INSUFFICIENT), wood < 2, ore < 1, an all-or-nothing `[CRAFT, CRAFT]` |
| `g2-ledger` | two settlements, 42 ticks | harvest, craft, transfer (to an org too), meals and wear mixed; a cancel; `switchRules` to r2 refused, to the r3 alias and back; a TRANSFER of `gold` (a well-formed Id outside the five) is accepted and ends `INSUFFICIENT` |

`selfcheck.py` derives the g2 terrain a second time without `mwref` (`IndepMap`: draws from
hand-typed bytes, bilinear interpolation, letters, settlement order, sites), checks a few G2
cells by hand-written arithmetic, and after every commit of every g2 scenario (on the
replayed rows) the ledger invariant of M1 §3.6, no negative balance, every site stock within
its cap, `toolWear < toolLife` and `hunger ≤ hungerMax`. Every g2 history is replayed from its
before-rows and re-executed from its records like the g1 ones.
