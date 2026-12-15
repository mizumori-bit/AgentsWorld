// Verify re-runs the think phase (phase1-rules-m2 §5–§7), so the r14 candidates of phase2-rules-m4 §4 are
// re-derived too: a mind order for crafting to sell where K does not hold, or a materials purchase above the
// NPC's spendable coin, is refused (replay, which re-derives nothing, accepts both).
import { describe, expect, it, vi } from 'vitest';
import { beliefsAfter, craftSaleOf, makeWorldEnv, mindConstants, perceive, testRegistry } from '../../core/src/index.ts';
import type { CommitBundle, G2Env, MindRow, OrderRow, WorldState } from '../../core/src/index.ts';
import { G2World, G2_PARAMS, G2_SEED } from '../../core/test/g2-helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

// Heavy: up to twenty G2 days re-executed by verify (the root default is 60 s); on g2 version 10's map crafting to sell
// stays open for everybody's first two weeks, so the situations come later than on earlier maps.
vi.setConfig({ testTimeout: 600_000 });

const env = makeWorldEnv(G2_SEED, G2_PARAMS) as G2Env;

type Found = { index: number; orderId: string; actorId: string; order: OrderRow };

/**
 * The G2 fixture tick by tick until `pick` finds a mind order (the commit's after-state is what the
 * Controller saw: phase2-rules-m4 §7); the world, its states, and what was found.
 */
function runUntil(pick: (before: WorldState, after: WorldState, commit: CommitBundle, order: OrderRow) => boolean, maxTicks: number): { w: G2World; states: WorldState[]; found: Found } {
  const w = new G2World(G2_PARAMS, G2_SEED);
  const states: WorldState[] = [w.state];
  for (let i = 0; i < maxTicks; i++) {
    const before = w.state;
    const [commit] = w.tick();
    states.push(w.state);
    for (const ch of commit!.record.control) {
      if (ch.table !== 'order' || ch.before !== null) continue;
      const order = ch.after as OrderRow;
      if (order.issuer[0] !== 'sys/mind' || order.plan === undefined) continue;
      if (pick(before, w.state, commit!, order)) return { w, states, found: { index: w.commits.length - 1, orderId: order.orderId, actorId: order.actorId, order } };
    }
  }
  throw new Error(`nothing found in ${String(maxTicks)} ticks`);
}

function saleAt(state: WorldState, actorId: string, T: string): ReturnType<typeof craftSaleOf> & { view: ReturnType<typeof perceive> } {
  const view = perceive(state, env, actorId, BigInt(T));
  return { ...craftSaleOf(view, mindConstants(env, state.get('rules', 'rules')!.rules), beliefsAfter(view)), view };
}

const holding = (state: WorldState, a: string, r: string): bigint => BigInt(state.get('balance', [a, r])?.qty ?? '0');

function forged(w: G2World, states: readonly WorldState[], index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> {
  const c = loose(w.commits[index]!);
  change(c);
  const f = forgeOn(states[index - 1]!, c);
  return historyOf({ commits: w.commits.slice(0, index), env }).put(asRecorded(f.commit));
}

const orderChange = (c: LooseCommit, orderId: string): LooseChange => c.record.control.find((ch) => ch.table === 'order' && ch.key === orderId)!;

function expectRefused(result: VerifyResult, commitNo: number, orderId: string): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject({ commitNo: String(commitNo), what: 'control', table: 'order', key: orderId });
}

describe('forged r14 mind orders (phase2-rules-m4 §4): replay accepts them, verify re-thinks and refuses them', () => {
  it('a craftsell (CRAFT while holding a tool) by an NPC for which crafting to sell is closed or does not pay', () => {
    const { w, states, found } = runUntil((_b, after, commit, order) => {
      const a = order.actorId;
      if (holding(after, a, 'tools') < 1n) return false;
      const last = order.plan!.at(-1)!.ops.at(-1)!;
      if (last.kind === 'CRAFT') return false;
      const sale = saleAt(after, a, commit.record.tickAfter);
      return !(sale.open && sale.M >= 1n);
    }, 144 * 20);
    const h = forged(w, states, found.index, (c) => {
      const order = orderChange(c, found.orderId).after as { plan: { after: string; ops: Record<string, string>[] }[]; stageCount: string };
      order.plan = [{ after: '1', ops: [{ kind: 'CRAFT', recipe: 'tools' }] }];
      order.stageCount = '1';
    });
    expect(replay(h, { resume: true }).commitNo).toBe(String(found.index));
    expectRefused(verify(h, testRegistry()), found.index, found.orderId);
  });

  it('a buymat BUY whose cost at the believed ask is above spendable = max(0, coin − keep.coin)', () => {
    const { w, states, found } = runUntil((before, after, _commit, order) => {
      const last = order.plan!.at(-1)!.ops.at(-1)! as { kind: string; resource?: string };
      if (last.kind !== 'BUY' || (last.resource !== 'wood' && last.resource !== 'ore')) return false;
      const was = (before.get('mind', order.actorId) as MindRow).intent;
      const now = (after.get('mind', order.actorId) as MindRow).intent;
      return !(now !== null && JSON.stringify(now) !== JSON.stringify(was)); // not a trade
    }, 144 * 20);
    const T = w.commits[found.index]!.record.tickAfter;
    const sale = saleAt(states[found.index]!, found.actorId, T);
    const last = found.order.plan!.at(-1)!.ops.at(-1)! as { resource: 'ore' | 'wood'; qty: string };
    // the market it buys at: where the plan ends
    const moves = found.order.plan!.flatMap((s) => s.ops).filter((op) => op.kind === 'MOVE') as { toX: string; toY: string }[];
    const at = moves.length === 0 ? sale.view.position : { x: moves.at(-1)!.toX, y: moves.at(-1)!.toY };
    const ask = BigInt(beliefsAfter(sale.view).find((b) => b.x === at.x && b.y === at.y)!.prices[last.resource]);
    expect(BigInt(last.qty) * ask).toBeLessThanOrEqual(sale.spendable);
    const above = sale.spendable / ask + 1n; // one more than spendable buys at that ask
    expect(above * ask).toBeGreaterThan(sale.spendable);
    const h = forged(w, states, found.index, (c) => {
      const order = orderChange(c, found.orderId).after as { plan: { ops: Record<string, string>[] }[] };
      order.plan.at(-1)!.ops.at(-1)!['qty'] = above.toString();
    });
    expect(replay(h, { resume: true }).commitNo).toBe(String(found.index));
    expectRefused(verify(h, testRegistry()), found.index, found.orderId);
  });
});
