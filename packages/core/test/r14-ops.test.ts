// Rule bundle r4 without minds (phase1-rules-m1 §4–§7, §9; phase1-rules-m2 §4): the calendar, lazily evaluated
// natural stock, WORK and CRAFT, the daily system job, TRANSFER over five
// resources, acceptance of the new ops, and the registry by generator.
//
// Expected values are worked out by hand from the T_PARAMS laws (see g2-helpers):
// 4 ticks a day, seasons of 2 days, 3 seasons a year with season 2 barren;
// fieldCap 6 (start stock 3), fieldGrowth 2, timberCap 5, timberGrowth 1,
// yields 4 / 3 / 2, toolBonus 2, toolLife 3, hungerMax 3, 2 grain each.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  GEN_G1_DIGEST,
  RULES_R2V2_DIGEST,
  RULES_R2_DIGEST,
  RULES_R14V2_DIGEST,
  RULES_R14_DIGEST,
  UnsupportedVersionError,
  WorldState,
  accept,
  dayOf,
  g2Numbers,
  growingDays,
  isDayStart,
  publicReceiptOf,
  seasonOf,
  tick,
} from '../src/index.ts';
import type { CommitBundle } from '../src/index.ts';
import { G2World, G2_CENTRES, T_PARAMS, craft, g2Command, g2Stage, g2With, movesAlong, nearestSite, pathTo, walk, work } from './g2-helpers.ts';
import { World, expectIndexesMatchRows, expectRootsConsistent, indepC1, transfer } from './helpers.ts';

const CENTRE0 = G2_CENTRES[0]!;
/** The woodlot and mine stories run in s/2 (pC's people), which has fields, woodlots and mines on g2 version 10's G2 map. */
const CENTRE2 = G2_CENTRES[2]!;
/**
 * T_PARAMS with ticksPerStep 1: under r14 a body does one body op a tick (phase2-rules-m3 §3), and with a step a
 * tick the walk to the field and its work still fit into day 0 (ticks 1–3), as these stories need.
 */
const PACE1 = g2With({ laws: { ticksPerStep: '1' } }, T_PARAMS);
const PEOPLE = 24;

/** Σ balances = genesis + sources − sinks for every resource (phase1-rules-m1 §3.6). */
function expectLedgerBalanced(w: G2World): void {
  for (const l of w.state.rows('ledger')) {
    let total = 0n;
    for (const b of w.state.rows('balance')) if (b.resource === l.resource) total += BigInt(b.qty);
    const expected =
      BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear) - BigInt(l.sinks.build);
    expect(total, `ledger of ${l.resource}`).toBe(expected);
  }
}

function ledger(w: G2World, resource: string): string {
  const l = w.state.get('ledger', resource)!;
  return `g${l.genesis} h${l.sources.harvest} c+${l.sources.craft} c-${l.sinks.craft} e${l.sinks.eat} w${l.sinks.wear}`;
}

describe('calendar (phase1-rules-m1 §4)', () => {
  const n = g2Numbers(T_PARAMS);

  it('day, season, year and the day-start ticks', () => {
    expect([0n, 3n, 4n, 7n, 8n, 23n, 24n].map((T) => dayOf(n, T))).toEqual([0n, 0n, 1n, 1n, 2n, 5n, 6n]);
    expect([0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n, 12n].map((d) => seasonOf(n, d))).toEqual([0n, 0n, 1n, 1n, 2n, 2n, 0n, 0n, 0n]);
    expect([0n, 1n, 3n, 4n, 5n, 8n, 12n].map((T) => isDayStart(n, T))).toEqual([false, false, false, true, false, true, true]);
  });

  it('property: G(a, b) equals counting the growing days a < d <= b one by one', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 60 }),
        fc.integer({ min: 0, max: 60 }),
        fc.nat(),
        (daysPerSeason, seasons, a, span, mask) => {
          const growing = Array.from({ length: seasons }, (_, s) => s).filter((s) => (mask >> s) & 1);
          const params = g2With({
            calendar: { ticksPerDay: '1', daysPerSeason: String(daysPerSeason), daysPerYear: String(daysPerSeason * seasons) },
            laws: { growingSeasons: growing.map(String) },
          });
          const m = g2Numbers(params);
          const b = a + span;
          let count = 0;
          for (let d = a + 1; d <= b; d++) if (growing.includes(Math.floor((d % (daysPerSeason * seasons)) / daysPerSeason))) count++;
          expect(growingDays(m, BigInt(a), BigInt(b))).toBe(BigInt(count));
        },
      ),
      { numRuns: 300, seed: 1201 },
    );
  });
});

describe('WORK on a field with a tool: settling, DEPLETED, regrowth by season, tool wear and breakage (§5, §6)', () => {
  const w = new G2World(PACE1);
  const field = nearestSite(w.state, CENTRE0, 's/0', 'field');

  it('the field next to the centre starts at fieldCap div 2 = 3', () => {
    expect(field.path).toEqual([field.key]); // one step away
    expect(w.site(field.key)).toEqual({ stock: '3', asOfDay: '0' });
    expect(w.qty('n/0/0', 'tools')).toBe('1');
  });

  it('day 0: y = 4 + 2 (tool), q = min(3, 6) = 3; the stock is settled to 0 on day 0', () => {
    const { key, commits } = w.run('pA', 'n/0/0', ...movesAlong(field.path), work(field.key)); // MOVE at 1, WORK at 2
    const c = commits.at(-1);
    expect(w.state.head().tick).toBe('2');
    expect(w.outcome('pA', key)).toBe('completed');
    expect(w.site(field.key)).toEqual({ stock: '0', asOfDay: '0' });
    expect(w.qty('n/0/0', 'grain')).toBe('5');
    expect(w.vital('n/0/0')).toEqual({ hunger: '0', toolWear: '1' });
    expect(ledger(w, 'grain')).toBe('g48 h3 c+0 c-0 e0 w0');
    // one delta: body, balance, ledger, site, vital — each row once, in table then key order
    expect(c!.deltas).toHaveLength(1);
    expect(c!.deltas[0]!.changes.map((ch) => `${ch.table} ${indepC1(ch.key)}`)).toEqual([
      'balance ["n/0/0","grain"]',
      'body "n/0/0"',
      'ledger "grain"',
      `site "${field.key}"`,
      'vital "n/0/0"',
    ]);
    expectLedgerBalanced(w);
  });

  it('the same day again: the settled stock is 0 → DEPLETED, nothing changes', () => {
    const before = w.state.stateRoot;
    const key = w.order('pA', 'n/0/0', work(field.key));
    const [c] = w.tick();
    expect(w.outcome('pA', key)).toBe('failed:DEPLETED');
    expect(c!.record.executed).toEqual([{ jobId: expect.stringMatching(/^j\//) as string, outcome: 'failed', reason: 'DEPLETED', deltaSeq: null }]);
    expect(c!.deltas).toEqual([]);
    expect(w.state.stateRoot).toBe(before);
    expect(publicReceiptOf(w.state, 'pA', key)).toMatchObject({ status: 'failed', reason: 'DEPLETED', deltaCount: '0' });
  });

  it('day 1 (growing): avail = 0 + 2·G(0,1) = 2', () => {
    w.tickTo(4); // T=4 starts day 1: everybody eats (5 → 4)
    expect(w.qty('n/0/0', 'grain')).toBe('4');
    w.order('pA', 'n/0/0', work(field.key));
    w.tick(); // T=5
    expect(w.site(field.key)).toEqual({ stock: '0', asOfDay: '1' });
    expect(w.qty('n/0/0', 'grain')).toBe('6');
    expect(w.vital('n/0/0')!.toolWear).toBe('2');
  });

  it('day 2: the third use reaches toolLife 3 — the tool breaks (tools − 1, sinks.wear + 1, toolWear back to 0)', () => {
    w.tickTo(8); // day 2: 6 → 5
    w.order('pA', 'n/0/0', work(field.key));
    w.tick(); // T=9, avail = 2·G(1,2) = 2
    expect(w.qty('n/0/0', 'grain')).toBe('7');
    expect(w.qty('n/0/0', 'tools')).toBe('0');
    expect(w.vital('n/0/0')!.toolWear).toBe('0');
    expect(ledger(w, 'tools')).toBe('g12 h0 c+0 c-0 e0 w1');
    expectLedgerBalanced(w);
  });

  it('day 4 is barren: avail = 2·G(2,4) = 2 (only day 3 grew); without a tool y = 4 and wear stays 0', () => {
    w.tickTo(16); // days 3 and 4 start: 7 → 6 → 5
    w.order('pA', 'n/0/0', work(field.key));
    w.tick(); // T=17
    expect(w.site(field.key)).toEqual({ stock: '0', asOfDay: '4' });
    expect(w.qty('n/0/0', 'grain')).toBe('7');
    expect(w.vital('n/0/0')!.toolWear).toBe('0');
    // 48 at genesis, 3+2+2+2 harvested, eaten 24 + 24 + 1 + 1
    expect(ledger(w, 'grain')).toBe('g48 h9 c+0 c-0 e50 w0');
    expectLedgerBalanced(w);
  });

  it('day 5 (barren): avail = 2·G(4,5) = 0 → DEPLETED although time passed', () => {
    w.tickTo(20);
    const key = w.order('pA', 'n/0/0', work(field.key));
    w.tick();
    expect(w.outcome('pA', key)).toBe('failed:DEPLETED');
  });

  it('a field nobody worked keeps its genesis row however many days pass, yet yields its grown stock (capped)', () => {
    const other = w.state
      .entries('site')
      .map((e) => ({ key: e.key as string, row: e.row }))
      .find((e) => e.row.kind === 'field' && e.key !== field.key && pathTo(w.state, CENTRE0, e.key)?.length === 1)!;
    w.tickTo(28); // day 7
    expect(w.state.get('site', other.key)).toEqual(w.genesisState.get('site', other.key)); // lazy: never rewritten
    // n/0/2 has a tool: y = 6; G(0,7) counts days 1,2,3,6,7 = 5, so avail = min(6, 3 + 2·5) = 6
    expect(w.qty('n/0/2', 'tools')).toBe('1');
    w.run('pA', 'n/0/2', ...movesAlong([other.key]), work(other.key)); // T = 29, 30: day 7
    expect(w.site(other.key)).toEqual({ stock: '0', asOfDay: '7' });
    expect(w.vital('n/0/2')!.toolWear).toBe('1');
    expectLedgerBalanced(w);
  });
});

describe('WORK on a woodlot and a mine without a tool, then CRAFT (§5, §6)', () => {
  const w = new G2World(PACE1);
  const wood = nearestSite(w.state, CENTRE2, 's/2', 'woodlot');
  const mine = nearestSite(w.state, CENTRE2, 's/2', 'mine');
  const mineStock = BigInt(w.state.get('site', mine.key)!.stock);
  const back = [...pathTo(w.state, mine.key, CENTRE2)!];

  it('woodlot: 5 → 2 (q = 3) → 0 (q = 2) → DEPLETED the same day; grows 1 a day in every season', () => {
    expect(w.qty('n/2/1', 'tools')).toBe('0');
    walk(w, 'pC', 'n/2/1', wood.path); // one step a tick
    expect(w.state.head().tick).toBe(String(wood.path.length));
    // wait for the next day start: the two WORKs and the failed one then fall on its day, whatever the walk's length
    const start = (BigInt(w.state.head().tick) / 4n + 1n) * 4n;
    w.tickTo(Number(start));
    const day = start / 4n;
    w.run('pC', 'n/2/1', work(wood.key), work(wood.key));
    expect(w.site(wood.key)).toEqual({ stock: '0', asOfDay: day.toString() });
    expect(w.qty('n/2/1', 'wood')).toBe('5');
    expect(w.vital('n/2/1')!.toolWear).toBe('0');
    const { key } = w.run('pC', 'n/2/1', work(wood.key));
    expect(w.outcome('pC', key)).toBe('failed:DEPLETED');
    expect(BigInt(w.state.head().tick) / 4n).toBe(day);
    w.tickTo(Number((day + 3n) * 4n)); // three days later: stock 0 + 1·3 = 3
    w.run('pC', 'n/2/1', work(wood.key));
    expect(w.site(wood.key)).toEqual({ stock: '0', asOfDay: (day + 3n).toString() });
    expect(w.qty('n/2/1', 'wood')).toBe('8');
    expect(ledger(w, 'wood')).toBe('g0 h8 c+0 c-0 e0 w0');
  });

  it('woodlot growth stops at timberCap', () => {
    const day = BigInt(w.state.head().tick) / 4n + 6n; // six days of growth: 0 + 6 → 5
    w.tickTo(Number(day * 4n));
    w.run('pC', 'n/2/1', work(wood.key), work(wood.key));
    expect(w.site(wood.key)).toEqual({ stock: '0', asOfDay: day.toString() });
    expect(w.qty('n/2/1', 'wood')).toBe('13');
  });

  it('mine: q = min(stock, 2); the stock never grows; the settled day is still recorded', () => {
    const path = pathTo(w.state, wood.key, mine.key)!;
    walk(w, 'pC', 'n/2/1', path); // more steps than a plan has stages
    w.run('pC', 'n/2/1', work(mine.key));
    const day = (BigInt(w.state.head().tick) / 4n).toString(); // the WORK was the last tick
    expect(w.site(mine.key)).toEqual({ stock: (mineStock - 2n).toString(), asOfDay: day });
    expect(w.qty('n/2/1', 'ore')).toBe('2');
    w.tickTo(Number(w.state.head().tick) + 40); // ten days later: nothing grew
    expect(w.site(mine.key)).toEqual({ stock: (mineStock - 2n).toString(), asOfDay: day });
  });

  it('CRAFT away from a centre is NOT_AVAILABLE; at the centre it turns 2 wood and 1 ore into 1 tool', () => {
    const off = w.order('pC', 'n/2/1', craft());
    w.tick();
    expect(w.outcome('pC', off)).toBe('failed:NOT_AVAILABLE');
    walk(w, 'pC', 'n/2/1', back);
    w.run('pC', 'n/2/1', craft(), craft()); // one CRAFT a tick
    expect(w.position('n/2/1')).toBe(CENTRE2);
    expect([w.qty('n/2/1', 'wood'), w.qty('n/2/1', 'ore'), w.qty('n/2/1', 'tools')]).toEqual(['9', '0', '2']);
    expect(ledger(w, 'wood')).toBe('g0 h13 c+0 c-4 e0 w0');
    expect(ledger(w, 'ore')).toBe('g0 h2 c+0 c-2 e0 w0');
    expect(ledger(w, 'tools')).toBe('g12 h0 c+2 c-0 e0 w0');
    expectLedgerBalanced(w);
  });

  it('CRAFT without ore is INSUFFICIENT (and so is a stage whose second CRAFT runs out)', () => {
    const key = w.order('pC', 'n/2/1', craft());
    w.tick();
    expect(w.outcome('pC', key)).toBe('failed:INSUFFICIENT');
    w.mustAccept('pC', g2Command('t-give', 'n/2/0', 999, g2Stage(0, transfer('n/2/1', 1, 'ore'))));
    w.tick();
    expect(w.outcome('pC', 't-give')).toBe('failed:INSUFFICIENT'); // n/2/0 has no ore either
  });

  it('CRAFT at another settlement\'s centre is allowed (any centre, §6)', () => {
    // give n/2/1 one ore through n/2/0's harvest is far away; instead walk n/2/1 to s/1 with its 9 wood and no ore:
    // CRAFT there is INSUFFICIENT (not NOT_AVAILABLE), which shows the position check passed
    const path = pathTo(w.state, CENTRE2, G2_CENTRES[0]!)!;
    walk(w, 'pC', 'n/2/1', path);
    const key = w.order('pC', 'n/2/1', craft());
    w.tick();
    expect(w.outcome('pC', key)).toBe('failed:INSUFFICIENT');
    expectLedgerBalanced(w);
  });
});

describe('the position, site and capability checks of WORK (§6)', () => {
  const w = new G2World();
  const field = nearestSite(w.state, CENTRE0, 's/0', 'field');

  it('not on the site, on a cell without a site, and the order of checks before DEPLETED', () => {
    const away = w.order('pA', 'n/0/0', work(field.key)); // still on the centre
    const centre = w.order('pA', 'n/0/1', work(CENTRE0)); // on the centre, which has no site row
    const nowhere = w.order('pA', 'n/0/0', work('0,0')); // mountain corner, no site
    w.tick();
    expect([w.outcome('pA', away), w.outcome('pA', centre), w.outcome('pA', nowhere)]).toEqual([
      'failed:NOT_AVAILABLE',
      'failed:NOT_AVAILABLE',
      'failed:NOT_AVAILABLE',
    ]);
    expect(w.state.stateRoot).toBe(w.genesisState.stateRoot); // three failed orders, no day start: no state row changed
    expect(w.commits.at(-1)!.deltas).toEqual([]);
  });

  it('stage 0 simulates every stage at the current tick, so a later WORK on a depleted field fails the whole order up front', () => {
    const key = `deep`;
    w.mustAccept('pA', g2Command(key, 'n/0/0', 999, g2Stage(0, ...movesAlong(field.path)), g2Stage(2, work(field.key)), g2Stage(1, work(field.key))));
    w.tick();
    expect(w.outcome('pA', key)).toBe('failed:DEPLETED');
    expect(w.position('n/0/0')).toBe(CENTRE0);
  });
});

describe('the daily system job (§7)', () => {
  const w = new G2World(g2With({ limits: { tickBudget: '4' } }, T_PARAMS));
  const commits: CommitBundle[] = [];

  it('ticks 1–3 are not day starts: no system job', () => {
    commits.push(...w.tick(3));
    for (const c of commits) expect(c.record.executed).toEqual([]);
  });

  it('tick 4 starts day 1: one system job sys/day/1 first, one delta, everybody eats', () => {
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([{ jobId: 'sys/day/1', outcome: 'ok', reason: null, deltaSeq: '1' }]);
    expect(c!.deltas).toHaveLength(1);
    const d = c!.deltas[0]!;
    expect({ ...d, changes: undefined }).toEqual({
      deltaSeq: '1',
      tick: '4',
      execIndex: '0',
      class: 'V',
      cause: { jobId: 'sys/day/1', orderId: null, stage: null },
      rules: RULES_R14_DIGEST,
      ops: [],
      changes: undefined,
      rng: [],
    });
    // 24 grain rows and the grain ledger row; hunger was already 0, so vital rows do not change
    expect(d.changes.map((ch) => ch.table)).toEqual([...Array<string>(PEOPLE).fill('balance'), 'ledger']);
    expect(ledger(w, 'grain')).toBe(`g48 h0 c+0 c-0 e${String(PEOPLE)} w0`);
    expect(w.qty('n/2/7', 'grain')).toBe('1');
    expect(w.state.head().lastDelta).toBe('1');
    expectLedgerBalanced(w);
  });

  it('a day-start tick runs the system job before the order jobs, outside the tick budget', () => {
    // n/0/0 has 1 grain; it orders a transfer of it that is due at tick 8, the start of day 2
    w.tickTo(7);
    w.mustAccept('pA', g2Command('give', 'n/0/0', 99, g2Stage(0, transfer('n/0/1', 1, 'grain'))));
    expect(w.state.rows('job')[0]).toMatchObject({ dueTick: '8' });
    const [c] = w.tick(); // T = 8
    // the order (cost 4 = the whole budget) still runs, after the meal that ate its grain
    expect(c!.record.executed.map((e) => [e.jobId, e.outcome, e.reason])).toEqual([
      ['sys/day/2', 'ok', null],
      ['j/1/0', 'failed', 'INSUFFICIENT'],
    ]);
    expect(w.qty('n/0/0', 'grain')).toBe('0');
  });

  it('without grain hunger rises by one a day up to hungerMax 3; a day without any change still has its delta', () => {
    w.tickTo(12);
    expect(w.vital('n/1/3')).toEqual({ hunger: '1', toolWear: '0' });
    expect(ledger(w, 'grain')).toBe(`g48 h0 c+0 c-0 e${String(2 * PEOPLE)} w0`);
    w.tickTo(20);
    expect(w.vital('n/1/3')!.hunger).toBe('3');
    w.tickTo(24); // T=24 starts day 6
    const last = w.commits.at(-1)!;
    expect(last.record.executed).toEqual([{ jobId: 'sys/day/6', outcome: 'ok', reason: null, deltaSeq: last.deltas[0]!.deltaSeq }]);
    expect(last.deltas[0]!.changes).toEqual([]); // hunger already at its cap: no row changes, the delta is still made
    expect(last.deltas[0]!.cause).toEqual({ jobId: 'sys/day/6', orderId: null, stage: null });
    expect(w.vital('n/1/3')!.hunger).toBe('3');
    expect(BigInt(last.deltas[0]!.deltaSeq)).toBe(BigInt(w.state.head().lastDelta));
    expectRootsConsistent(w.state);
    expectIndexesMatchRows(w.state);
  });

  it('eating resets hunger to 0', () => {
    w.mustAccept('pA', g2Command('feed', 'n/0/0', 99, g2Stage(0, ...movesAlong(nearestSite(w.state, CENTRE0, 's/0', 'field').path))));
    w.tick(); // T = 25: the step; the next body op waits until 27 (ticksPerStep 2)
    const field = nearestSite(w.genesisState, CENTRE0, 's/0', 'field').key;
    w.run('pA', 'n/0/0', work(field)); // its first job is due at 27 (phase2-rules-m3 §3.3)
    expect(w.state.head().tick).toBe('27');
    expect(BigInt(w.qty('n/0/0', 'grain'))).toBeGreaterThan(0n);
    expect(w.vital('n/0/0')!.hunger).toBe('3');
    w.tickTo(28);
    expect(w.vital('n/0/0')!.hunger).toBe('0');
    expectLedgerBalanced(w);
  });
});

describe('fatigue (phase1-rules-m2 §4): +1 on a successful WORK or CRAFT, recovered by the daily job', () => {
  const w = new G2World(PACE1); // fatigueRecovery 2, a step a tick
  const field = nearestSite(w.state, CENTRE2, 's/2', 'field');
  const wood = nearestSite(w.state, CENTRE2, 's/2', 'woodlot');
  let dayStart = 0;

  it('a successful WORK tires, a failed one does not; two WORKs tire twice', () => {
    expect(w.fatigue('n/2/0')).toBe('0');
    w.order('pC', 'n/2/0', ...movesAlong(field.path));
    walk(w, 'pC', 'n/2/1', wood.path); // n/2/1 at the woodlot, n/2/0 on the field, neither tired
    // work in the first ticks of a day, so that no meal comes in between
    dayStart = (Math.floor(Number(w.state.head().tick) / 4) + 1) * 4;
    w.tickTo(dayStart);
    w.order('pC', 'n/2/1', work(wood.key), work(wood.key)); // two stages: dayStart + 1, + 2
    w.run('pC', 'n/2/0', work(field.key)); // dayStart + 1
    expect(w.fatigue('n/2/0')).toBe('1');
    const { key: failed } = w.run('pC', 'n/2/0', work(field.key)); // dayStart + 2: DEPLETED
    expect(w.outcome('pC', failed)).toBe('failed:DEPLETED');
    expect(w.fatigue('n/2/0')).toBe('1');
    expect(w.fatigue('n/2/1')).toBe('2');
  });

  it('the daily job lowers fatigue by fatigueRecovery, not below 0, in the same delta as the meal', () => {
    w.tickTo(dayStart + 3);
    const [c] = w.tick(); // the next day starts
    expect([w.fatigue('n/2/0'), w.fatigue('n/2/1'), w.fatigue('n/2/2')]).toEqual(['0', '0', '0']);
    expect(c!.deltas).toHaveLength(1);
    const vitals = c!.deltas[0]!.changes.filter((ch) => ch.table === 'vital' && (ch.before as any).fatigue !== (ch.after as any).fatigue).map((ch) => [ch.key, (ch.before as any).fatigue, (ch.after as any).fatigue]);
    expect(vitals).toEqual([
      ['n/2/0', '1', '0'],
      ['n/2/1', '2', '0'],
    ]);
  });

  it('CRAFT tires too', () => {
    // n/2/1 holds 5 wood; give it the ore of a mine and craft at the centre
    const mine = nearestSite(w.genesisState, CENTRE2, 's/2', 'mine');
    walk(w, 'pC', 'n/2/1', pathTo(w.state, wood.key, mine.key)!);
    w.run('pC', 'n/2/1', work(mine.key));
    walk(w, 'pC', 'n/2/1', pathTo(w.state, mine.key, CENTRE2)!);
    const before = BigInt(w.fatigue('n/2/1'));
    w.run('pC', 'n/2/1', craft());
    expect(w.qty('n/2/1', 'tools')).toBe('1');
    expect(BigInt(w.fatigue('n/2/1'))).toBe(before + 1n); // the craft (no day start in between)
    expectLedgerBalanced(w);
  });
});

describe('TRANSFER over the five resources (§6, §9)', () => {
  it('coin, grain and tools move between people and to an organisation; an unknown resource is INSUFFICIENT', () => {
    const w = new G2World();
    w.mustAccept(
      'pA',
      g2Command('k', 'n/0/0', 99, g2Stage(0, transfer('n/0/1', 4, 'coin'), transfer('s/0', 1, 'tools'), transfer('s/1', 2, 'grain'))),
    );
    w.tick();
    expect(w.outcome('pA', 'k')).toBe('completed');
    expect([w.qty('n/0/0', 'coin'), w.qty('n/0/1', 'coin'), w.qty('s/0', 'tools'), w.qty('n/0/0', 'tools'), w.qty('s/1', 'grain')]).toEqual([
      '6',
      '14',
      '1',
      '0',
      '2',
    ]);
    // a transfer is neither a source nor a sink
    for (const r of ['coin', 'grain', 'tools']) expect(ledger(w, r)).toMatch(/h0 c\+0 c-0 e0 w0$/);
    expectLedgerBalanced(w);
    const gold = w.order('pA', 'n/0/0', transfer('n/0/1', 1, 'gold'));
    const self = w.order('pA', 'n/0/0', transfer('n/0/0', 1, 'coin'));
    w.tick();
    expect([w.outcome('pA', gold), w.outcome('pA', self)]).toEqual(['failed:INSUFFICIENT', 'failed:NOT_AVAILABLE']);
  });
});

describe('acceptance of WORK and CRAFT (§6)', () => {
  const w = new G2World();
  const body = (op: object): string => JSON.stringify(g2Command('x', 'n/0/0', 99, g2Stage(0, op as never)));

  it.each([
    ['site with a leading zero', { kind: 'WORK', site: '08,2' }],
    ['site with three parts', { kind: 'WORK', site: '8,2,0' }],
    ['negative site coordinate', { kind: 'WORK', site: '-1,2' }],
    ['site with a space', { kind: 'WORK', site: '8, 2' }],
    ['site not a string', { kind: 'WORK', site: ['8', '2'] }],
    ['site beyond int64', { kind: 'WORK', site: '9223372036854775808,1' }],
    ['WORK with an extra field', { kind: 'WORK', site: '8,2', tool: 'x' }],
    ['WORK without a site', { kind: 'WORK' }],
    ['unknown recipe', { kind: 'CRAFT', recipe: 'sword' }],
    ['CRAFT without a recipe', { kind: 'CRAFT' }],
    ['CRAFT with an extra field', { kind: 'CRAFT', recipe: 'tools', qty: '1' }],
    ['unknown op', { kind: 'PLANT', site: '8,2' }],
  ])('%s is INVALID_DECLARATION', (_name, op) => {
    expect(w.accept('pA', body(op)).code).toBe('INVALID_DECLARATION');
  });

  it('well-formed WORK / CRAFT are accepted and cost one unit per op like any other op', () => {
    expect(w.accept('pA', body({ kind: 'WORK', site: '0,0' })).code).toBe('ACCEPTED');
    expect(w.accept('pA', JSON.stringify(g2Command('y', 'n/0/1', 99, g2Stage(0, craft()), g2Stage(1, work('41,7')), g2Stage(1, work('41,7'))))).code).toBe('ACCEPTED');
  });

  it('an r2 world does not know WORK or CRAFT', () => {
    const g1 = new World();
    expect(g1.accept('pA', JSON.stringify(g2Command('w', 'A', 99, g2Stage(0, work('0,0'))))).code).toBe('INVALID_DECLARATION');
    expect(g1.accept('pA', JSON.stringify(g2Command('c', 'A', 99, g2Stage(0, craft())))).code).toBe('INVALID_DECLARATION');
  });
});

describe('the registry selects the rule family by generator (§1, §9)', () => {
  it('a g2 world switches between r3 version 1 and its alias, never to r2; a g1 world never to r3', () => {
    const w = new G2World();
    expect(w.switchRules(RULES_R2_DIGEST).code).toBe('UNSUPPORTED_VERSION');
    expect(w.switchRules(RULES_R2V2_DIGEST).code).toBe('UNSUPPORTED_VERSION');
    expect(w.switchRules(RULES_R14_DIGEST).code).toBe('NO_CHANGE');
    expect(w.switchRules(RULES_R14V2_DIGEST).code).toBe('RULES_SWITCHED');
    w.tickTo(4);
    expect(w.commits.at(-1)!.deltas[0]!.rules).toBe(RULES_R14V2_DIGEST); // the daily job runs under the alias too
    expect(ledger(w, 'grain')).toBe(`g48 h0 c+0 c-0 e${String(PEOPLE)} w0`);
    const g1 = new World();
    expect(g1.switchRules(RULES_R14_DIGEST).code).toBe('UNSUPPORTED_VERSION');
    expect(g1.switchRules(RULES_R14V2_DIGEST).code).toBe('UNSUPPORTED_VERSION');
  });

  it('the alias gives the same rows as version 1 (only the rules row and the recorded digest differ)', () => {
    const a = new G2World();
    const b = new G2World();
    b.switchRules(RULES_R14V2_DIGEST);
    for (const x of [a, b]) {
      const f = nearestSite(x.state, CENTRE0, 's/0', 'field');
      x.order('pA', 'n/0/0', ...movesAlong(f.path), work(f.key));
      x.tickTo(5);
    }
    expect(b.state.stateRoot).toBe(a.state.stateRoot);
  });

  it('a state whose rules row names an unknown generator is UNSUPPORTED_VERSION naming that generator', () => {
    const w = new G2World();
    const dump = w.state.dump();
    const unknownGen = 'a'.repeat(64);
    const rows = [...Object.entries(dump.state), ...Object.entries(dump.control)].flatMap(([table, list]) =>
      list.map(([key, row]) => ({ table: table as never, key, row: table === 'rules' ? { ...row, gen: unknownGen } : row })),
    );
    const odd = WorldState.fromRows(rows, { commitNo: 0n, logHead: w.state.logHead }, w.state.tableSet);
    let error: unknown;
    try {
      tick(odd, w.env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UnsupportedVersionError);
    expect(error).toMatchObject({ digest: unknownGen });
    expect(() => accept(odd, w.env, 'pA', '{}')).toThrow(UnsupportedVersionError);
    // and the registry does not confuse families: a g1 env cannot drive a g2 state
    expect(() => tick(w.state, new World().env)).toThrow(/generator g1/);
    expect(GEN_G1_DIGEST).not.toBe(w.state.get('rules', 'rules')!.gen);
  });
});
