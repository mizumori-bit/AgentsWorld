# Muse World Phase 0 + Phase 1 (M1–M5a) + Phase 2 M1, M3b, M4 + Phase 3 M1, M1b, M2, M3 — reference implementation (Python)

An independent implementation of `docs/design/phase0-profile-v2.md` (generator g1 version 2,
rules r2), of `docs/design/phase1-rules-m1.md` to `-m5.md`, of `docs/design/phase2-rules-m1.md`,
`-m3.md`, `-m4.md` and of `docs/design/phase3-rules-m1.md`, `-m1b.md`, `-m2.md` and `-m3.md` (generator g2 version 10,
rules r14), written from the text alone. It exists so that its digests can be compared with the production implementation: agreement means
the documents are unambiguous and both sides follow them. There are no profile v1 code paths (profile §13.3)
and no code paths for g2 versions 1–9 or rules r3–r13 (Phase 3 M3 preamble); earlier versions are in git history.

Requires Python 3.10 or newer, standard library only. Run everything from the repository root.

| File | Purpose |
|---|---|
| `mwref.py` | C1 canonical JSON, strict parser, `H`, R1 draws, G1 and G2 genesis (laws and site grades included), tables and hash tree, change items, accept (commands, cancels, `config-v1`, the five contract envelopes, the six org envelopes, `invent-v1`, `forget-v1`), contract phase (escrow, pays, deliveries, grants, teaches), org phase, research phase, tick (two budget pools; daily system job with meals, head tax, background population, prices and rumour boards; mind and routine orders; routine phase; think phase), WORK/CRAFT/SELL/BUY/SAY/ASSAY/EXPERIMENT/APPLY, the NPC Controller with beliefs, `incarnate`, experience items, delta and commit records, public receipt |
| `run_scenario.py` | Runs one scenario file and prints or writes the golden document |
| `make_scenarios.py` | Writes the scenario inputs `fixtures/scenarios/*.json` |
| `make_golden.py` | Runs every scenario and writes `fixtures/golden/*.json` (`--check` only compares) |
| `selfcheck.py` | Known vector, parser and canon checks, hand-derived expectations for every scenario |
| `expect_g2.py` | Expectations of the g2 Controller / market / population / tax / rumour / budget-pool scenarios from a second whole-world model written from the documents (not from `mwref`); used by `selfcheck.py` next to its hand derivations. Also `laws_of`, the second derivation of the seeded laws (Phase 3 M3 §4.2) |

## Running

```
python tools/refimpl/selfcheck.py
python tools/refimpl/run_scenario.py fixtures/scenarios/s2-baseline.json
python tools/refimpl/run_scenario.py fixtures/scenarios/s2-baseline.json --out fixtures/golden/s2-baseline.json
```

`selfcheck.py` exits 0 and prints `selfcheck: all N checks passed` on success.
`selfcheck.py --quick` keeps every scenario's golden comparison, the replay with its replayed roots
and the per-commit invariants (on every scenario), and Verify; for g2 it skips the perception-boundary
re-think of every think on perturbed copies (M2 §9, M3 §10, M4 §11) and the second run of each g2
scenario that checks determinism.  The engine caches each table's hash until the table changes
(`Tables._hashes`), so the full run takes minutes; the selfcheck still recomputes every replayed
root from scratch.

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
  reasoning has to be re-examined. The same holds for `expect_g2.py`: it is the output of a
  second model of the documents, never of `mwref`.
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

## Phase 3 M3: generator g2 version 10, rules r14 (laws and inventions)

`docs/design/phase3-rules-m3.md` (normative) replaces g2 version 9 / r13 with g2 version 10 / r14
(`H("gen-v1", {"id":"g2","version":"10"})`, `H("rules-v1", {"id":"r14","version":"1"})`, test alias r14 version 2).
`g2-params-v10` adds `research` {lawPerMille, lawLossPerMille, maxLawQty, reviewTicks, reviewPerStep}; the research
constants of §3 (worth, methods, places, the limits) are rules constants. In `mwref.py`:

- **Generation (§4)**: `site.grade` = draw64("grade", "x,y") mod 10; the state table `law` from `g2_laws` (§4.2: the
  output, oq, loss, the inputs, the loop that lowers oq, the reaction lost above maxLawQty, minGrade); the ledger's
  `sources.transform`, `sinks.experiment`, `sinks.transform` (the invariant gains them); the ninth attention field
  `research` (default notify); control tables `def`, `finding`, `invention`, `know`.
- **Ops (§5, §6)**: ASSAY (needs `work`; a field, mine or woodlot), EXPERIMENT (needs `craft`; any place, the centre
  included; every input consumed into `sinks.experiment`; the outcome none / faint / partial / complete of §6.2 from
  the `law` row and the site's grade), APPLY (needs `craft` and a know row; the place kind of the definition;
  INSUFFICIENT before NO_REACTION; inputs taken into `sinks.transform`, then outputs given from `sources.transform`,
  gross). All three are body ops (one a stage, `readyTick = T + 1`, fatigue + 1, PACE and EXHAUSTED as WORK), not
  labour ops (a `work` grant cannot carry them). The `assayed` and `observed` items and the finding rows are written
  only when the stage succeeds in step 5 (the events of the stage, like `heard`).
- **Envelopes (§8.1, §8.4)**: `invent-v1` (structure, the common conditions, a new invention id, BUSY at
  maxOpenInventions reviewing proposals of p's living bodies; the invention row with
  `decideTick = E + reviewTicks + reviewPerStep x (method steps)`, the `submitted` item), `forget-v1` (exactly one of
  `def` / `finding`; the row must exist; it is deleted). acceptSeq and principalSeq only; receipts as `config-v1`.
- **The research phase (§8.2, §11)** after the org phase, before the routine phase: reviewing inventions with
  `decideTick <= T` in (decideTick, inventionId) order: `abandoned` when the body is gone; otherwise the decision
  table on the body's own findings, know rows and known definitions only (`World.review`): NO_EVIDENCE / UNKNOWN_DEF
  / PLACE for every step (stop), FLOW_SHORT / FLOW_END (stop), then TOO_COMPLEX, DUPLICATE, LIMIT; accepted makes the
  def row (methods, flatSteps) and the know row. Items `accepted` / `rejected` one level above `attention.research`.
- **Teach terms (§10)**: structure (from ≠ to, both parties, the optional spec), bodies only (organisations
  NOT_AVAILABLE at acceptance, failed at an org offer), the activation check after the grants (know[from, def] and
  the spec), step d handles unconditional pays and teaches in term order (void unless both alive; `taught` without a
  row when `to` knows; void at maxKnown; else know[to, def] via taught), the mutual cancel voids an open teach.
- **Items once per body (§12)**: every all-parties contract item goes to the write list (parties in order, an
  organisation as its members, a body once); `offered` to the list without the proposer, its body removed.
- Golden: `genesis.laws` ("m,k" -> law row) and `genesis.grades` ("x,y" -> grade); `final.findings`,
  `final.inventions`, `final.defs`, `final.knows` after `proposals`.

### The g2 v10 worlds

The new `genDigest` redraws every map, ore stock and trait. Each scenario world got a new seed (`make_scenarios.py`
comments): a replica search outside the repository (hashlib filters on the centres, the terrain of the cells the
scenario uses or of its rings, and the traits of the NPCs it pins; then every scenario of the world run by the old
engine with the v10 / r14 digests must reproduce the old golden's step codes and final view, three P2 scenarios with
an incidental NPC only their executed lists and the external persons' rows, `g2-price-cap` its balances, prices and
ledger). The old hand derivations therefore stand, the seeds aside; where a world keeps only the cells of the way
(`g2-mind-path`: other mines and woodlots in view) or of the used sites (the P2 world's s/1 ring), those pins were
redone. The g2-craft map is two replicas now: its used cells (`g2-craft`, `g2-ledger`, `g2-pop-basic`,
`g2-year-small`) and its fields (`g2-pop-work`, `g2-pop-goods`). The `g2-mind-tie-alias` search also asks that r14
version 1 break the T=1 tie the other way (as the alias's point). `g2-mind-fail`, `g2-rumour` and the P4 world
(`g2-craftsell`, `g2-buymat`, `g2-trade-spendable`, `g2-head-tax-zero`: s/0 (8,4), s/1 (7,1); Q now mines first
and crafts at the nearer centre, the `g2-buymat` draw buys the wood first) have new worlds with the same story,
found with the second model; their hand derivations were redone.
`g2-genesis` and the terrain scenarios keep their purpose with new pins (`g2-terrain-b`, `-c`, `-fail`, `-params`
have new seeds).

`expect_g2.py` was regenerated for g2 v10 / r14 by a second whole-world model kept outside the repository: it imports
nothing from `mwref` (the map, the Controller and the daily job are `selfcheck.py`'s independent derivations
`IndepMap`, `indep_think`, `daily_indep`; the commands, jobs, ops, pools, orders and the think phase are typed out in
it), and it reproduces every entry of the earlier model for g2 v9 / r13 exactly before being run on the new worlds.

### New scenarios (§14)

All but the law worlds use the research world `R_SEED` (10 x 10; s/0 (7,4) with fields, mines and a woodlot of
grades 0 .. 6 in its ring; lawPerMille 750: twelve laws; reviewTicks 2, reviewPerStep 1).

| Scenario | What it pins |
|---|---|
| `g2-law-genesis` (and `-a`, `-b`, `-c`) | §4.2 on G2 (seed ..3) and three 8 x 8 worlds: every pair reacting without loss; lawLossPerMille 1000 with maxLawQty 3 (oq lowered for two pairs, two reactions lost, walked through by hand); lawPerMille 0 |
| `g2-assay` | assayed field / mine / woodlot with their grades; the centre and a cell with no place NOT_AVAILABLE; PACE, EXHAUSTED (fatigueMax 3); a research attention of wake |
| `g2-experiment` | none (no law; no active input), partial (short and short empty), complete (n 2; a material that takes no part), faint (grade 2 < 3); one finding row per id; sinks.experiment; INSUFFICIENT; a stage whose later op fails leaves neither finding nor item |
| `g2-invent` | accepted (one step; use steps); NO_EVIDENCE, FLOW_SHORT, FLOW_END, DUPLICATE, UNKNOWN_DEF (another body's definition), PLACE, both step reasons together, TOO_COMPLEX (72 > 64), LIMIT (B's 65th after 64 accepted); evidence found during the review; decideTick; abandoned at body.end; BUSY; the secrecy differential of §15 |
| `g2-apply` | APPLY with a gross transform ledger (the same material in and out); NOT_AVAILABLE for an unknown id, another place kind, a body that does not know it; NO_REACTION (grade 2 < 3); INSUFFICIENT before the reaction; a `work` grantee's APPLY refused at acceptance |
| `g2-forget` | forgetting a definition (its APPLY NOT_AVAILABLE, the def row kept) and a finding; the refusals; LIMIT lifted by a forget |
| `g2-teach` | pay and teach at the activation; failed when from does not know or the spec differs; taught without a row; void by a mutual cancel; after 3 |
| `g2-contract-items-once` | an organisation's contract with a member that is also a party: every item once; `offered` by and to an organisation; a teach to an organisation NOT_AVAILABLE |

`selfcheck.py` keeps an independent research model in its per-commit hook (§6.2 outcomes from the genesis laws, the
finding rows, every invent / forget envelope, the research phase re-derived by its own decision table, teach terms
in the contract model, the §12 write lists) and checks the §15 properties after every commit (law rows and grades
unchanged, the law properties, worth kept or lost by every definition, flatSteps, a law for every method, uses of
earlier definitions only, the know and finding limits). The secrecy differential re-runs the engine's research phase
on copies whose other bodies' rows, unknown definitions, laws and grades differ. `expect_g2.laws_of` is compared with
the engine's genesis for 8 seeds x 4 research Parameters.

## Phase 3 M2: rules r13, organisations (generator g2 version 9 unchanged)

`docs/design/phase3-rules-m2.md` replaces r12 with r13 (test alias version 2). The organisation limits are rules
constants (16 members, 4 memberships per principal, 16 open or passed proposals, 16 wages, 64-byte names, 8 live
contracts). In `mwref.py`:

- **Tables and actors**: control `org` and `proposal`; an organisation's actor (`kind:"org"`, no capability, five
  balance rows) is made when it becomes active and marked `dissolved` at the end; a TRANSFER into a dissolved
  organisation is `NOT_AVAILABLE`.
- **Envelopes (§5)**: `org-found`, `org-propose`, `org-vote`, `org-join`, `org-leave`, `org-decline` (structure, the
  member and action conditions, the per-principal membership and per-org proposal limits); acceptSeq and
  principalSeq only; a proposal and a vote are judged at acceptance (`passedTick` E).
- **The org phase (§3, §6)** after the contract phase: founding organisations become active; then each active one
  drops bodies that ended, judges its open proposals (head / majority, `VOTED_DOWN`, `EXPIRED` at closeTick),
  executes its passed proposals in (passedTick, proposalId) order (pay, admit, expel, wage, stopWage, charter,
  head, dissolve with the treasury shared out and the remainders one each in members order, and the contract acts
  offer / accept / fulfil / withdraw), and pays its wages. One delta per organisation (`sys/org/` + orgId), after the
  contract deltas, in orgId order.
- **Contracts (§8)**: an active organisation may be a party; deposits and deliveries come from its treasury, pays and
  refunds go into it (also after its dissolution); its contract items go to its members; grants name bodies only.
- **Experience (§7)**: `org` items; attention has eight fields (`org`, default `notify`), `invited` and a
  vote-needing `proposed` one level up. The golden `final` gains `orgs` and `proposals`.
- **§12 rulings**: the founder must still be a member when the organisation becomes active (else dissolved, no
  actor); `wageSeq` numbers wages (never reused); a pay or wage goes to a person or an organisation only (not an
  escrow or a settlement); an org offer re-checks `T ≤ acceptBy` when executed; with no member nothing is rejected
  by votes (open proposals expire).

The r13 draws move two Controller ties again (`g2-buymat` buys the ore first; `g2-arbitrage` harvests the field the
draw picks; their checks follow the draw). New scenarios:

| Scenario | What it pins |
|---|---|
| `g2-org-found` | founding then active (the actor and its treasury), invitations, a join, a decline, the head leaving (the head passes on), a body's end (`NO_BODY`) |
| `g2-org-vote` | head charter (the head's yes passes, its no rejects with `VOTED_DOWN`); a charter change to majority that applies to an open proposal judged afterwards; majority pass, early rejection at half, `EXPIRED` at closeTick; `proposed` one level up for the members who must vote |
| `g2-org-treasury` | TRANSFERs in (members and a non-member), a pay, an `INSUFFICIENT` pay, a wage paid, unpaid and ended, a dissolution sharing coin and grain with remainders and rejecting an open proposal (`DISSOLVED`) |
| `g2-org-contract` | an organisation offering (deposit from and pay into the treasury, a delivery fulfilled from it), withdrawing an offer and accepting a body's offer; every contract item to both members |
| `g2-org-limits` | thirteen structural refusals, `orgMaxPerPrincipal` (founding and joining) and `orgMaxOpenProposals` `BUSY`, a non-member's proposal and vote, a decline without invitation, a grant to an organisation, a TRANSFER into a dissolved organisation |

`selfcheck.py` keeps an independent organisation model in its per-commit hook (every org envelope's conditions,
rows and items; every org phase re-derived, deltas included, with the contract acts applied to the contract model)
and checks the §11 properties after every commit.

## Phase 3 M1b: rules r12 (generator g2 version 9 unchanged)

`docs/design/phase3-rules-m1b.md` replaces r11 with r12 (`H("rules-v1", {"id":"r12","version":"1"})`, test alias
version 2); Parameters, maps and genesis stay g2 version 9. In `mwref.py`:

- **`work` authority (§2)**: a command (at acceptance and at every stage) needs `command`, or `work` with a plan
  whose ops are all MOVE, WORK, CRAFT or SAY (`command_ok`); grant `ops` may hold `work`.
- **Collateral (§3)**: `pay.onBreach` (required, §9) names a `deliver`; at most one of `onDelivery` / `onBreach`,
  `after 0` with either; unconditional pays (both null) are bounded by the deposits. Step c voids the delivered
  term's breach pays after its delivery pays; step e pays them (FIFO) after voiding the delivery pays; step d
  pays only unconditional pays.
- **Revocation (§4)** in the acceptance commit: the authority row goes, the term is `revoked`, every party gets
  `revoked` at the acceptance tick; the `revoke` column is gone; a contract left with no open or granted term ends
  at the next tick's phase.
- **Order items (§5)** carry `actor`; a principal's order on a body it does not own also writes an item (its key,
  `routine:false`) to each body that principal owns, in actorId order.
- **`offered` (§6)** one attention level above `attention.contract`.

The new draws (the rules digest feeds them) change some Controller ties: `g2-mind-tie` has a new seed; in
`g2-buymat` the draw now buys the wood first; `g2-year-small`'s NPCs no longer craft to sell within the year.
New and revised scenarios:

| Scenario | What it pins |
|---|---|
| `g2-contract-grant` (revised) | a `["cancel","work"]` grant: the grantee's labour plan (MOVE, WORK) runs; plans with a TRANSFER, a SELL or a BUY are `NOT_AVAILABLE` at acceptance; the revocation removes the row in its acceptance commit, so the next tick's stage fails; the grantees' own bodies get `order` items with `actor` and their key |
| `g2-contract-collateral` | the §3 example twice: repaid in time (the breach pay void, the collateral refunded) and breached (the delivery pay void, the collateral paid to the lender) |
| `g2-contract-offer-attention` | `offered` at `notify` for `low`, `wake` for `notify` and for `wake`; the other contract items at `attention.contract` |

`g2-contract-limits` gains five structural refusals (both `onDelivery` and `onBreach`, `onBreach` with `after 1`,
`onBreach` naming a deposit, unordered `ops` with `work`, a pay without `onBreach`). The selfcheck contract model
does the revocation in the accept commit and the breach pays in steps c and e; the order-item model writes the
delegate's items.

## Phase 3 M1: generator g2 version 9, rules r11 (contracts and delegation)

`docs/design/phase3-rules-m1.md` (normative) replaces g2 version 8 / r10 with g2 version 9 / r11
(`H("gen-v1", {"id":"g2","version":"9"})`, `H("rules-v1", {"id":"r11","version":"1"})`, test alias r11
version 2). `g2-params-v9` adds `contract` {maxParties, maxTerms, maxTicks, maxLivePerPrincipal}. In `mwref.py`:

- **Envelopes (§4)**: `contract-v1`, `accept-v1`, `fulfil-v1`, `revoke-v1`, `withdraw-v1` (structure, the
  conservation of every resource, the common and per-envelope authority, the v2 admission count plus the
  live contracts of p for offers and acceptances). An accepted envelope draws `acceptSeq` and
  `principalSeq`, writes the inbox row and the `contract` row in its accept commit (no order, no job, no
  `enqueueSeq`) and the `offered` / `accepted` items; its public receipt is a config's.
- **Contract id (§3.1)** `"c/" + hex24(H("contract-id", [p, key]))`; the escrow actor `"k/" + the same`
  (`kind:"escrow"`, no capability, five balance rows at 0, `closed` at the end).
- **Contract phase (§5)** after the jobs, before the routine phase, live contracts in `contractId` byte
  order on a working copy: withdrawal, expiry, activation (parties, grants, all-or-nothing deposits),
  mutual cancel, fulfil with the pays on delivery, dated pays, deadlines, grants (`authority` rows with
  `grant`), revocations, the end with FIFO lots and refunds. A contract that changed the state makes one
  delta (`class:"V"`, `cause.jobId` `"sys/contract/" + cid`, `execIndex` = the length of `executed`), not
  listed in `executed`. Experience items `contract`; attention has seven fields (`contract`, default
  `notify`). Genesis and incarnation authority rows carry `"grant": null`.
- **§12 rulings**: p's live contracts are those `offered` with one of p's bodies in `accepted` and those
  `active` with one of p's bodies a party (being named in an offer does not count); a TRANSFER whose `to` is
  an escrow actor is `NOT_AVAILABLE`; the mutual cancel also clears the pending `fulfil` and `revoke`; the
  golden `final` gains `contracts` (contractId -> contract row).

Every g2 scenario has a v9 seed: the replica search on cells, centres and traits where one exists; new worlds
with the same story, found with the second model and their hand derivations redone, for `g2-mind-fail`,
`g2-rumour`, `g2-belief` / `g2-market-learn` and the P4 world (whose v9 seed keeps the traits of n/0/1 and
n/0/2, so the utilities stay and only the coordinates moved; `g2-craftsell`'s Q now meets two centres at the
same distance and the draw sends it to s/1's). The G2 genesis and terrain pins were recomputed by hand from
the v9 draws. The six §9 scenarios (world P2_SEED, the four persons of s/0 external, owned by pA .. pD):

| Scenario | What it pins |
|---|---|
| `g2-contract-exchange` | 3 grain for 5 coin: both deposits and the two `after 0` pays at the activation tick; the escrow made and closed in one delta; the items and their order |
| `g2-contract-unfunded` | an unfunded activation (`failed` / `INSUFFICIENT`, nothing moves, no escrow); an acceptance after `acceptBy` refused and the offer `expired`; a withdrawn offer |
| `g2-contract-delivery` | two loans: one repaid by `fulfil` within the term (the pay on delivery), one whose `fulfil` fails (`fulfilFailed`) and which is `breached` at `activeTick + within` (the pay void, the rest refunded, `completed` / `BREACHED`); TRANSFERs into an active and a closed escrow fail `NOT_AVAILABLE` |
| `g2-contract-grant` | a grant from `activeTick + after` (`fromTick` T + 1): the grantee walks the grantor's body; it cannot configure it or cancel without `cancel` in `ops`; a second grant over the same row fails; the revocation removes the row after the jobs of its tick, so the next stage is `NOT_AVAILABLE`; a grant ends at `until` (a stage due at `untilTick` is refused) |
| `g2-contract-cancel` | FIFO lots over two deposits of coin; a delivery whose pay finds too little (void); one withdrawal changes nothing, both cancel: the open delivery void although a fulfil of it is pending (the fulfil list cleared), the lots refunded per party and resource |
| `g2-contract-limits` | twenty structural refusals (conservation, `after` with `onDelivery`, `ops`, sizes and ranges), an NPC party and a foreign actor (`NOT_AVAILABLE`), `maxLivePerPrincipal` under the §12 count for an offer and for two acceptances (`BUSY`), offers by principals merely named elsewhere accepted, a non-party's accept and withdraw, `DUPLICATE` / `KEY_REUSED`, fulfil and revoke outside their states |

`selfcheck.py` keeps an independent contract model in its per-commit hook: every contract envelope's
conditions and row, every contract phase re-derived from the rows before it (the deltas, the contract rows,
the grant `authority` rows, the items in order), and the §10 properties after every commit (escrow balance =
the lots, zero once ended; no contract delta makes or destroys; grant rows one-to-one with `granted` terms,
their ticks from the term; every term reaches its end state once).

## Phase 2 M4: generator g2 version 8, rules r10

`docs/design/phase2-rules-m4.md` (normative) replaces g2 version 7 / r9 with g2 version 8 / r10
(`H("gen-v1", {"id":"g2","version":"8"})`, `H("rules-v1", {"id":"r10","version":"1"})`, test alias r10
version 2). `g2-params-v8` adds `keep.coin` (≥ 0; it feeds `spendable` only, never the surplus sales); the
G2 fixture has `tax.head` 0, `market.coin` 2000, `start.coin` 100, `keep.coin` 100. In `mwref.py`:

- **Terms (§3)**, computed after the belief update and the intent's end, before the candidates
  (`calibration_terms`): `bestBid(r)` over every believed settlement with `bidDepth ≥ 1`; `mt`, the first
  such settlement by `settlementId` bytes bidding `bestBid(tools)`; K (`tools ≥ 1`, `mt`, `tools −
  keep[tools] < bidDepth(mt, tools)`, signed); `M`; `S`; `spendable = max(0, coin − keep[coin])`.
- **Candidates (§4)**: chop / mine get 400 without a tool and `S` with one while wood < 2 / ore < 1;
  `craftsell:x,y` (`M ≥ 1`, wood ≥ 2, ore ≥ 1, a centre in the window, `200 + S − stepCost × dist`, CRAFT);
  `buymat:r:s` for each r of wood, ore (K open, wood < 2 or ore < 1, a reachable believed s, `Ms ≥ 1`,
  `lack ≥ 1`, `q ≥ lack`, `200 + min(600, 20 Ms) − stepCost × travel`, BUY r q); `trade` q from
  `spendable`. The carrier's commitment (M4 §8b) and everything else are unchanged.

The small scenario worlds keep the v7 market coin (200) and `keep.coin` 0 (so `spendable = coin`) unless a
scenario sets them; every g2 scenario has a new v8 seed (the same replica search, on the traits, cells and
centres; `g2-mind-fail`, `g2-rumour`, `g2-belief` and `g2-market-learn` are new worlds with the same story,
found by the second model, their hand derivations redone). Where r10's new candidates would have replaced a
Phase 1 story, the scenario closes them off and says so: `g2-market-ceiling` and `g2-mind-trade` hold the
market's tools at or above twice the target (no `mt`, K closed); `g2-belief` and `g2-market-learn` price
wood at 20 with no woodlot (M < 1). Elsewhere r10 acts and the checks were re-derived (`g2-tax` T=8 chops
with S; `g2-year-small` makes 11 `craftsell` and 2 `buymat` choices). The four §6 scenarios, on a
world found for them (s/0 with a woodlot and a mine next to its centre, both markets in a radius-3 window):

| Scenario | What it pins |
|---|---|
| `g2-craftsell` | two markets with the same best tools bid: `mt` is s/0 by byte order, and its `bidDepth` 1 closes K for an NPC holding `keep + 1` tools (s/1's 2 would have opened it): the NPC rests; one less (s/0's room back to 2) opens K and the same NPC chops with `S`; another NPC chops and mines with `S` and crafts to sell (`craftsell`, CRAFT) |
| `g2-buymat` | `spendable` 0 at `coin = keep.coin`; wood `q = lack − 1` and ore `q = 0`: no candidate; then `q = lack` for both: `buymat:wood` and `buymat:ore` at the same U, ordered by the draw; the other material next, then `craftsell` |
| `g2-trade-spendable` | a trade whose q is `spendable div ask` = 5 where `coin div ask` would give 10; the carrier sells at the destination |
| `g2-head-tax-zero` | head tax 0: only the wealth tax moves coin; under 50 coin nobody pays; the daily items carry `taxPaid` |

`selfcheck.py` re-derives the terms and the new candidates in its independent Controller (every think of
every scenario is compared), checks after every commit that an NPC choosing `craftsell` satisfies K and
`M ≥ 1` and that a `buymat` BUY pays no more than the `spendable` of its dry run (§7), and the second model
(`expect_g2.py`) carries the new candidates too.

## Phase 2 M3b: generator g2 version 7, rules r9

`docs/design/phase2-rules-m3.md` (normative, with its §10 rulings) replaces g2 version 6 / r8 with g2
version 7 / r9 (`H("gen-v1", {"id":"g2","version":"7"})`, `H("rules-v1", {"id":"r9","version":"1"})`,
test alias r9 version 2); `g2-params-v7` adds `laws.fatigueMax` (≥ 1; G2: 12). No r8 code path is kept.
What it adds, in `mwref.py` (and nothing changes for g1: its 14 goldens are byte-identical):

- **The body's pace (§3)**: `body.readyTick` (`"0"` at genesis and incarnation). Only in step 5 of a
  stage job (never in the stage-0 dry run), right after an op's `NOT_AVAILABLE` checks, a `MOVE`,
  `WORK` or `CRAFT` at `T < readyTick` fails `PACE`; a successful one sets `readyTick` to
  `T + ticksPerStep` (MOVE) or `T + 1` (WORK, CRAFT) in the same working copy, capped at 2^63 − 1
  (§10).
- **The first job's due tick (§3.3, §10)**: every new order (command, mind, routine) has its first
  stage job due at `max(d, body.readyTick)`; later stages are not shifted. For a command, the
  reachability test of v2 §6.4 step 5 uses that tick (`due + Σafter < expiresTick`, else
  `INVALID_DECLARATION`), the inbox row keeps `eligibleTick = E` (the admission count is unchanged)
  and the public receipt shows the first job's `dueTick` as `eligibleTick`.
- **Structure (§3.4)**: in `command-v1` and routine plans at most one body op a stage, and after a
  stage holding a MOVE `after ≥ ticksPerStep` (`INVALID_DECLARATION`, the detail names the stage).
- **The fatigue limit (§4)**: after the pace check (and in the dry run, where the plan's own WORKs
  accumulate at the current tick), `WORK` / `CRAFT` with `fatigue ≥ fatigueMax` fail `EXHAUSTED`.
- **Routines (§5)**: `everyTicks` and `stopAfterFailures` (`1 … maxRuns`) in the envelope; the stored
  routine adds `failures`, `lastRunTick`, `lastOrder`. The routine phase waits while the actor has a
  live order, settles `lastOrder` (completed resets `failures`, anything else adds one), stops in the
  order `NO_BODY`, `NO_AUTHORITY`, `FAILING`, `MAX_RUNS`, `EXPIRED`, `HUNGRY`, waits for
  `lastRunTick + everyTicks`, then makes the order. The `order` item of a routine order never wakes
  (a `wake` level becomes `notify`, §6).

Every g2 scenario was rebuilt for v7 with new seeds from the same replica search as before (traits,
used cells and centres of the v6 world; the run equal to the v6 golden where the commands are
unchanged); `g2-mind-fail` and `g2-rumour` are new worlds with the same story found by the second
model, their hand derivations redone. Plans with a MOVE and a WORK (or several body ops) in one
stage became one op a stage, a tick apart (`ticksPerStep` 1 in every small world unless a scenario
sets more), and their checks were re-derived by hand (`g2-work`, `-growth`, `-craft`, `-ledger`,
`-pop-work`, `-mind-external`, `-incarnate`, `-say`). The five §8 scenarios:

| Scenario | What it pins |
|---|---|
| `g2-pace-structure` | two MOVEs, WORK + CRAFT, MOVE + CRAFT in a stage, and `after 1` behind a MOVE stage (ticksPerStep 2) refused in a command and in a routine; the five bad routine fields; one body op beside TRANSFER / SAY, `after = ticksPerStep`, a stage of SELL / BUY / TRANSFER / SAY and a good routine accepted, with their readyTicks |
| `g2-pace-parallel` | two commands walk one body in the same tick: the second fails `PACE` although its dry run passed; a later stage's MOVE is `NOT_AVAILABLE` before `PACE`, another `PACE`; commands after a walk (a SAY too) show `eligibleTick` = readyTick; a command that would expire before its first stage is refused (§10); a routine order and a command on one body in one tick (the routine first, the command `PACE`); a routine order due at readyTick |
| `g2-exhausted` | fatigueMax 2: a dry run that tires itself out (`EXHAUSTED` at its third WORK), a later stage `EXHAUSTED`, success after the daily recovery, `PACE` before `EXHAUSTED`, `EXHAUSTED` before `INSUFFICIENT` (CRAFT), `NOT_AVAILABLE` before both |
| `g2-routine-every` | everyTicks 3: runs at 1, 4, …, 16; `DEPLETED`, a success that resets `failures`, two more failures and `FAILING` (runs 6); the failed runs' items are `notify`; a two-stage routine whose order outlasts everyTicks |
| `g2-routine-maxruns` | `MAX_RUNS` after the last run's `order` item; `FAILING` before `MAX_RUNS`; `MAX_RUNS` before `EXPIRED`; `EXPIRED` before `HUNGRY` (and before the everyTicks wait); `NO_BODY` before all four, with a run cancelled by a rules switch counted as a failure; a routine that waits for its owner's order and then stops `EXPIRED` with runs 0 |

`selfcheck.py` adds, per commit of every g2 scenario: the routine phase of §5.2 typed out (waiting,
settling, the stop order, everyTicks, the new order and its first job due `max(T + 1, readyTick)`);
`failures` equal to the run of consecutive failed runs and `runs ≤ maxRuns` (§9); job by job through
each tick's deltas, at most one body op per body and tick, MOVEs `ticksPerStep` apart, readyTick set
as §3.2 says, every `PACE` and `EXHAUSTED` justified, fatigue never above `fatigueMax`; every mind
plan satisfying §3.4 and its first job due `max(T + 1, readyTick)`; every accepted command's first
due, its unchanged inbox `eligibleTick` and `expiresTick`, and its reachability from the shifted due
tick. Unit and ad hoc checks cover the new structure rules, the routine fields, the stop order on
planted rows (`NO_BODY` > `NO_AUTHORITY` > `FAILING`) and an `everyTicks` of 2^63 − 1.

The §9 measurement (one year of the plain G2 world by the second model; the engine agrees with it
day by day over the first 90 days): no NPC order fails `PACE` or `EXHAUSTED`; the largest NPC fatigue
is 4; 40 mind orders get their first job one tick late (made in the tick of their NPC's last MOVE).

## Phase 2 M1: generator g2 version 6, rules r8

`docs/design/phase2-rules-m1.md` (normative) replaces g2 version 5 / r7 with g2 version 6 / r8
(`genDigest = H("gen-v1", {"id":"g2","version":"6"})`, `rulesDigest = H("rules-v1",
{"id":"r8","version":"1"})`, test alias r8 version 2); `g2-params-v6` adds `limits.mindBudget`
(≥ 1) and `muse {lifespanTicks ≥ 1, hearRadius ≥ 0, 1 ≤ maxSpeechBytes ≤ 4096, maxRoutineRuns ≥ 1}`.
No code path of g2 version 5 or r7 is kept. What it adds, in `mwref.py`:

- **Two budget pools (P2 §3)** in `tick`: jobs with `issuer[0] == "sys/mind"` spend `mindBudget`,
  every other job (principals' stage and cancel jobs, routine jobs) `tickBudget`; each pool is cut
  off at its own head, the other goes on. A g1 world has the principal pool only (its goldens are
  unchanged byte for byte).
- **`muse` and `exp` (P2 §4)**: a muse row per external person (genesis: the first principal by key
  bytes is the owner), the default attention, `expSeq`; `_append_exp` appends
  `item + {actorId, seq, tick, attention}` with the level of the item's kind; nothing for an actor
  without a muse row. Items: `born` (incarnation), `order` (an order of a muse actor ends:
  completed, failed, expired, cancelled by a cancel job or by a rules switch; `orderKey` is
  `issuer[1]`, null for a routine order), `daily` (after the tax, before the population; `ate`,
  `hunger`, `fatigue`, `taxPaid`), `heard` (SAY), `routineStopped`.
- **`incarnate(principal, settlement)` (P2 §5)**: checks in order (`INVALID_DECLARATION`,
  `NOT_AVAILABLE`, `ALREADY_INCARNATE`, `NO_POPULATION`), then `m/<n>` at the settlement's centre
  with nothing held, `npc` traits by the M2 §3.2 draw, authority from `t + 1`, a principal row if
  missing, the muse row and its `born` item; commit kind `incarnate`, one delta of class `S`
  (`sys/incarnate/<n>`), `population.count − 1`, `incarnated + 1`, `counters.incarnations + 1`.
- **`SAY` (P2 §6)**: canonical RFC 4648 §4 Base64 (`decode_b64_canonical`: the strict form, then
  re-encoding must give the same text), 1 … `maxSpeechBytes` bytes, well-formed UTF-8
  (`is_well_formed_utf8`, the Unicode table: no overlong form, no surrogate, nothing above
  U+10FFFF); no NFC requirement. In execution the hearers are the other muse actors that are active,
  have a body and stand within Chebyshev `hearRadius` of the speaker in the working copy at that
  moment, in actorId order; the stage-0 dry run appends nothing.
- **`config-v1` (P2 §7)**: `check_structure` returns `"config"` for the r8 family (attention with
  its six fields, routine with a plan checked like a command plan, `1 ≤ maxRuns ≤ maxRoutineRuns`,
  `untilTick > E`, `stopIfHungerAtLeast ≥ 1`); `accept_raw` needs `"command"` at `E` and the muse
  row's owner, counts the config among the admissions of tick `E` only, makes the inbox row
  (kind `config`) and rewrites the muse row in the same commit; its receipt is `applied`.
- **The routine phase (P2 §8)** after the jobs and before the think phase: stop checks in order
  (`MAX_RUNS`, `EXPIRED`, `HUNGRY`, `NO_BODY`, `NO_AUTHORITY`), waiting while the actor has a live
  order of any issuer, otherwise the routine order `r/T/actor` (issuer `["sys/routine", actor]`,
  plan in the order row, first job `r/T/actor/0` due `T + 1`), `runs + 1`. A routine job is
  permitted while the muse row's owner holds `"command"` at `T`.
- Golden files add `final.muses` (actorId → muse row) and `final.exp` (actorId → items in seq
  order); scenario files may hold the step `{"op":"incarnate","principal","settlement"}`.

The rulings of P2 §12 (from the M1 cross-check) are implemented:

1. A config is an accepted input under S6.4 step 6: it draws `acceptSeq`, `enqueueSeq` and
   `principalSeq` (no job uses the enqueueSeq). `untilTick > E` is part of step 1, so a resend after
   the deadline is `INVALID_DECLARATION`, not `DUPLICATE`.
2. A SAY is heard only when its stage succeeds (the items go with the stage's delta); a stage whose
   later op fails leaves no item. A MOVE before the SAY in the same stage moves the speaker first.
3. `daily` items go to the muse persons that took part in the day's meals (`status == "active"`);
   hearers are muse actors that are active and have a body (`body.end` is not looked at).
4. The incarnation's delta has `tick = t`, `execIndex "0"` and the rules in effect; its authority
   row has the genesis form (`principalId`, `actorId`, …); `end = min(t + lifespanTicks, 2^63 − 1)`;
   a principal named in Parameters is `ALREADY_INCARNATE`; a g1 world answers `NOT_AVAILABLE`.
5. A rules switch also cancels every live routine order (`cancelled`, `RULES_SWITCHED`, its pending
   jobs cancelled, an `order` item); the routine (`muse.routine`) stays and the routine phase makes
   the next order from the next tick. Routine orders do not count for quiescence.
6. M2 §6.7 truncates a mind plan to `cost(0) ≤ min(tickBudget, mindBudget)`, so no mind job waits at
   the head of the mind pool for ever.
7. `orderKey` is `issuer[1]` only when `issuer[0]` is the body's owner, otherwise null (another
   principal's key never enters the owner's experience; routine and mind orders give null).
8. P2 §11: a routine order is made only into a body with no live order, and a body has at most one
   live routine order (a principal's command may run beside it).
9. `final.exp` lists only bodies with experience rows; an exp row is the item's fields, then
   `actorId`, `seq`, `tick`, `attention` (compare goldens as parsed JSON).

### Phase 2 scenarios

| Scenario | What it pins |
|---|---|
| `g2-incarnate` | incarnation at s/0, the second try `ALREADY_INCARNATE`, an empty settlement `NO_POPULATION`, an unknown settlement `NOT_AVAILABLE`, `sys/` and a non-Id `INVALID_DECLARATION`, a genesis owner `ALREADY_INCARNATE`; a command to the new body (born, completed, failed, daily items), another principal's command refused; the population invariant with `incarnated` |
| `g2-say` | hearRadius 1: in and out of range, several hearers in actorId order, the speaker and the NPC do not hear, a MOVE before the SAY in one stage, a two-stage order whose SAY waits for its stage, a SAY whose dry run fails reaches nobody; nine malformed texts by `accept` and the non-canonical Base64 and the three malformed UTF-8 cases (overlong, surrogate, U+110000) by `acceptRaw`; 8 bytes, a 4-byte character and a non-NFC text accepted |
| `g2-routine` | configs applied (receipt `applied`); not the owner, no authority, `maxRuns` too large, `untilTick = E`, no field, a cancel of a config refused; a routine order beside the owner's command (not counted in the live-order limit), waiting for the owner's order, `MAX_RUNS`, `EXPIRED`, `HUNGRY`; a non-owner's command in the owner's log with `orderKey` null; a rules switch that cancels a live routine order (its `order` item) and the routine's next order at the next tick |
| `g2-attention` | every item kind's level under the defaults, `hungerWake`, and after a config replaces the attention (wake at hunger 2, `daily` wake with hunger 0, `orderDone` low, `routineStopped` low) |
| `g2-budget-pools` | mindBudget 11, tickBudget 8: the mind pool's cut does not defer the principal's job (r7's single budget would have), the principal pool's cut does not stop a later mind job, each pool is cut at its own head |

`selfcheck.py` adds, after every commit of every g2 scenario (on the replayed rows): a muse row for
every external person and for nobody else, the genesis owner rule, experience rows append-only and
exactly `1 … expSeq` per muse row, none without a muse row; the items each commit must append,
typed out independently (born at an incarnation; daily from the independent daily job; heard from
the executed deltas' SAY ops, with the speaker's position through its MOVEs and the hearers'
positions delta by delta; order items from the executed jobs; routineStopped with the stop reason
recomputed), with their seqs and levels; the routine phase (an order exactly when the actor is
idle, its row and first job, `runs + 1`); the two pools recomputed from the jobs before the tick
(the executed list must be exactly what the pools admit) and the spending within each budget; the
population invariant `Σcount = Σstart + Σbirths − Σdeaths − Σincarnated`; every incarnate commit
typed out (shape, delta, rows, authority, principal and muse rows). Unit checks cover Base64
(an independent decoder over 6,561 four-character strings) and UTF-8 (the engine's table, a
decode-and-re-encode reading and Python's codec agree over about 50,000 sequences), config-v1
structure, `g2-params-v6` and the G2 v6 cells by hand; ad hoc checks cover a SAY in a stage that
fails later, an inactive hearer, `NO_BODY`, `NO_AUTHORITY` (on planted rows: M1 has no way to end
an authority), a routine job's tick-time authority, a config by an owner without `"command"`, a
switch beside a routine order, truncation by `mindBudget`, the lifespan clamp, an incarnation in a
g1 world and refused incarnations that record nothing.

The Phase 1 g2 scenarios were rebuilt for g2 version 6 with their intent (P2 §10). The new
`genDigest` redraws every map, ore stock and trait, so each scenario got a new seed from a replica
search outside the repository (independent of `mwref` for the filters): the traits of the NPCs the
Controller moves are the v5 ones, the cells the scenario uses (or its whole settlement regions)
have the v5 terrain, the centres are where they were, and the run's golden (step codes and final
view, Phase 2 fields aside) equals the v5 golden. So the coordinates, the numbers and the hand
derivations of the Phase 1 scenarios stand. `g2-mind-fail` is redesigned (its principal hogs can no
longer starve mind orders): `mindBudget` 8 and a day every tick make both mind orders expire at
their WORK, then both re-think on the woodlot and the later fails DEPLETED. `g2-year-small` (six
NPCs) keeps the g2-craft map with new traits; its kinds of thinks come from the second model.

## Phase 1: generator g2 (now version 6), rules r8 (M1 to M5a)

`params.schema` selects the generator: `g2-params-v6` is g2 version 6 (rules r8); any other
`g2-params-*` schema (`-v1` … `-v5`) is rejected with stage `params`; anything else is g1
(rules r2, profile v2). No code path of g2 versions 1–5 is kept: r3–r7 are not registered. The
registry is chosen by the generator: a g1 world registers r2 v1 and r2 v2, a g2 world r8 v1 and
the test alias r8 v2 (`H("rules-v1", {"id":"r8","version":"2"})`); `switchRules` to any other
digest is `UNSUPPORTED_VERSION`.

What Phase 1 adds, in `mwref.py`: `validate_params_g2` (M1 §2, §10; M2 §2; M3 §2 market, keep,
stepCost; M4 §2 population with `max`, rumour; M5 §2 tax `{head, wealthPerMille}` with
`wealthPerMille ≤ 1000`, `population.workPerMille` (`count × max × workPerMille` in range),
`toolWearPerMille` and `woodPerBirth`; death and migration per mille ≤ 1000,
`start ≤ max`, `count × max × max(grainPerMille, birthPerMille, 1000)` in range, `cellsPerDay`
0 switching rumours off),
`g2_terrain` / `g2_settlements` (M1 §3.1, §3.3), `World._genesis_g2` (M1 §3.2–§3.7,
M2 §3: `settlement`, `npc` with traits, `vital.fatigue`, control table `mind`; M3 §3: org
capabilities `["trade","transfer"]` and the market's stock and coin as org balances, person
capability `trade`, state table `market`, control table `belief` with the genesis depth, the
`mind` row's `intent` and `lastOrder`; M4 §3: state table `population` with `birthAcc`,
control table `board`, empty at genesis), `Calendar` (M1 §4),
`site_avail` (M1 §5), `_apply_work` / `_apply_craft` (M1 §6, fatigue M2 §4), `_apply_trade`
(M3 §5 SELL / BUY with the buy ceiling of M5 §4 after the coin check; `bid_of` and `depth_of`,
M3 §4 with `bidDepth = min(coin div bid, max(0, 2 × target − stock))`), `_run_daily` (M4 §4 order:
meals M1 §7, fatigue recovery M2 §4, the tax of M5 §3 `pay = min(c, head + c × wealthPerMille div
1000)`, `_run_production` M5 §4a/§4b (the population takes `want` grain from its settlement's
fields in key byte order before its meals: `w0 = (count × workPerMille + 999) div 1000`, halved
(rounded up) without tools, `want = min(w0, max(0, 2 × target[grain] − grain + need))`; with tools
`toolAcc += count × toolWearPerMille` wears out `min(toolAcc div 1000, tools)` tools into
`tools.sinks.wear`, `toolAcc ≤ 999`), `_run_population` M4 §6 (need rounded up, a birth needs
`woodPerBirth` wood from the settlement into `wood.sinks.build`, births
accumulated in `birthAcc` and capped at `max − count`, migration capped at `max − u.count`), price
adjustment M3 §6 held at the affordable price of M4 §8a, `_run_rumours` M4 §7 with
`centre_distance`), mind orders in `tick` / `_run_stage` (M2 §5) and the Controller `perceive` /
`bfs` / `map_bfs` / `desires` / `candidates` / `mind_draw` / `think` / `_think_phase` (M2 §6, M3
§7, `learn_from_failure` §7.2 with `seenAt = T` of M4 §8c, board learning M4 §8, the carrier
commitment of M4 §8b).
`World.think(state, actor, T, rules, beliefs, intent, last_order, boards)` reads `state` only
through `perceive` and receives the actor's own memory (its belief rows `own_beliefs(control,
actor)`, its `mind` row's intent, the row of the mind order named by `mind.lastOrder`) and the
board rows (`boards(control)`), of which `perceive` reads only those whose host's centre is in
the window, so the selfcheck can call it on perturbed copies.

Golden files of g2 scenarios add `genesis.cells` (one string of terrain letters
`w`/`p`/`f`/`h`/`m` per row `y`) and `genesis.settlements`, and `final.ledger`,
`final.sites`, `final.vital` (with `fatigue`), `final.npc`, `final.mind`,
`final.settlements`, `final.markets` (settlementId → `{prices}`), `final.beliefs`
(actorId → settlementId → `{prices, seenAt, x, y}`; M3 §8: depth, intent and `lastOrder` are
not in `final`, only in the control root), `final.population` (settlementId → the whole
`population` row) and `final.boards` (host → about → `{prices, seenAt}`; M4 §9: a board's
`x`, `y` and depth are only in the control root); `final.balances` is actor → resource →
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
  `cost(0) > min(tickBudget, mindBudget)` (P2 §12), `rootCost > rootBudget` or `Σafter > maxSpanTicks`; an empty plan is a
  rest (`thinkAt = T + restTicks`).
- **Reserved `sys/` principals (profile §6).** A `principals` key starting with `sys/` is
  rejected; an input from such a principal is `NOT_AVAILABLE`, after the structure check.
- **switchRules (M2 §11).** Quiescence counts only orders whose `issuer[0]` does not start with
  `sys/`; a successful switch cancels every live mind order (`RULES_SWITCHED`) and its pending
  stage jobs and sets that NPC's `mind.thinkAt = tick + 1`.

M5a (`phase1-rules-m5.md`) is implemented as written. Readings where it is silent:

- **The genesis belief's depth** uses the new formula (with the ceiling), like every other
  belief (M5 §4: "知覚・信念・掲示板の深さはこの式による"; M3 §7.2: the genesis depth).
- **The ceiling and the overflow rule.** A SELL into a market already above twice its target
  fails `MARKET_EMPTY` at the ceiling, so the overflow check (`NOT_AVAILABLE`, last) is never
  reached for the market's stock of that resource.
- **Tax with `head` 0 and `wealthPerMille` 0** moves nothing (no change items).
- **Wear while nothing is produced.** §4b's wear needs only `tools ≥ 1` at the production step: it
  accrues even when the granary cap makes `want` 0 (and adds 0 for an empty settlement).
- **Wood for births** is checked after `birthAcc` and the `max` cap: whole births without wood are
  dropped and `birthAcc` keeps only its fraction.
- **The population's fields** are the `site` rows of kind `field` whose `settlement` is the
  settlement, ordered by the C1 bytes of their key (so `"10,7"` comes before `"4,6"`); a field the
  population takes from is rewritten with `asOfDay` of the day, like a WORK; the daily delta then
  holds `site` items.

M4 (`phase1-rules-m4.md`, with its §12 rulings) is implemented as written. Readings where
the text is still silent:

- **Whole births beyond `max`.** §6.3 sets `birthAcc = birthAcc mod 1000` after
  `b = min(birthAcc div 1000, max − count)`: whole births that do not fit are discarded, not
  kept for later.
- **A full destination.** §6.4 picks the destination by grain, then caps `m` at `max − u.count`;
  if that is 0, nobody moves (the next destination is not tried) and the row is rewritten with
  `+0`.
- **The affordable price per resource.** §8a uses the market's whole coin for each resource's
  cap separately (the caps of several short resources together can exceed the coin).
- **A committed sale that truncates to nothing** is a rest that keeps the intent (no order).
- **A learned zero with `seenAt = T`** keeps the prices observed earlier (§8c): `seenAt` no
  longer says when the prices were seen.
- **An empty settlement.** `need = 0` gives `eat = need`, so `hungerDays` becomes 0; no birth
  (count 0). With `grainPerMille` 0 a population of any size needs nothing.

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
| `g2-genesis` | G2 (`fixtures/g2`) | M1 §3, M2 §3, M3 §3, M4 §3, P2 §4.1 at full size: centres (9,15) (22,25) (31,9), 353 sites, settlement / npc / mind / market / belief / population / muse rows, no board, no experience |
| `g2-terrain-a`…`d` | 8×8 L2, 12×9 L4, 9×12 L3, 11×10 L3 | lattice that does / does not divide the size, width ≠ height, centre at `x == radius`, picks at exactly `minSpacing` and skips below it |
| `g2-terrain-fail` | 12×9 L4, 2 settlements, spacing 5 | 26 candidates, none 5 apart: stage `settlements` |
| `g2-terrain-params` | as `-b` with `minSpacing = 2·radius` | stage `params` |
| `g2-work` | 10×10, `ticksPerDay` 4, toolLife 3, inert market | field / woodlot / mine, with and without a tool, tool worn out, DEPLETED (dry run, stage 1, same day, mine), malformed sites, fatigue and recovery |
| `g2-growth` | `ticksPerDay` 2, 6-day year, seasons 0 and 2 grow | growth across a non-growing season and a year boundary, caps, unacted sites never rewritten, dry run at the current tick |
| `g2-daily` | `ticksPerDay` 3, `hungerMax` 2, `tickBudget` 4 | meals, hunger to the cap and back, the daily job first and outside the budget, an empty daily delta |
| `g2-craft` | two settlements 3 apart | CRAFT at the own and the other centre (settlement table), not at a centre, wood < 2, ore < 1, all-or-nothing `[CRAFT, CRAFT]`, cross-settlement WORK |
| `g2-ledger` | two settlements, 42 ticks, all persons external | harvest, craft, transfer, meals, wear, a cancel, `switchRules` to r2 refused, to the r8 alias and back, a `gold` transfer; boards every day (centres 3 apart) |
| `g2-mind-basic` | one internal NPC, sight 2 | harvest, chop, mine, craft and rest each chosen; the first `sell` candidate |
| `g2-mind-path` | sight 2, `maxStages` 3 | detour around water, a move-only order and re-thinking, an out-of-window mine not a candidate |
| `g2-mind-tie` | sight 1 | an exact tie (702) decided by the draw against byte order |
| `g2-mind-tie-alias` | switch to the r8 alias at tick 0 | an exact tie (592) decided by the alias's draw (r8 v1 would choose the other) |
| `g2-mind-fail` | two internal NPCs, `mindBudget` 8, a day every tick | the mind pool (one stage-0 job of cost 7 per tick) defers the WORKs until both orders expire; both re-think on the woodlot, the later fails DEPLETED and re-thinks |
| `g2-mind-external` | the `-basic` world | an external body moved by its principal only; no authority over the internal NPC; two `switchRules` cancel the live mind orders |
| `g2-mind-limits` / `-span` / `-rest` | `tickBudget` 6 / `ticksPerStep` 5 and `maxSpanTicks` 5 / `tickBudget` 3 | plans cut to one stage / three-stage plans lose their last stage / every plan cut to a rest |
| `g2-market-basic` | external persons at the centre, market coin 20 | SELL at the bid and BUY at the ask, `INSUFFICIENT` before `MARKET_EMPTY`, `MARKET_EMPTY` for stock and for coin, `NOT_AVAILABLE` away from a centre, `coin` / `gold` / qty 0 / qty > `maxTradeQty` refused at acceptance |
| `g2-market-price` | `ticksPerDay` 2, priceMin 1, priceMax 50 | prices rise under the target, fall over it, stop at `priceMin` / `priceMax`, stay at the target; two BUYs of one tick at the same price |
| `g2-belief` | sight 1, ore 8 under its target 10, market coin 40 | the belief (prices and depth) changes only at thinks with the centre in the window; the NPC decides at T=18 to sell 3 ore on a belief eight ticks old (bid 9, bidDepth 4); on arrival the price is 17 (bid 15) and 3 × 15 = 45 > 40: `MARKET_EMPTY` (the affordable price covers the shortfall of 2, not 3); its think there learns bidDepth 2 and it sells 2 |
| `g2-market-learn` | the `g2-belief` world; n/0/0 sells its tool at T=15 (bid 19; market coin 40 → 21; ore price held at the affordable 11 from T=16) | at T=18 n/0/1 decides to sell 3 ore on its stale belief; the stage-0 dry run at T=19 fails `MARKET_EMPTY` (3 × 9 > 21) before any MOVE; the think at T=19 learns bidDepth ore 0 for s/0 with seenAt 19 (M4 §8c) and rests at T=19 and T=25 instead of rebuilding the plan. The selfcheck shows that without the learning the T=19 think rebuilds the same plan, which would fail at every tick |
| `g2-market-depth` | market coin 4, grain surplus 10 | the NPC sells 4 (bidDepth 4), not 10; with bidDepth 0 it has no sell candidate and rests; after another person's purchase brings 4 coin it sells 4 more. The selfcheck shows that the Controller before §11 builds SELL grain 10 (10 > 4: `MARKET_EMPTY`) from the same view twice: it would retry every tick |
| `g2-mind-trade` | one internal NPC with coin, no tool | `buytools`, `buygrain`, then chopping and `sell` of the surplus |
| `g2-arbitrage` | two settlements 4 apart, sight 3, stepCost 25, market coin 300, a tired NPC (fatigueRecovery 0, restTicks 10) | at T=13 n/0/1 buys 10 wood at s/0 for 400 (U 455 > rest 450; intent: wood to s/1, untilTick 13 + 2 + 2 × 5 = 25); at T=15 rest (450) would beat the sale at s/1 (380), but committed (M4 §8b) the sale is its only candidate: it sells all 10 at s/1 at T=20 (bid 54). The selfcheck shows that under M3 §7.5 it rests at T=15, thinks next at T=25 after the old untilTick 20, and never delivers |
| `g2-market-ceiling` | one settlement, grain stock 78 (target 40, ceiling 80), coin 200, grain bid 18 | pA's sale of 3 passes the holding and coin checks and fails `MARKET_EMPTY` at the ceiling (room 2; under M4 it was accepted and the stock would be 81); n/0/1 sees bidDepth 2 (the room, not 200 div 18 = 11) and sells 2, then has no sell candidate at room 0; pA's sale of 1 at room 0 fails |
| `g2-pop-work` | the fields of the g2-craft map (seed `FIELDS_SEED`), population 6 each, want 3 (2.4 rounded up), need 6, migration of everyone on the first hungry day | s/0 takes 2 + 1 from two fields after n/0/0 emptied the first; s/1 (its market grain bought away) eats 3 of 6 and moves to s/0; empty s/1 works nothing; s/0 (12, want 5) spends its last field and, once its grain is gone and s/1 holds 10 given grain, resettles s/1, which takes 1 + 2 + 2 from three fields and then the last 2 |
| `g2-pop-goods` | the fields of the g2-craft map (seed `FIELDS_SEED`), population 10 each, toolWearPerMille 250, woodPerBirth 5, markets with 78 grain, 4 tools, 7 wood | s/0 (its tools bought away) works half (3 of 5); s/1's granary cap holds it to 3, 1, 2, 2; s/1's tools wear 2, then 2 with 1000 capped to 999 carried on, then the given tool; 2 births need 10 wood, 7 allow 1 (5 into `wood.sinks.build`), then 2 wood allow none |
| `g2-tax-wealth` | three external persons, tax head 2, wealthPerMille 100 | coin 0 pays nothing, coin 1 owes 2 and pays 1, coin 299 pays 2 + 29; then 2 + 10% of the rest each day |
| `g2-price-cap` | one settlement, no wood (target 4) priced 100, market coin 80 | the affordable price 80 div 4 = 20 → 22 replaces the M3 rise to 110 (lowered at T=4, held at 22 after); an internal NPC sells 4 wood into it at T=14 (bidDepth 80 div 19 = 4). Under M3 §6 alone the bid (99, 108, …) exceeds the coin: bidDepth 0, no sale |
| `g2-pop-basic` | two settlements, population 5 each (max 10), grainPerMille 100, births 150 per mille every 2nd day, deaths from the 2nd hungry day | 5 people need 1 grain a day (rounded up); s/0's grain is bought away: deaths of the minimum 1 a day down to the last 1 of 1 (T=12), then an empty settlement (hungerDays 0, no birth); s/1's births accumulate in `birthAcc` (750 → 0 born, then 1500 → 1, …) up to `max` 10, where a whole birth is lost. The selfcheck shows that the earlier floors (need 0, births 0) froze both at 5 |
| `g2-pop-migrate` | three settlements, population 10 each, migration 200 per mille from the 2nd hungry day | s/0's grain is bought away: 2 migrate to s/1 on a tie at 80 grain (settlementId order) and do not eat there that day; then 1 a day to s/2 (more grain); from day 10 hungry s/1 and s/2 have no destination |
| `g2-tax` | tax 1, three persons with 2 coin | a person with no coin pays nothing (no debt), the internal and the external person pay until their coin is gone; coin moves to the home org without a ledger change |
| `g2-rumour` | three settlements, s/2 unreachable, cellsPerDay 3 (boards every 2nd day) | no board of a pair with s/2; s/0's coin is gone, so n/0/1 learns s/1 from s/0's board at T=8 (its window never held s/1), sets out at T=13 and sells 6 wood at s/1 at T=21, where s/1's board teaches it s/0 (g2 v10: a new world with the same story, 7 steps between s/0 and s/1) |
| `g2-year-small` | 6 internal NPCs, no principal, 96 ticks, population 75 each, tax head 1 + 20 per mille, boards every day | an autonomous year with markets, population (working its fields with the markets' tools, born with their wood), tax and rumours: 174 thinks (21 sales, 9 trade choices, 17 grain and 2 tool purchases) under g2 v10 traits and r14 draws (the second model's) |

The M1 ports (`g2-work` … `g2-ledger`) use an inert market (no coin, no stock, every price
1 = `priceMin` = `priceMax`), so their histories are those of M2. `g2-market-basic`,
`g2-belief` and `g2-mind-trade` keep the earlier stock (half the targets) on purpose. Every
scenario except the M4/M5 ones and `g2-year-small` has `population.start` 0 and no tax (M4 §10,
M5 §5; `g2-pop-basic` and `g2-pop-migrate` also have `workPerMille` 0), so its histories are those of M3 plus the rumour boards. The maps of g2 v6 differ from v5
(new `genDigest`); the seeds are replicas of the v5 worlds (see "Phase 2 M1" above), so the
coordinates and histories are those of g2 v5 (the M4 scenarios that used one map keep sharing a
map with the same fields and used cells).

`selfcheck.py` derives the terrain a second time without `mwref` (`IndepMap`), every think
a second time without `mwref` (`indep_think`: view, beliefs with failure and board learning,
window and whole-map BFS, desires, utilities with `stepCost`, the M3 candidates, draw, order,
truncation) and every daily job a second time (`daily_indep`: meals, head tax, population
meals / deaths / births / migration, prices from the stock after them, boards with
whole-map distances and the depth after tax and population; itself pinned to a hand-computed
toy day). After every commit of
every g2 scenario (on the replayed rows) it checks the ledger invariant of M1 §3.6 for all five
resources (coin included, population meals in `grain.sinks.eat`); the population invariant
of M4 §3 (`Σcount = Σstart + Σbirths − Σdeaths`, `ΣmigratedIn = ΣmigratedOut`, no field below
0, `birthAcc < 1000`, `count ≤ max`, no population of 1 or more with need 0); at a day start the
fields after the population's work and `grain.sources.harvest` equal the independent M5 §4a; on every delta
with a SELL, no market stock raised above twice its target (M5 §6); at a day start
the affordability of M4 §8a (below the target, `bid × (G − I) ≤ coin` unless the price is at
`priceMin`) and that the daily delta's balances, the `eat` increment, the population rows, the
prices and the boards equal `daily_indep` of the previous commit's rows, and at any other
commit no price, population or board row changes; no negative balance (markets included); stock caps,
`toolWear < toolLife`, `hunger ≤ hungerMax`, `fatigue ≥ 0`; every price within
`[priceMin, priceMax]`, equal to an independent M3 §6 adjustment of the previous prices and
stock at a day start and unchanged otherwise; every belief `seenAt ≤ T`, held by an internal
NPC, rewritten only by its own think and exactly for the markets in its window, the market of
a failure and the markets learned from boards (each such row equal to a board of a host whose
centre is in the window, and newer than the belief it replaced), the others untouched; one mind
row per internal NPC, at most one live mind order per NPC and none for an
external NPC, none beyond `maxStages`, `tickBudget`, `rootBudget` or `maxSpanTicks`; that
exactly the NPCs allowed by M2 §6.1 think, that each think (order and belief update) equals
`indep_think`, and that the engine's `think` on copies in which everything outside the NPC's
view differs (other actors' balances, including the stock and coin of markets outside the
window, whose depth is not perceived; vitals, bodies, npc and actor rows; other NPCs' beliefs
and intents plus a belief of a non-existent NPC; sites, market rows and settlement rows outside
the window; settlement radii; the ledger; every population row; the boards of hosts whose
centre is outside the window; unperceived own body fields) gives the same order,
the same beliefs (depth included) and the same intent (M2 §9, M3 §10, M4 §11). Each think's
intent is the M3 §7.5 / M4 §8b rule typed out (set by a trade choice with `untilTick = T +
ticksPerDay + (ticksPerStep + 1) × (travel(s) + D(s,u))`, ended when the resource is gone or `T >
untilTick`, dropped when `sell:r:to` cannot be formed, otherwise kept, and then the committed
sale is the only candidate); every intent in a `mind` row
comes from a recorded trade choice that made an order; with an intent in force no candidate
sells that resource anywhere but at `to` and there is no trade candidate at all, and an order
selling it ends at `to`'s centre. `lastOrder` names the order just made (or is null) and has
ended when its NPC thinks; a belief rewritten outside the window only learns a depth of 0 from a
`MARKET_EMPTY` order (with `seenAt = T`, M4 §8c), exactly as typed out; only a think changes `intent` or
`lastOrder`. After the replay, no NPC builds the same failing market order in two consecutive
thinks from an unchanged view (M3 §11, §11.1). On the records: market and population rows
change only in the daily delta (which moves only grain and coin, and of the ledger only
grain's `eat`), board, belief and mind rows only in tick commits, and a delta of MOVE /
TRANSFER / SELL / BUY changes balances and bodies only (no ledger, no fatigue). Every g2
history is replayed from its before-rows and re-executed from its records. Planted boards
check that a board of a host outside the window is never read, a board of the market in the
window teaches its whole row, and only when newer.

The Controller, market and M4 scenarios are also compared, think by think (all candidates),
order by order, tick by tick (executed lists) and in their final rows (depth, intent and
population included), with a separate whole-world model written from the documents
(`expect_g2.py`); the scenario functions add the hand derivations of what each scenario is
about (the utilities of the deciding thinks, the population day by day, the head tax day by
day) and the counterfactuals: without depth, without learning from failure, without the
commitment (the carrier rests), without the affordable price (bidDepth 0), with the earlier
floors (a frozen population), without boards.

The M4 §11 / M5 §6 determinism test over a full G2 year (51,840 ticks) is not part of the selfcheck:
this implementation recomputes both roots from scratch at every commit. One G2 world day
(144 ticks) run twice gives identical roots at every tick.
