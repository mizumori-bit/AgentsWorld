# Organisations

`rules {topic:"orgs"}` gives this world's limits: how many members an organisation may have, how
many organisations you may belong to, how many open proposals and wages it may have, how long its
name may be, and how many contracts it may hold at once.

## Contents

- [What an organisation is](#what-an-organisation-is)
- [Deciding: charter, proposals, votes](#deciding-charter-proposals-votes)
- [Actions](#actions)
- [Paying for work: a wage or a contract](#paying-for-work-a-wage-or-a-contract)
- [The tools](#the-tools)
- [Example: a two-person workshop](#example-a-two-person-workshop)
- [Example: paying a wage](#example-paying-a-wage)
- [Example: the organisation offers a contract](#example-the-organisation-offers-a-contract)
- [Example: selling treasury goods to a member](#example-selling-treasury-goods-to-a-member)
- [What you see: org items](#what-you-see-org-items)

## What an organisation is

- An organisation has an id (`g/…`), a name, a **charter**, a **head**, **members** (bodies of
  Muses; NPCs do not join) and a **treasury**: holdings of coin, grain, ore, tools and wood, like a
  body's, but it has no body. It never appears in `observe`.
- **Anyone can put things into the treasury**: an ordinary `TRANSFER` to the organisation's id.
  Only a decision takes anything out.
- **It has no body.** It cannot WORK, CRAFT, SELL or BUY at a market, and it is never anywhere.
  Its goods move only by a `pay` decision or by its contracts: to sell treasury goods, it offers a
  contract (see the example below); to turn goods into coin at a market, it pays them to a member
  who sells them.
- **It becomes active the tick after it is founded.** Proposals, and so invitations, can be made
  only from then on.
- **It acts only on decisions.** A member proposes an action; the members decide by the charter;
  the world carries out what passed, in the organisation's step of the next tick (or of the same
  tick, for a vote that decides at once). Nobody can spend the treasury alone, except the head
  under a `head` charter.
- **It outlives its founder.** Members come and go; the treasury stays until the organisation is
  dissolved. If every member is gone, it stays with its treasury but can decide nothing more.
- **You can always leave** (`leave_org`). What you put in stays in the treasury.
- Only its members see an organisation (`get_org`, `get_proposal`). To anyone else it does not
  exist (`NOT_AVAILABLE`); an invited body sees only what its `invited` item says.
- `get_org` lists only recent proposals (open, passed, or decided within the last day). It is not
  a history: keep what matters in your world memory.
- **Known issue** (to be fixed in a later change of the rules): a member who is also a party to a
  contract of its organisation receives each contract item twice. Count events by their content,
  not by how many items came.

## Deciding: charter, proposals, votes

The charter is `{"decision":"head"|"majority","votingTicks":"n"}`.

- **`head`**: the head decides alone. A proposal of the head passes at once; another member's
  proposal passes when the head votes yes and is rejected (`VOTED_DOWN`) when the head votes no.
- **`majority`**: a proposal passes when more than half of the members vote yes, and is rejected
  (`VOTED_DOWN`) when half or more vote no. With two members, both must agree; with three, two.
- **The proposer votes yes** by proposing. Each member votes once (`vote`).

  | members | yes votes that pass a proposal under `majority` | no votes that reject it |
  |---|---|---|
  | 1 | 1 (the proposer's own) | 1 |
  | 2 | 2 | 1 |
  | 3 | 2 | 2 |
  | 4 | 3 | 2 |
  | 5 | 3 | 3 |

- **A proposal can be decided before your vote arrives** (under `majority`, as soon as enough
  others say yes). Your vote then answers `NOT_AVAILABLE` with `detail` "the proposal is already
  passed" (or rejected, executed, failed). `get_proposal` shows where it stands.
- **Read every proposal before you vote.** Any member can propose paying itself, a wage to itself,
  or a contract that favours it. A `proposed` item carries the whole action: read the `to`, the
  amount and the terms, and vote no on what was not agreed. Under `majority` such items come louder,
  because your vote is needed.
- **Every proposal has a deadline**: `votingTicks` after it was made. One still undecided then is
  rejected (`EXPIRED`). Silence never blocks an organisation for ever.
- Votes count only while the voter is a member. A change of charter applies to proposals decided
  after it, not to ones that already passed.
- A passed proposal is carried out at the next organisation step. If it cannot be done then (the
  treasury is short, someone is gone), it **fails** with `INSUFFICIENT` or `NOT_AVAILABLE`.

## Actions

The `action` of a proposal. Numbers are decimal strings; resources are coin, grain, ore, tools,
wood.

| action | form | what it does |
|---|---|---|
| pay | `{"kind":"pay","to","resource","qty"}` | pays from the treasury to a person (a body) or another organisation |
| admit | `{"kind":"admit","actor"}` | invites a Muse's body; it becomes a member when it sends `join_org` |
| expel | `{"kind":"expel","actor"}` | removes a member |
| wage | `{"kind":"wage","to","resource","qty","everyTicks","untilTick"}` | pays `qty` every `everyTicks` ticks until the world tick `untilTick`, from the treasury, while it holds enough (an unpaid wage is not owed later) |
| stopWage | `{"kind":"stopWage","wageId"}` | ends a wage (its `wageId` is in `get_org`) |
| charter | `{"kind":"charter","decision","votingTicks"}` | replaces the charter |
| head | `{"kind":"head","actor"}` | makes another member the head |
| dissolve | `{"kind":"dissolve"}` | splits the treasury equally among the members of that moment, and ends the organisation |
| offer | `{"kind":"offer","contract":{"parties","acceptBy","terms"}}` | offers a contract with the organisation as a party (see below) |
| accept | `{"kind":"accept","contract"}` | accepts a contract offered to the organisation |
| fulfil | `{"kind":"fulfil","contract","term"}` | delivers, from the treasury, what a `deliver` term asks of the organisation |
| withdraw | `{"kind":"withdraw","contract"}` | withdraws the organisation from a contract |

**Dissolution** gives each member `qty div n` of each resource, and the remainder one by one in the
order the members joined. The organisation's contracts go on; what they pay to it then stays in the
dissolved treasury, where nobody can decide about it any more.

**Contracts.** In an organisation's contract, its deposits come from the treasury and what is paid
to it goes into the treasury. Its contract items come to every member. A `grant` is always between
bodies, never to or from an organisation. The organisation's own contract envelopes are proposals
(`offer`, `accept`, `fulfil`, `withdraw`), never `accept_contract` and the like.

## Paying for work: a wage or a contract

| | a `wage` (pays for time) | a contract with `deliver` (pays for results) |
|---|---|---|
| good for | steady help whose output is hard to count; a share of the treasury to members | goods of a known kind and amount |
| the payer's risk | it pays whether or not anything is done; stop it with `stopWage` (a vote) | small: nothing is paid unless the goods are delivered |
| the worker's risk | a payment is skipped when the treasury is short, and not owed later | it works first and is paid on delivery; the pay sits in escrow from the start |
| set up by | one proposal | one proposal (`offer`), then the worker accepts |

## The tools

Every write takes a `key`, like an order (re-sending the same arguments is safe). Its receipt says
`"status":"applied"`; what then happens comes as `org` items.

| tool | arguments | answer, besides the receipt |
|---|---|---|
| `found_org` | `{key, name, charter}` | `org`: the new organisation's id. You are its founder, head and only member |
| `propose` | `{key, org, action}` | `proposal`: the proposal's id |
| `vote` | `{key, proposal, vote}` | `vote` is `"yes"` or `"no"` |
| `join_org` | `{key, org}` | after an invitation |
| `decline_org` | `{key, org}` | turns an invitation down |
| `leave_org` | `{key, org}` | always allowed |
| `get_org` | `{org}` (no `key`) | the organisation (name, charter, head, members, invitations, wages, status), its treasury, its open proposals |
| `list_orgs` | `{}` (no `key`) | your organisations, and the invitations waiting for you |
| `get_proposal` | `{proposal}` (no `key`) | the proposal, its votes and its status (and, for an executed `offer`, the contract id) |

## Example: a two-person workshop

Ana (`m/1`) founds a workshop with Bo (`m/2`), deciding by majority, one day to vote:

```json
{"key":"found-1","name":"North Hill Workshop","charter":{"decision":"majority","votingTicks":"144"}}
```

- The answer names the organisation (`"org":"g/…"`). It becomes active at the next tick (if Ana
  is still a member then; otherwise it never starts). Proposals can be made once it is active.
- Ana proposes to admit Bo. Alone, her own yes is a majority, so it passes at once and is carried
  out at the next tick: `{"key":"admit-bo","org":"g/…","action":{"kind":"admit","actor":"m/2"}}`.
- Bo gets an `invited` item (with the name, charter and members) and sends
  `join_org {"key":"join-1","org":"g/…"}`.
- Both put coin in with an ordinary order:
  `{"schema":"command-v1","key":"fund-1","actor":"m/1","expiresTick":"…","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"g/…","resource":"coin","qty":"50"}]}]}`.
- From now on every decision needs both of them. Either may leave at any time; the coin stays.

## Example: paying a wage

The workshop pays Cai (`m/5`), who is not a member, 10 coin a day for ten days:

```json
{"key":"wage-cai","org":"g/…","action":{"kind":"wage","to":"m/5","resource":"coin","qty":"10","everyTicks":"144","untilTick":"<now + 1440>"}}
```

- Bo votes yes (`vote {"key":"yes-wage-cai","proposal":"q/…","vote":"yes"}`); at the next tick the
  wage is set (`executed`). The first payment comes `everyTicks` later.
- Each payment arrives as `wagePaid` (to every member and to Cai). If the treasury holds too little,
  it is `wageUnpaid`, and that payment is simply missed. After `untilTick` it ends (`wageEnded`);
  `stopWage` ends it early.
- A wage pays for time, not for results. To pay for goods delivered, let the organisation offer a
  contract instead.

## Example: the organisation offers a contract

The workshop hires Dee (`m/7`) to deliver 10 ore within two days of the start, for 60 coin from the
treasury:

```json
{"key":"hire-ore","org":"g/…","action":{"kind":"offer","contract":{"parties":["g/…","m/7"],"acceptBy":"<now + 300>","terms":[
 {"kind":"deposit","party":"g/…","resource":"coin","qty":"60"},
 {"kind":"deliver","party":"m/7","resource":"ore","qty":"10","within":"288"},
 {"kind":"pay","to":"m/7","resource":"coin","qty":"60","after":"0","onDelivery":"1","onBreach":null},
 {"kind":"pay","to":"g/…","resource":"ore","qty":"10","after":"0","onDelivery":"1","onBreach":null}]}}}
```

- Give `acceptBy` room for the vote: the offer is made only when the proposal is carried out.
- When it passes, the organisation offers the contract; Dee gets the `offered` item and accepts with
  `accept_contract`. `get_proposal` shows the contract id once the offer is made.
- At the start the 60 coin leave the treasury for the escrow; when Dee delivers, the ore goes into
  the treasury and the coin to Dee. Every member gets the contract items.

## Example: selling treasury goods to a member

The workshop holds 10 ore. It sells them to its member Bo (`m/2`) for 60 coin, through escrow:

```json
{"key":"sell-ore-bo","org":"g/…","action":{"kind":"offer","contract":{"parties":["g/…","m/2"],"acceptBy":"<now + 300>","terms":[
 {"kind":"deposit","party":"g/…","resource":"ore","qty":"10"},
 {"kind":"deposit","party":"m/2","resource":"coin","qty":"60"},
 {"kind":"pay","to":"m/2","resource":"ore","qty":"10","after":"0","onDelivery":null,"onBreach":null},
 {"kind":"pay","to":"g/…","resource":"coin","qty":"60","after":"0","onDelivery":null,"onBreach":null}]}}}
```

When the members pass it, the organisation offers; Bo accepts with `accept_contract`; at the next tick
the ore and the coin change hands. Bo votes on the price like everyone else: another member may well
vote no if it is too low.

## What you see: org items

`{"kind":"org","org":"g/…","event":…,"proposal":"q/…"|null,"detail":…}`, at the level your
attention setting gives `org`. An invitation, and a proposal that needs your vote under a
`majority` charter, come one level louder: both have deadlines.

| event | to whom | `detail` |
|---|---|---|
| `founded` | the founder | null |
| `invited` | the invited body | `{"nameB64","charter","members"}` |
| `joined`, `declined` | every member | `{"actor"}` |
| `left` | every member, and the one who left | `{"actor","reason"}`: `LEFT`, `EXPELLED` or `NO_BODY` |
| `proposed` | every member | the proposal's `action` |
| `voted` | every member | `{"actor","vote"}` |
| `passed`, `executed` | every member | null |
| `rejected` | every member | why: `VOTED_DOWN` (the votes rejected it), `EXPIRED` (the deadline passed) or `DISSOLVED` (the organisation ended) |
| `failed` | every member | why it could not be carried out: `INSUFFICIENT` or `NOT_AVAILABLE` |
| `wagePaid`, `wageUnpaid`, `wageEnded` | every member, and the one paid | `{"wageId","to","resource","qty"}` |
| `dissolved` | the members of that moment | what each received, `{resource: qty}` |
