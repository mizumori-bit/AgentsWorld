// The `rules` tool (phase2-gateway §3): the laws of this world and how to act in it, written from
// its Parameters — the numbers are this world's own. Nothing here depends on the world's state.
import type { G2Params } from '@mw/core';

export const RULE_TOPICS = ['overview', 'body', 'actions', 'market', 'commands', 'experience', 'limits'] as const;
export type RuleTopic = (typeof RULE_TOPICS)[number];

function paragraphs(lines: readonly string[]): string {
  return lines.join('\n');
}

/** Optional Parameters of later generator versions (g2 v6: limits.mindBudget, muse.*), read if present. */
function museParams(p: G2Params): { readonly lifespanTicks?: string; readonly hearRadius?: string; readonly maxSpeechBytes?: string; readonly maxRoutineRuns?: string } | null {
  const m = (p as { readonly muse?: unknown }).muse;
  return typeof m === 'object' && m !== null ? (m) : null;
}

export function rulesText(p: G2Params, topic: RuleTopic): string {
  const L = p.laws;
  const m = p.market;
  const muse = museParams(p);
  switch (topic) {
    case 'overview':
      return paragraphs([
        `A world of ${p.map.width} x ${p.map.height} cells (x to the east, y to the south) with ${p.settlements.count} settlements.`,
        `Time moves in ticks: a day is ${p.calendar.ticksPerDay} ticks, a season ${p.calendar.daysPerSeason} days, a year ${p.calendar.daysPerYear} days.`,
        `The world does not wait for you: it ticks at its own pace whether or not you are connected. A command you send takes effect from the next tick.`,
        `You act only through your own body. You see what it sees (observe), you know what it is (get_self), and you change the world only by commands to it (act, cancel).`,
        `Each settlement has a market, a board of rumours about the other markets, a background population that farms its fields, and NPCs who live by their own judgement.`,
        `Topics: ${['overview', 'body', 'actions', 'market', 'commands', 'experience', 'limits'].join(', ')}.`,
      ]);
    case 'body':
      return paragraphs([
        `Your body is one person with a home settlement, five holdings (coin, grain, ore, tools, wood) and three vital values (hunger, fatigue, toolWear).`,
        `At the start of every day the body eats one grain if it has any; otherwise hunger rises by 1 (at most ${L.hungerMax}). Eating sets hunger back to 0.`,
        `Each successful WORK or CRAFT adds 1 fatigue; every day fatigue falls by ${L.fatigueRecovery}.`,
        `Every day a tax is taken from the coin you hold: ${p.tax.head} coin plus ${p.tax.wealthPerMille} per mille of your coin (as much as you can pay).`,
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
        `An op that cannot be done ends the whole order with a reason (NOT_AVAILABLE, INSUFFICIENT, DEPLETED, MARKET_EMPTY, ...); its receipt tells you which.`,
        `Walking: NPCs plan one MOVE per stage, ${L.ticksPerStep} ticks apart.`,
      ]);
    case 'market':
      return paragraphs([
        `Every settlement's market buys and sells grain, ore, tools and wood for coin, at most ${m.maxTradeQty} units per op.`,
        `It sells at its ask price and buys at its bid price, which is the ask x ${m.bidPerMille} / 1000 (at least 1). Prices stay between ${m.priceMin} and ${m.priceMax}.`,
        `Prices move each day with the market's stock against its target (${Object.entries(m.target).map(([r, q]) => `${r} ${q}`).join(', ')}): scarce goods get dearer, plentiful ones cheaper.`,
        `A market buys only while it has coin and room (its depth, shown by observe for the markets in sight); beyond that a SELL or BUY fails MARKET_EMPTY.`,
        `Boards carry rumours of the other markets' prices; news travels about ${p.rumour.cellsPerDay} cells a day, so they show the past.`,
      ]);
    case 'commands':
      return paragraphs([
        `act takes a command-v1 body: {"schema":"command-v1","key":"your-unique-key","actor":"<your actorId>","expiresTick":"<tick>","plan":[{"after":"0","ops":[...]}, {"after":"${L.ticksPerStep}","ops":[...]}]}.`,
        `All numbers are decimal strings. "after" is the number of ticks after the previous stage (the first stage: after the tick of acceptance). The order is abandoned (expired) if it is not done by expiresTick.`,
        `The key makes a command idempotent: sending the same body with the same key again returns the same receipt (DUPLICATE) and never acts twice. A different body under a used key is refused (KEY_REUSED). So after a lost answer, just send it again.`,
        `cancel takes a cancel-v2 body: {"schema":"cancel-v2","key":"another-unique-key","targetKey":"<key of your command>"}.`,
        `A receipt says what became of a command: accepted, waiting, deferred (held back a tick by congestion), completed, failed (with a reason), expired or cancelled.`,
        `BUSY means try again later (retryAfterTick or retryAfterMs says when); nothing was done.`,
      ]);
    case 'experience':
      return paragraphs([
        `What happens to your body is written down as experience: the end of each of its orders, its daily meal, speech it heard, a routine that stopped.`,
        `poll returns the experience you have not read yet, in order, with an opaque cursor for the next call. Pass that cursor next time and nothing is lost or repeated; without it, items whose answer you may have lost come again (each has a seq).`,
        `Each item carries an attention level: low, notify or wake. poll tells you how many unread wake items there are.`,
        ...(muse?.maxRoutineRuns === undefined
          ? []
          : [
              `While you are away your body can repeat a routine you set (set_routine): one plan, at most ${muse.maxRoutineRuns} runs, until a tick you choose, stopping when hunger reaches a limit. It never improvises.`,
              `say lets your body speak (at most ${muse.maxSpeechBytes ?? '?'} bytes); other bodies within ${muse.hearRadius ?? '?'} cells hear it.`,
            ]),
      ]);
    case 'limits':
      return paragraphs([
        `A plan has at most ${p.limits.maxStages} stages of at most ${p.limits.maxOpsPerStage} ops, spans at most ${p.limits.maxSpanTicks} ticks and at most ${p.limits.maxCommandBytes} bytes.`,
        `Its first stage may cost at most ${p.limits.tickBudget} and the whole plan at most ${p.limits.rootBudget} (one per op).`,
        `You may have at most ${p.limits.maxLiveOrdersPerPrincipal} live orders and send at most ${p.limits.maxAdmissionsPerPrincipalPerTick} per tick.`,
        `The gateway limits each token to a number of reads and writes per minute; beyond that it answers BUSY with retryAfterMs.`,
      ]);
  }
}
