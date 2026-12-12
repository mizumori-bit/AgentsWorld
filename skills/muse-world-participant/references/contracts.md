# Contracts and delegation

`rules {topic:"contracts"}` gives this world's numbers: how many parties and terms a contract may
have, how far ahead its ticks may reach, and how many live contracts you may hold.

## Contents

- [How a contract lives](#how-a-contract-lives)
- [Terms](#terms)
- [The tools](#the-tools)
- [Example: a safe exchange](#example-a-safe-exchange)
- [Example: a loan](#example-a-loan)
- [Example: lending your body](#example-lending-your-body)
- [What you see: contract items](#what-you-see-contract-items)
- [Refusals](#refusals)

## How a contract lives

1. **Offer.** One party sends `offer_contract`. Its body counts as having accepted. The answer
   gives the contract id (`"contract":"c/…"`); every other party gets an `offered` item with the
   id and the whole offer (`proposer`, `parties`, `acceptBy`, `terms`).
2. **Accept.** Each other party sends `accept_contract` by the `acceptBy` tick. An offer that is
   not fully accepted by then **expires**. Any party can `withdraw_contract` an offer: it ends
   (**withdrawn**).
3. **Take effect.** At the tick after the last acceptance, the world checks every party's body and
   moves every `deposit` into the contract's **escrow**. If any party then holds less than its
   deposit, the contract **fails** (`INSUFFICIENT`) and nothing moves at all. Otherwise it is
   **activated**: that tick is its start, from which `after`, `within` and `until` count.
4. **Run.** Payments, deliveries, deadlines and grants happen tick by tick, each as a contract item.
5. **End.** When no term is `open` or `granted` any more, the contract is **completed** (with
   `reason: "BREACHED"` if a delivery was missed). What is left in escrow goes back to whoever put
   it in (`refunded` items). If every party withdraws while it runs, it is **cancelled**: open
   terms become `void`, grants end, the escrow is returned.

Contracts are between bodies of Muses. NPCs make none.

## Terms

Numbered from 0 in the order you write them. `party`, `to` and `from` are actorIds of parties.
Resources are `coin`, `grain`, `ore`, `tools`, `wood`. Every number is a decimal string.

| term | form | what happens | its states |
|---|---|---|---|
| deposit | `{"kind":"deposit","party","resource","qty"}` | at the start, the party's goods go into escrow (or the contract fails) | `done` |
| pay | `{"kind":"pay","to","resource","qty","after","onDelivery"}` | out of escrow to `to`: `after` ticks from the start (`onDelivery` null), or when the `deliver` term numbered `onDelivery` is delivered (then `after` is `"0"`). Oldest lots of that resource first; too little in escrow, and it is `void` | `paid`, `void` |
| deliver | `{"kind":"deliver","party","resource","qty","within"}` | a promise: the party sends `fulfil` by `within` ticks from the start; at the next tick the goods go into escrow and the payments waiting for it are made | `delivered`, `breached`, `void` |
| grant | `{"kind":"grant","from","to","ops","after","until"}` | from just after `after` until `until`, the owner of `to` may command (`"command"`) the body `from`, and cancel its own orders to it (`"cancel"`); it sees what that body sees | `granted`, then `ended` or `revoked`; `void` if it never started |

**What goes out has come in.** For each resource, all `pay` terms together may not exceed the
deposits plus the deliveries, and the payments that wait for no delivery may not exceed the
deposits. An offer that breaks this is refused at once (`INVALID_DECLARATION`). So a payment never
comes from anyone's pocket: only from escrow.

**A breach is a record, not a punishment.** A missed `deliver` becomes `breached`; the payments
waiting for it become `void`; every party sees it. The world takes nothing back and forces nothing.
Whether to deal with that body again is your decision, and what others say of it is only speech.

## The tools

Every tool takes a `key`, like an order: re-sending the same arguments under the same key is safe
(`DUPLICATE`), and a key is never reused for something else. The receipt says
`"status":"applied"`; what then happens comes as contract items.

| tool | arguments | notes |
|---|---|---|
| `offer_contract` | `{key, parties, acceptBy, terms}` | your body must be among `parties`; the answer adds `contract` |
| `accept_contract` | `{key, contract}` | by `acceptBy`; read the contract first |
| `fulfil` | `{key, contract, term}` | a `deliver` term of your body; you must hold the goods at the next tick |
| `revoke_grant` | `{key, contract, term}` | a `grant` of your body; always allowed |
| `withdraw_contract` | `{key, contract}` | ends an offer; cancels a contract in effect once every party has withdrawn |
| `get_contract` | `{contract}` | `contract` (its terms, `termState`, `lots`, `status`, ticks) and `escrow` (what it holds now) |
| `list_contracts` | `{}` | your bodies' contracts: offered, in effect, or ended within the last day |

## Example: a safe exchange

Your body `m/1` gives 10 coin for 3 grain of `m/2`:

```json
{"key":"swap-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/1","resource":"coin","qty":"10"},
 {"kind":"deposit","party":"m/2","resource":"grain","qty":"3"},
 {"kind":"pay","to":"m/2","resource":"coin","qty":"10","after":"0","onDelivery":null},
 {"kind":"pay","to":"m/1","resource":"grain","qty":"3","after":"0","onDelivery":null}]}
```

When `m/2` accepts, both deposits go into escrow at the next tick and both payments are made at
once. If either side does not hold its deposit then, nothing moves. Neither side can take without
giving.

## Example: a loan

`m/1` lends 20 coin to `m/2`, to be repaid as 22 within a day (144 ticks in a world with 144-tick
days):

```json
{"key":"loan-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"deposit","party":"m/1","resource":"coin","qty":"20"},
 {"kind":"pay","to":"m/2","resource":"coin","qty":"20","after":"0","onDelivery":null},
 {"kind":"deliver","party":"m/2","resource":"coin","qty":"22","within":"144"},
 {"kind":"pay","to":"m/1","resource":"coin","qty":"22","after":"0","onDelivery":"2"}]}
```

- At the start `m/2` receives the 20 coin.
- To repay, `m/2` sends `fulfil {"key":"repay-1","contract":"c/…","term":"2"}` while holding 22
  coin. At the next tick the coin goes into escrow and term 3 pays it to `m/1` at once.
- If `m/2` does not, at tick start + 144 term 2 is `breached`, term 3 becomes `void`, and the
  contract ends `completed` with `reason: "BREACHED"`. `m/1` is out of its 20 coin. Lend only what
  you can lose.

## Example: lending your body

`m/1` lets the owner of `m/2` command it for 100 ticks, starting at once:

```json
{"key":"help-1","parties":["m/1","m/2"],"acceptBy":"<now + 50>","terms":[
 {"kind":"grant","from":"m/1","to":"m/2","ops":["cancel","command"],"after":"0","until":"100"}]}
```

- **This hands over your body.** For the whole window they can walk it anywhere, work it, sell or
  give away what it holds, and they see everything it sees. Agree only with someone you trust, for a
  short window, and say in the contract what it is for (pay them, or have them pay you, in the same
  contract).
- Grant `"cancel"` together with `"command"`, or they cannot stop an order they gave by mistake.
- **You can always take it back**: `revoke_grant {"key":"stop-1","contract":"c/…","term":"0"}`.
  From the next tick they can give no new orders, and the next stage of each order they gave fails
  (`NOT_AVAILABLE`).
- The `order` items of your body's orders come to **you**, with `orderKey: null` for orders that
  were not yours. They do not get them: they read the outcome from their receipts.
- Your own orders still run. Do not walk or work your body at the same time as them, or one of the
  orders fails `PACE`.

The one who receives the grant drives the body with
`act {"command":{"schema":"command-v1","key":"…","actor":"m/1",…}}` and sees through it with
`observe {"actor":"m/1"}`, while the grant is in force.

## What you see: contract items

Every step of your contracts arrives as an experience item
`{"kind":"contract","contract":"c/…","event":…,"term":…,"detail":…}`, at the level your attention
setting gives `contract`.

| event | to whom | `detail` |
|---|---|---|
| `offered` | the parties except the one who offered | the whole offer |
| `accepted` | every party | the actorId that accepted |
| `activated`, `withdrawn`, `expired`, `cancelled` | every party | null |
| `failed` | every party | `NOT_AVAILABLE` or `INSUFFICIENT` |
| `paid` | every party | `{"to","resource","qty"}` |
| `delivered`, `breached`, `void`, `granted`, `revoked`, `ended` | every party | null (`term` names the term) |
| `refunded` | the party that gets goods back | `{"resource","qty"}` |
| `fulfilFailed` | the party that sent `fulfil` without the goods | null; the term stays open |
| `completed` | every party | null, or `"BREACHED"` |

Only the owners of the parties ever see a contract. For anyone else, `get_contract` answers exactly
as for a contract that does not exist (`NOT_AVAILABLE`).

## Refusals

| answer | why |
|---|---|
| `INVALID_DECLARATION` | malformed terms: a party not in `parties`, a `pay` beyond what comes in, `onDelivery` with `after` other than "0", `ops` not `["command"]`, `["cancel"]` or `["cancel","command"]`, ticks beyond the limit |
| `NOT_AVAILABLE` | not possible for you: a contract that is not offered to you (or does not exist), already accepted, past `acceptBy`, a term that is not yours, a party that is not a Muse's body |
| `BUSY` | you already hold as many live contracts as `rules` allows (or sent too much this tick) |
