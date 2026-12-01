// The resource ledger of phase1-rules-m1 §3.6 as a property: at every commit of
// random g2 histories (WORK / CRAFT / TRANSFER / MOVE / cancels / re-sends / rule
// switches and ticks across day boundaries and seasons) and for every resource,
//   Σ balance.qty = genesis + sources.craft + sources.harvest − sinks.craft − sinks.eat − sinks.wear.
// Besides: no negative balance, no site above its cap, toolWear < toolLife,
// hunger <= hungerMax, every delta conserves on its own, the daily job runs exactly
// at day starts and first, the derived indexes and the hash tree follow the rows,
// and no transition alters a state it was given.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyCommit, dayOf, g2Numbers, genesis, isDayStart, makeWorldEnv, rootCost, stageCost } from '../src/index.ts';
import type { CommitBundle, G2Params, WorldEnv, WorldState } from '../src/index.ts';
import { driveG2, g2ScenarioArb } from './g2-history.ts';
import type { G2Step } from './g2-history.ts';
import { expectIndexesMatchRows, expectRootsConsistent, indepC1, snapshotOf } from './helpers.ts';
import { fcParams } from './history.ts';

const RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood'];
const INT = /^(0|[1-9][0-9]*)$/;

function totals(state: WorldState): Map<string, bigint> {
  const out = new Map<string, bigint>(RESOURCES.map((r) => [r, 0n]));
  for (const b of state.rows('balance')) {
    expect(b.qty, `balance ${b.actorId}/${b.resource}`).toMatch(INT);
    out.set(b.resource, (out.get(b.resource) ?? 0n) + BigInt(b.qty));
  }
  return out;
}

/** The invariants that must hold after every commit. */
function checkState(state: WorldState, params: G2Params, genesisTotals: ReadonlyMap<string, bigint>): void {
  const n = g2Numbers(params);
  const sums = totals(state);
  expect(state.size('ledger')).toBe(5);
  for (const l of state.rows('ledger')) {
    for (const v of [l.genesis, l.sources.craft, l.sources.harvest, l.sinks.craft, l.sinks.eat, l.sinks.wear]) expect(v).toMatch(INT);
    expect(BigInt(l.genesis), `genesis of ${l.resource} never changes`).toBe(genesisTotals.get(l.resource));
    const expected = BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear);
    expect(sums.get(l.resource), `Σ ${l.resource}`).toBe(expected);
    // only the documented reasons move each resource
    if (l.resource !== 'grain') expect(l.sinks.eat).toBe('0');
    if (l.resource !== 'tools') expect([l.sinks.wear, l.sources.craft]).toEqual(['0', '0']);
    if (l.resource !== 'wood' && l.resource !== 'ore') expect(l.sinks.craft).toBe('0');
    if (l.resource === 'coin' || l.resource === 'tools') expect(l.sources.harvest).toBe('0');
  }
  const today = dayOf(n, BigInt(state.head().tick));
  for (const s of state.rows('site')) {
    const stock = BigInt(s.stock);
    expect(s.stock).toMatch(INT);
    expect(BigInt(s.asOfDay) <= today).toBe(true);
    if (s.kind === 'field') expect(stock <= n.fieldCap, `field ${s.x},${s.y} above its cap`).toBe(true);
    else if (s.kind === 'woodlot') expect(stock <= n.timberCap, `woodlot ${s.x},${s.y} above its cap`).toBe(true);
    else expect(stock <= n.oreMin + n.oreSpan - 1n, `mine ${s.x},${s.y} above its genesis maximum`).toBe(true);
  }
  for (const v of state.rows('vital')) {
    expect(BigInt(v.toolWear) < n.toolLife, `toolWear of ${v.actorId}`).toBe(true);
    expect(BigInt(v.hunger) <= n.hungerMax, `hunger of ${v.actorId}`).toBe(true);
    expect(v.fatigue).toMatch(INT);
  }
  // mind orders (phase1-rules-m2 §5, §9): only internal NPCs have them, at most one live each
  const liveMind = new Map<string, number>();
  for (const o of state.rows('order')) {
    if (o.issuer[0] !== 'sys/mind') continue;
    expect(o.issuer[1]).toBe(o.actorId);
    expect(state.get('npc', o.actorId)?.controller, `mind order ${o.orderId} of an external body`).toBe('internal');
    expect(o.orderId).toMatch(new RegExp(`^m/(0|[1-9][0-9]*)/${o.actorId}$`));
    expect(o.plan?.length).toBe(Number(o.stageCount));
    // cut down to the structural limits of a command (phase1-rules-m2 §6.7)
    expect(stageCost(o.plan!, 0) <= BigInt(params.limits.tickBudget)).toBe(true);
    expect(rootCost(o.plan!) <= BigInt(params.limits.rootBudget)).toBe(true);
    expect(o.plan!.reduce((sum, st) => sum + BigInt(st.after), 0n) <= BigInt(params.limits.maxSpanTicks)).toBe(true);
    if (o.status === 'pending' || o.status === 'waiting') liveMind.set(o.actorId, (liveMind.get(o.actorId) ?? 0) + 1);
  }
  for (const [actor, count] of liveMind) expect(count, `live mind orders of ${actor}`).toBe(1);
  for (const [actor, count] of liveMind) expect(state.liveOrderCountOfIssuer('sys/mind', actor)).toBe(count);
  for (const m of state.rows('mind')) expect(state.get('npc', m.actorId)?.controller).toBe('internal');
}

/** Every delta conserves by itself: per resource, the change of Σ balances equals the change of sources − sinks. */
function checkDelta(delta: CommitBundle['deltas'][number]): void {
  const move = new Map<string, bigint>();
  const add = (r: string, by: bigint): void => {
    move.set(r, (move.get(r) ?? 0n) + by);
  };
  for (const ch of delta.changes) {
    const before = ch.before as Record<string, any> | null;
    const after = ch.after as Record<string, any> | null;
    if (ch.table === 'balance') add(String(after?.['resource'] ?? before?.['resource']), BigInt(after?.['qty'] ?? '0') - BigInt(before?.['qty'] ?? '0'));
    if (ch.table === 'ledger') {
      const net = (l: Record<string, any> | null): bigint =>
        l === null ? 0n : BigInt(l['sources']['craft']) + BigInt(l['sources']['harvest']) - BigInt(l['sinks']['craft']) - BigInt(l['sinks']['eat']) - BigInt(l['sinks']['wear']);
      add(String(after?.['resource']), -(net(after) - net(before)));
    }
  }
  for (const [r, v] of move) expect(v, `delta ${delta.deltaSeq} moves ${r} out of thin air`).toBe(0n);
}

function checkTick(step: Extract<G2Step, { kind: 'tick' }>, env: WorldEnv): void {
  const params = env.params as G2Params;
  const n = g2Numbers(params);
  const commit = step.commit;
  const T = BigInt(commit.record.tickAfter);
  const sys = commit.record.executed.filter((e) => e.jobId.startsWith('sys/'));
  if (isDayStart(n, T)) {
    // exactly one daily job, first, with the first delta of the tick
    expect(sys).toHaveLength(1);
    const first = commit.record.executed[0]!;
    expect(first).toEqual({ jobId: `sys/day/${dayOf(n, T).toString()}`, outcome: 'ok', reason: null, deltaSeq: commit.deltas[0]!.deltaSeq });
    expect(commit.deltas[0]).toMatchObject({ execIndex: '0', class: 'V', ops: [], rng: [], cause: { jobId: first.jobId, orderId: null, stage: null } });
    // who ate: every active person that held grain at the start of the tick
    let eaters = 0n;
    for (const a of step.before.rows('actor')) {
      if (a.kind === 'person' && a.status === 'active' && BigInt(step.before.get('balance', [a.actorId, 'grain'])?.qty ?? '0') >= 1n) eaters += 1n;
    }
    const eat = (s: WorldState): bigint => BigInt(s.get('ledger', 'grain')!.sinks.eat);
    const sysLedger = commit.deltas[0]!.changes.find((ch) => ch.table === 'ledger');
    const eatenBySystem = sysLedger === undefined ? 0n : BigInt((sysLedger.after as any).sinks.eat) - BigInt((sysLedger.before as any).sinks.eat);
    expect(eatenBySystem).toBe(eaters);
    expect(eat(step.after) - eat(step.before)).toBe(eaters); // no order eats
  } else {
    expect(sys).toEqual([]);
  }
  // the think phase (phase1-rules-m2 §6.1, §6.7): new mind orders are m/T/actor with a first job due T + 1;
  // an NPC whose mind order ended in this tick thinks again in this tick (its mind row changes)
  const mindRows = new Map(commit.record.control.filter((ch) => ch.table === 'mind').map((ch) => [ch.key as string, ch]));
  for (const ch of commit.record.control) {
    if (ch.table !== 'order' || ch.before !== null) continue;
    const order = ch.after as any;
    expect(order.orderId).toBe(`m/${commit.record.tickAfter}/${order.actorId as string}`);
    expect(step.after.get('job', `${order.orderId as string}/0`)?.dueTick).toBe((T + 1n).toString());
    expect((mindRows.get(order.actorId)?.after as any)?.thinkAt).toBe((T + 1n).toString());
  }
  for (const e of commit.record.executed) {
    if (!e.jobId.startsWith('m/')) continue;
    const order = step.after.get('order', e.jobId.slice(0, e.jobId.lastIndexOf('/')))!;
    if (order.status === 'pending' || order.status === 'waiting') continue;
    const mind = mindRows.get(order.actorId);
    expect(mind, `${order.actorId} thinks again after its order ended at ${commit.record.tickAfter}`).toBeDefined();
    expect(BigInt((mind!.after as any).thinkAt) > T).toBe(true);
  }
  // order jobs never carry a null cause; deltas are numbered consecutively
  commit.deltas.forEach((d, i) => {
    expect(d.tick).toBe(commit.record.tickAfter);
    if (i > 0 || !isDayStart(n, T)) expect(d.cause.orderId).not.toBeNull();
    if (i > 0) expect(BigInt(d.deltaSeq)).toBe(BigInt(commit.deltas[i - 1]!.deltaSeq) + 1n);
    checkDelta(d);
  });
}

describe('phase1-rules-m1 §3.6: the resource ledger balances at every commit of random g2 histories', () => {
  it('property: Σ balances = genesis + sources − sinks per resource; no negative balance; caps, wear and hunger bounds; indexes and roots', () => {
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        let genesisTotals: Map<string, bigint> | null = null;
        const result = driveG2(scenario, (step, env) => {
          genesisTotals ??= totals(step.before);
          if (step.kind === 'tick') checkTick(step, env);
          else if (step.commit !== null) for (const d of step.commit.deltas) checkDelta(d);
          if (step.kind !== 'tick' && step.commit !== null) expect(step.commit.stateChanges).toEqual([]); // acceptance / switching never touch state rows
          checkState(step.after, scenario.params, genesisTotals);
          if (step.after !== step.before) {
            expect(step.after.recomputeRoots()).toEqual({ stateRoot: step.after.stateRoot, controlRoot: step.after.controlRoot });
            expectIndexesMatchRows(step.after, ['pC']);
          }
          step.before.assertIndexesConsistent();
        });
        checkState(result.state, scenario.params, totals(result.genesisState));
        expectRootsConsistent(result.state);
      }),
      fcParams(80),
    );
  }, 240_000);

  it('property: no transition (accept, tick, switchRules, applyCommit) alters a g2 state it was given; histories are deterministic', () => {
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        const kept: { state: WorldState; snapshot: string }[] = [];
        const result = driveG2(scenario, (step) => {
          if (step.commit !== null) kept.push({ state: step.before, snapshot: snapshotOf(step.before) });
        });
        let replayed = genesis(makeWorldEnv(scenario.seed, scenario.params)).state;
        for (const bundle of result.commits.slice(1)) {
          const snapshot = snapshotOf(replayed);
          const next = applyCommit(replayed, bundle);
          expect(snapshotOf(replayed)).toBe(snapshot);
          expect([next.stateRoot, next.controlRoot, next.logHead]).toEqual([bundle.record.stateRoot, bundle.record.controlRoot, bundle.hash]);
          replayed = next;
        }
        expect(indepC1(replayed.dump())).toBe(indepC1(result.state.dump()));
        for (const { state, snapshot } of kept) {
          expect(snapshotOf(state)).toBe(snapshot);
          state.assertIndexesConsistent();
        }
        const again = driveG2(JSON.parse(JSON.stringify(scenario)) as typeof scenario);
        expect(again.commits.map((c) => c.hash)).toEqual(result.commits.map((c) => c.hash));
      }),
      fcParams(40),
    );
  }, 240_000);

  it('the generator reaches the interesting outcomes (guards against a vacuous property)', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        driveG2(scenario, (step) => {
          if (step.kind !== 'tick') {
            seen.add(`${step.kind}:${step.code}`);
            return;
          }
          for (const e of step.commit.record.executed) seen.add(e.jobId.startsWith('sys/') ? 'exec:sys' : `exec:${e.outcome}:${e.reason ?? '-'}`);
          const l = (s: WorldState, r: string): Record<string, any> => s.get('ledger', r)! as Record<string, any>;
          if (l(step.after, 'grain')['sources']['harvest'] !== l(step.before, 'grain')['sources']['harvest']) seen.add('harvest:grain');
          if (l(step.after, 'wood')['sources']['harvest'] !== l(step.before, 'wood')['sources']['harvest']) seen.add('harvest:wood');
          if (l(step.after, 'ore')['sources']['harvest'] !== l(step.before, 'ore')['sources']['harvest']) seen.add('harvest:ore');
          if (l(step.after, 'tools')['sources']['craft'] !== l(step.before, 'tools')['sources']['craft']) seen.add('craft');
          if (l(step.after, 'tools')['sinks']['wear'] !== l(step.before, 'tools')['sinks']['wear']) seen.add('tool-broke');
          if (step.after.rows('vital').some((v) => v.hunger !== '0')) seen.add('hungry');
          for (const ch of step.commit.record.control) {
            if (ch.table === 'order' && ch.before === null && (ch.after as any).issuer[0] === 'sys/mind') seen.add('mind-order');
            if (ch.table === 'mind' && ch.before !== null && ch.after !== null) {
              const created = step.commit.record.control.some((o) => o.table === 'order' && o.before === null && (o.after as any).actorId === (ch.after as any).actorId);
              if (!created) seen.add('mind-rest');
            }
          }
          for (const e of step.commit.record.executed) if (e.jobId.startsWith('m/')) seen.add(`mind-exec:${e.outcome}:${e.reason ?? '-'}`);
          for (const d of step.commit.deltas) {
            for (const ch of d.changes) {
              if (ch.table !== 'site' || ch.before === null || ch.after === null) continue;
              const grew = BigInt((ch.after as any).asOfDay) > BigInt((ch.before as any).asOfDay);
              if (grew) seen.add('settled-later-day');
            }
            if (d.cause.orderId === null && d.changes.length === 0) seen.add('empty-daily-delta');
          }
        });
      }),
      { numRuns: 150, seed: 20261201 },
    );
    for (const outcome of [
      'accept:ACCEPTED',
      'accept:INVALID_DECLARATION',
      'accept:NOT_AVAILABLE',
      'accept:DUPLICATE',
      'rules:RULES_SWITCHED',
      'rules:UNSUPPORTED_VERSION',
      'exec:sys',
      'exec:ok:-',
      'exec:failed:DEPLETED',
      'exec:failed:INSUFFICIENT',
      'exec:failed:NOT_AVAILABLE',
      'exec:cancelled:-',
      'harvest:grain',
      'harvest:wood',
      'harvest:ore',
      'craft',
      'tool-broke',
      'hungry',
      'settled-later-day',
      'empty-daily-delta',
      'mind-order',
      'mind-rest',
      'mind-exec:ok:-',
    ]) {
      expect(seen, `generator never produced ${outcome}`).toContain(outcome);
    }
  }, 240_000);
});
