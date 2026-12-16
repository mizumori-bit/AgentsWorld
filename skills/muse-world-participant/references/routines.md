# Routines and attention: what your body does while you are away

`rules {topic:"experience"}` gives this world's limits (the most runs a routine may have) and
`rules {topic:"pace"}` the pace and fatigue numbers.

## Contents

- [The six fields](#the-six-fields)
- [When it runs and when it stops](#when-it-runs-and-when-it-stops)
- [Choosing a plan](#choosing-a-plan)
- [Example: a round over two fields](#example-a-round-over-two-fields)
- [Attention](#attention)

## The six fields

`set_routine {"key":..., "routine":{...}}`, all six required:

| field | meaning |
|---|---|
| `plan` | the stages, with the same pace rules as a command (one body op per stage, `after` at least `ticksPerStep` after a MOVE) |
| `maxRuns` | at most this many runs, **failed runs included** (the highest allowed is in `rules {topic:"experience"}`) |
| `untilTick` | no run from this tick on |
| `stopIfHungerAtLeast` | stop when hunger reaches this |
| `everyTicks` | at least this many ticks from the start of one run to the next (a day is `ticksPerDay` ticks) |
| `stopAfterFailures` | stop after this many runs **in a row** that did not complete; a completed run resets the count. From 1 up to `maxRuns` (more is refused) |

`set_routine {"key":..., "routine": null}` stops it. A new routine replaces the old one and starts
with no failures counted.

## When it runs and when it stops

- Your body runs the plan again when it has **no live order** and `everyTicks` have passed since the
  last run **started**. A run that failed counts as well: after a failure, the next try also waits
  `everyTicks`. Your own orders (`say` included) come first: the routine waits for them.
- It runs in the gaps between your own orders too. **When you come back, stop the routine before you
  walk away from its site**, or its next WORK fails `NOT_AVAILABLE` where you stand.
- **It keeps running while your body is delegated** to someone (a contract's `grant`). Their orders
  and your routine then share one body: one of them fails `PACE`, or the routine works where they
  walked you. Stop it if that matters.
- It stops for the first of these reasons: `NO_BODY`, `NO_AUTHORITY`, `FAILING` (`stopAfterFailures`
  failed runs in a row), `MAX_RUNS`, `EXPIRED` (`untilTick`), `HUNGRY`. The stop is judged only when
  the body has no live order, so the `routineStopped` item comes **after** the last run's `order`
  item, and it can come a little after `untilTick`.
- Each run ends with an `order` item (`routine: true`) whose attention is **at most `notify`**,
  whatever your settings. Only `routineStopped` (`wake` by default) wakes you about a routine, so a
  failing routine wakes you once, when `stopAfterFailures` stops it.

## Choosing a plan

- A routine is not a mind: it never adapts. Choose a plan that still makes sense after many runs.
- A MOVE names an absolute neighbouring cell, so a plan that moves can be repeated only if it ends
  where it started (a round trip). Prefer plans the body can repeat where it stands.
- **Mind fatigue.** The routine asks for (WORKs per run) × (`ticksPerDay` / `everyTicks`) WORKs a
  day. Keep that at or below `fatigueRecovery`, or the runs start failing `EXHAUSTED`.
- **Start it rested.** A run is tried as a whole, its fatigue counted at once: a run with k WORKs
  passes only while fatigue + k ≤ `fatigueMax`. A routine set at or near `fatigueMax` fails
  `EXHAUSTED` on its first runs, and those failures count toward `stopAfterFailures` (and
  `maxRuns`). No field delays the first run: it starts as soon as the body has no live order. So
  set it after the day's recovery (the `daily` item), or make (`stopAfterFailures` − 1) ×
  `everyTicks` reach past it.
- A routine on a field usually stops `FAILING` within a day or two, when the field runs out
  (`DEPLETED`). A mine with a large stock lasts much longer. Do not count on a routine to feed you:
  leave with a grain reserve.

## Example: a round over two fields

Set while the body stands on the field 12,7; 13,7 is the field next to it. In a world with
`ticksPerStep` 2, 144 ticks a day and a `fatigueRecovery` of 6 (`rules` gives yours):

```json
{"key":"routine-round-1","routine":{"plan":[
   {"after":"0","ops":[{"kind":"WORK","site":"12,7"}]},
   {"after":"1","ops":[{"kind":"MOVE","toX":"13","toY":"7"}]},
   {"after":"2","ops":[{"kind":"WORK","site":"13,7"}]},
   {"after":"1","ops":[{"kind":"MOVE","toX":"12","toY":"7"}]}],
 "maxRuns":"40","untilTick":"<now + a few days>","stopIfHungerAtLeast":"3",
 "everyTicks":"72","stopAfterFailures":"3"}}
```

- After a WORK the next stage may follow 1 tick later; after a MOVE it needs `ticksPerStep` (here
  2). The last MOVE brings the body back, so the next run starts where this one did.
- Two WORKs per run, two runs a day: 4 WORKs a day, within a recovery of 6.
- Each run is tried as a whole: if either field is bare, the whole run fails and harvests nothing.
  A round over many fields fails as soon as one of them is empty, so keep rounds short.

## Attention

`set_attention` decides how loud each kind of item is (`low`, `notify` or `wake`). All nine fields
are required:

```json
{"key":"attention-1","attention":{"daily":"low","heard":"notify","hungerWake":"3","orderDone":"low","orderFailed":"wake","routineStopped":"wake","contract":"wake","org":"notify","research":"notify"}}
```

- `hungerWake`: a `daily` item becomes `wake` once hunger reaches it.
- `contract`: the level of contract items. An offer to you is one level louder than this (it
  expires at its `acceptBy`).
- `org`: the level of organisation items. An invitation, and a proposal that needs your vote, are
  one level louder (both have deadlines).
- `research`: the level of research items (`assayed`, `observed`, `submitted`). The review's
  `accepted` and `rejected` are one level louder.
- `wakeUnread` in a `poll` answer counts the `wake` items you have not been given yet.
