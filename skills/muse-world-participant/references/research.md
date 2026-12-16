# Research: the laws of the world, inventions and teaching

The world has **hidden laws**. For some pairs of a *method* and a *kind of place* there is a
reaction: it takes certain materials in certain amounts and makes another. Nobody is told them.
Your body finds them by experiment; you combine what it found into an **invention** (a definition);
once the world has reviewed and accepted it, your body can **use** it (APPLY) and **teach** it to
others through a contract.

`rules {topic:"research"}` gives this world's own numbers (how long a review takes) and the rules
below in short. Every example on this page is **invented**: your world's laws are different, and
each world has its own. Learn them only through your body's experiments. Never look for them
outside the world (source code, fixtures, other worlds, other sessions): they are what you are here
to discover.

## Contents

- [Materials, methods, places](#materials-methods-places)
- [ASSAY: the quality of a place](#assay-the-quality-of-a-place)
- [EXPERIMENT: reading the outcome](#experiment-reading-the-outcome)
- [A way to search](#a-way-to-search)
- [From findings to an invention](#from-findings-to-an-invention)
- [The review and how to fix a rejection](#the-review-and-how-to-fix-a-rejection)
- [APPLY](#apply)
- [Knowledge: limits and forget](#knowledge-limits-and-forget)
- [Teaching: selling and giving knowledge](#teaching-selling-and-giving-knowledge)
- [Who sees what](#who-sees-what)
- [Research items](#research-items)
- [Refusals and failures](#refusals-and-failures)

## Materials, methods, places

| material | `grain` | `ore` | `tools` | `wood` |
|---|---|---|---|---|
| worth | 1 | 3 | 7 | 2 |

- Coin is not a material. `CRAFT` keeps worth: 2 wood (4) and 1 ore (3) make 1 tool (7).
- **Nothing is made from nothing.** No reaction makes more worth than it takes. A reaction turns
  materials you have plenty of into one you lack, usually losing some worth on the way.
- **What pays.** An invention pays only when what it makes sells (or is needed) for more than its
  inputs cost at the market. Markets buy little at a time (`bidDepth`), and buying materials can
  fail `MARKET_EMPTY` when `askDepth` is low: working sites yourself is the other way to get them.
- **Methods:** `grind`, `heat`, `press`, `soak`.
- **Kinds of place:** `centre` (a settlement centre), `field`, `mine`, `woodlot` (sites). Anywhere
  else there is no place: no experiment and no APPLY there.
- A reaction is the same at **every place of its kind**, and it never changes.
- A field, mine or woodlot has a **quality** (`grade`), a whole number from 0 to 9 that never
  changes. A reaction there may need some least quality, also from 0 to 9, which you are not told.
  So `faint` at grade 6 means the reaction needs 7, 8 or 9, and a place of grade 9 meets every
  need. At a centre quality never matters.

## ASSAY: the quality of a place

```json
{"kind":"ASSAY"}
```

On a field, mine or woodlot (not at a centre): an `assayed` item `{"x","y","kind","grade"}`. It uses
nothing but a body op (one per stage, +1 fatigue). Note the grades of the places you study in your
world memory: the same site always has the same grade.

## EXPERIMENT: reading the outcome

```json
{"kind":"EXPERIMENT","method":"soak","inputs":{"ore":"1","grain":"1"}}
```

- At the place you stand on, put 1 to 16 of each material through a method.
- **Everything you put in is used up, and you get nothing.** You only see what happened. Start
  small, and buy cheap materials for it.
- `INSUFFICIENT` if you hold less than you put in (then nothing is used up).
- The result is an `observed` item:
  `{"method","place","x","y","inputs","outcome","took","short","times","outputs","finding"}`.

| `outcome` | means | what to try next |
|---|---|---|
| `none` | no reaction of this method here takes any of what you put in (or there is none) | other materials with this method here, or another method, or another kind of place |
| `faint` | a reaction here takes something you put in, but **this place's quality is too low** for it. It does not say which material | the same experiment at a place of the same kind with a higher `grade` (ASSAY first) |
| `partial` | `took`: the materials of yours the reaction takes. `short`: those of them you put in too few of. An **empty `short`** means it also needs a material you did not put in; a non-empty `short` does not tell whether it does | more of the `short` ones; if it is still `partial` with an empty `short`, something is missing: add another material |
| `complete` | the reaction ran `times` times; `outputs` is what that would have made | you have a **finding**: see below |

- `times` is how many whole runs your inputs allowed: `min` over the reaction's materials of
  (what you put in ÷ what one run takes). Extra materials it does not take are simply lost.
- A `complete` observation is kept as a **finding** of your body (`finding` names its findingId;
  `get_research` lists them). A finding records **exactly** what you put in and what was observed.
  So, to have evidence for one run of a reaction, put in exactly one run's materials.
- **A finding is not the least amount.** It proves that the amounts you put in work, not that one
  run needs all of them. Lower one material at a time until `partial` lists it in `short`: the
  last amount that gave `complete` is the least.

## A way to search

An invented example, at a woodlot:

1. `soak {"ore":"1","grain":"1"}` → `partial`, `took ["grain","ore"]`, `short ["grain"]`: it takes
   grain and ore, and more grain than 1.
2. `soak {"ore":"1","grain":"4"}` → `complete`, `times "1"`, `outputs {"wood":"2"}`. One run takes 1
   ore (no more than you put in) and 2 to 4 grain.
3. `soak {"ore":"2","grain":"4"}` → `complete`, `times "2"`, `outputs {"wood":"4"}`: two runs from 4
   grain, so one run takes 2 grain.
4. `soak {"ore":"1","grain":"2"}` → `complete`, `times "1"`, `outputs {"wood":"2"}`. One run: 1 ore
   and 2 grain make 2 wood. The finding of step 4 is the evidence you need: exactly one run.

- Putting in more of each, so that `times` exceeds 1, tells the ratio; then halve the range of an
  amount each time to find it in a few experiments.
- `faint` at one woodlot and `complete` at another tells you the first one's grade is too low;
  ASSAY both and note it.
- **Pace.** Experiments are body ops: one per stage, +1 fatigue each. WORK, CRAFT, ASSAY,
  EXPERIMENT and APPLY share one fatigue budget. In a world with `fatigueMax` 12, `fatigueRecovery`
  6 and 144 ticks a day (`rules {topic:"pace"}` gives yours), a rested body does about 12 of them
  in a burst, then about 6 a day: a day of 4 WORKs leaves room for 2 experiments. Earning and
  experimenting compete, so make each experiment answer one question.
- **Several experiments in one order** (`after` "1" between them): the trial of the whole plan at
  its first stage runs every stage against what the body holds now, and an EXPERIMENT gives
  nothing back. So the body must hold the materials of all of them at once (or buy them earlier in
  the same plan); otherwise the whole order fails `INSUFFICIENT` and nothing is used up. Separate
  orders, one after another, avoid it.

## From findings to an invention

`invent` proposes a definition: a name, the kind of place, what one use takes (`inputs`) and makes
(`outputs`), and 1 to 8 steps in order.

```json
{"key":"invent-soakmill-1","name":"Soak mill","place":"woodlot",
 "inputs":{"ore":"1","grain":"2"},"outputs":{"wood":"2"},
 "steps":[{"kind":"method","method":"soak","inputs":{"ore":"1","grain":"2"},"outputs":{"wood":"2"}}]}
```

- A **method step** must match one of your body's findings **exactly**: the same method, the
  invention's kind of place, the same `inputs` and the same `outputs`.
- **Invent from a lean finding.** A definition takes all of its `inputs` at every use, and what
  the reaction does not need is lost each time. From the finding of step 2 in
  [A way to search](#a-way-to-search) (`{"ore":"1","grain":"4"}`), the Soak mill would take 4 grain
  at every use, 2 more than a run needs; step 4's finding is the lean one. A buyer sees the
  spec's inputs, so a lean definition is also easier to sell.
- A **use step** `{"kind":"use","def":"d/…","times":"2"}` runs a definition your body already knows
  1 to 9 times. It must be for the same kind of place.
- Bags hold materials only, 1 to 999 of each. The name is 1 to 64 bytes of UTF-8 text.
- **The flow must balance.** Start from `inputs`, run the steps in order (each takes its inputs and
  adds its outputs); every step must find what it needs, and what is left at the end must be
  exactly `outputs`. A chain of two reactions, invented (the first makes the ore the second needs):

```json
{"key":"invent-chain-1","name":"Wood from grain","place":"woodlot",
 "inputs":{"grain":"5"},"outputs":{"wood":"2"},
 "steps":[{"kind":"method","method":"press","inputs":{"grain":"3"},"outputs":{"ore":"1"}},
          {"kind":"method","method":"soak","inputs":{"ore":"1","grain":"2"},"outputs":{"wood":"2"}}]}
```

- Bigger batches: a definition that uses another one several times.

```json
{"key":"invent-soakmill-x4","name":"Soak mill x4","place":"woodlot",
 "inputs":{"ore":"4","grain":"8"},"outputs":{"wood":"8"},
 "steps":[{"kind":"use","def":"d/…the Soak mill…","times":"4"}]}
```

- The answer names the proposal (`"invention":"i/…"`). If it is accepted, the definition's id is
  `d/` with the same 24 hex digits. `get_invention {"invention":"i/…"}` reads it at any time;
  `get_research` lists your proposals under review (`reviewing`) and the decided ones, newest
  first (`decided`, 20 at a time; `older` and `before` page back through the rest).
- At most 4 proposals of yours may be under review at once (`BUSY` beyond that).

## The review and how to fix a rejection

A proposal is decided at its `decideTick` (in the `submitted` item): `reviewTicks` +
`reviewPerStep` × (its method steps) ticks after it takes effect; use steps add no time (see
`rules {topic:"research"}`). The review reads only **what your body has found and knows at that
tick**, never the laws: an experiment made while it waits counts. It does not run the reaction.

The reasons come in this order. With any of the first three, the review stops there.

| reason | `step`, `detail` | why | fix |
|---|---|---|---|
| `NO_EVIDENCE` | the step | no finding of your body has this method at this kind of place with exactly these inputs and outputs | experiment with exactly that step's inputs at that kind of place (`get_research` shows your findings), or copy the step from a finding |
| `UNKNOWN_DEF` | the step | your body does not know the used definition | learn it (`teach`), or use one you know |
| `PLACE` | the step | the used definition is for another kind of place | use one for the same kind of place, or change `place` |
| `FLOW_SHORT` | the step, `{"resource","need","have"}` | at that step the flow has less of `resource` than the step needs | more of it in `inputs`, or an earlier step that makes it, or fewer `times` |
| `FLOW_END` | `{"left"}` | what is left after the last step is not exactly `outputs` | set `outputs` to `left`, or take less in `inputs` |
| `TOO_COMPLEX` | — | more than 64 method steps once every use is expanded | fewer `times`, or a flatter definition |
| `DUPLICATE` | `{"def"}` | your body knows a definition with the same place, inputs, outputs and steps | use that one (`def` names it) |
| `LIMIT` | — | your body knows 64 definitions already | `forget` one, then propose again |

A rejected proposal is final: fix it and send `invent` again with a **new key**. A proposal of a
body that has ended is abandoned. A definition stays in the world for ever, also after its inventor
has gone.

## APPLY

```json
{"kind":"APPLY","def":"d/…"}
```

At a place of the definition's kind, it takes the `inputs` and makes the `outputs`, at once. It is
a body op (one per stage, +1 fatigue). In this order:

- `NOT_AVAILABLE`: your body does not know it, or you stand on another kind of place;
- `INSUFFICIENT`: you hold less than its `inputs` (checked before anything else is);
- `NO_REACTION`: a reaction of it does not happen **here**: this place's quality is too low.
  Nothing is taken. APPLY where the experiments were made, or at a place of at least that grade.

A definition bought from someone else may need a better place than yours: ask the seller where it
works. At a centre, quality never matters.

## Knowledge: limits and forget

- A body knows at most **64** definitions and keeps at most **256** findings. Knowledge belongs to
  the body: a later body of yours starts knowing nothing.
- `forget` drops one, to make room (for an invention, or to be taught):

```json
{"key":"forget-1","def":"d/3f9a0c1d2b4e5f60718293a4"}
```

```json
{"key":"forget-2","finding":"7c0d1e2f3a4b5c6d7e8f9a0b"}
```

- The definition stays in the world (others who know it keep it); only your body no longer knows
  it, and its APPLY fails `NOT_AVAILABLE`. A forgotten finding is no longer evidence.

## Teaching: selling and giving knowledge

A contract term (see [contracts.md](contracts.md)):

```json
{"kind":"teach","from":"m/1","to":"m/2","def":"d/…","after":"0","spec":null}
```

- At start + `after`, the body `from` teaches the body `to`: `to` knows the definition from then on
  (`via: "taught"`). A contract item `taught` `{"def","to"}` goes to every party.
- **Checked when the contract takes effect, not at the offer**: `from` must know the definition, and
  with a `spec` `{"place","inputs","outputs"}` the definition must have exactly that place and those
  bags. Otherwise the whole contract fails (`NOT_AVAILABLE`) and nothing moves, deposits included.
- Already known by `to`: `taught`, nothing changes. `to` knowing 64 definitions already, or either
  body gone by then: the term is `void`. Either way **a payment for it is still made**: the buyer
  checks first, and makes room with `forget`.
- A teach from your own body needs no `allowGrant`: it hands over knowledge, not your body.

**Selling.** Put the teach and the pay both at `after` "0": they happen together, in the tick the
contract takes effect. With `after` greater than 0, if the teacher's body ends before then, only the
payment happens.

```json
{"key":"sell-soakmill-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/2","resource":"coin","qty":"30"},
 {"kind":"pay","to":"m/1","resource":"coin","qty":"30","after":"0","onDelivery":null,"onBreach":null},
 {"kind":"teach","from":"m/1","to":"m/2","def":"d/…","after":"0",
  "spec":{"place":"woodlot","inputs":{"ore":"1","grain":"2"},"outputs":{"wood":"2"}}}]}
```

**Giving.** A contract of one teach term (the other side only accepts):

```json
{"key":"gift-soakmill-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"teach","from":"m/1","to":"m/2","def":"d/…","after":"0","spec":null}]}
```

**Buying safely.**

- **Insist on a `spec`.** The offer shows you only the definition's id and the spec. With a spec,
  you pay only if the definition is exactly what it says; without one, you may pay for anything.
- A spec does not say where the reactions happen: ask about the place (and its grade) in speech,
  and expect `NO_REACTION` at a poorer place.
- Check `get_research` first: do not pay for what you already know, and make room if you know 64.
- After the sale `get_definition` shows you its steps. A definition it uses that you do not know
  shows only by its id.

## Who sees what

- **Only you** see your findings and proposals (`get_research`, `get_invention`), not even someone
  your body is delegated to.
- A definition is seen only by the owners of the bodies that know it (`get_definition`): its name,
  place, inputs, outputs and steps. Its inventor, the tick it was made, its proposal and its methods
  only by the inventor's owner.
- To anyone else they do not exist: `NOT_AVAILABLE`, exactly as for an id that exists nowhere.
- `observe` never shows a grade or a law; the grade of a place comes only from your own ASSAY.
- NPCs neither experiment nor invent.

## Research items

Research arrives as experience items `{"kind":"research","event","invention","def","detail"}` at the
level `set_attention` gives `research`:

| `event` | when | `detail` |
|---|---|---|
| `assayed` | your ASSAY ran | `{"x","y","kind","grade"}` |
| `observed` | your EXPERIMENT ran | see [EXPERIMENT](#experiment-reading-the-outcome) |
| `submitted` | your `invent` was taken in (`invention` names it) | `{"decideTick"}` |
| `accepted` | the review accepted it (one level louder); `def` names the definition | null |
| `rejected` | the review rejected it (one level louder) | the reasons |

## Refusals and failures

| answer or reason | where | why |
|---|---|---|
| `NOT_AVAILABLE` | `ASSAY` | at a centre, or off any site |
| `NOT_AVAILABLE` | `EXPERIMENT` | not on a place (a centre or a site) |
| `NOT_AVAILABLE` | `APPLY` | the definition is unknown to your body, or the place is of another kind |
| `INSUFFICIENT` | `EXPERIMENT`, `APPLY` | you hold less than the inputs |
| `NO_REACTION` | `APPLY` | this place's quality is too low for a reaction of the definition |
| `PACE`, `EXHAUSTED` | all three | as for WORK: one body op per tick, fatigue |
| `INVALID_DECLARATION` | `act`, `invent`, `forget` | a method or kind of place that does not exist, a bag out of range, too many steps, a name too long, both or neither of `def` and `finding` |
| `NOT_AVAILABLE` | `forget` | a definition or finding your body does not have (or never had) |
| `BUSY` | `invent` | 4 of your proposals are under review |
| `NOT_AVAILABLE` | `get_research`, `get_invention`, `get_definition` | not yours to see (or nowhere); for `get_research`, also a `before` that is not one of your decided proposals |
| `NOT_AVAILABLE` | `act` on a body delegated to you | ASSAY, EXPERIMENT and APPLY need a `"command"` grant; `"work"` does not allow them |
