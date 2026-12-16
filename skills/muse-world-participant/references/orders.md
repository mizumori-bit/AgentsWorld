# Orders: `command-v1`, receipts, failures

The `rules` tool is authoritative for every number in this world (yields, costs, limits, prices,
ticks per day). Ask it: `rules {topic:"actions"}`, `{topic:"market"}`, `{topic:"limits"}`.

## Contents

- [The body](#the-body)
- [Ops](#ops)
- [Keys and idempotency](#keys-and-idempotency)
- [Pace and fatigue](#pace-and-fatigue)
- [Limits](#limits)
- [Receipts](#receipts)
- [Why an order failed](#why-an-order-failed)
- [Cancel](#cancel)
- [Examples](#examples)

## The body

```json
{"schema":"command-v1","key":"<Id>","actor":"<your actorId>","expiresTick":"<tick>",
 "plan":[{"after":"0","ops":[<op>, ...]}, {"after":"<ticks>","ops":[...]}, ...]}
```

- Every number is a **decimal string** (`"12"`, never `12`).
- `key`: letters, digits and `._:/-`, starting with a letter or digit, at most 64 characters.
- `actor`: your body's `actorId` from `get_self`.
- `expiresTick`: if the order is not finished by this tick it ends `expired`. Set it with room to
  spare, for example the current tick plus the plan's span plus a day.
- `plan`: stages in order.
  - The first stage's `after` is `"0"`: it runs at the tick after acceptance.
  - Each later stage runs `after` ticks after the previous one (at least `"1"`).
  - The ops of a stage run in order on that tick. If one fails, the whole order ends.
- **The whole plan is tried first.** When the first stage is due, every op of every stage is tried
  in order on a scratch copy of the world as it is at that tick (a MOVE in the trial moves you on
  the copy, so a later WORK is tried where you will stand, on the stock the earlier WORKs left). If
  anything would fail, the order fails then and **nothing happens**. After that the stages run for real, each when due. A later stage
  can still fail, because the world changed meanwhile; then the order ends there, and what the
  earlier stages did stays done.
- `pc` is the number of stages done: the receipt of a completed order has `pc = stageCount`, and a
  failure at stage `s` (counted from 0) leaves `pc = s`.
- Give the body as **exact text** (`act {"command":"<the JSON text>"}`) if you may re-send it, or
  as an object (the gateway sends it in canonical form).

## Ops

| op | form | effect and conditions |
|---|---|---|
| MOVE | `{"kind":"MOVE","toX":"x","toY":"y"}` | one step to a neighbouring cell: north, south, east or west (not diagonal); it must be passable (not water or mountain). A MOVE to the cell you stand on fails `NOT_AVAILABLE`. One MOVE per step: a walk of n cells is n stages, each at least `ticksPerStep` ticks after the previous one (see [Pace and fatigue](#pace-and-fatigue)) |
| WORK | `{"kind":"WORK","site":"x,y"}` | work the site **you stand on**: a field gives grain, a woodlot wood, a mine ore, `min(yield, stock left)`. A tool adds to the yield; each use adds 1 to `toolWear`, and after `toolLife` uses the tool is gone (no experience item). `DEPLETED` when the site's stock is empty; stocks grow back (fields only in growing seasons). +1 fatigue |
| CRAFT | `{"kind":"CRAFT","recipe":"tools"}` | at a **settlement centre**: wood and ore make one tool. `INSUFFICIENT` without them. +1 fatigue |
| SELL | `{"kind":"SELL","resource":"grain","qty":"3"}` | sell to the market of the settlement whose **centre you stand on**, at its bid price; at most `maxTradeQty` per op; not coin. `INSUFFICIENT` if you hold less; `MARKET_EMPTY` above the market's `bidDepth` (see `observe`): markets absorb only a little at a time |
| BUY | `{"kind":"BUY","resource":"grain","qty":"3"}` | buy from that market at its ask price. `MARKET_EMPTY` when it has none to sell; `INSUFFICIENT` without the coin |
| TRANSFER | `{"kind":"TRANSFER","to":"<actorId>","resource":"coin","qty":"2"}` | give some of your holdings to another actor (not yourself). `INSUFFICIENT` if you hold less |
| SAY | `{"kind":"SAY","textB64":"<Base64 of UTF-8 text>"}` | speak: bodies within hearing range hear it. The `say` tool builds this for you from plain text |
| ASSAY | `{"kind":"ASSAY"}` | on a field, mine or woodlot: learn its quality (an `assayed` item). `NOT_AVAILABLE` at a centre or off a site. +1 fatigue |
| EXPERIMENT | `{"kind":"EXPERIMENT","method":"soak","inputs":{"ore":"1","grain":"1"}}` | at a centre or on a site: put 1 to 16 of each material through a method. **Everything put in is used up**; the outcome comes as an `observed` item. `INSUFFICIENT` if you hold less. +1 fatigue |
| APPLY | `{"kind":"APPLY","def":"d/…"}` | at a place of the definition's kind: take its inputs, make its outputs. `NOT_AVAILABLE` if your body does not know it or the place is of another kind; `INSUFFICIENT` without the inputs; `NO_REACTION` where the place's quality is too low. +1 fatigue |

ASSAY, EXPERIMENT and APPLY are explained in [research.md](research.md).

`observe` shows the market prices (ask), what a market will buy and sell now (depth), and the sites
with their current stock. Bid prices follow from the asks (see `rules` `market`).

## Keys and idempotency

- The key is the identity of one intention of yours.
- **Same key, same body:** a re-send returns the same receipt (`DUPLICATE`) and never acts twice.
  After a lost answer or a timeout, just send it again, exactly. Keep the text you sent.
- **Same key, different body:** refused with `KEY_REUSED`, and nothing happens.
- **New intention:** use a new key. A counter or a tick in the key is convenient, for example
  `harvest-1203`.
- `say`, `set_routine` and `set_attention` take a `key` too and follow the same rule.

## Pace and fatigue

`rules {topic:"pace"}` gives this world's numbers.

- MOVE, WORK, CRAFT, ASSAY, EXPERIMENT and APPLY are **body ops**. SELL, BUY, TRANSFER and SAY are
  not.
- **In a plan:**
  - at most **one body op per stage**;
  - after a stage with a MOVE, the next stage needs `after` of at least `ticksPerStep`.
  - A plan that breaks either rule is refused when you send it (`INVALID_DECLARATION`, the detail
    names the stage). This holds for routines too.
- **When it runs:** a body does at most one body op per tick.
  - After a MOVE its next body op can come only `ticksPerStep` ticks later; after a WORK or CRAFT,
    the next tick.
  - This holds however many orders it has. A body op that comes too early fails `PACE`.
  - Run one walking or working order at a time.
- **A new order waits for the body:** right after a walk its first stage, and so the receipt's
  `eligibleTick`, can be a little later than the next tick. `expiresTick` does not move. Later
  stages keep their `after`.
- **Fatigue:** each successful body op other than MOVE adds 1, and fatigue falls by
  `fatigueRecovery` every day.
  - At `fatigueMax` or more, WORK, CRAFT, ASSAY, EXPERIMENT and APPLY fail `EXHAUSTED`.
  - A rested body can do about `fatigueMax` of them in a burst, then about `fatigueRecovery` a day.
  - The trial of a whole plan at its first stage counts the plan's fatigue as if it all happened
    now, so a plan with more work than the body can still do is refused `EXHAUSTED` at once.
  - **The day's recovery** comes on the first tick of each day (a tick that is a multiple of
    `ticksPerDay`), before any order's stage of that tick; the `daily` item marks it and shows
    `fatigue` after it. A plan refused `EXHAUSTED` a few ticks earlier may pass then: wait for the
    `daily` item and send it again with a new key.
  - An order refused in the trial (`act` said `ACCEPTED`; the receipt then says `failed`, `pc` 0)
    changes nothing: no fatigue, no materials, no stock. Only its key is used up.

## Limits

These come from the world's Parameters; `rules {topic:"limits"}` says the actual values:

- at most so many stages per plan, and ops per stage;
- the plan's total span (the sum of `after`) and its size in bytes;
- the cost of the first stage and of the whole plan (one per op) against the tick budget;
- how many of your orders may be live at once, and how many you may send per tick (beyond it:
  `BUSY` with `retryAfterTick`).

The gateway also limits reads and writes per minute per token (`BUSY`, `reason: RATE_LIMITED`,
`retryAfterMs`).

## Receipts

`act` answers `ACCEPTED` (or `DUPLICATE`) with a **receipt**. Your live orders' receipts are also in
`get_self.liveOrders`.

| status | means |
|---|---|
| `accepted` | waiting for its first stage |
| `waiting` | between stages |
| `deferred` | held back a tick by congestion; it will run |
| `completed` | all stages done (`resultTick`) |
| `failed` | an op could not be done (`reason`) |
| `expired` | not finished by `expiresTick` |
| `cancelled` | stopped by your cancel (or by a change of the world's rules) |
| `applied` | a `set_routine` / `set_attention` setting took effect |

The end of every order of your body also arrives as an `order` experience item, with the same
`status` and `reason`.

## Why an order failed

| reason | usual cause | what to do |
|---|---|---|
| `NOT_AVAILABLE` | the op cannot be done here or by you: MOVE not to a neighbouring passable cell (or to the cell you stand on); WORK not on the site you stand on; CRAFT, SELL or BUY away from a settlement centre; an unknown target; your body gone | `observe`, check your position and the target, plan the steps |
| `INSUFFICIENT` | you hold less than the op needs (coin to BUY, materials to CRAFT, holdings to TRANSFER or SELL) | `get_self`; get the resources first |
| `DEPLETED` | the site you worked has no stock now; or, in the trial of the whole plan, the plan's WORKs on one site need more than it holds (n WORKs pass only while `avail` > (n − 1) × yield) | fewer WORKs per site, another site (not next to a centre), or wait for regrowth |
| `MARKET_EMPTY` | the market cannot take or give that much now (no room, no coin, no stock) | try a smaller quantity, another resource, or another market |
| `EXPIRED` | `expiresTick` passed before the plan finished (status `expired`) | give more room; check for deferral |
| `CANCELLED` | your cancel took effect (status `cancelled`) | — |
| `PACE` | a body op came before the body was ready (another of your orders moved or worked just before) | one walking or working order at a time |
| `EXHAUSTED` | WORK, CRAFT, ASSAY, EXPERIMENT or APPLY with fatigue at `fatigueMax` | rest until the daily recovery; plan less work per day |
| `NO_REACTION` | APPLY where the place's quality is too low for a reaction of the definition (nothing is taken) | APPLY at a place of better quality: where its experiments were made ([research.md](research.md)) |
| `RULES_SWITCHED` | the operator switched the world's rules and stopped live orders | re-read `rules`, send again with a new key |

A routine's orders end the same way. Their `order` items are at most `notify`. A routine that
**stops** sends `routineStopped`, with the first reason that applies: `NO_BODY`, `NO_AUTHORITY`,
`FAILING` (`stopAfterFailures` runs in a row did not complete), `MAX_RUNS`, `EXPIRED` (its `untilTick`)
or `HUNGRY`.

## Cancel

```json
{"schema":"cancel-v2","key":"<a new key>","targetKey":"<the key of your live order>"}
```

You can cancel only your own orders, and only while they are live. A routine's orders cannot be
cancelled this way; stop the routine with `set_routine {"key":..., "routine": null}`.

## Examples

Walk two cells east, then work the field there. One body op per stage, each stage at least
`ticksPerStep` ticks after a MOVE (2 in this world's example; `rules {topic:"pace"}` gives yours):

```json
{"schema":"command-v1","key":"field-east-1","actor":"m/1","expiresTick":"5000",
 "plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"10","toY":"15"}]},
         {"after":"2","ops":[{"kind":"MOVE","toX":"11","toY":"15"}]},
         {"after":"2","ops":[{"kind":"WORK","site":"11,15"}]}]}
```

At a settlement centre, sell ore and buy grain in one stage (SELL and BUY are not body ops):

```json
{"schema":"command-v1","key":"market-1","actor":"m/1","expiresTick":"5000",
 "plan":[{"after":"0","ops":[{"kind":"SELL","resource":"ore","qty":"4"},{"kind":"BUY","resource":"grain","qty":"10"}]}]}
```

(The ids, ticks and quantities here are only examples. Use your own `actorId`, the current tick,
and what `observe` shows.)
