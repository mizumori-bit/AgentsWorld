// Phase 2 M3b (phase2-rules-m3): the pace of the bodies (§3), the fatigue ceiling (§4) and the improved
// routines (§5), on small hand-checked worlds. Expected values are worked out from the rules in the
// comments next to them, never copied from a run.
import { describe, expect, it } from 'vitest';
import { RULES_R14V2_DIGEST, internalReceiptOf, museOf, publicReceiptOf } from '../src/index.ts';
import type { G2Env } from '../src/index.ts';
import { WorkingCopy } from '../src/r2/ops.ts';
import { r14OpsAt } from '../src/r14/ops.ts';
import type { ExpRow, WorldState } from '../src/index.ts';
import { G2World, G2_CENTRES, G2_PARAMS, T_PARAMS, applyOp, assayOp, craft, experimentOp, g2Command, g2Stage, g2With, nearestSite, say, sell, work } from './g2-helpers.ts';
import type { G2OpJson, RoutineJson } from './g2-helpers.ts';
import { transfer } from './helpers.ts';

const CENTRE0 = G2_CENTRES[0]!;
const [CX, CY] = CENTRE0.split(',') as [string, string];
const move = (x: string | number, y: string | number): G2OpJson => ({ kind: 'MOVE', toX: String(x), toY: String(y) });
/** T_PARAMS: everybody external at its centre, ticksPerStep 2, fatigueRecovery 2, fatigueMax 12. */
const FIELD = nearestSite(new G2World().genesisState, CENTRE0, 's/0', 'field');
const [FX, FY] = FIELD.key.split(',') as [string, string];

function expOf(state: WorldState, actorId: string): ExpRow[] {
  return state
    .rows('exp')
    .filter((r) => r.actorId === actorId)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

function routine(plan: RoutineJson['plan'], fields: Partial<Omit<RoutineJson, 'plan'>> = {}): RoutineJson {
  return { plan, maxRuns: '100', untilTick: '1000', stopIfHungerAtLeast: '99', everyTicks: '1', stopAfterFailures: '100', ...fields };
}

/** Set fields of a body's vital row (a test-only edit of the state). */
function setVital(w: G2World, actorId: string, fields: { fatigue?: string; hunger?: string }): void {
  const edit = w.state.edit();
  edit.put('vital', actorId, { ...w.state.get('vital', actorId)!, ...fields });
  w.state = edit.build();
}

describe('the pace checks at acceptance (phase2-rules-m3 §3.4)', () => {
  const w = new G2World();
  const code = (plan: ReturnType<typeof g2Stage>[], key: string): string => w.accept('pA', g2Command(key, 'n/0/0', 50, ...plan)).code;
  const detail = (plan: ReturnType<typeof g2Stage>[], key: string): string => {
    const r = w.accept('pA', g2Command(key, 'n/0/0', 50, ...plan));
    return 'detail' in r ? r.detail : r.code;
  };

  it('a stage holds at most one MOVE, WORK, CRAFT, ASSAY, EXPERIMENT or APPLY; SELL, BUY, TRANSFER and SAY do not count', () => {
    const one = 'at most one body op (MOVE, WORK, CRAFT, ASSAY, EXPERIMENT, APPLY) per stage';
    expect(detail([g2Stage(0, move(FX, FY), move(CX, CY))], 'a1')).toBe(`command-v1: plan[0]: ${one}`);
    expect(code([g2Stage(0, work(FIELD.key), craft())], 'a2')).toBe('INVALID_DECLARATION');
    expect(detail([g2Stage(0, say('hi')), g2Stage(1, move(FX, FY), work(FIELD.key))], 'a3')).toBe(`command-v1: plan[1]: ${one}`);
    // phase3-rules-m3 §6: the research ops are body ops
    expect(detail([g2Stage(0, assayOp(), experimentOp('grind', { grain: 9 }))], 'a4')).toBe(`command-v1: plan[0]: ${one}`);
    expect(code([g2Stage(0, applyOp(`d/${'0'.repeat(24)}`), craft())], 'a5')).toBe('INVALID_DECLARATION');
    const other = new G2World();
    expect(other.accept('pA', g2Command('a6', 'n/0/0', 50, g2Stage(0, assayOp(), say('hi')), g2Stage(1, experimentOp('grind', { grain: 9 })), g2Stage(1, applyOp(`d/${'0'.repeat(24)}`)))).code).toBe('ACCEPTED');
    expect(code([g2Stage(0, move(FX, FY), sell('grain', 1), say('hi'), transfer('n/0/1', 1, 'coin'))], 'ok1')).toBe('ACCEPTED');
  });

  it('the stage after a stage with a MOVE waits at least ticksPerStep (2) ticks', () => {
    expect(detail([g2Stage(0, move(FX, FY)), g2Stage(1, work(FIELD.key))], 'b1')).toBe('command-v1: plan[1]: after must be >= ticksPerStep after a stage with a MOVE');
    expect(code([g2Stage(0, move(FX, FY)), g2Stage(1, say('hi'))], 'b2')).toBe('INVALID_DECLARATION'); // whatever the next stage holds
    expect(code([g2Stage(0, work(FIELD.key)), g2Stage(1, work(FIELD.key))], 'ok2')).toBe('ACCEPTED'); // no MOVE before: 1 is enough
    expect(code([g2Stage(0, move(FX, FY)), g2Stage(2, work(FIELD.key))], 'ok3')).toBe('ACCEPTED');
  });

  it('the same checks on a routine plan (config-v1)', () => {
    const cfg = (key: string, plan: ReturnType<typeof g2Stage>[]): string => w.accept('pA', { schema: 'config-v1', key, actor: 'n/0/1', routine: routine(plan) }).code;
    expect(cfg('c1', [g2Stage(0, move(FX, FY), work(FIELD.key))])).toBe('INVALID_DECLARATION');
    expect(cfg('c2', [g2Stage(0, move(FX, FY)), g2Stage(1, move(CX, CY))])).toBe('INVALID_DECLARATION');
    expect(cfg('c3', [g2Stage(0, move(FX, FY)), g2Stage(2, move(CX, CY))])).toBe('ACCEPTED');
  });

  it('everyTicks >= 1 and 1 <= stopAfterFailures <= maxRuns (§5.1)', () => {
    const w = new G2World(); // a world of its own: the admissions of a tick are counted
    const cfg = (key: string, fields: Partial<Omit<RoutineJson, 'plan'>>): string =>
      w.accept('pA', { schema: 'config-v1', key, actor: 'n/0/2', routine: routine([g2Stage(0, say('hi'))], fields) }).code;
    expect(cfg('d1', { everyTicks: '0' })).toBe('INVALID_DECLARATION');
    expect(cfg('d2', { stopAfterFailures: '0' })).toBe('INVALID_DECLARATION');
    expect(cfg('d3', { maxRuns: '3', stopAfterFailures: '4' })).toBe('INVALID_DECLARATION');
    expect(cfg('d4', { maxRuns: '3', stopAfterFailures: '3', everyTicks: '7' })).toBe('ACCEPTED');
    expect(w.accept('pA', { schema: 'config-v1', key: 'd5', actor: 'n/0/2', routine: { plan: [g2Stage(0, say('hi'))], maxRuns: '3', untilTick: '99', stopIfHungerAtLeast: '9' } }).code).toBe(
      'INVALID_DECLARATION',
    ); // the M1 shape lacks the two new fields
    expect(museOf(w.state, 'n/0/2')!.routine).toMatchObject({ everyTicks: '7', stopAfterFailures: '3', runs: '0', failures: '0', lastRunTick: null, lastOrder: null });
  });
});

describe('the pace at execution (phase2-rules-m3 §3.2, §3.3)', () => {
  it('a MOVE sets readyTick = T + ticksPerStep, WORK and CRAFT T + 1; trade, transfer and speech keep it', () => {
    const w = new G2World();
    expect(w.state.get('body', 'n/0/0')!.readyTick).toBe('0');
    w.order('pA', 'n/0/0', move(FX, FY));
    w.tick(); // T = 1
    expect(w.state.get('body', 'n/0/0')!.readyTick).toBe('3');
    w.run('pA', 'n/0/0', work(FIELD.key)); // due at 3
    expect(w.state.head().tick).toBe('3');
    expect(w.state.get('body', 'n/0/0')!.readyTick).toBe('4');
    w.run('pA', 'n/0/0', say('hi'), transfer('n/0/1', 1, 'coin')); // T = 4: no body op
    expect(w.state.get('body', 'n/0/0')!.readyTick).toBe('4');
  });

  it('two orders of one body that both MOVE in a tick: the later one fails PACE; the earlier walks', () => {
    const w = new G2World();
    const a = w.order('pA', 'n/0/0', move(FX, FY));
    const b = w.order('pA', 'n/0/0', move(CX, CY)); // back again: one step from the field, so only the pace stops it
    const [c] = w.tick();
    expect([w.outcome('pA', a), w.outcome('pA', b)]).toEqual(['completed', 'failed:PACE']);
    expect(c!.record.executed.map((e) => [e.outcome, e.reason])).toEqual([
      ['ok', null],
      ['failed', 'PACE'],
    ]);
    expect(publicReceiptOf(w.state, 'pA', b)).toMatchObject({ status: 'failed', reason: 'PACE', deltaCount: '0' });
    expect(w.position('n/0/0')).toBe(FIELD.key);
  });

  it('PACE comes after the NOT_AVAILABLE checks, and a stage that is not a body op runs whatever the pace', () => {
    const w = new G2World();
    w.order('pA', 'n/0/0', move(FX, FY));
    const wall = w.order('pA', 'n/0/0', move(Number(FX) - 5, FY)); // not one step: NOT_AVAILABLE before PACE
    const talk = w.order('pA', 'n/0/0', say('hi'));
    w.tick();
    expect([w.outcome('pA', wall), w.outcome('pA', talk)]).toEqual(['failed:NOT_AVAILABLE', 'completed']);
  });

  it('the dry run of stage 0 does not check the pace: a walk of two steps is not refused up front', () => {
    const w = new G2World();
    const there = FIELD.path.length === 1 ? CENTRE0 : FIELD.path[1]!;
    const [tx, ty] = there.split(',') as [string, string];
    w.mustAccept('pA', g2Command('walk', 'n/0/0', 20, g2Stage(0, move(FX, FY)), g2Stage(2, move(tx, ty)))); // back and forth
    w.tickTo(3);
    expect(w.outcome('pA', 'walk')).toBe('completed');
    expect(w.state.get('body', 'n/0/0')!.readyTick).toBe('5');
  });

  it('a command made while its body waits: the first job and the receipt\'s eligibleTick move to readyTick (§3.3); expiresTick does not', () => {
    const w = new G2World();
    w.order('pA', 'n/0/0', move(FX, FY));
    w.tick(); // T = 1, readyTick 3
    const receipt = w.mustAccept('pA', g2Command('late', 'n/0/0', 9, g2Stage(0, work(FIELD.key))));
    expect(receipt.eligibleTick).toBe('3'); // E = 2, readyTick 3
    // the inbox row keeps E = 2, so the admissions of tick 2 count it (phase2-rules-m3 §10)
    expect(w.state.get('inbox', ['pA', 'late'])!.eligibleTick).toBe('2');
    // reachability counts from the shifted due: 3 + 0 < expiresTick, so expiresTick 3 is refused (§10)
    expect(w.accept('pA', g2Command('tight', 'n/0/0', 3, g2Stage(0, say('hi')))).code).toBe('INVALID_DECLARATION');
    expect(w.accept('pA', g2Command('tight', 'n/0/0', 4, g2Stage(0, say('hi')))).code).toBe('ACCEPTED');
    const job = internalReceiptOf(w.state, 'pA', 'late')!.jobId!;
    expect(w.state.get('job', job)).toMatchObject({ dueTick: '3' });
    expect(w.state.get('order', internalReceiptOf(w.state, 'pA', 'late')!.orderId!)!.expiresTick).toBe('9');
    w.tick(); // T = 2: not yet due
    expect(publicReceiptOf(w.state, 'pA', 'late')!.status).toBe('accepted');
    w.tick();
    expect(w.outcome('pA', 'late')).toBe('completed');
    // a body that has not moved: E itself
    expect(w.mustAccept('pA', g2Command('now', 'n/0/1', 9, g2Stage(0, say('hi')))).eligibleTick).toBe('4');
  });

  it('a mind order made in the tick of the NPC\'s last MOVE starts ticksPerStep after it (§3.3)', () => {
    const w = new G2World(G2_PARAMS);
    for (let i = 0; i < 3000; i++) {
      const [c] = w.tick();
      const T = BigInt(c!.record.tickAfter);
      for (const ch of c!.record.control) {
        if (ch.table !== 'order' || ch.before !== null || (ch.after as { issuer: string[] }).issuer[0] !== 'sys/mind') continue;
        const order = ch.after as { orderId: string; actorId: string };
        const due = BigInt(w.state.get('job', `${order.orderId}/0`)!.dueTick);
        const ready = BigInt(w.state.get('body', order.actorId)!.readyTick!);
        expect(due).toBe(ready > T + 1n ? ready : T + 1n);
        if (due > T + 1n) {
          // its last body op was a MOVE in this very tick
          const moved = c!.deltas.some((d) => d.ops.some((op) => op.kind === 'MOVE') && d.changes.some((x) => x.table === 'body' && x.key === order.actorId));
          expect(moved).toBe(true);
          expect(due).toBe(T + 2n);
          return;
        }
      }
    }
    throw new Error('no mind order started late in 3000 ticks');
  });
});

describe('the fatigue ceiling (phase2-rules-m3 §4)', () => {
  // fatigueMax 2; ticksPerStep 1 so that the walk to the field is quick
  const P = g2With({ laws: { fatigueMax: '2', ticksPerStep: '1' } }, T_PARAMS);
  /** n/0/1 (no tool: a WORK yields 4) on the field next to s/0, whose stock is 6 (an edit), at tick 1. */
  function onField(): G2World {
    const w = new G2World(P);
    const edit = w.state.edit();
    edit.put('site', FIELD.key, { ...w.state.get('site', FIELD.key)!, stock: '6' });
    w.state = edit.build();
    w.run('pA', 'n/0/1', move(FX, FY));
    return w;
  }

  it('WORK fails EXHAUSTED at fatigue >= fatigueMax, before DEPLETED; CRAFT too', () => {
    const w = onField();
    setVital(w, 'n/0/1', { fatigue: '2' });
    const { key } = w.run('pA', 'n/0/1', work(FIELD.key));
    expect(w.outcome('pA', key)).toBe('failed:EXHAUSTED');
    expect(w.state.get('site', FIELD.key)!.stock).toBe('6');
    setVital(w, 'n/0/0', { fatigue: '5' }); // at the centre, holding nothing to craft with
    const { key: c } = w.run('pA', 'n/0/0', craft());
    expect(w.outcome('pA', c)).toBe('failed:EXHAUSTED'); // not INSUFFICIENT
  });

  it('the dry run counts the fatigue of the earlier stages: the order fails up front', () => {
    const w = onField();
    setVital(w, 'n/0/1', { fatigue: '1' });
    const { key } = w.run('pA', 'n/0/1', work(FIELD.key), work(FIELD.key)); // 1 → 2, then 2 >= 2
    expect(w.outcome('pA', key)).toBe('failed:EXHAUSTED');
    expect(w.state.get('order', internalReceiptOf(w.state, 'pA', key)!.orderId!)!.pc).toBe('0');
    expect(w.state.get('site', FIELD.key)!.stock).toBe('6'); // nothing was worked
  });

  it('a later stage fails EXHAUSTED when another order tired the body in between; the next day it works again', () => {
    const w = onField(); // T = 1, fatigue 0
    w.tickTo(4); // day 1 starts: the story below fits in day 1 (ticks 5 to 7)
    // x: stage 0 at 5 (its dry run counts 0 → 1 → 2, which passes), stage 1 at 7
    w.mustAccept('pA', g2Command('x', 'n/0/1', 20, g2Stage(0, work(FIELD.key)), g2Stage(2, work(FIELD.key))));
    w.tick(); // T = 5: fatigue 1
    w.mustAccept('pA', g2Command('y', 'n/0/1', 20, g2Stage(0, work(FIELD.key))));
    w.tick(); // T = 6: y tires the body to 2
    expect(w.outcome('pA', 'y')).toBe('completed');
    expect(w.fatigue('n/0/1')).toBe('2');
    w.tick(); // T = 7: x's stage 1
    expect(w.outcome('pA', 'x')).toBe('failed:EXHAUSTED');
    expect(w.state.get('order', internalReceiptOf(w.state, 'pA', 'x')!.orderId!)!.pc).toBe('1');
    // T = 8 starts day 2: fatigue 2 − fatigueRecovery 2 = 0, and the field has grown 2
    w.tickTo(8);
    expect(w.fatigue('n/0/1')).toBe('0');
    const { key } = w.run('pA', 'n/0/1', work(FIELD.key));
    expect(w.outcome('pA', key)).toBe('completed');
  });
});

describe('routines with everyTicks and stopAfterFailures (phase2-rules-m3 §5)', () => {
  const cfg = (w: G2World, key: string, actor: string, r: RoutineJson): void => {
    w.mustAccept('pA', { schema: 'config-v1', key, actor, routine: r });
  };
  const orders = (w: G2World, actor: string): string[] => w.state.rows('order').filter((o) => o.issuer[0] === 'sys/routine' && o.actorId === actor).map((o) => o.orderId).sort((a, b) => Number(a.split('/')[1]) - Number(b.split('/')[1]));

  it('runs at most once every everyTicks ticks, counting from the tick of the last run\'s order', () => {
    const w = new G2World();
    cfg(w, 'g1', 'n/0/0', routine([g2Stage(0, say('hi'))], { everyTicks: '3' }));
    w.tickTo(10);
    expect(orders(w, 'n/0/0')).toEqual(['r/1/n/0/0', 'r/4/n/0/0', 'r/7/n/0/0', 'r/10/n/0/0']);
    expect(museOf(w.state, 'n/0/0')!.routine).toMatchObject({ runs: '4', failures: '0', lastRunTick: '10', lastOrder: 'r/10/n/0/0' });
  });

  it('stops FAILING after stopAfterFailures failed runs in a row; routineStopped comes after the last run\'s order item', () => {
    const w = new G2World();
    // a WORK where there is no site fails NOT_AVAILABLE every time
    cfg(w, 'g1', 'n/0/0', routine([g2Stage(0, work('0,0'))], { stopAfterFailures: '3' }));
    w.tickTo(5);
    // T = 1, 2, 3: runs; their orders fail at 2, 3, 4; the phase of T = 4 counts the third failure and stops
    expect(orders(w, 'n/0/0')).toEqual(['r/1/n/0/0', 'r/2/n/0/0', 'r/3/n/0/0']);
    const items = expOf(w.state, 'n/0/0').filter((x) => x.kind !== 'daily');
    expect(items.map((x) => [x.kind, x.tick, (x as { reason?: string }).reason, x.attention])).toEqual([
      ['order', '2', 'NOT_AVAILABLE', 'notify'], // orderFailed is "wake", a routine's order only notifies (§6)
      ['order', '3', 'NOT_AVAILABLE', 'notify'],
      ['order', '4', 'NOT_AVAILABLE', 'notify'],
      ['routineStopped', '4', 'FAILING', 'wake'],
    ]);
    expect(items.at(-1)).toMatchObject({ runs: '3' });
    expect(museOf(w.state, 'n/0/0')!.routine).toBeNull();
  });

  it('a success resets the failures to 0', () => {
    const w = new G2World();
    w.tickTo(4); // day 1: everybody ate one grain; n/0/0 and n/0/1 hold 1 each
    // n/0/1 gives its last grain away; its routine gives 1 grain to the market every tick
    w.mustAccept('pA', g2Command('drain', 'n/0/1', 20, g2Stage(0, transfer('s/0', 1, 'grain'))));
    cfg(w, 'g1', 'n/0/1', routine([g2Stage(0, transfer('s/0', 1, 'grain'))], { stopAfterFailures: '3' }));
    w.tick(); // T = 5: drained; the phase makes r/5 (due 6)
    w.mustAccept('pA', g2Command('give', 'n/0/0', 20, g2Stage(0, transfer('n/0/1', 1, 'grain')))); // due 6, after r/5's job
    w.tick(); // T = 6: r/5 fails INSUFFICIENT, then the gift arrives; the phase counts 1 failure and makes r/6
    expect(w.state.get('order', 'r/5/n/0/1')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT' });
    expect(museOf(w.state, 'n/0/1')!.routine).toMatchObject({ failures: '1', runs: '2', lastOrder: 'r/6/n/0/1' });
    w.tick(); // T = 7: r/6 gives the gift away: completed; the phase resets the failures
    expect(w.state.get('order', 'r/6/n/0/1')!.status).toBe('completed');
    expect(museOf(w.state, 'n/0/1')!.routine).toMatchObject({ failures: '0', runs: '3', lastOrder: 'r/7/n/0/1' });
  });

  it('stop reasons in their order: NO_BODY, NO_AUTHORITY, FAILING, MAX_RUNS, EXPIRED, HUNGRY', () => {
    const w = new G2World();
    // FAILING and MAX_RUNS both hold after the second failed run (T = 3): FAILING
    cfg(w, 'g1', 'n/0/0', routine([g2Stage(0, work('0,0'))], { maxRuns: '2', stopAfterFailures: '2' }));
    // MAX_RUNS, EXPIRED and HUNGRY all hold at T = 3: MAX_RUNS
    cfg(w, 'g2', 'n/0/1', routine([g2Stage(0, say('hi'))], { maxRuns: '2', stopAfterFailures: '2', untilTick: '3', stopIfHungerAtLeast: '1' }));
    // EXPIRED and HUNGRY both hold at T = 2: EXPIRED
    cfg(w, 'g3', 'n/0/2', routine([g2Stage(0, say('hi'))], { untilTick: '2', stopIfHungerAtLeast: '1' }));
    // NO_AUTHORITY and FAILING both hold at T = 2: NO_AUTHORITY
    cfg(w, 'g4', 'n/0/3', routine([g2Stage(0, work('0,0'))], { stopAfterFailures: '1' }));
    w.tick(); // T = 1: four runs
    const edit = w.state.edit();
    edit.put('authority', ['pA', 'n/0/3'], { ...w.state.get('authority', ['pA', 'n/0/3'])!, untilTick: '3' }); // T + 1 = 3 is not before 3
    w.state = edit.build();
    setVital(w, 'n/0/2', { hunger: '1' });
    w.tick(); // T = 2
    setVital(w, 'n/0/1', { hunger: '1' });
    w.tick(); // T = 3
    const stop = (a: string): unknown => expOf(w.state, a).filter((x) => x.kind === 'routineStopped').map((x) => [x.tick, (x as { reason: string }).reason]);
    expect(stop('n/0/0')).toEqual([['3', 'FAILING']]);
    expect(stop('n/0/1')).toEqual([['3', 'MAX_RUNS']]);
    expect(stop('n/0/2')).toEqual([['2', 'EXPIRED']]);
    expect(stop('n/0/3')).toEqual([['2', 'NO_AUTHORITY']]);
  });

  it('a body with a live order waits: neither the outcome of its last run nor the stop is judged until it is free', () => {
    const w = new G2World();
    cfg(w, 'g1', 'n/0/0', routine([g2Stage(0, say('hi'))], { untilTick: '3' }));
    w.tick(); // T = 1: r/1
    w.mustAccept('pA', g2Command('long', 'n/0/0', 30, g2Stage(0, say('hi')), g2Stage(5, say('hi')))); // live until 7
    w.tickTo(6);
    // r/1 completed at 2, but nothing is counted or stopped while "long" is live, though T >= untilTick 3
    expect(museOf(w.state, 'n/0/0')!.routine).toMatchObject({ lastOrder: 'r/1/n/0/0', runs: '1' });
    w.tick(); // T = 7: long completes; the phase counts r/1 and stops EXPIRED
    expect(museOf(w.state, 'n/0/0')!.routine).toBeNull();
    expect(expOf(w.state, 'n/0/0').at(-1)).toMatchObject({ kind: 'routineStopped', reason: 'EXPIRED', tick: '7', runs: '1' });
  });

  it('a rules switch cancels the live routine order; the routine counts it as a failure and runs again', () => {
    const w = new G2World();
    cfg(w, 'g1', 'n/0/0', routine([g2Stage(0, say('hi')), g2Stage(2, say('hi'))], { stopAfterFailures: '2' }));
    w.tick(2); // r/1 waits for its stage 1
    expect(w.switchRules(RULES_R14V2_DIGEST).code).toBe('RULES_SWITCHED');
    w.tick(); // T = 3
    expect(museOf(w.state, 'n/0/0')!.routine).toMatchObject({ failures: '1', runs: '2', lastOrder: 'r/3/n/0/0' });
  });
});

describe('the "order" item of a routine never wakes the Muse (phase2-rules-m3 §6)', () => {
  it('orderFailed "wake" becomes "notify" for a routine\'s order; the Muse\'s own failed order still wakes', () => {
    const w = new G2World();
    w.mustAccept('pA', { schema: 'config-v1', key: 'g1', actor: 'n/0/0', routine: routine([g2Stage(0, work('0,0'))], { maxRuns: '1', stopAfterFailures: '1' }) });
    const own = w.order('pA', 'n/0/1', work('0,0'));
    w.tick(2);
    expect(expOf(w.state, 'n/0/0').filter((x) => x.kind === 'order').map((x) => x.attention)).toEqual(['notify']);
    expect(expOf(w.state, 'n/0/1').filter((x) => x.kind === 'order').map((x) => [(x as { orderKey: string }).orderKey, x.attention])).toEqual([[own, 'wake']]);
    // attention "low" stays low
    const v = new G2World();
    v.mustAccept('pA', { schema: 'config-v1', key: 'g1', actor: 'n/0/0', attention: { contract: 'low', daily: 'low', heard: 'low', hungerWake: '3', org: 'low', orderDone: 'low', orderFailed: 'low', research: 'low', routineStopped: 'low' }, routine: routine([g2Stage(0, work('0,0'))], { maxRuns: '1', stopAfterFailures: '1' }) });
    v.tick(2);
    expect(expOf(v.state, 'n/0/0').map((x) => x.attention)).toEqual(['low', 'low']);
  });
});


describe('edge rulings of phase2-rules-m3 §10', () => {
  const MAX = 9223372036854775807n;
  /** A T_PARAMS world with test-only edits of rows, made before anything is accepted. */
  function edited(change: (put: (table: string, key: unknown, row: object) => void, w: G2World) => void, params = T_PARAMS): G2World {
    const w = new G2World(params);
    const edit = w.state.edit();
    change((table, key, row) => edit.put(table as never, key as never, row as never), w);
    w.state = edit.build();
    return w;
  }
  const setRow = (w: G2World, table: string, key: unknown, fields: object): void => {
    const edit = w.state.edit();
    edit.put(table as never, key as never, { ...(w.state.get(table as never, key as never) as unknown as object), ...fields } as never);
    w.state = edit.build();
  };

  // the op itself, executed as in step 5 (dryRun false) on a working copy: the order of its checks
  const opAt = (w: G2World, T: bigint, actorId: string, op: G2OpJson): string =>
    r14OpsAt(w.env as G2Env, T, w.state)(new WorkingCopy(w.state), actorId, op as never, false) ?? 'ok';

  it('WORK: the range check (NOT_AVAILABLE) comes after PACE, EXHAUSTED and DEPLETED', () => {
    // n/0/1 stands on the field holding 2^63 − 1 grain: any harvest would leave the range
    const world = (stock: string, fatigue: string, readyTick: string): G2World =>
      edited((put, w) => {
        put('body', 'n/0/1', { ...w.state.get('body', 'n/0/1')!, x: FX, y: FY, readyTick });
        put('balance', ['n/0/1', 'grain'], { actorId: 'n/0/1', resource: 'grain', qty: MAX.toString() });
        put('site', FIELD.key, { ...w.state.get('site', FIELD.key)!, stock });
        put('vital', 'n/0/1', { ...w.state.get('vital', 'n/0/1')!, fatigue });
      });
    expect(opAt(world('0', '20', '5'), 1n, 'n/0/1', work(FIELD.key))).toBe('PACE');
    expect(opAt(world('0', '20', '0'), 1n, 'n/0/1', work(FIELD.key))).toBe('EXHAUSTED');
    expect(opAt(world('0', '0', '0'), 1n, 'n/0/1', work(FIELD.key))).toBe('DEPLETED');
    expect(opAt(world('3', '0', '0'), 1n, 'n/0/1', work(FIELD.key))).toBe('NOT_AVAILABLE');
    expect(opAt(world('3', '0', '0'), 1n, 'n/0/1', work('0,0'))).toBe('NOT_AVAILABLE'); // the site check, before PACE
    expect(opAt(world('3', '0', '5'), 1n, 'n/0/1', work('0,0'))).toBe('NOT_AVAILABLE');
    // at the order level the stage-0 dry run comes first; it checks EXHAUSTED and the range, never PACE
    const w = world('3', '0', '0');
    const key = w.order('pA', 'n/0/1', work(FIELD.key));
    setRow(w, 'body', 'n/0/1', { readyTick: '5' }); // after acceptance: the job is due at 1
    w.tick();
    expect(w.outcome('pA', key)).toBe('failed:NOT_AVAILABLE');
  });

  it('CRAFT: the range check comes after PACE, EXHAUSTED and INSUFFICIENT', () => {
    // n/0/0 at the centre holding 2^63 − 1 tools
    const world = (wood: string, fatigue: string, readyTick: string): G2World =>
      edited((put, w) => {
        put('body', 'n/0/0', { ...w.state.get('body', 'n/0/0')!, readyTick });
        put('balance', ['n/0/0', 'tools'], { actorId: 'n/0/0', resource: 'tools', qty: MAX.toString() });
        put('balance', ['n/0/0', 'wood'], { actorId: 'n/0/0', resource: 'wood', qty: wood });
        put('balance', ['n/0/0', 'ore'], { actorId: 'n/0/0', resource: 'ore', qty: '1' });
        put('vital', 'n/0/0', { ...w.state.get('vital', 'n/0/0')!, fatigue });
      });
    expect(opAt(world('1', '20', '5'), 1n, 'n/0/0', craft())).toBe('PACE');
    expect(opAt(world('1', '20', '0'), 1n, 'n/0/0', craft())).toBe('EXHAUSTED');
    expect(opAt(world('1', '0', '0'), 1n, 'n/0/0', craft())).toBe('INSUFFICIENT');
    expect(opAt(world('2', '0', '0'), 1n, 'n/0/0', craft())).toBe('NOT_AVAILABLE');
    // and nothing is checked for the pace in the dry run
    const early = world('1', '0', '5');
    expect(r14OpsAt(early.env as G2Env, 1n, early.state)(new WorkingCopy(early.state), 'n/0/0', craft() as never, true)).toBe('INSUFFICIENT');
  });

  it('readyTick is min(T + ticksPerStep, 2^63 − 1): a step at the very end of time', () => {
    // the clock at 2^63 − 3 and n/0/0's body without an end (test-only edits); the step runs at T = 2^63 − 2
    const w = edited((put, x) => {
      put('clock', 'clock', { id: 'clock', tick: (MAX - 2n).toString() });
      put('body', 'n/0/0', { ...x.state.get('body', 'n/0/0')!, end: MAX.toString() });
    });
    w.mustAccept('pA', g2Command('last', 'n/0/0', MAX.toString(), g2Stage(0, move(FX, FY))));
    w.tick();
    expect(w.outcome('pA', 'last')).toBe('completed');
    expect(w.state.get('body', 'n/0/0')!.readyTick).toBe(MAX.toString()); // not 2^63, which no IntString holds
    // WORK and CRAFT at T = 2^63 − 1: T + 1 is capped the same way (the op itself; no command could still be reached then)
    const v = edited((put, x) => {
      put('body', 'n/0/1', { ...x.state.get('body', 'n/0/1')!, x: FX, y: FY, end: MAX.toString() });
    });
    const view = new WorkingCopy(v.state);
    expect(r14OpsAt(v.env as G2Env, MAX, v.state)(view, 'n/0/1', work(FIELD.key) as never, false)).toBeNull();
    expect(view.get('body', 'n/0/1')!.readyTick).toBe(MAX.toString());
  });

  it('everyTicks is compared as integers, T − lastRunTick < everyTicks: everyTicks 2^63 − 1 runs once and never overflows', () => {
    const w = new G2World();
    w.mustAccept('pA', { schema: 'config-v1', key: 'g1', actor: 'n/0/0', routine: routine([g2Stage(0, say('hi'))], { everyTicks: MAX.toString() }) });
    w.tickTo(6);
    expect(w.state.rows('order').filter((o) => o.issuer[0] === 'sys/routine').map((o) => o.orderId)).toEqual(['r/1/n/0/0']);
    expect(museOf(w.state, 'n/0/0')!.routine).toMatchObject({ runs: '1', lastRunTick: '1', lastOrder: null, failures: '0' });
  });

  it('§3.4 rule 2 is literal: after a stage with a MOVE, a stage with no body op needs after >= ticksPerStep too (commands and routines); stage numbers are 0-based', () => {
    const w = new G2World();
    const r = w.accept('pA', g2Command('s1', 'n/0/0', 20, g2Stage(0, move(FX, FY)), g2Stage(1, say('hi'))));
    expect(r).toMatchObject({ code: 'INVALID_DECLARATION', detail: 'command-v1: plan[1]: after must be >= ticksPerStep after a stage with a MOVE' });
    const c = w.accept('pA', { schema: 'config-v1', key: 'g1', actor: 'n/0/0', routine: routine([g2Stage(0, move(FX, FY)), g2Stage(1, sell('grain', 1))]) });
    expect(c).toMatchObject({ code: 'INVALID_DECLARATION', detail: 'config-v1: routine plan[1]: after must be >= ticksPerStep after a stage with a MOVE' });
    expect(w.accept('pA', g2Command('s2', 'n/0/0', 20, g2Stage(0, move(FX, FY)), g2Stage(2, say('hi')))).code).toBe('ACCEPTED');
  });
});
