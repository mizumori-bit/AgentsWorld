// Replay and Verify of histories with background populations, head tax and rumours
// (phase1-rules-m4): the daily job's new rows replay like any other, and Verify
// re-executes them, so a birth outside the birth interval, a migration towards less
// grain, a board row written outside the daily job, a belief taken from a board out
// of sight, a price above what the market can pay for its shortfall and a carrier that
// rests while committed are caught even when every root, hash and ledger total is consistent.
import { describe, expect, it, vi } from 'vitest';
import { g2Layout, testRegistry } from '../../core/src/index.ts';
import type { BoardRow, WorldState } from '../../core/src/index.ts';
import { G2World, G2_PARAMS, G2_SEED, M_PARAMS, buy, g2With, sell } from '../../core/test/g2-helpers.ts';
import { G2_SMALL_SEEDS } from '../../core/test/g2-history.ts';
import { indepC1 } from '../../core/test/helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what: string; table?: string; key?: unknown }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

// the G2 fixture over three days: populations of 100 eat 4 market grain a day, the persons pay the wealth
// tax (no head tax in g2-params-v8), the boards fill as the rumour reaches each pair of settlements
const w = new G2World(G2_PARAMS, G2_SEED);
const states: WorldState[] = [w.state];
for (let i = 0; i < 3 * 144 + 10; i++) {
  w.tick();
  states.push(w.state);
}
const forgeAt = (index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> => {
  const c = loose(w.commits[index]!);
  change(c);
  const forged = forgeOn(states[index - 1]!, c);
  return historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
};
const changeOf = (changes: LooseChange[], table: string, key: unknown): LooseChange | undefined => changes.find((ch) => ch.table === table && indepC1(ch.key) === indepC1(key));
const day1 = 144; // commit 144 is the tick T = 144 that starts day 1
/**
 * What a population of 100 harvests on day 1 (phase1-rules-m5 §4a, §4b): w0 = (100·workPerMille + 999) div 1000
 * (8 under the fixture's workPerMille 80), halved (rounded up) when its market holds no tool before the job. The
 * NPCs start with 100 coin, and those without a tool buy the markets' tools on day 0, so this is the market's
 * stock, not a constant.
 */
const workOf = (id: string): bigint => {
  const w0 = (100n * BigInt(G2_PARAMS.population.workPerMille) + 999n) / 1000n;
  return BigInt(states[day1 - 1]!.get('balance', [id, 'tools'])?.qty ?? '0') === 0n ? (w0 + 1n) / 2n : w0;
};
/** The meal of a population of 100: (100·grainPerMille + 999) div 1000. */
const MEAL = (100n * BigInt(G2_PARAMS.population.grainPerMille) + 999n) / 1000n;

describe('verify and replay a history with tax, populations and rumours', () => {
  it('verifies from Genesis and replays to the last state; the day-1 delta holds the tax and the meals', () => {
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true, verifiedCommits: String(w.commits.length) });
    expect(replay(historyOf(w), { resume: true }).head).toEqual(w.state.head());
    const daily = w.commits[day1]!.deltas[0]!;
    expect(daily.cause.jobId).toBe('sys/day/1');
    // the grain before + the population's harvest − its meal; a settlement whose harvest equals its meal (no
    // tool: 8 halved = 4) has no grain change at all, so the ledger is what shows the harvest and the meals
    const grainBefore = BigInt(states[day1 - 1]!.get('balance', ['s/0', 'grain'])!.qty);
    const net = workOf('s/0') - MEAL;
    const grain = changeOf(daily.changes as never, 'balance', ['s/0', 'grain']);
    if (net === 0n) expect(grain).toBeUndefined();
    else expect(grain?.after).toMatchObject({ qty: String(grainBefore + net) });
    const ledger = changeOf(daily.changes as never, 'ledger', 'grain')!;
    const sum = (r: unknown, f: 'sources' | 'sinks', k: string): bigint => BigInt((r as Record<string, Record<string, string>>)[f]![k]!);
    expect(sum(ledger.after, 'sources', 'harvest') - sum(ledger.before, 'sources', 'harvest')).toBe(workOf('s/0') + workOf('s/1') + workOf('s/2'));
    // the meals of the three populations and of every person (1 grain each, phase1-rules-m1 §6)
    const persons = BigInt(states[day1 - 1]!.rows('actor').filter((a) => a.kind === 'person' && a.status === 'active').length);
    expect(sum(ledger.after, 'sinks', 'eat') - sum(ledger.before, 'sinks', 'eat')).toBe(3n * MEAL + persons);
    const coin = changeOf(daily.changes as never, 'balance', ['s/0', 'coin'])!;
    expect(BigInt((coin.after as { qty: string }).qty)).toBeGreaterThan(BigInt((coin.before as { qty: string }).qty)); // the tax arrived
    expect(w.state.size('board')).toBeGreaterThan(0);
  });
});

describe('population and rumour forgeries', () => {
  it('a birth outside the birth interval (day 1 of birthEveryDays 30), count and births both raised: replay accepts it, verify does not', () => {
    const h = forgeAt(day1, (c) => {
      const d = c.deltas[0]!;
      const before = states[day1 - 1]!.get('population', 's/1')!;
      const born = { ...before, count: String(BigInt(before.count) + 2n), births: '2' };
      const existing = changeOf(d.changes, 'population', 's/1');
      if (existing === undefined) d.changes.push({ table: 'population', key: 's/1', before: JSON.parse(JSON.stringify(before)), after: born });
      else existing.after = born;
      d.changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : 1));
    });
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.get('population', 's/1')).toMatchObject({ count: '102', births: '2' });
    // the population invariant still holds: Σ count = Σ start + Σ births − Σ deaths
    let sum = 0n;
    for (const p of replayed.rows('population')) sum += BigInt(p.count) - BigInt(p.births) + BigInt(p.deaths);
    expect(sum).toBe(300n);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(day1), what: 'delta', table: 'population', key: 's/1' });
  });

  it('a migration from s/0 to the settlement with the least grain (in and out balanced): replay accepts it, verify does not', () => {
    const base = states[day1 - 1]!;
    const grain = (s: string): bigint => BigInt(base.get('balance', [s, 'grain'])!.qty);
    const poorest = ['s/1', 's/2'].sort((a, b) => (grain(a) < grain(b) ? -1 : grain(a) > grain(b) ? 1 : a < b ? -1 : 1))[0]!;
    const h = forgeAt(day1, (c) => {
      const d = c.deltas[0]!;
      const move = (id: string, by: bigint, field: 'migratedIn' | 'migratedOut'): void => {
        const before = base.get('population', id)!;
        const after = { ...before, count: String(BigInt(before.count) + by), [field]: String(by < 0n ? -by : by) };
        const existing = changeOf(d.changes, 'population', id);
        if (existing === undefined) d.changes.push({ table: 'population', key: id, before: JSON.parse(JSON.stringify(before)), after });
        else existing.after = after;
      };
      move('s/0', -10n, 'migratedOut');
      move(poorest, 10n, 'migratedIn');
      d.changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : 1));
    });
    const replayed = replay(h, { resume: true }).state;
    let moved = 0n;
    for (const p of replayed.rows('population')) moved += BigInt(p.migratedIn) - BigInt(p.migratedOut);
    expect(moved).toBe(0n);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(day1), what: 'delta', table: 'population', key: 's/0' });
  });

  it('a board row written outside the daily job (a mid-day tick): replay accepts it, verify does not', () => {
    // five ticks after the first day start that wrote a board row (how soon depends on the distances of the layout)
    const index = states.findIndex((st, i) => i > 0 && st.size('board') > 0) + 5;
    expect(index > 5 && index < w.commits.length).toBe(true);
    const T = w.commits[index]!.record.tickAfter;
    const board = states[index - 1]!.rows('board')[0]!;
    const h = forgeAt(index, (c) => {
      c.record.control.push({
        table: 'board',
        key: [board.host, board.about],
        before: JSON.parse(JSON.stringify(board)),
        after: { ...JSON.parse(JSON.stringify(board)), seenAt: T },
      });
    });
    expect(replay(h, { resume: true }).state.get('board', [board.host, board.about])?.seenAt).toBe(T);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'board', key: [board.host, board.about] });
  });

  it('a belief taken from a board out of the NPC\'s sight: replay accepts it, verify does not', () => {
    // a think after day 1 by an NPC whose window holds no board of the host, about a market it does not know
    const reach = (a: string, b: string): bigint => (BigInt(a) > BigInt(b) ? BigInt(a) - BigInt(b) : BigInt(b) - BigInt(a));
    const sight = BigInt(G2_PARAMS.laws.sightRadius);
    let found: { index: number; actorId: string; board: BoardRow } | null = null;
    for (let index = day1 + 1; index < w.commits.length && found === null; index++) {
      const after = states[index]!;
      for (const ch of w.commits[index]!.record.control) {
        if (ch.table !== 'mind' || found !== null) continue;
        const actorId = ch.key as string;
        const body = after.get('body', actorId)!;
        for (const b of states[index - 1]!.rows('board')) {
          const host = after.get('settlement', b.host)!;
          const inSight = reach(host.x, body.x) <= sight && reach(host.y, body.y) <= sight;
          if (inSight || after.get('belief', [actorId, b.about]) !== undefined) continue;
          found = { index, actorId, board: b };
          break;
        }
      }
    }
    expect(found).not.toBeNull();
    const { index, actorId, board } = found!;
    const h = forgeAt(index, (c) => {
      const { host: _h, about, ...told } = JSON.parse(JSON.stringify(board)) as Record<string, unknown>;
      c.record.control.push({ table: 'belief', key: [actorId, about as string], before: null, after: { actorId, settlementId: about, ...told } });
    });
    expect(replay(h, { resume: true }).state.get('belief', [actorId, board.about])).toBeDefined();
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'belief', key: [actorId, board.about] });
  });
});

describe('price-cap and carrier forgeries (phase1-rules-m4 §8a, §8b)', () => {
  it('a price above what the market can pay for its shortfall (day 1 of a market at half its targets): replay accepts it, verify does not', () => {
    // M_PARAMS: markets hold half their targets (grain 20 of 40) and 200 coin; nobody acts; day 1 starts at T = 4
    const m = new G2World(M_PARAMS);
    m.tickTo(3);
    const base = m.state;
    m.tick();
    const index = m.commits.length - 1;
    const daily = m.commits[index]!.deltas[0]!;
    const coin = BigInt(m.qty('s/0', 'coin'));
    const shortfall = BigInt(M_PARAMS.market.target.grain) - BigInt(m.qty('s/0', 'grain'));
    expect(shortfall).toBe(20n);
    // the cap of §8a, worked out here: (coin div shortfall) × 1000 div bidPerMille
    const bpm = BigInt(M_PARAMS.market.bidPerMille);
    const cap = ((coin / shortfall) * 1000n) / bpm;
    // the first price above the cap whose bid the market cannot pay for the shortfall
    let forgedPrice = cap + 1n;
    while (((forgedPrice * bpm) / 1000n) * shortfall <= coin) forgedPrice += 1n;
    expect(changeOf(daily.changes as never, 'market', 's/0')).toBeDefined();
    const c = loose(m.commits[index]!);
    const market = changeOf(c.deltas[0]!.changes, 'market', 's/0')!;
    (market.after as { prices: Record<string, string> }).prices['grain'] = String(forgedPrice);
    const forged = forgeOn(base, c);
    const h = historyOf({ commits: m.commits.slice(0, index), env: m.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('market', 's/0')?.prices.grain).toBe(String(forgedPrice));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'delta', table: 'market', key: 's/0' });
  });

  it('a carrier resting while committed (order and job removed, thinkAt = T + restTicks, intent kept): replay accepts it, verify does not', () => {
    // two settlements in sight of each other; pB buys up s/1's wood, its price climbs, and NPCs of s/0 carry wood there
    const params = g2With({
      map: { width: '16', height: '12', lattice: '4' },
      settlements: { count: '2', radius: '2', minSpacing: '5' },
      npcsPerSettlement: '4',
      principals: { pB: ['n/1/0', 'n/1/1'] },
      start: { coin: '40', grain: '9' },
      laws: { sightRadius: '8', stepCost: '0' },
      population: { start: '0' },
      tax: { head: '0', wealthPerMille: '0' },
      // no coin reserve (phase2-rules-m4 §2): the carriers may spend their 40 coin
      keep: { coin: '0' },
    });
    // the first small seed on which a carrier rests while committed within four days (the maps differ by g2 version;
    // under g2 version 10 the first is 0x0b, beyond G2_SMALL_SEEDS, so the seeds 0 … 0x1f that place are tried)
    const seeds = [...G2_SMALL_SEEDS, ...Array.from({ length: 32 }, (_, n) => n.toString(16).padStart(64, '0'))].filter((seed, i, all) => {
      if (all.indexOf(seed) !== i) return false;
      try {
        g2Layout(seed, params);
        return true;
      } catch {
        return false;
      }
    });
    let c = new G2World(params, seeds[0]);
    let seen: WorldState[] = [];
    let found: { index: number; actorId: string } | null = null;
    for (const seed of seeds) {
      if (found !== null) break;
      c = new G2World(params, seed);
      c.order('pB', 'n/1/0', buy('wood', 10));
      c.order('pB', 'n/1/1', buy('wood', 10));
      seen = [];
    for (let i = 0; i < 144 * 4 && found === null; i++) {
      const before = c.state;
      seen.push(before);
      const [commit] = c.tick();
      for (const ch of commit!.record.control) {
        if (ch.table !== 'mind' || ch.before === null) continue;
        const intent = (ch.before as { intent: { resource: string; untilTick: string } | null }).intent;
        const actorId = ch.key as string;
        const T = commit!.record.tickAfter;
        const held = BigInt(c.state.get('balance', [actorId, intent?.resource ?? 'coin'])?.qty ?? '0');
        if (intent === null || held === 0n || BigInt(T) > BigInt(intent.untilTick)) continue;
        if (c.state.get('order', `m/${T}/${actorId}`) === undefined) continue;
        found = { index: c.commits.length - 1, actorId };
        break;
      }
    }
    }
    expect(found).not.toBeNull();
    const { index, actorId } = found!;
    const T = BigInt(c.commits[index]!.record.tickAfter);
    const forged = loose(c.commits[index]!);
    const orderId = `m/${T.toString()}/${actorId}`;
    forged.record.control = forged.record.control.filter((ch) => !(ch.table === 'order' && ch.key === orderId) && !(ch.table === 'job' && ch.key === `${orderId}/0`));
    const mind = forged.record.control.find((ch) => ch.table === 'mind' && ch.key === actorId)!;
    (mind.after as Record<string, unknown>)['thinkAt'] = String(T + BigInt(params.laws.restTicks));
    (mind.after as Record<string, unknown>)['lastOrder'] = null;
    const base = seen[seen.length - 1]!;
    const out = forgeOn(base, forged);
    const h = historyOf({ commits: c.commits.slice(0, index), env: c.env }).put(asRecorded(out.commit));
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.get('order', orderId)).toBeUndefined();
    expect(replayed.get('mind', actorId)?.intent).not.toBeNull();
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control' });
  });
});

describe('tax and buying-ceiling forgeries (phase1-rules-m5 §3, §4)', () => {
  it('a tax other than min(coin, head + coin·wealthPerMille div 1000) (one more coin from n/0/1, the ledger still whole): replay accepts it, verify does not', () => {
    const h = forgeAt(day1, (c) => {
      const d = c.deltas[0]!;
      const payer = changeOf(d.changes, 'balance', ['n/0/1', 'coin'])!;
      const home = changeOf(d.changes, 'balance', ['s/0', 'coin'])!;
      (payer.after as { qty: string }).qty = String(BigInt((payer.after as { qty: string }).qty) - 1n);
      (home.after as { qty: string }).qty = String(BigInt((home.after as { qty: string }).qty) + 1n);
    });
    const replayed = replay(h, { resume: true }).state;
    let coin = 0n;
    for (const b of replayed.rows('balance')) if (b.resource === 'coin') coin += BigInt(b.qty);
    expect(coin).toBe(BigInt(replayed.get('ledger', 'coin')!.genesis));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(day1), what: 'delta', table: 'balance', key: ['n/0/1', 'coin'] });
  });

  it('a sale beyond 2 × target (6 grain into a market with room for 5, coin and grain balanced): replay accepts it, verify does not', () => {
    // a market holding 75 grain of a target of 40: room 5
    const params = g2With({ start: { grain: '50' }, market: { stock: { grain: '75' } } }, M_PARAMS);
    const x = new G2World(params);
    x.order('pA', 'n/0/0', sell('grain', 5));
    const accepted = x.state;
    x.tick();
    expect(x.qty('s/0', 'grain')).toBe('80');
    const index = x.commits.length - 1;
    const c = loose(x.commits[index]!);
    const d = c.deltas.find((dd) => dd.ops.some((op) => op['kind'] === 'SELL'))!;
    d.ops = [{ kind: 'SELL', resource: 'grain', qty: '6' }];
    const shift = (key: [string, string], by: bigint): void => {
      const ch = changeOf(d.changes, 'balance', key)!;
      (ch.after as { qty: string }).qty = String(BigInt((ch.after as { qty: string }).qty) + by);
    };
    shift(['n/0/0', 'grain'], -1n);
    shift(['n/0/0', 'coin'], 1n);
    shift(['s/0', 'grain'], 1n);
    shift(['s/0', 'coin'], -1n);
    const forged = forgeOn(accepted, c);
    const h = historyOf({ commits: x.commits.slice(0, index), env: x.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('balance', ['s/0', 'grain'])?.qty).toBe('81');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'delta' });
  });
});

describe('population-work forgery (phase1-rules-m5 §4a)', () => {
  it('a production larger than want (s/0 takes one more than (100·workPerMille + 999) div 1000, halved without a tool; field, grain and ledger agree): replay accepts it, verify does not', () => {
    const daily = w.commits[day1]!.deltas[0]!;
    const fields = daily.changes.filter((ch) => ch.table === 'site' && (ch.after as { settlement: string }).settlement === 's/0');
    expect(fields.length).toBeGreaterThan(0);
    // the honest day: three populations of 100 harvest (100·workPerMille + 999) div 1000 each, halved without a tool
    const ledgerChange = changeOf(daily.changes as never, 'ledger', 'grain')!;
    const harvested = BigInt((ledgerChange.after as { sources: { harvest: string } }).sources.harvest) - BigInt((ledgerChange.before as { sources: { harvest: string } }).sources.harvest);
    const h = forgeAt(day1, (c) => {
      const d = c.deltas[0]!;
      const field = d.changes.find((ch) => ch.table === 'site' && (ch.after as { settlement: string; stock: string }).settlement === 's/0' && BigInt((ch.after as { stock: string }).stock) >= 1n)!;
      (field.after as { stock: string }).stock = String(BigInt((field.after as { stock: string }).stock) - 1n);
      // (s/0's grain may not have changed on the honest day: its harvest can equal its meal)
      const before = states[day1 - 1]!.get('balance', ['s/0', 'grain'])!;
      let grain = changeOf(d.changes, 'balance', ['s/0', 'grain']);
      if (grain === undefined) {
        grain = { table: 'balance', key: ['s/0', 'grain'], before: JSON.parse(JSON.stringify(before)), after: JSON.parse(JSON.stringify(before)) };
        d.changes.push(grain);
        d.changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : 1));
      }
      (grain.after as { qty: string }).qty = String(BigInt((grain.after as { qty: string }).qty) + 1n);
      const ledger = changeOf(d.changes, 'ledger', 'grain')!;
      const sources = (ledger.after as { sources: { harvest: string } }).sources;
      sources.harvest = String(BigInt(sources.harvest) + 1n);
    });
    // the ledger is still whole after the forgery
    const replayed = replay(h, { resume: true }).state;
    let grain = 0n;
    for (const b of replayed.rows('balance')) if (b.resource === 'grain') grain += BigInt(b.qty);
    const l = replayed.get('ledger', 'grain')!;
    expect(grain).toBe(BigInt(l.genesis) + BigInt(l.sources.harvest) + BigInt(l.sources.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.craft) - BigInt(l.sinks.wear) - BigInt(l.sinks.build));
    expect(harvested).toBe(workOf('s/0') + workOf('s/1') + workOf('s/2'));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(day1), what: 'delta' });
  });
});

describe('division-of-labour forgeries (phase1-rules-m5 §4b)', () => {
  /** A world of the test map whose populations of 100 are born every day, with `market` stock; the day-1 commit and the state before it. */
  const dayOne = (population: Partial<typeof M_PARAMS.population>, stock: Partial<typeof M_PARAMS.market.stock>) => {
    const params = g2With(
      {
        market: { stock: { grain: '40', ore: '10', tools: '4', wood: '20', ...stock } },
        population: { start: '100', workPerMille: '0', toolWearPerMille: '0', woodPerBirth: '0', birthEveryDays: '1', ...population },
      },
      M_PARAMS,
    );
    const x = new G2World(params);
    x.tickTo(3);
    const base = x.state;
    x.tick();
    return { x, base, index: x.commits.length - 1 };
  };
  const forgeDay = (world: ReturnType<typeof dayOne>, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> => {
    const c = loose(world.x.commits[world.index]!);
    change(c);
    const forged = forgeOn(world.base, c);
    return historyOf({ commits: world.x.commits.slice(0, world.index), env: world.x.env }).put(asRecorded(forged.commit));
  };

  it('a birth without enough wood (two born, wood for one; count, births and the invariant agree): replay accepts it, verify does not', () => {
    const world = dayOne({ woodPerBirth: '5' }, { wood: '7' });
    expect(world.x.state.get('population', 's/0')).toMatchObject({ count: '101', births: '1' }); // 7 div 5 = 1 home
    const h = forgeDay(world, (c) => {
      const row = changeOf(c.deltas[0]!.changes, 'population', 's/0')!;
      const after = row.after as { count: string; births: string };
      after.count = '102';
      after.births = '2';
    });
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.get('population', 's/0')).toMatchObject({ count: '102', births: '2' });
    expect(replayed.get('balance', ['s/0', 'wood'])?.qty).toBe('2'); // one home's wood for two births
    expectMismatch(verify(h, testRegistry()), { commitNo: String(world.index), what: 'delta', table: 'population', key: 's/0' });
  });

  it('a production above the granary cap (7 grain into a granary with room for 6; field, grain and ledger agree): replay accepts it, verify does not', () => {
    // grain 78 of a target of 40: room 2·40 − 78 + 4 = 6; 100 people at 100 per mille would work 10
    const world = dayOne({ workPerMille: '100', birthEveryDays: '30' }, { grain: '78' });
    expect(world.x.qty('s/0', 'grain')).toBe('80'); // 78 + 6 − 4
    const h = forgeDay(world, (c) => {
      const d = c.deltas[0]!;
      const field = d.changes.find((ch) => ch.table === 'site' && (ch.after as { settlement: string; stock: string }).settlement === 's/0' && BigInt((ch.after as { stock: string }).stock) >= 1n)!;
      (field.after as { stock: string }).stock = String(BigInt((field.after as { stock: string }).stock) - 1n);
      const grain = changeOf(d.changes, 'balance', ['s/0', 'grain'])!;
      (grain.after as { qty: string }).qty = String(BigInt((grain.after as { qty: string }).qty) + 1n);
      const ledger = changeOf(d.changes, 'ledger', 'grain')!;
      const sources = (ledger.after as { sources: { harvest: string } }).sources;
      sources.harvest = String(BigInt(sources.harvest) + 1n);
    });
    expect(replay(h, { resume: true }).state.get('balance', ['s/0', 'grain'])?.qty).toBe('81');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(world.index), what: 'delta' });
  });
});
