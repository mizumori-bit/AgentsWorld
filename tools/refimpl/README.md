# Muse World Phase 0 — reference implementation (Python)

An independent implementation of `docs/design/phase0-profile-v2.md`, written from the
profile text alone. It exists so that its digests can be compared with the production
implementation: agreement means the profile is unambiguous and both sides follow it.
There are no profile v1 code paths (profile §13.3); the v1 version of this directory and
its golden files are in git history.

Requires Python 3.10 or newer, standard library only. Run everything from the repository root.

| File | Purpose |
|---|---|
| `mwref.py` | C1 canonical JSON, strict parser, `H`, R1 draws, G1 (g1 version 2) genesis, tables and hash tree, change items, accept, tick, delta and commit records, public receipt |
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
