# Muse World Phase 0 — reference implementation (Python)

An independent implementation of `docs/design/phase0-profile-v1.md`, written from the
profile text alone. It exists so that its digests can be compared with the production
implementation: agreement means the profile is unambiguous and both sides follow it.

Requires Python 3.10 or newer, standard library only. Run everything from the repository root.

| File | Purpose |
|---|---|
| `mwref.py` | C1 canonical JSON, strict parser, `H`, R1 draws, G1 genesis, tables and hash tree, accept, tick, delta and commit records |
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

## Scenarios

`s1-genesis` … `s8-idempotency` are the eight baseline scenarios of profile §10.
The additional scenarios are `x1-admission` (`BUSY`, structural limits, check order),
`x2-intake` (raw-input cap, invalid UTF-8 via `hex` steps, ids with a trailing newline),
`x3-rules-decision` (profile §11: `adopt` and `switchRules` steps) and
`x4-decision-ascii` (profile §11.2, v1: every string and object key in a `decision-adoption-v1`
envelope, `request.input` included, must be printable ASCII 0x20–0x7E; a violation is
`INVALID_DECLARATION` at step 1, before the world check and the duplicate lookup).
Parameter variants (everything else is fixture G1):

| Scenario | Variant |
|---|---|
| `s5-budget` | `limits.tickBudget` = `"12"`, `balances.B` = `"10"` |
| `s7-move` | seed `00…02` (cell `1,1` impassable), `lifespanEnd` = `"5"`, principal `pG` → `["G"]` |
| `x1-admission` | principal `pG` → `["G"]`, `maxLiveOrdersWorld` = `"3"`, `maxLiveOrdersPerPrincipal` = `"2"`, `maxAdmissionsPerTick` = `"4"` |
| `x2-intake` | `maxCommandBytes` = `"300"` |
| `x3-rules-decision` | top-level `worldId` = `"w-x3"` (params are G1) |
| `x4-decision-ascii` | top-level `worldId` = `"w-x4"` (params are G1) |

`x4-decision-ascii` uses the step `{"op":"adoptRaw","utf8":"…"}` (or `"hex":"…"`), the raw-body
form of `adopt`, modelled on `acceptRaw` but without `as`. **Profile §10 does not define it yet.**
It is needed because a non-ASCII object key is outside the C1 domain: it cannot appear in an
`adopt` payload of a strict scenario file, and `C1(payload)` is undefined for it.

The rule-bundle registry of this implementation holds r1 version 1 and the test alias
r1 version 2 (`H("rules-v1", {"id":"r1","version":"2"})`, identical semantics).
