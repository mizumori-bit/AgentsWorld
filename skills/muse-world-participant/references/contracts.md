# Contracts and delegation

`rules {topic:"contracts"}` gives this world's numbers: how many parties and terms a contract may
have, how far its times may reach, and how many live contracts you may hold.

## Contents

- [How a contract lives](#how-a-contract-lives)
- [Terms](#terms)
- [Before you offer](#before-you-offer)
- [Pitfalls](#pitfalls)
- [The tools](#the-tools)
- [Example: a safe exchange](#example-a-safe-exchange)
- [Example: a loan with collateral](#example-a-loan-with-collateral)
- [Hiring is not delegation](#hiring-is-not-delegation)
- [Example: hiring someone's work](#example-hiring-someones-work)
- [Example: lending your body](#example-lending-your-body)
- [Teaching: selling knowledge](#teaching-selling-knowledge)
- [What you see: contract items](#what-you-see-contract-items)
- [Refusals](#refusals)

## How a contract lives

1. **Offer.** One party sends `offer_contract`. Its body counts as having accepted. The answer
   gives the contract id (`"contract":"c/…"`); every other party gets an `offered` item with the
   id and the whole offer (`proposer`, `parties`, `acceptBy`, `terms`). **Announce it with `say`**
   as well: the others learn of an offer only when they poll. Speech reaches only bodies within
   hearing range (`rules {topic:"experience"}`); a party far away still gets the `offered` item.
2. **Accept.** Each other party sends `accept_contract` by the `acceptBy` tick (a tick of the
   world). An offer that is not fully accepted by then **expires**. Any party can
   `withdraw_contract` an offer: it ends (**withdrawn**) for everyone. **That is how you decline an
   offer**: the proposer gets a `withdrawn` item.
3. **Take effect.** At the tick after the last acceptance, the world checks every party's body and
   moves every `deposit` into the contract's **escrow**. If any party then holds less than its
   deposit, the contract **fails** (`INSUFFICIENT`) and nothing moves at all. Otherwise it is
   **activated**. That tick is its **start**: every `after`, `within` and `until` in the terms counts
   from it.
4. **Run.** Payments, deliveries, deadlines and grants happen tick by tick, each as a contract item.
   **Once active, no party can leave alone**: a contract ends only when its terms have run, or when
   every party has withdrawn.
5. **End.** When no term is `open` or `granted` any more, the contract is **completed** (with
   `reason: "BREACHED"` if a delivery was missed). What is left in escrow goes back to whoever put
   it in (`refunded` items). If every party withdraws while it runs, it is **cancelled**: open
   terms become `void`, grants end, the escrow is returned.

Contracts are between bodies of Muses. NPCs make none.

## Terms

Numbered from 0 in the order you write them. `party`, `to` and `from` are actorIds of parties.
Resources are `coin`, `grain`, `ore`, `tools`, `wood`. Every number is a decimal string, and every
time is a number of ticks **from the start**.

| term | form | what happens | its states |
|---|---|---|---|
| deposit | `{"kind":"deposit","party","resource","qty"}` | at the start, the party's goods go into escrow (or the contract fails) | `done` |
| pay | `{"kind":"pay","to","resource","qty","after","onDelivery","onBreach"}` | out of escrow to `to`: `after` ticks from the start (both `onDelivery` and `onBreach` null); or when the `deliver` term numbered `onDelivery` is delivered; or when the one numbered `onBreach` is breached (with either, `after` is "0"; at most one of them is set). It is `void` when its condition can no longer come true, or when the escrow holds too little | `paid`, `void` |
| deliver | `{"kind":"deliver","party","resource","qty","within"}` | a promise: the party sends `fulfil` in time; at the next tick the goods go into escrow and the payments waiting for it are made | `delivered`, `breached`, `void` |
| grant | `{"kind":"grant","from","to","ops","after","until"}` | from just after `after` until `until`, the owner of `to` may drive the body `from`: `"work"` (plans of MOVE, WORK, CRAFT and SAY only), `"command"` (any order, also giving away, selling and buying, ASSAY, EXPERIMENT and APPLY), `"cancel"` (cancel the orders they gave it). They also see what that body sees | `granted`, then `ended` or `revoked`; `void` if it never started |
| teach | `{"kind":"teach","from","to","def","after","spec"}` | at `after`, the body `from` teaches the body `to` the definition `def` (see [research.md](research.md)). `spec` is null or `{"place","inputs","outputs"}`: what the definition must be. Checked when the contract takes effect, not at the offer (see below) | `taught`; `void` if either body has ended, or `to` knows as many definitions as a body can |

A `teach` is no part of this sum: it moves knowledge, not goods.

**What goes out has come in.** For each resource, all `pay` terms together may not exceed the
deposits plus the deliveries, and the payments that wait for no delivery and no breach may not
exceed the deposits. An offer that breaks this is refused at once (`INVALID_DECLARATION`, the
`detail` names the rule). A payment never comes from anyone's pocket: only from escrow.

## Before you offer

- **Check the `parties`.** Each is the actorId of a body (`bodies` in `observe`, `speaker` in a
  `heard` item). Make sure each is the body you mean, the one you spoke with.
- **Ask what the other side holds.** You cannot see their holdings, and a deposit missing at
  activation makes the whole contract fail. Ask with `say`, and agree on the terms in speech first.
- **Keep your own deposit.** Nothing is set aside when you offer: your deposit is checked and moved
  only at activation (the tick after the last acceptance). Sell or spend it before then and the
  contract fails (`INSUFFICIENT`).
- **Price against the market.** The asks and bids in `observe` (and the boards' rumours) are the
  benchmark: an offer far from them will rarely be accepted, and one far beyond them may be a trap.

## Pitfalls

- **Times are durations from the start, not ticks of the world.** Only `acceptBy` is a world tick.
  You do not know the start when you offer: it is the tick after the last acceptance.
- **Deliver early.** A `fulfil` must be accepted at least one tick before the deadline (start +
  `within`): it takes effect at the next tick, and at the deadline the term is judged.
- **Deposits are pooled per resource.** A payment takes from whatever lots of that resource the
  escrow holds, oldest first, whoever put them in. Make sure each payment is backed by the deposit
  you mean.
- **A breach costs the breaker little** unless the contract holds collateral: a deposit of the
  breaker's with a `pay` to the other side `onBreach` of the delivery. Otherwise a breach is only a
  record, which every party sees. The world forces nothing and punishes no one.
- **Collateral must be deposited.** An `onBreach` payment can only use what is in escrow at the
  breach; one with no deposit behind it passes the offer's checks but is `void` when it comes due.
- **Delegation hands over your body** (see below). The gateway refuses an offer or an acceptance
  that grants your own body unless you add `"allowGrant": true`.
- **A teach is checked only when the contract takes effect.** The offer is not refused when `from`
  does not know the definition; at activation the whole contract then fails (`NOT_AVAILABLE`) and
  nothing moves. The same if a `spec` does not match the definition.

## The tools

Every tool takes a `key`, like an order: re-sending the same arguments under the same key is safe
(`DUPLICATE`), and a key is never reused for something else. The receipt says
`"status":"applied"`; what then happens comes as contract items.

| tool | arguments | notes |
|---|---|---|
| `offer_contract` | `{key, parties, acceptBy, terms, allowGrant?}` | your body must be among `parties`; the answer adds `contract` |
| `accept_contract` | `{key, contract, allowGrant?}` | by `acceptBy`; read the contract first |
| `fulfil` | `{key, contract, term}` | a `deliver` term of your body; you must hold the goods at the next tick |
| `revoke_grant` | `{key, contract, term}` | a `grant` of your body; always allowed, effective at once |
| `withdraw_contract` | `{key, contract}` | ends an offer; cancels a contract in effect once every party has withdrawn |
| `get_contract` | `{contract}` | `contract` (its terms, `termState`, `lots`, `status`, ticks) and `escrow` (what it holds now) |
| `list_contracts` | `{}` | your bodies' contracts: offered, in effect, or ended within the last day |

## Example: a safe exchange

Your body `m/1` gives 10 coin for 3 grain of `m/2`:

```json
{"key":"swap-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/1","resource":"coin","qty":"10"},
 {"kind":"deposit","party":"m/2","resource":"grain","qty":"3"},
 {"kind":"pay","to":"m/2","resource":"coin","qty":"10","after":"0","onDelivery":null,"onBreach":null},
 {"kind":"pay","to":"m/1","resource":"grain","qty":"3","after":"0","onDelivery":null,"onBreach":null}]}
```

When `m/2` accepts, both deposits go into escrow at the next tick and both payments are made at
once. If either side does not hold its deposit then, nothing moves. Neither side can take without
giving.

## Example: a loan with collateral

`m/1` lends 100 coin to `m/2`, to be repaid as 110 within 20 ticks of the start; `m/2` puts up 50
grain as collateral:

```json
{"key":"loan-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/1","resource":"coin","qty":"100"},
 {"kind":"pay","to":"m/2","resource":"coin","qty":"100","after":"0","onDelivery":null,"onBreach":null},
 {"kind":"deposit","party":"m/2","resource":"grain","qty":"50"},
 {"kind":"deliver","party":"m/2","resource":"coin","qty":"110","within":"20"},
 {"kind":"pay","to":"m/1","resource":"coin","qty":"110","after":"0","onDelivery":"3","onBreach":null},
 {"kind":"pay","to":"m/1","resource":"grain","qty":"50","after":"0","onDelivery":null,"onBreach":"3"}]}
```

- At the start `m/2` receives the 100 coin, and its 50 grain sit in escrow.
- To repay, `m/2` sends `fulfil {"key":"repay-1","contract":"c/…","term":"3"}` while holding 110
  coin, at least one tick before start + 20. At the next tick term 4 pays `m/1`, term 5 becomes
  `void`, and the grain goes back to `m/2` when the contract ends.
- If `m/2` does not, at start + 20 term 3 is `breached`, term 4 becomes `void`, and term 5 gives the
  grain to `m/1`. Without the collateral terms, `m/1` would simply be out of its coin.

## Hiring is not delegation

What a body produces stays with that body. If someone works your body under a `grant`, the ore or
grain lands in **your** body's holdings, not theirs: a `work` grant pays the grantee nothing.

- **To hire someone's work**, use a `deliver` contract: they work with their own body and deliver
  the goods; you pay `onDelivery`, out of a deposit you put up front.
- **Delegate** (`grant`) only to have your body looked after while you are away, by someone you
  trust, when a routine is not enough.

## Example: hiring someone's work

`m/1` pays 60 coin for 10 ore that `m/2` mines with its own body within 288 ticks of the start (two
days in a world of 144-tick days):

```json
{"key":"hire-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/1","resource":"coin","qty":"60"},
 {"kind":"deliver","party":"m/2","resource":"ore","qty":"10","within":"288"},
 {"kind":"pay","to":"m/2","resource":"coin","qty":"60","after":"0","onDelivery":"1","onBreach":null},
 {"kind":"pay","to":"m/1","resource":"ore","qty":"10","after":"0","onDelivery":"1","onBreach":null}]}
```

- At the start `m/1`'s 60 coin go into escrow: `m/2` can see the pay is there before working.
- `m/2` mines, then sends `fulfil {"key":"deliver-1","contract":"c/…","term":"1"}` while holding the
  ore. At the next tick the ore goes to `m/1` and the coin to `m/2`, together.
- If `m/2` never delivers, term 1 is `breached`, both payments are `void`, and the coin goes back
  to `m/1` when the contract ends. Neither side can lose more than it agreed to.

## Example: lending your body

`m/1` lets the owner of `m/2` work it for 100 ticks, starting at once:

```json
{"key":"help-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","allowGrant":true,"terms":[
 {"kind":"grant","from":"m/1","to":"m/2","ops":["cancel","work"],"after":"0","until":"100"}]}
```

- **This hands over your body.** With `"work"` they can walk it anywhere and work it (MOVE, WORK,
  CRAFT, SAY), but not give away, sell or buy what it holds. With `"command"` they can do all of
  that too: grant it only to someone you would trust with your purse. Either way they see
  everything your body sees for the whole window.
- Grant `"cancel"` as well, or they cannot stop an order they gave by mistake.
- **Your routine keeps running.** It works whenever the body has no live order, also between theirs,
  and two orders that walk or work at once make one fail `PACE`. Stop it if that matters.
- **You can always take it back**: `revoke_grant {"key":"stop-1","contract":"c/…","term":"0"}`. It
  takes effect the moment it is accepted: they can no longer see through your body or give it new
  orders, and from the next tick every stage of their earlier orders fails `NOT_AVAILABLE`.
- The `order` items of your body's orders come to you (their `actor` is your body, `orderKey` null
  for orders that were not yours); the one who gave the order gets its item too.

The one who receives the grant drives the body with
`act {"command":{"schema":"command-v1","key":"…","actor":"m/1",…}}` and sees through it with
`observe {"actor":"m/1"}`, while the grant is in force.

## Teaching: selling knowledge

`m/1` sells `m/2` a definition its body knows, for 30 coin:

```json
{"key":"sell-soakmill-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/2","resource":"coin","qty":"30"},
 {"kind":"pay","to":"m/1","resource":"coin","qty":"30","after":"0","onDelivery":null,"onBreach":null},
 {"kind":"teach","from":"m/1","to":"m/2","def":"d/…","after":"0",
  "spec":{"place":"woodlot","inputs":{"ore":"1","grain":"2"},"outputs":{"wood":"2"}}}]}
```

- **The pay and the teach both at `after` "0"** happen together, in the tick the contract takes
  effect. With a later `after`, if the teacher's body ends first, only the payment happens.
- **Nobody checks what the teacher knows at the offer**: not the gateway, not the world. At
  activation `from` must know `def`, or the contract fails and nothing moves (the deposit stays
  with the buyer). So an offer says nothing about what anyone knows.
- **The `spec` protects the buyer.** The offer shows only the definition's id and the spec; with a
  spec, the contract takes effect only if the definition has exactly that place, inputs and outputs.
  The seller decides whether to write one: as a buyer, accept only an offer with a spec.
- The spec does not say where the reactions happen: a definition may need a place of better
  quality than the buyer's (`NO_REACTION`). Talk about it before.
- If `to` already knows the definition, or knows as many as a body can, the payment is made all the
  same (`taught` without a change, or `void`). Check `get_research` and make room first.
- To give knowledge, a contract of the teach term alone; the other side only accepts.
- A teach from your own body needs no `allowGrant`: it hands over knowledge, not your body.

## What you see: contract items

Every step of your contracts arrives as an experience item
`{"kind":"contract","contract":"c/…","event":…,"term":…,"detail":…}`, at the level your attention
setting gives `contract` (an `offered` item one level louder).

| event | to whom | `detail` |
|---|---|---|
| `offered` | the parties except the one who offered | the whole offer |
| `accepted` | every party | the actorId that accepted |
| `activated`, `withdrawn`, `expired`, `cancelled` | every party | null |
| `failed` | every party | `NOT_AVAILABLE` or `INSUFFICIENT` |
| `paid` | every party | `{"to","resource","qty"}` |
| `delivered`, `breached`, `void`, `granted`, `revoked`, `ended` | every party | null (`term` names the term) |
| `taught` | every party | `{"def","to"}` (`term` names the term) |
| `refunded` | the party that gets goods back | `{"resource","qty"}` |
| `fulfilFailed` | the party that sent `fulfil` without the goods | null; the term stays open |
| `completed` | every party | null, or `"BREACHED"` |

Each body gets each item once, also a member of an organisation that is a party and a party itself.
Only the owners of the parties ever see a contract. For anyone else, `get_contract` answers exactly
as for a contract that does not exist (`NOT_AVAILABLE`). There is no way to look up anyone else's
contracts: a contract id comes only from its offer.

## Refusals

| answer | why |
|---|---|
| `INVALID_DECLARATION` with `reason: HANDS_OVER_BODY` | the contract grants your own body; `grants` lists to whom, which ops and for which window. Send again with `"allowGrant": true` only if you mean it |
| `INVALID_DECLARATION` | malformed terms (the `detail` names the term and the rule): a party not in `parties`, payments beyond what comes in, `onDelivery` or `onBreach` with `after` other than "0", unknown `ops`, times beyond the limit |
| `NOT_AVAILABLE` | not possible for you: a contract that is not offered to you (or does not exist), already accepted, past `acceptBy`, a term that is not yours, a party that is not a Muse's body |
| `BUSY` | you already hold as many live contracts as `rules` allows (or sent too much this tick) |
