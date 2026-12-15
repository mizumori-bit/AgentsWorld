import { INT64_MAX, divNonNeg, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { MATERIALS, MAX_FINDINGS } from '../g2/constants.ts';
import { g2Numbers } from '../g2/params.ts';
import type { G2Numbers } from '../g2/params.ts';
import { applyOp as applyR2Op } from '../r2/ops.ts';
import type { OpApplier, OpFailure, WorkingCopy } from '../r2/ops.ts';
import type { RowReader } from '../state.ts';
import type { Bag, BodyRow, FindingRow, G2Env, LedgerRow, MuseRow, SiteRow, VitalRow } from '../types.ts';
import { availableStock, dayOf } from './calendar.ts';
import { appendExp } from './muse.ts';
import { experimentOutcome, findingIdOf, placeOf } from './research.ts';
import type { Place } from './research.ts';

// Ops of rule bundle r14 (phase1-rules-m1 §6, phase1-rules-m2 §4, phase1-rules-m3 §5, phase2-rules-m1 §6,
// phase2-rules-m3 §3, §4, phase3-rules-m3 §6). The body ops MOVE, WORK, CRAFT, ASSAY, EXPERIMENT and APPLY keep the body's pace: right after their
// NOT_AVAILABLE checks, T < body.readyTick fails PACE (in the execution of a stage only, never in the
// stage-0 dry run); on success readyTick becomes T + ticksPerStep (MOVE) or T + 1 (WORK, CRAFT). WORK and
// CRAFT then fail EXHAUSTED at fatigue >= fatigueMax (dry run included).
// MOVE and TRANSFER are r2's; WORK, CRAFT, SELL and BUY are checked in the order of
// their tables, on the working copy. A successful WORK or CRAFT tires the actor
// (fatigue + 1); SELL and BUY do not.

/** An actor's holding of a resource (0 without a balance row). */
export function qtyOf(view: WorkingCopy, actorId: string, resource: string): bigint {
  const row = view.get('balance', [actorId, resource]);
  return row === undefined ? 0n : BigInt(row.qty);
}

/** Set an actor's holding of a resource (creating the balance row if there is none). */
export function setQty(view: WorkingCopy, actorId: string, resource: string, qty: bigint): void {
  const row = view.get('balance', [actorId, resource]);
  view.put('balance', [actorId, resource], row === undefined ? { actorId, resource, qty: toIntString(qty) } : { ...row, qty: toIntString(qty) });
}

/** The ledger row of a resource; every g2 world has one per resource. */
export function ledgerOf(view: WorkingCopy, resource: string): LedgerRow {
  const row = view.get('ledger', resource);
  if (row === undefined) throw new InvariantError(`no ledger row for ${resource}`);
  return row;
}

/** The resource a site yields and the base yield (phase1-rules-m1 §6). */
function yieldOf(n: G2Numbers, site: SiteRow): { readonly resource: string; readonly base: bigint } {
  switch (site.kind) {
    case 'field':
      return { resource: 'grain', base: n.yieldField };
    case 'woodlot':
      return { resource: 'wood', base: n.yieldWood };
    case 'mine':
      return { resource: 'ore', base: n.yieldOre };
    default:
      throw new InvariantError(`site ${site.x},${site.y} has an unknown kind`);
  }
}

const fits = (n: bigint): boolean => n <= INT64_MAX;

function vitalOf(view: WorkingCopy, actorId: string): VitalRow {
  const vital = view.get('vital', actorId);
  if (vital === undefined) throw new InvariantError(`person ${actorId} has no vital row`);
  return vital;
}

/** The readyTick a body op leaves: min(T + by, 2^63 − 1) (phase2-rules-m3 §3.2, §10). */
function readyAfter(T: bigint, by: bigint): string {
  return toIntString(T + by < INT64_MAX ? T + by : INT64_MAX);
}

/** The pace of a body op at T (phase2-rules-m3 §3.2): PACE before readyTick, checked in step 5 only. */
function paced(body: BodyRow, T: bigint, dryRun: boolean): boolean {
  return !dryRun && T < BigInt(body.readyTick ?? '0');
}

/**
 * MOVE (profile v2 §7 with phase2-rules-m3 §3.2):
 *  - NOT_AVAILABLE: no "move" capability / no body / not Manhattan distance 1 / no such cell / impassable;
 *  - PACE: T < readyTick (not in the dry run).
 * Success: the body moves, readyTick = T + ticksPerStep.
 */
function move(n: G2Numbers, T: bigint, view: WorkingCopy, actorId: string, toX: string, toY: string, dryRun: boolean): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('move')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  const dx = BigInt(toX) - BigInt(body.x);
  const dy = BigInt(toY) - BigInt(body.y);
  if ((dx < 0n ? -dx : dx) + (dy < 0n ? -dy : dy) !== 1n) return 'NOT_AVAILABLE';
  const cell = view.get('cell', `${toX},${toY}`);
  if (cell === undefined || !cell.passable) return 'NOT_AVAILABLE';
  if (paced(body, T, dryRun)) return 'PACE';
  view.put('body', actorId, { ...body, x: cell.x, y: cell.y, readyTick: readyAfter(T, n.ticksPerStep) });
  return null;
}

/**
 * WORK at site "x,y" on day `day`:
 *  - NOT_AVAILABLE: no "work" capability / no body / body not on the site / no site row;
 *  - PACE: T < readyTick (not in the dry run); EXHAUSTED: fatigue >= fatigueMax (phase2-rules-m3 §3.2, §4);
 *  - DEPLETED: the settled stock is 0;
 *  - NOT_AVAILABLE: the actor's holding or a ledger counter would leave the IntString range.
 * Success: fatigue + 1 (phase1-rules-m2 §4); settle the stock (stock = avail, asOfDay = day), yield q = min(stock, y) with
 * y = base (+ toolBonus with a tool) to the actor, sources.harvest += q; a tool wears by
 * one use and breaks at toolLife (tools - 1, sinks.wear + 1, toolWear back to 0); readyTick = T + 1.
 */
function work(n: G2Numbers, T: bigint, view: WorkingCopy, actorId: string, siteKey: string, day: bigint, dryRun: boolean): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('work')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  if (`${body.x},${body.y}` !== siteKey) return 'NOT_AVAILABLE';
  const site = view.get('site', siteKey);
  if (site === undefined) return 'NOT_AVAILABLE';
  if (paced(body, T, dryRun)) return 'PACE';
  if (BigInt(vitalOf(view, actorId).fatigue) >= n.fatigueMax) return 'EXHAUSTED';
  const stock = availableStock(n, site, day);
  if (stock === 0n) return 'DEPLETED';

  const { resource, base } = yieldOf(n, site);
  const tools = qtyOf(view, actorId, 'tools');
  const usesTool = tools >= 1n;
  const y = usesTool ? base + n.toolBonus : base;
  const q = stock < y ? stock : y;
  const held = qtyOf(view, actorId, resource) + q;
  const ledger = ledgerOf(view, resource);
  const harvest = BigInt(ledger.sources.harvest) + q;
  const vital = vitalOf(view, actorId);
  const fatigue = BigInt(vital.fatigue) + 1n;
  if (!fits(held) || !fits(harvest) || !fits(fatigue)) return 'NOT_AVAILABLE';

  let wear: { readonly toolWear: bigint; readonly broke: boolean } | null = null;
  if (usesTool) {
    const used = BigInt(vital.toolWear) + 1n;
    wear = used === n.toolLife ? { toolWear: 0n, broke: true } : { toolWear: used, broke: false };
    if (wear.broke && !fits(BigInt(ledgerOf(view, 'tools').sinks.wear) + 1n)) return 'NOT_AVAILABLE';
  }

  view.put('site', siteKey, { ...site, stock: toIntString(stock - q), asOfDay: toIntString(day) });
  setQty(view, actorId, resource, held);
  view.put('ledger', resource, { ...ledger, sources: { ...ledger.sources, harvest: toIntString(harvest) } });
  view.put('vital', actorId, { ...vital, fatigue: toIntString(fatigue), toolWear: toIntString(wear === null ? BigInt(vital.toolWear) : wear.toolWear) });
  view.put('body', actorId, { ...body, readyTick: readyAfter(T, 1n) });
  if (wear !== null) {
    if (wear.broke) {
      setQty(view, actorId, 'tools', tools - 1n);
      const toolsLedger = ledgerOf(view, 'tools');
      view.put('ledger', 'tools', { ...toolsLedger, sinks: { ...toolsLedger.sinks, wear: toIntString(BigInt(toolsLedger.sinks.wear) + 1n) } });
    }
  }
  return null;
}

/**
 * CRAFT "tools":
 *  - NOT_AVAILABLE: no "craft" capability / no body / body not on the (x, y) of a `settlement` row (phase1-rules-m2 §3.1);
 *  - PACE: T < readyTick (not in the dry run); EXHAUSTED: fatigue >= fatigueMax (phase2-rules-m3 §3.2, §4);
 *  - INSUFFICIENT: wood < 2 or ore < 1;
 *  - NOT_AVAILABLE: the tools holding or a ledger counter would leave the IntString range.
 * Success: wood - 2, ore - 1, tools + 1; ledger wood/ore sinks.craft + 2/1, tools sources.craft + 1; fatigue + 1;
 * readyTick = T + 1.
 */
function craft(n: G2Numbers, T: bigint, centres: () => ReadonlySet<string>, view: WorkingCopy, actorId: string, dryRun: boolean): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('craft')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  if (!centres().has(`${body.x},${body.y}`)) return 'NOT_AVAILABLE';
  if (paced(body, T, dryRun)) return 'PACE';
  if (BigInt(vitalOf(view, actorId).fatigue) >= n.fatigueMax) return 'EXHAUSTED';
  const wood = qtyOf(view, actorId, 'wood');
  const ore = qtyOf(view, actorId, 'ore');
  if (wood < 2n || ore < 1n) return 'INSUFFICIENT';
  const tools = qtyOf(view, actorId, 'tools') + 1n;
  const woodLedger = ledgerOf(view, 'wood');
  const oreLedger = ledgerOf(view, 'ore');
  const toolsLedger = ledgerOf(view, 'tools');
  const woodSink = BigInt(woodLedger.sinks.craft) + 2n;
  const oreSink = BigInt(oreLedger.sinks.craft) + 1n;
  const toolsSource = BigInt(toolsLedger.sources.craft) + 1n;
  const vital = vitalOf(view, actorId);
  const fatigue = BigInt(vital.fatigue) + 1n;
  if (!fits(tools) || !fits(woodSink) || !fits(oreSink) || !fits(toolsSource) || !fits(fatigue)) return 'NOT_AVAILABLE';

  setQty(view, actorId, 'wood', wood - 2n);
  setQty(view, actorId, 'ore', ore - 1n);
  setQty(view, actorId, 'tools', tools);
  view.put('ledger', 'wood', { ...woodLedger, sinks: { ...woodLedger.sinks, craft: toIntString(woodSink) } });
  view.put('ledger', 'ore', { ...oreLedger, sinks: { ...oreLedger.sinks, craft: toIntString(oreSink) } });
  view.put('ledger', 'tools', { ...toolsLedger, sources: { ...toolsLedger.sources, craft: toIntString(toolsSource) } });
  view.put('vital', actorId, { ...vital, fatigue: toIntString(fatigue) });
  view.put('body', actorId, { ...body, readyTick: readyAfter(T, 1n) });
  return null;
}

type SettlementRows = { rows(table: 'settlement'): readonly { readonly settlementId: string; readonly x: string; readonly y: string }[] };

/** The centres "x,y" of every row of the `settlement` table. */
export function settlementCentres(reader: SettlementRows): Set<string> {
  return new Set(reader.rows('settlement').map((s) => `${s.x},${s.y}`));
}

/** The settlement whose centre is each "x,y" (phase1-rules-m3 §5: the market an actor trades with). */
export function settlementAt(reader: SettlementRows): Map<string, string> {
  return new Map(reader.rows('settlement').map((s) => [`${s.x},${s.y}`, s.settlementId]));
}

/** bid = max(1, ask × bidPerMille div 1000) (phase1-rules-m3 §4). */
export function bidOf(ask: bigint, bidPerMille: bigint): bigint {
  const bid = divNonNeg(ask * bidPerMille, 1000n);
  return bid > 1n ? bid : 1n;
}

type Amounts = { grain: string; ore: string; tools: string; wood: string };

/**
 * The buying depth of a market for one resource (phase1-rules-m5 §4): what it
 * can pay for, coin div bid, but never beyond twice its target in stock:
 * min(coin div bid, max(0, 2 × target − stock)).
 */
export function buyDepth(coin: bigint, bid: bigint, stock: bigint, target: bigint): bigint {
  const affordable = divNonNeg(coin, bid);
  const room = 2n * target - stock;
  const ceiling = room > 0n ? room : 0n;
  return affordable < ceiling ? affordable : ceiling;
}

/**
 * The depth a market publishes (phase1-rules-m3 §4, phase1-rules-m5 §4):
 * bidDepth(r) = min(coin div bid(r), max(0, 2 × target[r] − stock(r))), how much
 * of r it buys now; askDepth(r) = its stock of r. Coin and stock are the
 * settlement organisation's balances (0 without a row).
 */
export function marketDepth(
  holding: (resource: string) => bigint,
  prices: { readonly grain: string; readonly ore: string; readonly tools: string; readonly wood: string },
  bidPerMille: bigint,
  target: Readonly<Record<'grain' | 'ore' | 'tools' | 'wood', bigint>>,
): { readonly bidDepth: Amounts; readonly askDepth: Amounts } {
  const coin = holding('coin');
  const bidDepth: Amounts = { grain: '0', ore: '0', tools: '0', wood: '0' };
  const askDepth: Amounts = { grain: '0', ore: '0', tools: '0', wood: '0' };
  for (const r of ['grain', 'ore', 'tools', 'wood'] as const) {
    bidDepth[r] = toIntString(buyDepth(coin, bidOf(BigInt(prices[r]), bidPerMille), holding(r), target[r]));
    askDepth[r] = toIntString(holding(r));
  }
  return { bidDepth, askDepth };
}

/** The target stock of a traded resource (the ops validated it at acceptance). */
function targetOf(n: G2Numbers, resource: string): bigint {
  const target = (n.target as Readonly<Record<string, bigint>>)[resource];
  if (target === undefined) throw new InvariantError(`no target stock for ${resource}`);
  return target;
}

/**
 * SELL / BUY of `qty` units of `resource` with the market of the settlement
 * whose centre the actor stands on (phase1-rules-m3 §5), at the price of the
 * market row as it is (prices change only in the daily job):
 *  - NOT_AVAILABLE: no "trade" capability / no body / not on a settlement centre;
 *  - INSUFFICIENT: SELL, the actor holds less than qty; BUY, it has less coin than ask × qty;
 *  - MARKET_EMPTY: SELL, the market has less coin than bid × qty, or then qty exceeds its
 *    buying depth (it never buys beyond twice its target, phase1-rules-m5 §4); BUY, it holds less than qty;
 *  - NOT_AVAILABLE: a holding would leave the IntString range.
 * A transfer between the actor and the settlement's organisation: no ledger movement, no fatigue.
 */
function trade(
  n: G2Numbers,
  at: () => ReadonlyMap<string, string>,
  view: WorkingCopy,
  actorId: string,
  side: 'SELL' | 'BUY',
  resource: string,
  qty: bigint,
): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('trade')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  const settlement = at().get(`${body.x},${body.y}`);
  if (settlement === undefined) return 'NOT_AVAILABLE';
  const market = view.get('market', settlement);
  if (market === undefined) throw new InvariantError(`settlement ${settlement} has no market row`);
  const prices = market.prices as Readonly<Record<string, string>>;
  const priceText = prices[resource];
  if (priceText === undefined) throw new InvariantError(`market ${settlement} has no price for ${resource}`);
  const ask = BigInt(priceText);
  const held = qtyOf(view, actorId, resource);
  const coin = qtyOf(view, actorId, 'coin');
  const stock = qtyOf(view, settlement, resource);
  const till = qtyOf(view, settlement, 'coin');
  if (side === 'SELL') {
    const pay = bidOf(ask, n.bidPerMille) * qty;
    if (held < qty) return 'INSUFFICIENT';
    if (till < pay) return 'MARKET_EMPTY';
    if (qty > buyDepth(till, bidOf(ask, n.bidPerMille), stock, targetOf(n, resource))) return 'MARKET_EMPTY';
    if (!fits(coin + pay) || !fits(stock + qty)) return 'NOT_AVAILABLE';
    setQty(view, actorId, resource, held - qty);
    setQty(view, actorId, 'coin', coin + pay);
    setQty(view, settlement, resource, stock + qty);
    setQty(view, settlement, 'coin', till - pay);
    return null;
  }
  const cost = ask * qty;
  if (coin < cost) return 'INSUFFICIENT';
  if (stock < qty) return 'MARKET_EMPTY';
  if (!fits(held + qty) || !fits(till + cost)) return 'NOT_AVAILABLE';
  setQty(view, actorId, 'coin', coin - cost);
  setQty(view, actorId, resource, held + qty);
  setQty(view, settlement, resource, stock - qty);
  setQty(view, settlement, 'coin', till + cost);
  return null;
}

/**
 * SAY (phase2-rules-m1 §6): NOT_AVAILABLE without a body. Otherwise it succeeds
 * and changes no state row; every other body with a muse row, status "active"
 * and a body within Chebyshev distance hearRadius of the speaker (positions as
 * the working copy has them now) hears it, in actorId byte order. The "heard"
 * items are written only when the working copy is applied — never by the dry
 * run of stage 0, nor by a stage that fails later.
 */
function say(n: G2Numbers, bodies: () => readonly string[], view: WorkingCopy, actorId: string, textB64: string, tick: string): OpFailure | null {
  const speaker = view.get('body', actorId);
  if (speaker === undefined) return 'NOT_AVAILABLE';
  const sx = BigInt(speaker.x);
  const sy = BigInt(speaker.y);
  const listeners: string[] = [];
  for (const other of bodies()) {
    if (other === actorId) continue;
    if (view.get('actor', other)?.status !== 'active') continue;
    const body = view.get('body', other);
    if (body === undefined) continue;
    const dx = BigInt(body.x) - sx;
    const dy = BigInt(body.y) - sy;
    const ax = dx < 0n ? -dx : dx;
    const ay = dy < 0n ? -dy : dy;
    if ((ax > ay ? ax : ay) > n.hearRadius) continue;
    listeners.push(other);
  }
  const x = speaker.x;
  const y = speaker.y;
  view.onApply((draft) => {
    for (const listener of listeners) appendExp(draft, listener, { kind: 'heard', speaker: actorId, x, y, textB64 }, tick);
  });
  return null;
}

type MuseRows = { rows(table: 'muse'): readonly MuseRow[] };

// ---------------------------------------------------------------------------
// The research ops (phase3-rules-m3 §6): body ops; on success readyTick = T + 1 and fatigue + 1. PACE is checked in
// step 5 only, EXHAUSTED in the dry run too. Experience items and finding rows are written only when the stage that
// ran the op is applied (step 5, a successful stage), like the "heard" items of a SAY.
// ---------------------------------------------------------------------------

/** fatigue + 1 and readyTick = T + 1 (a body op that succeeded, phase3-rules-m3 §6). */
function tire(view: WorkingCopy, actorId: string, body: BodyRow, T: bigint): void {
  const vital = vitalOf(view, actorId);
  view.put('vital', actorId, { ...vital, fatigue: toIntString(BigInt(vital.fatigue) + 1n) });
  view.put('body', actorId, { ...body, readyTick: readyAfter(T, 1n) });
}

/** The kinds of place ASSAY looks at (§6.1). */
const ASSAYED_KINDS: readonly string[] = ['field', 'mine', 'woodlot'];

/**
 * ASSAY (§6.1): NOT_AVAILABLE without the "work" capability, without a body, or off a field, mine or woodlot; PACE;
 * EXHAUSTED. Success: the item "assayed" {x, y, kind, grade}.
 */
function assay(n: G2Numbers, T: bigint, place: (body: BodyRow) => Place | null, view: WorkingCopy, actorId: string, dryRun: boolean, tick: string): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('work')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  const at = place(body);
  if (at?.grade === undefined || at.grade === null || !ASSAYED_KINDS.includes(at.kind)) return 'NOT_AVAILABLE';
  if (paced(body, T, dryRun)) return 'PACE';
  if (BigInt(vitalOf(view, actorId).fatigue) >= n.fatigueMax) return 'EXHAUSTED';
  tire(view, actorId, body, T);
  const detail = { x: body.x, y: body.y, kind: at.kind, grade: toIntString(at.grade) };
  view.onApply((draft) => {
    appendExp(draft, actorId, { kind: 'research', event: 'assayed', invention: null, def: null, detail }, tick);
  });
  return null;
}

/**
 * EXPERIMENT (§6.1, §6.2): NOT_AVAILABLE without the "craft" capability, without a body or off any place; PACE;
 * EXHAUSTED; INSUFFICIENT when the body holds less than the inputs; NOT_AVAILABLE when a ledger counter would leave
 * the IntString range. Success: every input is used up (ledger sinks.experiment), nothing is made; the outcome of
 * §6.2; on a complete outcome, the finding row (§7.1); the item "observed" (§9).
 */
function experiment(n: G2Numbers, T: bigint, place: (body: BodyRow) => Place | null, view: WorkingCopy, actorId: string, method: string, inputs: Bag, dryRun: boolean, tick: string): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('craft')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  const at = place(body);
  if (at === null) return 'NOT_AVAILABLE';
  if (paced(body, T, dryRun)) return 'PACE';
  if (BigInt(vitalOf(view, actorId).fatigue) >= n.fatigueMax) return 'EXHAUSTED';
  const used = MATERIALS.filter((r) => Object.hasOwn(inputs, r)).map((r) => ({ r, q: BigInt(inputs[r] ?? '0') }));
  for (const { r, q } of used) if (qtyOf(view, actorId, r) < q) return 'INSUFFICIENT';
  for (const { r, q } of used) if (!fits(BigInt(ledgerOf(view, r).sinks.experiment) + q)) return 'NOT_AVAILABLE';
  for (const { r, q } of used) {
    setQty(view, actorId, r, qtyOf(view, actorId, r) - q);
    const ledger = ledgerOf(view, r);
    view.put('ledger', r, { ...ledger, sinks: { ...ledger.sinks, experiment: toIntString(BigInt(ledger.sinks.experiment) + q) } });
  }
  tire(view, actorId, body, T);
  const law = view.get('law', [method, at.kind]);
  const result = experimentOutcome(law, at, inputs);
  const x = body.x;
  const y = body.y;
  view.onApply((draft) => {
    let finding: string | null = null;
    if (result.outcome === 'complete') {
      // §7.1: the row of this observation, unless it exists already (then it stays as it is) or the body has maxFindings rows
      const findingId = findingIdOf(method, at.kind, inputs, result.outputs);
      if (draft.get('finding', [actorId, findingId]) !== undefined) finding = findingId;
      else if (BigInt(draft.findingIdsOf(actorId).length) < MAX_FINDINGS) {
        const row: FindingRow = { actorId, findingId, method, place: at.kind, inputs, outputs: result.outputs, x, y, tick };
        draft.put('finding', [actorId, findingId], row);
        finding = findingId;
      }
    }
    const detail: CValue = {
      method,
      place: at.kind,
      x,
      y,
      inputs,
      outcome: result.outcome,
      took: result.took,
      short: result.short,
      times: result.times,
      outputs: result.outputs,
      finding,
    };
    appendExp(draft, actorId, { kind: 'research', event: 'observed', invention: null, def: null, detail }, tick);
  });
  return null;
}

/**
 * APPLY (§6.1, §6.3): NOT_AVAILABLE without the "craft" capability, without a body, when the body does not know the
 * definition, or off a place of the definition's kind; PACE; EXHAUSTED; INSUFFICIENT when the body holds less than
 * its inputs; NO_REACTION when one of its methods has no law at the place or the place's grade is too low; then
 * NOT_AVAILABLE when a holding (after the outputs are added) or a ledger counter would leave the IntString range.
 * Success: the inputs taken (ledger sinks.transform), then the outputs added (sources.transform), in gross.
 */
function apply(n: G2Numbers, T: bigint, place: (body: BodyRow) => Place | null, view: WorkingCopy, actorId: string, defId: string, dryRun: boolean): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('craft')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  if (view.get('know', [actorId, defId]) === undefined) return 'NOT_AVAILABLE';
  const def = view.get('def', defId);
  if (def === undefined) throw new InvariantError(`know row of ${actorId} names a missing definition ${defId}`);
  const at = place(body);
  if (at === null || at.kind !== def.place) return 'NOT_AVAILABLE';
  if (paced(body, T, dryRun)) return 'PACE';
  if (BigInt(vitalOf(view, actorId).fatigue) >= n.fatigueMax) return 'EXHAUSTED';
  const need = (r: string): bigint => BigInt(def.inputs[r] ?? '0');
  const make = (r: string): bigint => BigInt(def.outputs[r] ?? '0');
  for (const r of MATERIALS) if (qtyOf(view, actorId, r) < need(r)) return 'INSUFFICIENT';
  // §6.3: every method of the definition reacts at this place
  for (const m of def.methods) {
    const law = view.get('law', [m, at.kind]);
    if (law === undefined || (at.kind !== 'centre' && at.grade !== null && at.grade < BigInt(law.minGrade))) return 'NO_REACTION';
  }
  for (const r of MATERIALS) {
    const ledger = ledgerOf(view, r);
    if (!fits(qtyOf(view, actorId, r) - need(r) + make(r))) return 'NOT_AVAILABLE';
    if (!fits(BigInt(ledger.sinks.transform) + need(r)) || !fits(BigInt(ledger.sources.transform) + make(r))) return 'NOT_AVAILABLE';
  }
  for (const r of MATERIALS) {
    if (need(r) === 0n && make(r) === 0n) continue;
    setQty(view, actorId, r, qtyOf(view, actorId, r) - need(r) + make(r));
    const ledger = ledgerOf(view, r);
    view.put('ledger', r, {
      ...ledger,
      sources: { ...ledger.sources, transform: toIntString(BigInt(ledger.sources.transform) + make(r)) },
      sinks: { ...ledger.sinks, transform: toIntString(BigInt(ledger.sinks.transform) + need(r)) },
    });
  }
  tire(view, actorId, body, T);
  return null;
}

/** The op semantics of r14 during tick T; `reader` is the state of the tick (for the settlement and muse tables). */
export function r14OpsAt(env: G2Env, T: bigint, reader: RowReader & SettlementRows & MuseRows): OpApplier {
  const n = g2Numbers(env.params);
  const day = dayOf(n, T);
  const tick = toIntString(T);
  // the bodies with a muse row: no row is added or removed during the jobs of a tick (only incarnate adds one)
  let museIds: readonly string[] | null = null;
  const bodies = (): readonly string[] => (museIds ??= reader.rows('muse').map((m) => m.actorId));
  // settlement rows never change, so the centres are read once per tick, when the first CRAFT / SELL / BUY needs them
  let known: ReadonlyMap<string, string> | null = null;
  const at = (): ReadonlyMap<string, string> => (known ??= settlementAt(reader));
  let knownCentres: ReadonlySet<string> | null = null;
  const centres = (): ReadonlySet<string> => (knownCentres ??= new Set(at().keys()));
  return (view, actorId, op, dryRun) => {
    // phase3-rules-m3 §5: the place of the body, as the working copy has it now
    const place = (body: BodyRow): Place | null => placeOf(view, centres(), body.x, body.y);
    switch (op.kind) {
      case 'MOVE':
        return move(n, T, view, actorId, op.toX, op.toY, dryRun);
      case 'TRANSFER':
        // phase3-rules-m1 §12: nothing is transferred into an escrow (only the contract phase fills one)
        if (view.get('actor', op.to)?.kind === 'escrow') return 'NOT_AVAILABLE';
        // phase3-rules-m2 §4.2: nor into a dissolved organisation
        if (view.get('actor', op.to)?.status === 'dissolved') return 'NOT_AVAILABLE';
        return applyR2Op(view, actorId, op);
      case 'WORK':
        return work(n, T, view, actorId, op.site, day, dryRun);
      case 'CRAFT':
        return craft(n, T, centres, view, actorId, dryRun);
      case 'SELL':
      case 'BUY':
        return trade(n, at, view, actorId, op.kind, op.resource, BigInt(op.qty));
      case 'SAY':
        return say(n, bodies, view, actorId, op.textB64, tick);
      case 'ASSAY':
        return assay(n, T, place, view, actorId, dryRun, tick);
      case 'EXPERIMENT':
        return experiment(n, T, place, view, actorId, op.method, op.inputs, dryRun, tick);
      case 'APPLY':
        return apply(n, T, place, view, actorId, op.def, dryRun);
    }
  };
}
