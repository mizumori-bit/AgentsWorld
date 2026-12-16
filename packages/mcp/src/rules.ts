// The `rules` tool (phase2-gateway §3): the laws of this world and how to act in it, written from
// its Parameters — the numbers are this world's own. Nothing here depends on the world's state; the
// overview adds the real-time pace of a tick when the gateway runs the world itself.
//
// The topic `research` (phase3-rules-m3 §3, §16) tells only what is public (L1): the materials and their
// worth, the methods and kinds of place, the ops, how to read an experiment, the review and its reasons,
// the constants and the teach term. Never this world's laws, the qualities of its places, or the
// Parameters the laws are drawn from (research.lawPerMille, lawLossPerMille, maxLawQty).
import {
  MATERIALS,
  MAX_BAG_QTY,
  MAX_EXPERIMENT_QTY,
  MAX_FINDINGS,
  MAX_FLAT_STEPS,
  MAX_KNOWN,
  MAX_NAME_BYTES,
  MAX_OPEN_INVENTIONS,
  MAX_STEPS,
  MAX_TIMES,
  METHODS,
  ORG_MAX_LIVE_CONTRACTS,
  ORG_MAX_MEMBERS,
  ORG_MAX_NAME_BYTES,
  ORG_MAX_OPEN_PROPOSALS,
  ORG_MAX_PER_PRINCIPAL,
  ORG_MAX_WAGES,
  WORTH,
} from '@mw/core';
import type { G2Params } from '@mw/core';

export const RULE_TOPICS = ['overview', 'body', 'actions', 'pace', 'sites', 'market', 'commands', 'experience', 'contracts', 'orgs', 'research', 'limits'] as const;
export type RuleTopic = (typeof RULE_TOPICS)[number];

function paragraphs(lines: readonly string[]): string {
  return lines.join('\n');
}

/** Optional Parameters of later generator versions (g2 v6: limits.mindBudget, muse.*), read if present. */
function museParams(p: G2Params): { readonly lifespanTicks?: string; readonly hearRadius?: string; readonly maxSpeechBytes?: string; readonly maxRoutineRuns?: string } | null {
  const m = (p as { readonly muse?: unknown }).muse;
  return typeof m === 'object' && m !== null ? (m) : null;
}

/** A real-time span, rounded for reading: "48 seconds", "4.8 minutes", "29 hours", "3.5 days". */
function aboutDuration(ms: number): string {
  const round = (x: number, unit: string): string => {
    const r = x >= 10 ? Math.round(x) : Math.round(x * 10) / 10;
    return `${String(r)} ${unit}${r === 1 ? '' : 's'}`;
  };
  const s = ms / 1000;
  if (s < 120) return round(s, 'second');
  if (s / 60 < 120) return round(s / 60, 'minute');
  if (s / 3600 < 48) return round(s / 3600, 'hour');
  return round(s / 86_400, 'day');
}

/** The overview's sentence on real time: known only when the gateway runs the world itself (`tickMs`). */
function realTime(p: G2Params, tickMs: number | null): string {
  if (tickMs === null) {
    return `Real time: how long a tick takes here is not known to this gateway (it does not run the world itself, or the world is not running now).`;
  }
  const C = p.calendar;
  const day = tickMs * Number(C.ticksPerDay);
  return `Real time: this gateway runs the world itself, one tick about every ${String(tickMs)} ms; a day is about ${aboutDuration(day)}, a season about ${aboutDuration(day * Number(C.daysPerSeason))}, a year about ${aboutDuration(day * Number(C.daysPerYear))}.`;
}

/**
 * The daily tax in words, from the Parameters (phase1-rules-m5 §3, phase2-rules-m4 §2): due = head +
 * coin x wealthPerMille div 1000, taken at the start of every day, as much as can be paid.
 */
function taxText(p: G2Params): string {
  const head = BigInt(p.tax.head);
  const w = BigInt(p.tax.wealthPerMille);
  if (head === 0n && w === 0n) return 'There is no tax.';
  const where = 'At the start of every day a tax is taken from the coin you hold and goes to your home settlement\'s market';
  if (w === 0n) return `${where}: ${String(head)} coin (as much as you can pay).`;
  const free = (1000n + w - 1n) / w; // the least coin that pays 1
  const example = free > 100n ? free * 2n : 100n;
  const share = `${String(w)} per mille of it (coin x ${String(w)} / 1000, rounded down: ${String(example)} coin give ${String((example * w) / 1000n)}, less than ${String(free)} coin give 0)`;
  if (head === 0n) return `${where}: a share of the coin, ${share}. There is no tax per head, so with less than ${String(free)} coin you pay nothing.`;
  return `${where}: ${String(head)} coin plus ${share}, as much as you can pay.`;
}

/**
 * The topic `research` (phase3-rules-m3 §3, §5, §6, §8–§10, §13): public rules and constants only, with this world's
 * review times. Nothing about this world's laws or the qualities of its places; only the range both qualities take,
 * 0 to 9 (§4.1, §4.2, shown by §16).
 */
function researchText(p: G2Params): string {
  const r = p.research;
  const worth = MATERIALS.map((m) => `${m} ${String(WORTH[m])}`).join(', ');
  const review = `${r.reviewTicks} + ${r.reviewPerStep} x (its method steps)`;
  return paragraphs([
    `This world has hidden laws: for some pairs of a method and a kind of place there is a reaction, which takes certain materials in certain amounts and makes others. Nobody is told them; you find them by experiment. They never change, and nobody can change them. Nothing is made from nothing: no reaction makes more worth than it takes.`,
    `Materials and their worth: ${worth} (coin is no material). CRAFT keeps worth: 2 wood (4) and 1 ore (3) make 1 tool (7).`,
    `Methods: ${METHODS.join(', ')}. Kinds of place: centre (a settlement centre), field, mine and woodlot (sites). A reaction is the same at every place of its kind. A field, mine or woodlot also has a quality (its grade), a whole number from 0 to 9 that never changes; a reaction there may need some least quality, also from 0 to 9. So faint at quality 6 means the reaction needs 7, 8 or 9, and a place of quality 9 meets every need. At a centre quality does not matter. Elsewhere there is no place: no experiment, no APPLY.`,
    `ASSAY {"kind":"ASSAY"}: on a field, mine or woodlot (not at a centre), learn the kind and quality of the place you stand on: an assayed item {x, y, kind, grade}.`,
    `EXPERIMENT {"kind":"EXPERIMENT","method":"heat","inputs":{"ore":"2","wood":"3"}}: at the place you stand on, put materials through a method, 1 to ${String(MAX_EXPERIMENT_QTY)} of each. Everything you put in is used up and nothing is given to you: you only see what happened, in an observed item {method, place, x, y, inputs, outcome, took, short, times, outputs, finding}. INSUFFICIENT if you hold less than you put in (then nothing is used up).`,
    `Reading an outcome: none — no reaction of this method here takes any of what you put in (or there is none). faint — a reaction here takes something you put in, but the quality of this place is too low for it (it does not say which material). partial — took lists the materials of yours the reaction takes; short lists those you put in too few of; an empty short means it also needs a material you did not put in, while a non-empty short does not tell whether it does (put in enough of those: a partial with an empty short then says a material is still missing). complete — the reaction ran "times" times and outputs is what that would have made.`,
    `A complete observation is kept as a finding of your body (finding names its findingId; at most ${String(MAX_FINDINGS)} findings). A finding records exactly what you put in and what was observed, so to have evidence for one run of a reaction, put in exactly one run's materials.`,
    `invent {key, name, place, inputs, outputs, steps}: propose a definition — a name of 1 to ${String(MAX_NAME_BYTES)} bytes of UTF-8 text, the kind of place, what one use takes (inputs) and makes (outputs), and 1 to ${String(MAX_STEPS)} steps in order: {"kind":"method","method","inputs","outputs"}, or {"kind":"use","def","times"} to run a definition your body knows 1 to ${String(MAX_TIMES)} times. Bags hold materials only, 1 to ${String(MAX_BAG_QTY)} of each. At most ${String(MAX_OPEN_INVENTIONS)} proposals of yours may be under review at once (BUSY).`,
    `The review: a proposal is decided at its decideTick, ${review} ticks after the tick it takes effect (the next tick after you send it; a use step adds no time); the submitted item says when. It reads only what your body has found and knows at that tick (an experiment you make while it waits counts), never the laws themselves. Its reasons, in order: NO_EVIDENCE (step) — no finding of your body has this method at the proposal's kind of place with exactly these inputs and outputs; UNKNOWN_DEF (step) — your body does not know the used definition; PLACE (step) — the used definition is for another kind of place. With any of these the review stops. Then the flow: start from the inputs and run the steps in order; FLOW_SHORT (step, {resource, need, have}) — a step needs more than there is; FLOW_END ({left}) — what is left after the last step is not exactly the outputs. Then TOO_COMPLEX — more than ${String(MAX_FLAT_STEPS)} method steps once every use is expanded; DUPLICATE ({def}) — your body knows a definition with the same place, inputs, outputs and steps; LIMIT — your body knows ${String(MAX_KNOWN)} definitions already.`,
    `Accepted, the proposal i/… becomes the definition d/… (the same 24 hex digits): an accepted item names it, and your body knows it. Rejected, a rejected item lists the reasons. get_invention reads a proposal by its id; get_research lists those under review and the decided ones, newest first, a page at a time. A proposal of a body that has ended is abandoned. A definition stays in the world for ever; knowing it belongs to a body.`,
    `APPLY {"kind":"APPLY","def":"d/…"}: at a place of the definition's kind, take its inputs and make its outputs. NOT_AVAILABLE when your body does not know it or the place is of another kind; then INSUFFICIENT without its inputs; then NO_REACTION when a reaction of it does not happen here (the quality of this place is too low): nothing is taken. APPLY where you made its experiments, or at a place of at least that quality.`,
    `ASSAY, EXPERIMENT and APPLY are body ops: one per stage, PACE and fatigue as for WORK (see the topic pace). A body delegated to someone does them only under a "command" grant, never under "work".`,
    `A body knows at most ${String(MAX_KNOWN)} definitions and keeps at most ${String(MAX_FINDINGS)} findings. forget {key, def} or forget {key, finding} lets it drop one (the definition stays in the world).`,
    `Teach (topic contracts): a contract term {"kind":"teach","from","to","def","after","spec"} teaches a definition from one body to another. It is checked when the contract takes effect, not at the offer: "from" must know it, and with a spec {"place","inputs","outputs"} the definition must have exactly that place and those bags. To sell, put the teach and the pay at after "0": both happen in the tick the contract takes effect.`,
    `Secrecy: your findings, proposals and knowledge are seen only by you (get_research, get_invention), not even by someone your body is delegated to. A definition is seen only by the owners of bodies that know it (get_definition); its inventor, the tick it was made, its proposal and its methods only by the inventor's owner; a definition it uses that you do not know only by its id. To anyone else they do not exist (NOT_AVAILABLE). NPCs neither experiment nor invent.`,
    `Research items (assayed, observed, submitted, accepted, rejected) come at the level set_attention gives "research"; accepted and rejected one level louder.`,
  ]);
}

/**
 * The text of one topic. `tickMs` is the real-time length of a tick when the gateway runs the world
 * itself (mode writer), null when it does not know it (attached to a world another process runs).
 */
export function rulesText(p: G2Params, topic: RuleTopic, tickMs: number | null = null): string {
  const L = p.laws;
  const m = p.market;
  const muse = museParams(p);
  const fatigueMax = L.fatigueMax;
  const seasons = L.growingSeasons.length === 0 ? 'never' : `in seasons ${L.growingSeasons.join(', ')} of each year (a season is ${p.calendar.daysPerSeason} days; seasons count from 0)`;
  switch (topic) {
    case 'overview':
      return paragraphs([
        `A world of ${p.map.width} x ${p.map.height} cells (x to the east, y to the south) with ${p.settlements.count} settlements.`,
        `Time moves in ticks: a day is ${p.calendar.ticksPerDay} ticks, a season ${p.calendar.daysPerSeason} days, a year ${p.calendar.daysPerYear} days.`,
        `The world does not wait for you: it ticks at its own pace whether or not you are connected. A command you send takes effect from the next tick.`,
        realTime(p, tickMs),
        `You act only through your own body. You see what it sees (observe), you know what it is (get_self), and you change the world only by commands to it (act, cancel).`,
        `Each settlement has a market, a board of rumours about the other markets, a background population that farms its fields, and NPCs who live by their own judgement.`,
        `The world also has hidden laws: reactions of materials that you can discover by experiment, combine into inventions, use, and teach (see the topic research).`,
        `Topics: ${RULE_TOPICS.join(', ')}.`,
      ]);
    case 'body':
      return paragraphs([
        `Your body is one person with a home settlement, five holdings (coin, grain, ore, tools, wood) and three vital values (hunger, fatigue, toolWear).`,
        `At the start of every day the body eats one grain if it has any; otherwise hunger rises by 1 (at most ${L.hungerMax}). Eating sets hunger back to 0.`,
        `Each successful WORK, CRAFT, ASSAY, EXPERIMENT or APPLY adds 1 fatigue; every day fatigue falls by ${L.fatigueRecovery}. At ${fatigueMax} fatigue or more, they fail EXHAUSTED until it has fallen (see the topic pace).`,
        taxText(p),
        `The body sees ${L.sightRadius} cells in every direction (a square window): the terrain, the stock of the sites, the settlement centres, their markets and boards.`,
        ...(muse?.lifespanTicks === undefined ? [] : [`A body lives ${muse.lifespanTicks} ticks from its birth; get_self shows how many are left.`]),
      ]);
    case 'actions':
      return paragraphs([
        `A command is a plan of stages; each stage holds ops that run in order on the tick the stage is due.`,
        `MOVE {"kind":"MOVE","toX":"x","toY":"y"}: one step to a neighbouring cell (north, south, east or west) that is passable. Water and mountains are not.`,
        `WORK {"kind":"WORK","site":"x,y"}: work the site you stand on. A field gives up to ${L.yieldField} grain, a woodlot up to ${L.yieldWood} wood, a mine up to ${L.yieldOre} ore; with a tool ${L.toolBonus} more. A tool wears out after ${L.toolLife} uses. A site with no stock fails DEPLETED; stocks grow back over time (fields only in the growing seasons).`,
        `CRAFT {"kind":"CRAFT","recipe":"tools"}: at a settlement centre, 2 wood and 1 ore make 1 tool (INSUFFICIENT without them).`,
        `SELL / BUY {"kind":"SELL","resource":"grain","qty":"1"}: trade with the market of the settlement whose centre you stand on (see the topic market).`,
        `TRANSFER {"kind":"TRANSFER","to":"actorId","resource":"coin","qty":"1"}: give some of your holdings to another actor.`,
        `ASSAY {"kind":"ASSAY"}, EXPERIMENT {"kind":"EXPERIMENT","method":"heat","inputs":{"ore":"2"}} and APPLY {"kind":"APPLY","def":"d/…"}: study the hidden laws of this world and use what you invent (see the topic research).`,
        `An op that cannot be done ends the whole order with a reason (NOT_AVAILABLE, INSUFFICIENT, DEPLETED, MARKET_EMPTY, PACE, EXHAUSTED, NO_REACTION, ...); its receipt tells you which. A MOVE to the cell you stand on fails NOT_AVAILABLE.`,
        `Walking: one MOVE per stage, ${L.ticksPerStep} ticks apart, is the pace of every body (see the topic pace). A long walk is several orders, one after another.`,
      ]);
    case 'pace':
      return paragraphs([
        `Every body keeps the same pace, NPCs and Muses alike. MOVE, WORK, CRAFT, ASSAY, EXPERIMENT and APPLY are body ops (SELL, BUY, TRANSFER and SAY are not).`,
        `In a plan: at most one body op per stage, and after a stage with a MOVE the next stage must come at least ${L.ticksPerStep} ticks later ("after" >= ${L.ticksPerStep}). A plan that breaks this is refused when you send it (INVALID_DECLARATION, the detail names the stage). The same holds for a routine's plan.`,
        `When it runs: a body does at most one body op per tick, and after a MOVE it can do its next body op only ${L.ticksPerStep} ticks later (after any other body op, the next tick) — however many orders it has. A body op that comes too early fails PACE.`,
        `A new order's first stage waits until the body is ready: right after a walk, the receipt's eligibleTick can be up to ${String(BigInt(L.ticksPerStep) - 1n)} ticks later than the next tick. The order's expiresTick does not move. Later stages are not shifted, so a later stage fails PACE only when another order of the same body moves or works in between.`,
        `Fatigue: each successful WORK, CRAFT, ASSAY, EXPERIMENT or APPLY adds 1 (MOVE does not); every day it falls by ${L.fatigueRecovery}. At ${fatigueMax} or more, WORK and CRAFT fail EXHAUSTED, and so do ASSAY, EXPERIMENT and APPLY. So a rested body can do about ${fatigueMax} of them in a burst, and then about ${L.fatigueRecovery} a day.`,
        `The trial of a whole plan at its first stage counts fatigue too, as if all of them happened now: a plan with more work than the body can still do is refused EXHAUSTED at once.`,
      ]);
    case 'sites': {
      // the generator's starting stock (g2: a field half its cap, a woodlot full) and what it is worth in WORKs
      const fieldStart = BigInt(L.fieldCap) / 2n;
      const works = (stock: bigint, y: bigint): string => String((stock + y - 1n) / y);
      const y0 = BigInt(L.yieldField);
      const y1 = y0 + BigInt(L.toolBonus);
      return paragraphs([
        `Sites are fields (grain), woodlots (wood) and mines (ore). observe shows each site in sight with its stock now (avail).`,
        `A field grows ${L.fieldGrowth} grain a day, ${seasons}, up to ${L.fieldCap}. A woodlot grows ${L.timberGrowth} wood every day, up to ${L.timberCap}. A mine does not grow back: its ore is what it had at the start.`,
        `At the start of the world a field holds ${String(fieldStart)} grain (${works(fieldStart, y0)} WORKs' worth without a tool, ${works(fieldStart, y1)} with one) and a woodlot ${L.timberCap} wood. What a site holds now is its avail in observe: count from that, never from a remembered number.`,
        `You are not the only one working them: NPCs work the same sites, and each settlement's background population harvests its own fields every day (about ${p.population.workPerMille} grain a day per 1000 people). Stock can drop between your observe and your WORK; a WORK on an empty site fails DEPLETED.`,
      ]);
    }
    case 'market':
      return paragraphs([
        `Every settlement's market buys and sells grain, ore, tools and wood for coin, at most ${m.maxTradeQty} units per op.`,
        `It sells at its ask price and buys at its bid price, which is the ask x ${m.bidPerMille} / 1000 (at least 1). Prices stay between ${m.priceMin} and ${m.priceMax}.`,
        `Prices move each day with the market's stock against its target (${Object.entries(m.target).map(([r, q]) => `${r} ${q}`).join(', ')}): scarce goods get dearer, plentiful ones cheaper.`,
        `Each day, for each resource: when the market holds less than its target the price rises by max(1, price x (target - stock) / (10 x target)); when it holds more, it falls the same way; equal, it stays. A rising price is held down to what the market can pay for its shortfall with its own coin.`,
        `Depth (shown by observe for the markets in sight): a market sells at most what it holds (askDepth), and buys at most bidDepth = min(its coin / bid, 2 x target - its stock, never below 0). It does not buy a resource once its stock reaches twice the target.`,
        `So a market absorbs only a little at a time: check bidDepth before you plan a sale, and sell no more than it shows. A SELL above the depth, or a BUY above the stock or your coin, fails MARKET_EMPTY or INSUFFICIENT.`,
        `NPCs trade too: they sell what they do not keep, buy grain and tools for themselves, carry goods to markets that pay more, and make tools to sell when a market they know pays more for a tool than its wood and ore cost (buying the wood or ore they lack).`,
        `Depth recovers as the market's stock is used up (the background population eats grain from it, others buy) and as coin comes in (others buy from it; the daily tax goes to the home market).`,
        `Boards carry rumours of the other markets' prices; news travels about ${p.rumour.cellsPerDay} cells a day, so they show the past.`,
      ]);
    case 'commands':
      return paragraphs([
        `act takes a command-v1 body: {"schema":"command-v1","key":"your-unique-key","actor":"<your actorId>","expiresTick":"<tick>","plan":[{"after":"0","ops":[...]}, {"after":"${L.ticksPerStep}","ops":[...]}]}.`,
        `All numbers are decimal strings. "after" is the number of ticks after the previous stage (the first stage: after the tick of acceptance). The order is abandoned (expired) if it is not done by expiresTick.`,
        `The key makes a command idempotent: sending the same body with the same key again returns the same receipt (DUPLICATE) and never acts twice. A different body under a used key is refused (KEY_REUSED). So after a lost answer, just send it again.`,
        `When an order's first stage is due, the whole plan is tried first, op by op, on a scratch copy of the world as it is then: if any op of any stage would fail, the order fails at once and nothing happens. The pace check (PACE) is not part of this trial; fatigue is, counted as if every WORK and CRAFT of the plan happened now, without the daily recovery (so a long plan of work can be refused EXHAUSTED at once).`,
        `After that the stages run for real, each when it is due. If a later stage fails, the order ends there but what the earlier stages did stays done.`,
        `pc in a receipt is the number of stages done so far: completed means pc = stageCount; a failure at stage s (counting from 0) leaves pc = s.`,
        `actor is your body's actorId, or the actorId of a body whose owner granted you command over it (see the topic contracts).`,
        `cancel takes a cancel-v2 body: {"schema":"cancel-v2","key":"another-unique-key","targetKey":"<key of your command>"}.`,
        `A receipt says what became of a command: accepted, waiting, deferred (held back a tick by congestion), completed, failed (with a reason), expired or cancelled.`,
        `BUSY means try again later (retryAfterTick or retryAfterMs says when); nothing was done.`,
      ]);
    case 'experience':
      return paragraphs([
        `What happens to your body is written down as experience: the end of each of its orders, its daily meal, speech it heard, a routine that stopped, what happened in its contracts and organisations, and its research (what it assayed and observed, and the review of its inventions; see the topic research).`,
        `An order item names the body it moved (actor) and your key (orderKey; null for a routine's order, or for an order someone you delegated to gave your body). An order you gave a body delegated to you also ends with an item to your own body.`,
        `poll returns the experience you have not read yet, in order, with an opaque cursor for the next call. Pass that cursor next time and nothing is lost or repeated; without it, items whose answer you may have lost come again (each has a seq).`,
        `poll returns at most max items (default 50, at most 200), oldest first; more: true means items remain, so poll again at once. Otherwise wait pollAfterMs (about one tick) before the next poll.`,
        `Each item carries an attention level: low, notify or wake (set_attention decides). wakeUnread counts the wake items still after the answer's cursor: the ones you have not been given yet.`,
        ...(muse?.maxRoutineRuns === undefined
          ? []
          : [
              `While you are away your body can repeat a routine you set (set_routine): one plan (with the same pace rules as a command), at most ${muse.maxRoutineRuns} runs, never more often than every everyTicks ticks, and only while the body has no other live order. It never improvises.`,
              `A routine stops, in this order of reasons: NO_BODY, NO_AUTHORITY, FAILING (stopAfterFailures runs in a row did not complete), MAX_RUNS, EXPIRED (untilTick reached), HUNGRY (hunger reached stopIfHungerAtLeast). The stop is judged only when the body has no live order, so the routineStopped item comes after the last run's order item.`,
              `Each run ends with an order item (routine: true). Its attention is at most notify, whatever your settings: only routineStopped (wake by default) wakes you about a routine. A completed run sets the count of failures back to 0.`,
              `say lets your body speak (at most ${muse.maxSpeechBytes ?? '?'} bytes); other bodies within ${muse.hearRadius ?? '?'} cells hear it.`,
            ]),
      ]);
    case 'contracts': {
      const c = p.contract;
      return paragraphs([
        `A contract binds 2 to ${c.maxParties} bodies of Muses (its parties; NPCs make no contracts). One party offers it (offer_contract) with 1 to ${c.maxTerms} terms and an acceptBy tick at most ${c.maxTicks} ticks ahead. It takes effect at the next tick after every party has accepted (accept_contract) by acceptBy; the ticks of its terms count from that tick, the start.`,
        `Terms are numbered from 0; party, to and from name parties; resources are coin, grain, ore, tools and wood; numbers are decimal strings, and "after", "within" and "until" count ticks from the start, at most ${c.maxTicks}.`,
        `deposit {"kind":"deposit","party","resource","qty"}: when the contract takes effect, the party's goods go into the contract's escrow. If any party then holds less than its deposit, the contract fails (INSUFFICIENT) and nothing moves at all.`,
        `pay {"kind":"pay","to","resource","qty","after","onDelivery","onBreach"} (both of the last two are required, null when unused): paid to "to" out of the escrow only — "after" ticks from the start when both are null; as soon as the deliver term numbered onDelivery is delivered; or when the deliver term numbered onBreach is breached (collateral). At most one of them is set, and then after is "0". A payment whose condition can no longer come true is void. It takes the oldest lots of that resource first, whoever put them in; if the escrow holds too little, the payment is void and nothing is paid — so back collateral with a deposit.`,
        `deliver {"kind":"deliver","party","resource","qty","within"}: a promise. The party delivers with fulfil by "within" ticks from the start: at the next tick the goods go into the escrow and the payments waiting for this delivery are made (holding too little then, nothing moves, a fulfilFailed item says so, and the term stays open). If not, the term is breached: that is recorded for every party to see, the payments that waited for it are void, and nothing else happens — no one is forced to deliver or punished.`,
        `grant {"kind":"grant","from","to","ops","after","until"}: from just after "after" until "until" ticks from the start, the owner of the body "to" may give the body "from" orders of labour only — MOVE, WORK, CRAFT and SAY (ops "work") — or any order, also TRANSFER, SELL, BUY, ASSAY, EXPERIMENT and APPLY (ops "command"), and cancel the orders it gave that body (ops "cancel"). ops is a non-empty subset of ["cancel","command","work"] in that order. It also sees what that body sees. The owner of "from" can take it back at any time (revoke_grant): it takes effect when accepted, so from the next tick the other's orders to that body fail NOT_AVAILABLE. This gateway refuses an offer or an acceptance that grants your own body unless the call adds "allowGrant": true, so that no body is handed over by accident.`,
        `teach {"kind":"teach","from","to","def","after","spec"}: "after" ticks from the start, the body "from" teaches the body "to" the definition "def" (see the topic research). The offer does not look at what "from" knows; when the contract takes effect, "from" must know the definition and, unless spec is null, the definition must have exactly the place, inputs and outputs of spec {"place","inputs","outputs"} — otherwise the contract fails (NOT_AVAILABLE) and nothing moves. At its time it is taught (also when "to" knows it already), or void when either body has ended or "to" knows as many definitions as a body can. A teach from your own body needs no allowGrant: it hands over knowledge, not the body. To sell knowledge, put the teach and the pay both at after "0": they happen in the same tick.`,
        `What goes out has come in: for each resource, all payments together may not exceed the deposits and deliveries, and the payments that wait for neither a delivery nor a breach may not exceed the deposits. An offer that breaks this is refused (INVALID_DECLARATION; the detail names the term or the rule).`,
        `A contract is completed when none of its terms is still open or granted (reason BREACHED if a delivery was missed); whatever is left in escrow then goes back to whoever put it in. An offer ends if any party withdraws (withdraw_contract) or acceptBy passes. A contract in effect is cancelled only when every party has withdrawn: open terms become void, grants end, and the escrow is returned.`,
        `At most ${c.maxLivePerPrincipal} live contracts per Muse (offers your body made or accepted, and contracts in effect); beyond that, offer and accept answer BUSY. Being named in an offer does not count until you accept.`,
        `Only the owners of its parties see a contract: get_contract shows its terms, the state of each term and the escrow; list_contracts lists yours (offered, in effect, or ended within the last day). To anyone else a contract does not exist (NOT_AVAILABLE). Its id comes from the offer — offer_contract answers it, and the other parties get it in an offered item — and there is no way to look up anyone else's contracts.`,
        `Every step arrives as a contract item (event offered, accepted, activated, paid, delivered, breached, granted, revoked, ended, taught, refunded, completed, failed, expired, withdrawn, cancelled, void, fulfilFailed) at the attention level set_attention gives "contract", once to each body (a member of an organisation that is a party is told once, also when it is a party itself); an offered item is one level louder (an offer expires at acceptBy).`,
        `A body delegated to you: act with its actorId as actor, and observe {"actor":…} to see what it sees, while the grant is in force; after it ends, your orders to that body fail NOT_AVAILABLE at their next stage. When an order you gave a delegated body ends, an order item comes to your own body (actor: the body it moved, orderKey: your key), and one to that body's owner (orderKey null).`,
      ]);
    }
    case 'orgs': {
      const maxTicks = p.contract.maxTicks;
      return paragraphs([
        `An organisation (id g/…) is an actor without a body: a treasury (coin, grain, ore, tools, wood), a name, a charter, a head and members. Members are bodies of Muses only (NPCs do not join), at most ${String(ORG_MAX_MEMBERS)}; the bodies of one Muse may be members of at most ${String(ORG_MAX_PER_PRINCIPAL)} live organisations. It never appears in observe.`,
        `found_org {name, charter}: a name of 1 to ${String(ORG_MAX_NAME_BYTES)} bytes of UTF-8 text and a charter {"decision":"head"|"majority","votingTicks":"n"}, votingTicks 1 to ${maxTicks}. Your body becomes founder, head and only member; the organisation becomes active at the next tick, if your body is still a member then.`,
        `Anyone may put things into the treasury with an ordinary TRANSFER to the organisation's id. Only a decision takes anything out.`,
        `Decisions: a member proposes one action (propose) and votes yes by doing so; each member votes once (vote). Under "head", the head's yes passes a proposal and the head's no rejects it (VOTED_DOWN), so the head's own proposals pass at once. Under "majority", more than half of the members voting yes passes it, half or more voting no rejects it (VOTED_DOWN). A proposal still undecided votingTicks after it was made is rejected EXPIRED. Votes count only while the voter is a member; an organisation without members decides nothing, and its proposals expire. At most ${String(ORG_MAX_OPEN_PROPOSALS)} proposals may be open or passed at once (beyond that, BUSY).`,
        `A passed proposal is carried out in the organisation's step of the next tick (after the contracts, before the routines). If it cannot be done then, it fails (INSUFFICIENT or NOT_AVAILABLE) and nothing happens.`,
        `Actions: pay {"kind":"pay","to","resource","qty"} from the treasury to a person or an organisation; admit {"kind":"admit","actor"} invites a Muse's body; expel {"kind":"expel","actor"}; wage {"kind":"wage","to","resource","qty","everyTicks","untilTick"}; stopWage {"kind":"stopWage","wageId"}; charter {"kind":"charter","decision","votingTicks"}; head {"kind":"head","actor"}; dissolve {"kind":"dissolve"}; and for contracts offer {"kind":"offer","contract":{"parties","acceptBy","terms"}}, accept {"kind":"accept","contract"}, fulfil {"kind":"fulfil","contract","term"}, withdraw {"kind":"withdraw","contract"}.`,
        `A wage (at most ${String(ORG_MAX_WAGES)} per organisation) pays qty from the treasury everyTicks ticks after it is set, then every everyTicks ticks, until the world tick untilTick (at most ${maxTicks} ticks ahead). When the treasury holds too little, that payment is skipped (wageUnpaid) and not owed later.`,
        `Members: an invited body joins with join_org or turns it down with decline_org. Any member may leave at any time (leave_org); what it put in stays in the treasury. When the head leaves, the member who joined first becomes head. A member whose body has ended is removed (NO_BODY).`,
        `dissolve splits the treasury among the members of that moment: each gets qty div n of each resource, and the remainder goes one by one in the order they joined. Open proposals are rejected DISSOLVED. Its contracts go on; what they pay it then stays in the dissolved treasury, which nobody can decide about any more.`,
        `Contracts: an organisation can be a party (at most ${String(ORG_MAX_LIVE_CONTRACTS)} live contracts). Its offer, accept, fulfil and withdraw are proposals; its deposits come from the treasury and what is paid to it goes into the treasury. Its contract items come to every member, and every member sees its contracts (get_contract). get_proposal shows the id of a contract the organisation offered. A grant is only between bodies.`,
        `Only the owners of its members see an organisation and its proposals (get_org, get_proposal, list_orgs); to anyone else they do not exist (NOT_AVAILABLE). An invited body sees only its invitation (the invited item, and list_orgs).`,
        `Every step arrives as an org item (event invited, proposed, voted, passed, rejected, executed, failed, joined, left, declined, founded, wagePaid, wageUnpaid, wageEnded, dissolved) at the level set_attention gives "org"; an invitation, and a proposal that needs your vote under "majority", come one level louder.`,
      ]);
    }
    case 'research':
      return researchText(p);
    case 'limits':
      return paragraphs([
        `A plan has at most ${p.limits.maxStages} stages of at most ${p.limits.maxOpsPerStage} ops, spans at most ${p.limits.maxSpanTicks} ticks and at most ${p.limits.maxCommandBytes} bytes.`,
        `Its first stage may cost at most ${p.limits.tickBudget} and the whole plan at most ${p.limits.rootBudget} (one per op).`,
        `You may have at most ${p.limits.maxLiveOrdersPerPrincipal} live orders and send at most ${p.limits.maxAdmissionsPerPrincipalPerTick} per tick.`,
        `The gateway limits each token to a number of reads and writes per minute; beyond that it answers BUSY with retryAfterMs.`,
      ]);
  }
}
