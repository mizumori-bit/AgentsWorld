// phase2-rules-m4 §7: the mind orders of crafting to sell and of buying materials, checked where they are
// made. A mind order is made at the end of the tick that thinks (after its jobs), so the commit's after-state
// is the state the Controller saw: its holdings, its updated beliefs and the markets in sight.
// - an order that CRAFTs while the NPC holds a tool is a "craftsell": K holds and M ≥ 1 at that point;
// - an order that BUYs wood or ore without taking up a trade intent is a "buymat": crafting to sell is open,
//   q ≥ lack, and the quantity at the believed ask costs no more than spendable (q ≤ spendable div ask_b).
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { beliefsAfter, craftSaleOf, makeWorldEnv, mindConstants, perceive } from '../src/index.ts';
import type { CommitBundle, G2Env, OrderRow, WorldEnv, WorldState } from '../src/index.ts';
import { G2World, G2_PARAMS, G2_SEED, g2With } from './g2-helpers.ts';
import { G2_SMALL_SEEDS, driveG2, g2ParamsArb, g2ScenarioArb } from './g2-history.ts';
import type { G2Scenario } from './g2-history.ts';
import { fcParams } from './history.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

type Seen = { craftsell: number; buymat: number };

function g2EnvOf(env: WorldEnv): G2Env {
  return env as G2Env;
}

/** Check every mind order the commit created (phase2-rules-m4 §7). */
function checkMindOrders(before: WorldState, after: WorldState, commit: CommitBundle, env: G2Env, seen: Seen): void {
  const T = BigInt(commit.record.tickAfter);
  const k = mindConstants(env, after.get('rules', 'rules')!.rules);
  for (const ch of commit.record.control) {
    if (ch.table !== 'order' || ch.before !== null) continue;
    const order = ch.after as OrderRow;
    if (order.issuer[0] !== 'sys/mind' || order.plan === undefined) continue;
    const a = order.actorId;
    const last = order.plan.at(-1)!.ops.at(-1)! as { kind: string; resource?: string; qty?: string };
    const hold = (r: string): bigint => BigInt(after.get('balance', [a, r])?.qty ?? '0');
    const view = perceive(after, env, a, T);
    const beliefs = beliefsAfter(view);
    const sale = craftSaleOf(view, k, beliefs);
    if (last.kind === 'CRAFT' && hold('tools') >= 1n) {
      seen.craftsell += 1;
      expect(sale.open, `craftsell of ${a} at ${String(T)}: K`).toBe(true);
      expect(sale.mt).not.toBeNull();
      const mt = beliefs.find((b) => b.settlementId === sale.mt)!;
      expect(hold('tools') - k.keep.tools < BigInt(mt.bidDepth.tools)).toBe(true);
      expect(sale.M >= 1n, `craftsell of ${a} at ${String(T)}: M`).toBe(true);
      expect(hold('wood') >= 2n && hold('ore') >= 1n).toBe(true);
    }
    if (last.kind === 'BUY' && (last.resource === 'wood' || last.resource === 'ore')) {
      const was = before.get('mind', a)?.intent ?? null;
      const now = after.get('mind', a)?.intent ?? null;
      if (now !== null && JSON.stringify(now) !== JSON.stringify(was)) continue; // a trade (phase1-rules-m3 §7.5)
      seen.buymat += 1;
      expect(sale.open, `buymat of ${a} at ${String(T)}: open`).toBe(true);
      // the market it buys at: the centre the plan ends on (or the one it stands on)
      const moves = order.plan.flatMap((s) => s.ops).filter((op) => op.kind === 'MOVE') as { toX: string; toY: string }[];
      const at = moves.length === 0 ? view.position : { x: moves.at(-1)!.toX, y: moves.at(-1)!.toY };
      const s = beliefs.find((b) => b.x === at.x && b.y === at.y)!;
      expect(s, `buymat of ${a} at ${String(T)}: a believed market at ${at.x},${at.y}`).toBeDefined();
      const r = last.resource;
      const q = BigInt(last.qty!);
      const lack = (r === 'wood' ? 2n : 1n) - hold(r);
      expect(q >= lack && lack >= 1n).toBe(true);
      expect(q * BigInt(s.prices[r]) <= sale.spendable, `buymat of ${a} at ${String(T)}: pays at most spendable`).toBe(true);
      expect(sale.bestBid.tools - 2n * BigInt(s.prices.wood) - BigInt(s.prices.ore) >= 1n).toBe(true);
    }
  }
}

/**
 * Random small worlds tilted towards crafting to sell: every NPC starts with a tool, markets with coin and the
 * fixture's prices, woodlots and mines that yield, some coin and a small reserve; the minds only (ticks).
 */
const craftScenarioArb: fc.Arbitrary<G2Scenario> = fc.record({
  seed: fc.constantFrom(...G2_SMALL_SEEDS),
  params: fc
    .tuple(g2ParamsArb, fc.constantFrom('0', '20', '60'), fc.constantFrom('0', '3', '20'), fc.constantFrom('200', '2000'))
    .map(([p, coin, keepCoin, marketCoin]) =>
      g2With(
        {
          start: { coin, toolsEvery: '1' },
          laws: { ...p.laws, timberCap: '6', timberGrowth: '1', oreMin: '3', yieldWood: '3', yieldOre: '2', fatigueMax: '12', toolLife: '3' },
          market: { ...G2_PARAMS.market, coin: marketCoin },
          keep: { grain: p.keep.grain, ore: '1', tools: '1', wood: '2', coin: keepCoin },
          tax: { head: '0', wealthPerMille: p.tax.wealthPerMille },
          limits: { ...p.limits, mindBudget: '128', tickBudget: '128' },
        },
        p,
      ),
    ),
  actions: fc.integer({ min: 40, max: 160 }).map((n) => [{ t: 'tick' as const, n }]),
});

describe('phase2-rules-m4 §7: craftsell and buymat orders', () => {
  it('the G2 fixture until both have occurred (at most 40 days): craftsell and buymat orders, each satisfying its conditions where it is made', () => {
    const w = new G2World(G2_PARAMS, G2_SEED);
    const env = g2EnvOf(makeWorldEnv(G2_SEED, G2_PARAMS));
    const seen: Seen = { craftsell: 0, buymat: 0 };
    const days = 40 * Number(G2_PARAMS.calendar.ticksPerDay);
    for (let i = 0; i < days && (seen.craftsell === 0 || seen.buymat === 0); i++) {
      const before = w.state;
      for (const c of w.tick()) checkMindOrders(before, w.state, c, env, seen);
    }
    expect(seen.craftsell).toBeGreaterThan(0);
    expect(seen.buymat).toBeGreaterThan(0);
  });

  it('property: in random g2 histories, every craftsell and buymat order satisfies its conditions where it is made', () => {
    const seen: Seen = { craftsell: 0, buymat: 0 };
    fc.assert(
      fc.property(fc.oneof(g2ScenarioArb, craftScenarioArb, craftScenarioArb), (scenario) => {
        driveG2(scenario, (step, env) => {
          if (step.kind === 'tick') checkMindOrders(step.before, step.after, step.commit, g2EnvOf(env), seen);
        });
      }),
      fcParams(60),
    );
    // the random worlds exercise both (a guard on the generator, not on the rules)
    expect(seen.craftsell).toBeGreaterThan(0);
    expect(seen.buymat).toBeGreaterThan(0);
  });
});
