import { INT64_MAX, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { g2Layout } from '../g2/generate.ts';
import { g2Numbers } from '../g2/params.ts';
import type { G2Numbers } from '../g2/params.ts';
import { applyOp as applyR2Op } from '../r2/ops.ts';
import type { OpApplier, OpFailure, WorkingCopy } from '../r2/ops.ts';
import type { G2Env, LedgerRow, SiteRow } from '../types.ts';
import { availableStock, dayOf } from './calendar.ts';

// Ops of rule bundle r3 (phase1-rules-m1 §6). MOVE and TRANSFER are r2's;
// WORK and CRAFT are checked in the order of the §6 table, on the working copy.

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

/**
 * WORK at site "x,y" on day `day`:
 *  - NOT_AVAILABLE: no "work" capability / no body / body not on the site / no site row;
 *  - DEPLETED: the settled stock is 0;
 *  - NOT_AVAILABLE: the actor's holding or a ledger counter would leave the IntString range.
 * Success: settle the stock (stock = avail, asOfDay = day), yield q = min(stock, y) with
 * y = base (+ toolBonus with a tool) to the actor, sources.harvest += q; a tool wears by
 * one use and breaks at toolLife (tools - 1, sinks.wear + 1, toolWear back to 0).
 */
function work(n: G2Numbers, view: WorkingCopy, actorId: string, siteKey: string, day: bigint): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('work')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  if (`${body.x},${body.y}` !== siteKey) return 'NOT_AVAILABLE';
  const site = view.get('site', siteKey);
  if (site === undefined) return 'NOT_AVAILABLE';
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
  if (!fits(held) || !fits(harvest)) return 'NOT_AVAILABLE';

  let wear: { readonly toolWear: bigint; readonly broke: boolean } | null = null;
  if (usesTool) {
    const vital = view.get('vital', actorId);
    if (vital === undefined) throw new InvariantError(`person ${actorId} has no vital row`);
    const used = BigInt(vital.toolWear) + 1n;
    wear = used === n.toolLife ? { toolWear: 0n, broke: true } : { toolWear: used, broke: false };
    if (wear.broke && !fits(BigInt(ledgerOf(view, 'tools').sinks.wear) + 1n)) return 'NOT_AVAILABLE';
  }

  view.put('site', siteKey, { ...site, stock: toIntString(stock - q), asOfDay: toIntString(day) });
  setQty(view, actorId, resource, held);
  view.put('ledger', resource, { ...ledger, sources: { ...ledger.sources, harvest: toIntString(harvest) } });
  if (wear !== null) {
    const vital = view.get('vital', actorId);
    if (vital === undefined) throw new InvariantError(`person ${actorId} has no vital row`);
    view.put('vital', actorId, { ...vital, toolWear: toIntString(wear.toolWear) });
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
 *  - NOT_AVAILABLE: no "craft" capability / no body / body not on a settlement centre;
 *  - INSUFFICIENT: wood < 2 or ore < 1;
 *  - NOT_AVAILABLE: the tools holding or a ledger counter would leave the IntString range.
 * Success: wood - 2, ore - 1, tools + 1; ledger wood/ore sinks.craft + 2/1, tools sources.craft + 1.
 */
function craft(centres: ReadonlySet<string>, view: WorkingCopy, actorId: string): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined || !actor.capabilities.includes('craft')) return 'NOT_AVAILABLE';
  const body = view.get('body', actorId);
  if (body === undefined) return 'NOT_AVAILABLE';
  if (!centres.has(`${body.x},${body.y}`)) return 'NOT_AVAILABLE';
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
  if (!fits(tools) || !fits(woodSink) || !fits(oreSink) || !fits(toolsSource)) return 'NOT_AVAILABLE';

  setQty(view, actorId, 'wood', wood - 2n);
  setQty(view, actorId, 'ore', ore - 1n);
  setQty(view, actorId, 'tools', tools);
  view.put('ledger', 'wood', { ...woodLedger, sinks: { ...woodLedger.sinks, craft: toIntString(woodSink) } });
  view.put('ledger', 'ore', { ...oreLedger, sinks: { ...oreLedger.sinks, craft: toIntString(oreSink) } });
  view.put('ledger', 'tools', { ...toolsLedger, sources: { ...toolsLedger.sources, craft: toIntString(toolsSource) } });
  return null;
}

/** The op semantics of r3 during tick T. */
export function r3OpsAt(env: G2Env, T: bigint): OpApplier {
  const n = g2Numbers(env.params);
  const day = dayOf(n, T);
  let centres: ReadonlySet<string> | null = null;
  return (view, actorId, op) => {
    switch (op.kind) {
      case 'MOVE':
      case 'TRANSFER':
        return applyR2Op(view, actorId, op);
      case 'WORK':
        return work(n, view, actorId, op.site, day);
      case 'CRAFT':
        // settlement centres are not rows of the state: they follow from the generator (seed, params)
        centres ??= g2Layout(env.seed, env.params).centreKeys;
        return craft(centres, view, actorId);
    }
  };
}
