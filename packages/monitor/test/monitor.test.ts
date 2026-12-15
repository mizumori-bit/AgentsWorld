// @mw/monitor on hand-made day boundaries (phase1-observation §2, §3): the integer statistics,
// and each chronicle event found from the rows that cause it, with its evidence.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { genesis, makeWorldEnv } from '@mw/core';
import type { G2Params, OrderRow, StateDraft, WorldState } from '@mw/core';
import { WorldMonitor, distribution, worldLawsOf } from '../src/index.ts';

const PARAMS = JSON.parse(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url), 'utf8')) as G2Params;
const SEED = readFileSync(new URL('../../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const START = genesis(makeWorldEnv(SEED, PARAMS)).state;
const DAY = BigInt(PARAMS.calendar.ticksPerDay);

/** The next day boundary after `state`, with `change` applied to its rows (a hand-made state, not a world's). */
function nextDay(state: WorldState, change: (draft: StateDraft, state: WorldState) => void = () => undefined): WorldState {
  const draft = state.edit();
  const tick = BigInt(state.get('clock', 'clock')?.tick ?? '0') + DAY;
  draft.put('clock', 'clock', { id: 'clock', tick: tick.toString() });
  change(draft, state);
  return draft.build();
}

describe('integer statistics', () => {
  it('min, lower median, max, sum and the Gini coefficient in per mille', () => {
    expect(distribution([])).toEqual({ count: '0', min: '0', median: '0', max: '0', sum: '0', giniPerMille: '0' });
    expect(distribution([5n])).toMatchObject({ median: '5', giniPerMille: '0' });
    expect(distribution([1n, 1n, 1n, 1n])).toMatchObject({ giniPerMille: '0' });
    expect(distribution([10n, 0n, 0n, 0n])).toEqual({ count: '4', min: '0', median: '0', max: '10', sum: '10', giniPerMille: '750' });
    expect(distribution([4n, 1n, 3n, 2n])).toMatchObject({ median: '2', giniPerMille: '250' });
    expect(distribution([0n, 0n])).toMatchObject({ giniPerMille: '0' });
  });
});

describe('the day report', () => {
  it('describes the settlements, NPCs, resources and rows of a day, and holds the invariants of a real world', () => {
    const monitor = new WorldMonitor(PARAMS, START);
    const r = monitor.observeDay(nextDay(START));
    expect(r).toMatchObject({ day: '1', tick: '144', year: '0', season: '0' });
    expect(r.settlements.map((s) => [s.settlementId, s.population, s.market.coin])).toEqual([
      ['s/0', '100', '2000'],
      ['s/1', '100', '2000'],
      ['s/2', '100', '2000'],
    ]);
    expect(r.settlements[0]!.market.bids).toEqual({ grain: '1', ore: '5', tools: '27', wood: '3' }); // max(1, ask x 900 div 1000)
    expect(r.npcs.count).toBe('24');
    expect(r.npcs.knownMarkets.count).toBe('22'); // internal NPCs only
    expect(r.resources.coin.total).toBe(r.resources.coin.genesis);
    expect(r.invariants).toEqual({ resources: true, population: true, nonNegative: true, prices: true, problems: [] });
    expect(r.rows['cell']).toBe('1536');
    expect(r.events).toEqual([]);
  });

  it('reports a broken conservation law instead of hiding it', () => {
    const r = new WorldMonitor(PARAMS, START).observeDay(
      nextDay(START, (d, s) => {
        d.put('balance', ['n/0/1', 'grain'], { ...s.get('balance', ['n/0/1', 'grain'])!, qty: '999' });
        d.put('population', 's/1', { ...s.get('population', 's/1')!, count: '7' });
      }),
    );
    expect(r.invariants).toMatchObject({ resources: false, population: false });
    expect(r.invariants.problems.join(' ')).toMatch(/grain: holdings/);
  });
});

describe('the chronicle', () => {
  const famine = BigInt(PARAMS.population.starveDays);

  it('famine start and end, extinction and revival, migration — each with its rows and tick as evidence', () => {
    const monitor = new WorldMonitor(PARAMS, START);
    const d1 = nextDay(START, (d, s) => {
      d.put('population', 's/0', { ...s.get('population', 's/0')!, hungerDays: famine.toString() });
      d.put('population', 's/1', { ...s.get('population', 's/1')!, count: '0', deaths: '100' });
      d.put('population', 's/2', { ...s.get('population', 's/2')!, migratedOut: '5' });
    });
    const r1 = monitor.observeDay(d1);
    expect(r1.events.map((e) => [e.kind, e.settlement])).toEqual([
      ['famine-start', 's/0'],
      ['settlement-extinct', 's/1'],
      ['migration', null],
    ]);
    expect(r1.events[0]!.evidence).toEqual({ tick: '144', commitNo: null, rows: [{ table: 'population', key: 's/0' }] });
    expect(r1.events[2]!.details).toEqual({ people: '5', from: ['s/2:5'], to: [] });
    // the famine does not start twice; it ends when hungerDays is back to 0; the settlement comes back
    const d2 = nextDay(d1, (d, s) => {
      d.put('population', 's/0', { ...s.get('population', 's/0')!, hungerDays: (famine + 1n).toString() });
    });
    expect(monitor.observeDay(d2).events).toEqual([]);
    const d3 = nextDay(d2, (d, s) => {
      d.put('population', 's/0', { ...s.get('population', 's/0')!, hungerDays: '0' });
      d.put('population', 's/1', { ...s.get('population', 's/1')!, count: '3' });
    });
    expect(monitor.observeDay(d3).events.map((e) => [e.kind, e.settlement, e.day])).toEqual([
      ['famine-end', 's/0', '3'],
      ['settlement-revived', 's/1', '3'],
    ]);
    expect(monitor.chronicle).toHaveLength(5);
  });

  it('a price shock (against the price a window ago) and market distress (coin below the cheapest bid, day after day)', () => {
    const monitor = new WorldMonitor(PARAMS, START, { priceShockWindowDays: 2, distressDays: 2 });
    let state = START;
    const kinds: string[][] = [];
    for (const price of ['2', '2', '6', '7', '2']) {
      state = nextDay(state, (d, s) => {
        d.put('market', 's/0', { ...s.get('market', 's/0')!, prices: { ...s.get('market', 's/0')!.prices, grain: price } });
        d.put('balance', ['s/2', 'coin'], { ...s.get('balance', ['s/2', 'coin'])!, qty: '0' });
      });
      kinds.push(monitor.observeDay(state).events.map((e) => `${e.kind}:${e.settlement ?? '-'}`));
    }
    // day 2: s/2 had no coin for 2 days; day 3: grain 6 >= 3 x 2 two days before; day 4: still shocked, not reported again
    expect(kinds).toEqual([[], ['market-distress:s/2'], ['price-shock:s/0'], [], []]);
    const shock = monitor.chronicle.find((e) => e.kind === 'price-shock')!;
    expect(shock.details).toEqual({ resource: 'grain', price: '6', priceBefore: '2', windowDays: '2' });
  });

  it('a delivery is a sale at another settlement than where the NPC bought; the first one opens a trade route', () => {
    const s0 = START.get('settlement', 's/0')!;
    const s1 = START.get('settlement', 's/1')!;
    const actor = 'n/0/1';
    const intent = { resource: 'ore', from: 's/1', to: 's/0', untilTick: '100000' };
    type Ops = NonNullable<OrderRow['plan']>[number]['ops'];
    const put = (d: StateDraft, T: bigint, stages: readonly Ops[]): string => {
      const orderId = `m/${T.toString()}/${actor}`;
      d.put('order', orderId, {
        orderId,
        issuer: ['sys/mind', actor],
        actorId: actor,
        plan: stages.map((ops, i) => ({ after: String(2 * i), ops })),
        pc: String(stages.length),
        stageCount: String(stages.length),
        status: 'completed',
        reason: null,
        expiresTick: '100000',
        budgetUsed: '9',
        resultTick: (T + 2n).toString(),
        deltaSeqs: ['1'],
      });
      return orderId;
    };
    const monitor = new WorldMonitor(PARAMS, START);
    // day 1: to s/1 and buy ore there; then, the same day, to s/0 and sell it (the intent is set and gone within the day)
    const T1 = DAY - 60n;
    const T2 = DAY - 30n;
    let sale = '';
    const day1 = nextDay(START, (d, s) => {
      put(d, T1, [[{ kind: 'MOVE', toX: s1.x, toY: s1.y }], [{ kind: 'BUY', resource: 'ore', qty: '1' }]]);
      sale = put(d, T2, [[{ kind: 'MOVE', toX: s0.x, toY: s0.y }], [{ kind: 'SELL', resource: 'ore', qty: '1' }]]);
      d.put('body', actor, { ...s.get('body', actor)!, x: s0.x, y: s0.y });
    });
    const r1 = monitor.observeDay(day1);
    expect(r1.activity.mindOrders).toMatchObject({ created: '2', byKind: { trade: '1', sell: '1', other: '0' } }); // a BUY of ore is a trade
    expect(r1.activity.mindOutcomes.completed).toBe('2');
    expect(r1.activity.intents).toMatchObject({ set: '1', delivered: '1' });
    expect(r1.activity.deliveries).toEqual([{ actor, resource: 'ore', from: 's/1', to: 's/0', qty: '1', tick: (T2 + 2n).toString() }]);
    expect(r1.events).toEqual([
      {
        kind: 'trade-route-opened',
        day: '1',
        settlement: 's/1',
        details: { from: 's/1', to: 's/0', resource: 'ore', actor },
        evidence: {
          tick: (T2 + 2n).toString(),
          commitNo: null,
          rows: [
            { table: 'order', key: sale },
            { table: 'mind', key: actor },
          ],
        },
      },
    ]);
    // day 2: buy and sell ore where it stands (s/0, no MOVE): not a delivery; the route is not opened again
    const day2 = nextDay(day1, (d, s) => {
      d.put('mind', actor, { ...s.get('mind', actor)!, intent });
      put(d, 2n * DAY - 60n, [[{ kind: 'BUY', resource: 'ore', qty: '1' }]]);
      put(d, 2n * DAY - 30n, [[{ kind: 'SELL', resource: 'ore', qty: '1' }]]);
    });
    const r2 = monitor.observeDay(day2);
    expect(r2.activity.mindOrders.byKind.trade).toBe('1'); // a BUY of ore with the intent held
    expect(r2.activity.intents).toEqual({ set: '1', delivered: '0', endedUndelivered: '0', active: '1' });
    expect(r2.activity.deliveries).toEqual([]);
    expect(r2.events).toEqual([]);
  });
});

describe('order kinds', () => {
  it('an order ending in SAY (phase2-rules-m1 §6) counts as say; every kind is always reported', () => {
    const actor = 'n/0/1';
    const T = DAY - 20n;
    const orderId = `m/${T.toString()}/${actor}`;
    const day1 = nextDay(START, (d) => {
      d.put('order', orderId, {
        orderId,
        issuer: ['sys/mind', actor],
        actorId: actor,
        plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: Buffer.from('hello', 'utf8').toString('base64') }] }],
        pc: '1',
        stageCount: '1',
        status: 'completed',
        reason: null,
        expiresTick: '100000',
        budgetUsed: '1',
        resultTick: (T + 1n).toString(),
        deltaSeqs: ['1'],
      });
    });
    const r = new WorldMonitor(PARAMS, START).observeDay(day1);
    expect(r.activity.mindOrders).toEqual({
      created: '1',
      byKind: { harvest: '0', chop: '0', mine: '0', craft: '0', sell: '0', buygrain: '0', buytools: '0', trade: '0', travel: '0', say: '1', other: '0' },
    });
    expect(r.activity.mindOutcomes.completed).toBe('1');
    expect(r.activity.deliveries).toEqual([]);
  });
});

describe('research (phase3-rules-m3), the operator’s view', () => {
  it('counts the laws, findings, proposals by status with their reasons, definitions, knowledge by how it came, and teach terms by state', () => {
    const monitor = new WorldMonitor(PARAMS, START);
    const empty = monitor.observeDay(nextDay(START));
    expect(empty.research).toEqual({
      laws: String(START.size('law')),
      findings: '0',
      findingBodies: '0',
      inventions: { reviewing: '0', accepted: '0', rejected: '0', abandoned: '0' },
      reasons: {},
      definitions: '0',
      knows: { invented: '0', taught: '0' },
      teach: {},
      today: { submitted: '0', definitions: '0' },
    });
    const bag = { grain: '9' };
    const out = { ore: '2' };
    const step = { kind: 'method' as const, method: 'grind', inputs: bag, outputs: out };
    const inv = (n: number, status: 'reviewing' | 'accepted' | 'rejected' | 'abandoned', openedTick: string, reasons: { code: string; step: string | null; detail: null }[] = []) => ({
      inventionId: `i/${String(n).repeat(24)}`,
      actor: 'n/0/0',
      nameB64: 'eA==',
      place: 'centre',
      inputs: bag,
      outputs: out,
      steps: [step],
      openedTick,
      decideTick: '400',
      status,
      reasons,
      def: status === 'accepted' ? `d/${String(n).repeat(24)}` : null,
    });
    const day2 = nextDay(nextDay(START), (d) => {
      for (const [actorId, id] of [['n/0/0', 'a'], ['n/0/0', 'b'], ['n/1/0', 'a']] as const) {
        d.put('finding', [actorId, id.repeat(24)], { actorId, findingId: id.repeat(24), method: 'grind', place: 'centre', inputs: bag, outputs: out, x: '1', y: '1', tick: '150' });
      }
      d.put('invention', `i/${'1'.repeat(24)}`, inv(1, 'accepted', '150'));
      d.put('invention', `i/${'2'.repeat(24)}`, inv(2, 'rejected', '20', [{ code: 'NO_EVIDENCE', step: '0', detail: null }, { code: 'NO_EVIDENCE', step: '1', detail: null }]));
      d.put('invention', `i/${'3'.repeat(24)}`, inv(3, 'rejected', '20', [{ code: 'FLOW_END', step: null, detail: null }]));
      d.put('invention', `i/${'4'.repeat(24)}`, inv(4, 'reviewing', '290'));
      const def = { defId: `d/${'1'.repeat(24)}`, inventor: 'n/0/0', nameB64: 'eA==', place: 'centre', inputs: bag, outputs: out, steps: [step], methods: ['grind'], flatSteps: '1', createdTick: '200', invention: `i/${'1'.repeat(24)}` };
      d.put('def', def.defId, def);
      d.put('know', ['n/0/0', def.defId], { actorId: 'n/0/0', defId: def.defId, tick: '200', via: 'invented', contract: null });
      d.put('know', ['n/1/0', def.defId], { actorId: 'n/1/0', defId: def.defId, tick: '210', via: 'taught', contract: 'c/x' });
      const teach = { kind: 'teach' as const, from: 'n/0/0', to: 'n/1/0', def: def.defId, after: '0', spec: null };
      const contract = (id: string, termState: ('open' | 'taught' | 'void' | 'paid')[]) => ({
        contractId: id,
        proposer: 'n/0/0',
        parties: ['n/0/0', 'n/1/0'],
        terms: [teach, { kind: 'pay' as const, to: 'n/0/0', resource: 'coin' as const, qty: '1', after: '0', onDelivery: null, onBreach: null }, teach],
        acceptBy: '500',
        status: 'active' as const,
        reason: null,
        accepted: ['n/0/0', 'n/1/0'],
        activeTick: '200',
        endTick: null,
        termState,
        lots: [],
        fulfil: [],
        withdraw: [],
      });
      d.put('contract', 'c/x', contract('c/x', ['taught', 'paid', 'void']));
      d.put('contract', 'c/y', contract('c/y', ['open', 'open', 'taught']));
    });
    const r = monitor.observeDay(day2);
    expect(r.research).toEqual({
      laws: String(START.size('law')),
      findings: '3',
      findingBodies: '2',
      inventions: { reviewing: '1', accepted: '1', rejected: '2', abandoned: '0' },
      reasons: { FLOW_END: '1', NO_EVIDENCE: '2' },
      definitions: '1',
      knows: { invented: '1', taught: '1' },
      teach: { open: '1', taught: '2', void: '1' },
      today: { submitted: '1', definitions: '1' },
    });
  });

  it('the laws and the grades of the world, for the operator', () => {
    const { laws, grades } = worldLawsOf(START);
    expect(laws).toEqual(START.rows('law'));
    expect(laws.length).toBeGreaterThan(0);
    expect(Object.keys(grades)).toHaveLength(START.size('site'));
    expect(Object.values(grades).every((g) => /^[0-9]$/.test(g))).toBe(true);
  });
});
