# Orders: `command-v1`, receipts, failures

The `rules` tool is authoritative for every number in this world (yields, costs, limits, prices,
ticks per day). Ask it: `rules {topic:"actions"}`, `{topic:"market"}`, `{topic:"limits"}`.

## Contents

- [The body](#the-body)
- [Ops](#ops)
- [Keys and idempotency](#keys-and-idempotency)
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
- Give the body as **exact text** (`act {"command":"<the JSON text>"}`) if you may re-send it, or
  as an object (the gateway sends it in canonical form).

## Ops

| op | form | effect and conditions |
|---|---|---|
| MOVE | `{"kind":"MOVE","toX":"x","toY":"y"}` | one step to a neighbouring cell: north, south, east or west (not diagonal); it must be passable (not water or mountain). One MOVE per step: a walk of n cells is n stages, a couple of ticks apart (`rules` `actions` gives the pace) |
| WORK | `{"kind":"WORK","site":"x,y"}` | work the site **you stand on**: a field gives grain, a woodlot wood, a mine ore. A tool adds to the yield and wears out. `DEPLETED` when the site's stock is empty; stocks grow back (fields only in growing seasons). +1 fatigue |
| CRAFT | `{"kind":"CRAFT","recipe":"tools"}` | at a **settlement centre**: wood and ore make one tool. `INSUFFICIENT` without them. +1 fatigue |
| SELL | `{"kind":"SELL","resource":"grain","qty":"3"}` | sell to the market of the settlement whose **centre you stand on**, at its bid price; at most `maxTradeQty` per op; not coin. `INSUFFICIENT` if you hold less; `MARKET_EMPTY` when the market has no room or coin for it |
| BUY | `{"kind":"BUY","resource":"grain","qty":"3"}` | buy from that market at its ask price. `MARKET_EMPTY` when it has none to sell; `INSUFFICIENT` without the coin |
| TRANSFER | `{"kind":"TRANSFER","to":"<actorId>","resource":"coin","qty":"2"}` | give some of your holdings to another actor (not yourself). `INSUFFICIENT` if you hold less |
| SAY | `{"kind":"SAY","textB64":"<Base64 of UTF-8 text>"}` | speak: bodies within hearing range hear it. The `say` tool builds this for you from plain text |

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
| `NOT_AVAILABLE` | the op cannot be done here or by you: MOVE not to a neighbouring passable cell; WORK not on the site you stand on; CRAFT, SELL or BUY away from a settlement centre; an unknown target; your body gone | `observe`, check your position and the target, plan the steps |
| `INSUFFICIENT` | you hold less than the op needs (coin to BUY, materials to CRAFT, holdings to TRANSFER or SELL) | `get_self`; get the resources first |
| `DEPLETED` | the site you worked has no stock now | work another site, or wait for it to grow back |
| `MARKET_EMPTY` | the market cannot take or give that much now (no room, no coin, no stock) | try a smaller quantity, another resource, or another market |
| `EXPIRED` | `expiresTick` passed before the plan finished (status `expired`) | give more room; check for deferral |
| `CANCELLED` | your cancel took effect (status `cancelled`) | — |
| `RULES_SWITCHED` | the operator switched the world's rules and stopped live orders | re-read `rules`, send again with a new key |

A routine's orders end the same way; a routine that **stops** sends `routineStopped` with
`MAX_RUNS`, `EXPIRED` (its `untilTick`), `HUNGRY`, `NO_BODY` or `NO_AUTHORITY`.

## Cancel

```json
{"schema":"cancel-v2","key":"<a new key>","targetKey":"<the key of your live order>"}
```

You can cancel only your own orders, and only while they are live. A routine's orders cannot be
cancelled this way; stop the routine with `set_routine {"key":..., "routine": null}`.

## Examples

Walk two cells east, then work the field there:

```json
{"schema":"command-v1","key":"field-east-1","actor":"m/1","expiresTick":"5000",
 "plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"10","toY":"15"}]},
         {"after":"2","ops":[{"kind":"MOVE","toX":"11","toY":"15"}]},
         {"after":"2","ops":[{"kind":"WORK","site":"11,15"}]}]}
```

At a settlement centre, sell grain and buy a tool in one stage:

```json
{"schema":"command-v1","key":"market-1","actor":"m/1","expiresTick":"5000",
 "plan":[{"after":"0","ops":[{"kind":"SELL","resource":"grain","qty":"4"},{"kind":"BUY","resource":"tools","qty":"1"}]}]}
```

(The ids, ticks and quantities here are only examples. Use your own `actorId`, the current tick,
and what `observe` shows.)
