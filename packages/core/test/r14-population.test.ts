// Background population, head tax and rumour (phase1-rules-m4 §4–§8), worked out by hand
// on worlds of the G2 map: the daily job's new steps in their order, the population rules
// with their tie-breaks, the rumour's distance-proportional intervals, and what NPCs learn
// from the boards.
import { describe, expect, it, vi } from 'vitest';
import type { G2Params, WorldState } from '../src/index.ts';
import { G2World, G2_CENTRES, G2_PARAMS, M_PARAMS, T_PARAMS, centreOf, g2With, movesAlong, nearestSite, pathTo, work } from './g2-helpers.ts';
import { indepC1, transfer } from './helpers.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

/** A one-off edit of a world's state (test setup only). */
function edit(w: G2World, change: (draft: ReturnType<WorldState['edit']>) => void): void {
  const draft = w.state.edit();
  change(draft);
  w.state = draft.build();
}

const pop = (w: G2World, s: string): Record<string, string> => {
  const { settlementId: _s, ...row } = w.state.get('population', s)!;
  return row;
};

describe('the tax (phase1-rules-m5 §3): every active person pays min(coin, head + coin·wealthPerMille div 1000) to its home', () => {
  const params = g2With({ tax: { head: '2' } }, T_PARAMS); // no population; everybody starts with 10 coin; no wealth part
  const w = new G2World(params);
  // n/0/1 gives 9 of its 10 coin away before day 1: it cannot pay 2
  w.order('pA', 'n/0/1', transfer('n/0/2', 9, 'coin'));
  w.tickTo(3);
  const ledger = JSON.stringify(w.state.rows('ledger'));

  it('day 1: who has 2 coin pays 2 to its home market; n/0/1 (1 coin) pays what it can, 1; external bodies pay too', () => {
    const [c] = w.tick(); // T = 4 starts day 1
    expect(w.qty('n/0/1', 'coin')).toBe('0');
    expect(w.qty('n/0/2', 'coin')).toBe('17');
    for (const p of ['n/0/0', 'n/0/3', 'n/1/5', 'n/2/7']) expect(w.qty(p, 'coin')).toBe('8');
    // the inert markets start without coin: 7 × 2 + 1 at s/0, 8 × 2 at s/1 and s/2
    expect([w.qty('s/0', 'coin'), w.qty('s/1', 'coin'), w.qty('s/2', 'coin')]).toEqual(['15', '16', '16']);
    // a transfer: the coin ledger does not move (only the grain eaten does)
    expect(JSON.stringify(w.state.get('ledger', 'coin'))).toBe(JSON.stringify(JSON.parse(ledger)[0]));
    expect(c!.deltas).toHaveLength(1); // all in the daily delta
  });

  it('day 2: the same again (n/0/1 has nothing left to pay); tax 0 moves nothing', () => {
    w.tickTo(8);
    expect(w.qty('n/0/1', 'coin')).toBe('0');
    expect(w.qty('n/0/0', 'coin')).toBe('6');
    expect(w.qty('s/0', 'coin')).toBe('29');
    const none = new G2World(T_PARAMS);
    none.tickTo(4);
    expect(none.qty('s/0', 'coin')).toBe('0');
    expect(none.qty('n/0/0', 'coin')).toBe('10');
  });
});

/** M_PARAMS (no NPC acts, short days) with a background population of `start` and the given rules. */
function popWorld(population: Partial<G2Params['population']>, grain = '40', market: { stock?: Partial<G2Params['market']['stock']>; target?: Partial<G2Params['market']['target']> } = {}): G2World {
  return new G2World(
    g2With(
      {
        market: { stock: { grain, ore: '10', tools: '4', wood: '20', ...market.stock }, target: { ...market.target } },
        // no work (phase1-rules-m5 §4a) unless a test asks for it: the numbers of the M4 rules
        population: { start: '100', grainPerMille: '40', workPerMille: '0', toolWearPerMille: '0', woodPerBirth: '0', birthPerMille: '20', birthEveryDays: '2', starveDays: '3', deathPerMille: '50', migrateDays: '5', migratePerMille: '100', ...population },
      },
      M_PARAMS,
    ),
  );
}

describe('the wealth part of the tax (phase1-rules-m5 §3)', () => {
  it('head 1 and 500 per mille: 10 coin pays 1 + 5 = 6; 1 coin pays 1; 0 coin pays nothing; 1000 per mille takes everything', () => {
    const w = new G2World(g2With({ tax: { head: '1', wealthPerMille: '500' } }, T_PARAMS));
    w.order('pA', 'n/0/1', transfer('n/0/2', 9, 'coin')); // n/0/1: 1 coin, n/0/2: 19
    w.order('pA', 'n/0/3', transfer('n/0/4', 10, 'coin')); // n/0/3: 0 coin, n/0/4: 20
    w.tickTo(4);
    expect(['n/0/0', 'n/0/1', 'n/0/2', 'n/0/3', 'n/0/4'].map((p) => w.qty(p, 'coin'))).toEqual(['4', '0', '9', '0', '9']);
    // s/0: 6 + 1 + 10 (19: 1 + 9) + 0 + 11 (20: 1 + 10) + 3 × 6 for n/0/5..7
    expect(w.qty('s/0', 'coin')).toBe(String(6 + 1 + 10 + 0 + 11 + 3 * 6));
    const all = new G2World(g2With({ tax: { head: '0', wealthPerMille: '1000' } }, T_PARAMS));
    all.tickTo(4);
    expect(all.qty('n/1/1', 'coin')).toBe('0');
    expect(all.qty('s/1', 'coin')).toBe('80');
  });
});

describe('the background population (§6): meals, births, hunger, deaths', () => {
  it('meals come from the market grain before the price moves (§4 order); births only on every birthEveryDays-th day', () => {
    const w = popWorld({});
    w.tickTo(3);
    const [c] = w.tick(); // day 1: need 100·40 div 1000 = 4 of the 40 in stock
    expect(w.qty('s/0', 'grain')).toBe('36');
    expect(pop(w, 's/0')).toEqual({ count: '100', hungerDays: '0', birthAcc: '0', toolAcc: '0', births: '0', deaths: '0', migratedIn: '0', migratedOut: '0', incarnated: '0' });
    // the stock the price sees is 36 < 40 (without the meal it would be 40: no move): 2 + max(1, 2·4 div 400) = 3
    expect(w.state.get('market', 's/0')?.prices.grain).toBe('3');
    // 24 persons ate one grain each, 3 populations 4 each
    const ledger = c!.deltas[0]!.changes.find((ch) => ch.table === 'ledger')!;
    expect(BigInt((ledger.after as any).sinks.eat) - BigInt((ledger.before as any).sinks.eat)).toBe(24n + 12n);
    expect(c!.deltas[0]!.changes.filter((ch) => ch.table === 'population').map((ch) => ch.key)).toEqual([]); // nothing to record on day 1
    w.tickTo(8); // day 2: 2 mod 2 = 0, fed: b = 100·20 div 1000 = 2
    expect(pop(w, 's/0')).toMatchObject({ count: '102', births: '2', birthAcc: '0', hungerDays: '0' }); // 2000 per mille: 2 born, 0 carried
    expect(w.qty('s/0', 'grain')).toBe('32');
  });

  it('hunger counts the days without a full meal; at starveDays they die, max(1, count·deathPerMille div 1000) a day', () => {
    const w = popWorld({ grainPerMille: '1000', starveDays: '2' }); // need 100 of the 40
    w.tickTo(4);
    expect(pop(w, 's/0')).toMatchObject({ count: '100', hungerDays: '1', deaths: '0' });
    expect(w.qty('s/0', 'grain')).toBe('0');
    w.tickTo(8); // hungerDays 2: 100·50 div 1000 = 5 die
    expect(pop(w, 's/0')).toMatchObject({ count: '95', hungerDays: '2', deaths: '5', births: '0' });
    w.tickTo(12); // 95·50 div 1000 = 4
    expect(pop(w, 's/0')).toMatchObject({ count: '91', hungerDays: '3', deaths: '9' });
  });

  it('at least one dies, never more than are left; an empty settlement is not hungry', () => {
    const one = popWorld({ start: '2', grainPerMille: '1000', starveDays: '1', deathPerMille: '0' }, '0');
    one.tickTo(4); // need 2, eat 0: hungry at once; max(1, 0) = 1 dies
    expect(pop(one, 's/0')).toMatchObject({ count: '1', hungerDays: '1', deaths: '1' });
    one.tickTo(8);
    expect(pop(one, 's/0')).toMatchObject({ count: '0', hungerDays: '2', deaths: '2' });
    one.tickTo(12); // need 0: eat 0 is not less than need, so hungerDays is 0; nobody is left to die or be born
    expect(pop(one, 's/0')).toEqual({ count: '0', hungerDays: '0', birthAcc: '0', toolAcc: '0', births: '0', deaths: '2', migratedIn: '0', migratedOut: '0', incarnated: '0' });
    const all = popWorld({ start: '3', grainPerMille: '1000', starveDays: '1', deathPerMille: '1000' }, '0');
    all.tickTo(4); // min(3, max(1, 3)) = 3: the rest all die
    expect(pop(all, 's/0')).toMatchObject({ count: '0', deaths: '3' });
  });

  it('need is rounded up: 24 people at 40 per mille need (960 + 999) div 1000 = 1 grain a day', () => {
    const w = popWorld({ start: '24' });
    w.tickTo(4);
    expect(w.qty('s/0', 'grain')).toBe('39');
    expect(pop(w, 's/0')).toMatchObject({ count: '24', hungerDays: '0' });
    const one = popWorld({ start: '1', grainPerMille: '1' });
    one.tickTo(4); // (1 + 999) div 1000 = 1
    expect(one.qty('s/0', 'grain')).toBe('39');
  });

  it('births are carried over per mille, so a small population grows too (§6.3)', () => {
    const w = popWorld({ start: '24', birthEveryDays: '1' });
    w.tickTo(4); // 24·20 = 480 per mille: nobody yet
    expect(pop(w, 's/0')).toMatchObject({ count: '24', birthAcc: '480', births: '0' });
    w.tickTo(8); // 960
    expect(pop(w, 's/0')).toMatchObject({ count: '24', birthAcc: '960', births: '0' });
    w.tickTo(12); // 1440: one born, 440 carried
    expect(pop(w, 's/0')).toMatchObject({ count: '25', birthAcc: '440', births: '1' });
    w.tickTo(16); // 440 + 25·20 = 940
    expect(pop(w, 's/0')).toMatchObject({ count: '25', birthAcc: '940', births: '1' });
  });

  it('births stop at population.max; the remainder per mille is still carried (and the rest lost)', () => {
    const w = popWorld({ start: '100', max: '101', birthPerMille: '505', birthEveryDays: '1' });
    w.tickTo(4); // 100·505 = 50500: min(50, 101 − 100) = 1 born; 500 carried
    expect(pop(w, 's/0')).toMatchObject({ count: '101', birthAcc: '500', births: '1' });
    w.tickTo(8); // 500 + 101·505 = 51505: min(51, 0) = 0; 505 carried
    expect(pop(w, 's/0')).toMatchObject({ count: '101', birthAcc: '505', births: '1' });
  });
});

describe('the background population works its fields (phase1-rules-m5 §4a)', () => {
  // every field holds 3 at genesis and grows by 2 on day 1 (season 0 grows; fieldCap 6), so each has 5 on day 1;
  // a settlement's fields are taken in key byte order (the order of rows('site'))
  it('100 people at 60 per mille want 6: 5 from the first field, 1 from the second; the market gets them before the meal, the ledger counts them', () => {
    const w = popWorld({ workPerMille: '60' });
    const before = JSON.stringify(w.state.get('ledger', 'grain'));
    w.tickTo(3);
    const [c] = w.tick();
    const daily = c!.deltas[0]!;
    expect(daily.changes.filter((ch) => ch.table === 'site').map((ch) => [ch.key, ch.after])).toEqual([
      ...['s/0', 's/1', 's/2'].flatMap((s) => {
        const fields = w.state.rows('site').filter((x) => x.kind === 'field' && x.settlement === s).slice(0, 2);
        return [
          [`${fields[0]!.x},${fields[0]!.y}`, { ...fields[0]!, stock: '0', asOfDay: '1' }],
          [`${fields[1]!.x},${fields[1]!.y}`, { ...fields[1]!, stock: '4', asOfDay: '1' }],
        ];
      }),
    ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)));
    // 40 + 6 produced − 4 eaten
    expect(w.qty('s/0', 'grain')).toBe('42');
    const ledger = w.state.get('ledger', 'grain')!;
    expect(BigInt(ledger.sources.harvest) - BigInt(JSON.parse(before).sources.harvest)).toBe(18n);
  });

  it('want is rounded up (1 person at 1 per mille wants 1); nobody wants nothing and touches no field', () => {
    const one = popWorld({ start: '1', workPerMille: '1' });
    const first = one.state.rows('site').find((x) => x.kind === 'field' && x.settlement === 's/0')!;
    one.tickTo(4);
    expect(one.qty('s/0', 'grain')).toBe('40'); // 40 + 1 produced − 1 eaten
    expect(one.state.get('site', `${first.x},${first.y}`)).toMatchObject({ stock: '4', asOfDay: '1' });
    const none = popWorld({ start: '0', workPerMille: '1000' });
    const [c] = none.tickTo(4).slice(-1);
    expect(c!.deltas[0]!.changes.filter((ch) => ch.table === 'site')).toEqual([]);
  });

  it('a population that wants more than its fields hold takes every crop of its own settlement, and no other', () => {
    // a grain target of 100,000 keeps the granary cap of §4b out of the way
    const w = popWorld({ workPerMille: '100000' }, '40', { target: { grain: '100000' } }); // wants 10,000
    const own = w.state.rows('site').filter((x) => x.kind === 'field' && x.settlement === 's/0');
    w.tickTo(4);
    for (const f of own) expect(w.site(`${f.x},${f.y}`)).toEqual({ stock: '0', asOfDay: '1' });
    // every field of s/0 had 5: 40 + 5·n − 4 eaten
    expect(w.qty('s/0', 'grain')).toBe(String(40 + 5 * own.length - 4));
  });

  it('it shares the crop with the NPCs: what an NPC harvested before is gone for the population', () => {
    const w = popWorld({ workPerMille: '100000' }, '40', { target: { grain: '100000' } });
    const field = nearestSite(w.state, G2_CENTRES[0]!, 's/0', 'field');
    const k = w.order('pA', 'n/0/0', ...movesAlong(field.path), work(field.key));
    w.tickTo(3);
    expect(w.outcome('pA', k)).toBe('completed');
    const left = BigInt(w.site(field.key)!.stock);
    const own = w.state.rows('site').filter((x) => x.kind === 'field' && x.settlement === 's/0');
    w.tickTo(4);
    // the NPC's field had 3 − taken at day 0 and grows by 2 on day 1
    expect(w.qty('s/0', 'grain')).toBe(String(40n + 5n * BigInt(own.length - 1) + left + 2n - 4n));
  });
});

describe('the division of labour (phase1-rules-m5 §4b): tools, the granary, wood for homes', () => {
  it('without tools in its market a population works half as much, rounded up: 6 becomes 3', () => {
    const w = popWorld({ workPerMille: '60' }, '40', { stock: { tools: '0' } });
    w.tickTo(4);
    expect(w.qty('s/0', 'grain')).toBe('39'); // 40 + 3 − 4
    const odd = popWorld({ start: '50', workPerMille: '100' }, '40', { stock: { tools: '0' } }); // w0 = 5 → 3
    odd.tickTo(4);
    expect(odd.qty('s/0', 'grain')).toBe('41'); // 40 + 3 − 2
  });

  it('the granary cap: want = min(w0, max(0, 2·target − grain + need)) with target 40 and need 4', () => {
    const at = (grain: string): string => {
      const w = popWorld({ workPerMille: '60' }, grain);
      w.tickTo(4);
      return w.qty('s/0', 'grain');
    };
    expect(at('78')).toBe('80'); // room 80 − 78 + 4 = 6 = w0: 78 + 6 − 4
    expect(at('79')).toBe('80'); // room 5: 79 + 5 − 4
    expect(at('90')).toBe('86'); // room −6: nothing produced, 90 − 4
  });

  it('tool wear accumulates per mille, wears out at most the tools there are, and keeps toolAcc ≤ 999', () => {
    const w = popWorld({ toolWearPerMille: '5' }); // 100 people: 500 per mille a day
    const worn = (): string => w.state.get('ledger', 'tools')!.sinks.wear;
    w.tickTo(4);
    expect([pop(w, 's/0').toolAcc, w.qty('s/0', 'tools'), worn()]).toEqual(['500', '4', '0']);
    w.tickTo(8); // 1000: one tool worn out
    expect([pop(w, 's/0').toolAcc, w.qty('s/0', 'tools'), worn()]).toEqual(['0', '3', '3']); // three settlements
    const fast = popWorld({ toolWearPerMille: '2500', workPerMille: '60' }, '40', { stock: { tools: '1' } });
    fast.tickTo(4); // 250,000: min(250, 1) = 1 worn, 249,000 left, kept at 999
    expect([pop(fast, 's/0').toolAcc, fast.qty('s/0', 'tools')]).toEqual(['999', '0']);
    fast.tickTo(8); // no tools: nothing wears, toolAcc stays, and the work is halved (6 → 3)
    expect(pop(fast, 's/0').toolAcc).toBe('999');
    expect(fast.qty('s/0', 'grain')).toBe(String(40 + 6 - 4 + 3 - 4));
  });

  it('a birth needs woodPerBirth wood, built into homes (ledger wood sinks.build); births without wood are lost', () => {
    const w = popWorld({ birthEveryDays: '1', woodPerBirth: '5' }, '40', { stock: { wood: '7' } });
    w.tickTo(4); // 100·20 = 2000 per mille: 2 births due, wood 7 div 5 = 1 home
    expect(pop(w, 's/0')).toMatchObject({ count: '101', births: '1', birthAcc: '0' });
    expect(w.qty('s/0', 'wood')).toBe('2');
    expect(w.state.get('ledger', 'wood')!.sinks.build).toBe('15'); // 5 at each of the three settlements
    w.tickTo(8); // 2 wood: no home, no birth; the per mille is not carried beyond its remainder
    expect(pop(w, 's/0')).toMatchObject({ count: '101', births: '1', birthAcc: '20' });
    // woodPerBirth 0: births need no wood
    const free = popWorld({ birthEveryDays: '1', woodPerBirth: '0' }, '40', { stock: { wood: '0' } });
    free.tickTo(4);
    expect(pop(free, 's/0')).toMatchObject({ count: '102', births: '2' });
  });
});

describe('migration (§6.4): to the settlement with the most grain, ties in settlementId order, after every meal', () => {
  /**
   * Populations of 100 that need 100 grain a day (markets hold 40), migrating on the first hungry day.
   * Persons start with 50 grain; `give` lists, per settlement, how much each of its 8 persons hands
   * its market before day 1 (principal TRANSFERs, so the ledger stays whole).
   */
  function hungry(give: { s0?: number; s1?: number; s2?: number }, population: Partial<G2Params['population']> = {}): G2World {
    const w = new G2World(
      g2With(
        {
          start: { grain: '50' },
          market: { stock: { grain: '40', ore: '10', tools: '4', wood: '20' } },
          population: {
            start: '100',
            grainPerMille: '1000',
            workPerMille: '0',
            toolWearPerMille: '0',
            woodPerBirth: '0',
            birthPerMille: '20',
            birthEveryDays: '1',
            starveDays: '9',
            deathPerMille: '50',
            migrateDays: '1',
            migratePerMille: '100',
            ...population,
          },
        },
        M_PARAMS,
      ),
    );
    const plan: [string, string, number | undefined][] = [
      ['pA', 's/0', give.s0],
      ['pB', 's/1', give.s1],
      ['pC', 's/2', give.s2],
    ];
    // at most 4 admissions per principal and tick: four persons at T = 0, four at T = 1; the TRANSFERs run at T = 1 and 2
    for (const half of [0, 4]) {
      for (const [as, market, qty] of plan) {
        if (qty === undefined) continue;
        for (let j = half; j < half + 4; j++) w.order(as, `n/${market.slice(2)}/${String(j)}`, transfer(market, qty, 'grain'));
      }
      w.tick();
    }
    w.tickTo(3);
    return w;
  }

  it('s/0 and s/1 go hungry and send 10 % each to s/2, the only market with more grain; they do not eat there today', () => {
    const w = hungry({ s2: 40 }); // s/2: 40 + 8·40 = 360
    expect(w.qty('s/2', 'grain')).toBe('360');
    w.tick(); // day 1: s/0, s/1 eat their 40 (hungry); s/2 eats 100 for its 100 people (the migrants are not fed today)
    expect(w.qty('s/2', 'grain')).toBe('260');
    expect(pop(w, 's/0')).toEqual({ count: '90', hungerDays: '1', birthAcc: '0', toolAcc: '0', births: '0', deaths: '0', migratedIn: '0', migratedOut: '10', incarnated: '0' });
    expect(pop(w, 's/1')).toEqual({ count: '90', hungerDays: '1', birthAcc: '0', toolAcc: '0', births: '0', deaths: '0', migratedIn: '0', migratedOut: '10', incarnated: '0' });
    // s/2, fed, has its births after the arrivals (it comes after s/0 and s/1): 120·20 = 2400 per mille, 2 born, 400 carried
    expect(pop(w, 's/2')).toEqual({ count: '122', hungerDays: '0', birthAcc: '400', toolAcc: '0', births: '2', deaths: '0', migratedIn: '20', migratedOut: '0', incarnated: '0' });
    // the next day s/2 feeds 122
    w.tickTo(8);
    expect(w.qty('s/2', 'grain')).toBe('138');
  });

  it('two markets with as much grain: the first in settlementId order takes the migrants; the most grain wins', () => {
    const tie = hungry({ s1: 40, s2: 40 });
    tie.tick();
    expect([pop(tie, 's/0').migratedOut, pop(tie, 's/1').migratedIn, pop(tie, 's/2').migratedIn]).toEqual(['10', '10', '0']);
    const most = hungry({ s1: 30, s2: 40 });
    most.tick();
    expect([pop(most, 's/0').migratedOut, pop(most, 's/1').migratedIn, pop(most, 's/2').migratedIn]).toEqual(['10', '0', '10']);
  });

  it('arrivals stop at population.max: m = min(m, max − u.count); a full destination takes nobody', () => {
    const w = hungry({ s2: 40 }, { max: '105' });
    w.tick();
    expect(pop(w, 's/0')).toMatchObject({ count: '95', migratedOut: '5' }); // min(10, 105 − 100)
    expect(pop(w, 's/1')).toMatchObject({ count: '100', migratedOut: '0' }); // min(10, 105 − 105) = 0
    // s/2: full; 105·20 = 2100 per mille, min(2, 0) born, 100 carried
    expect(pop(w, 's/2')).toMatchObject({ count: '105', migratedIn: '5', births: '0', birthAcc: '100' });
  });

  it('no market with more grain than its own: nobody moves', () => {
    const w = hungry({});
    w.tickTo(8);
    for (const s of ['s/0', 's/1', 's/2']) expect(pop(w, s)).toMatchObject({ count: '100', hungerDays: '2', migratedIn: '0', migratedOut: '0', incarnated: '0' });
  });
});

describe('the rumour (§7): boards of every other market, at intervals proportional to the whole-map distance', () => {
  const centres = (w: G2World): Map<string, string> => new Map(w.state.rows('settlement').map((s) => [s.settlementId, `${s.x},${s.y}`]));
  const steps = (w: G2World, a: string, b: string): number | null => {
    const path = pathTo(w.state, centreOf(w.state, a), centreOf(w.state, b));
    return path === null ? null : path.length;
  };

  it('board[h, u] is written on the days d with d mod max(1, dist div cellsPerDay) = 0, as u is after the daily job', () => {
    const w = new G2World(g2With({ rumour: { cellsPerDay: '3' } }, M_PARAMS));
    const ids = [...centres(w).keys()];
    for (let day = 1; day <= 12; day++) {
      const c = w.tickTo(4 * day).at(-1); // the day-start commit
      const written = c!.record.control.filter((ch) => ch.table === 'board').map((ch) => indepC1(ch.key));
      const due: string[] = [];
      for (const h of ids) {
        for (const u of ids) {
          if (h === u) continue;
          const d = steps(w, h, u)!;
          const iv = Math.max(1, Math.floor(d / 3));
          if (day % iv === 0) due.push(indepC1([h, u]));
        }
      }
      expect(written.sort(), `day ${String(day)}`).toEqual(due.sort());
      for (const ch of c!.record.control.filter((x) => x.table === 'board')) {
        const [h, u] = ch.key as [string, string];
        const coin = BigInt(w.qty(u, 'coin'));
        const prices = w.state.get('market', u)!.prices;
        const bid = (p: string): bigint => (BigInt(p) * 900n) / 1000n || 1n;
        // min(coin div bid, max(0, 2·target − stock)) (phase1-rules-m5 §4)
        const depth = (p: string, r: 'grain' | 'ore' | 'tools' | 'wood'): string => {
          const room = 2n * BigInt(M_PARAMS.market.target[r]) - BigInt(w.qty(u, r));
          const ceiling = room > 0n ? room : 0n;
          const affordable = coin / bid(p);
          return String(affordable < ceiling ? affordable : ceiling);
        };
        expect(ch.after).toEqual({
          host: h,
          about: u,
          x: centreOf(w.state, u).split(',')[0],
          y: centreOf(w.state, u).split(',')[1],
          prices,
          bidDepth: { grain: depth(prices.grain, 'grain'), ore: depth(prices.ore, 'ore'), tools: depth(prices.tools, 'tools'), wood: depth(prices.wood, 'wood') },
          askDepth: { grain: w.qty(u, 'grain'), ore: w.qty(u, 'ore'), tools: w.qty(u, 'tools'), wood: w.qty(u, 'wood') },
          seenAt: String(4 * day),
        });
      }
      // boards are control rows: never in a delta
      for (const d of c!.deltas) for (const ch of d.changes) expect(ch.table).not.toBe('board');
    }
    // every pair whose interval is at most twelve days has been written (g2 version 8's map: not all of them)
    const within = ids.flatMap((h) => ids.filter((u) => u !== h && Math.max(1, Math.floor(steps(w, h, u)! / 3)) <= 12));
    expect(within.length).toBeGreaterThanOrEqual(2);
    expect(w.state.size('board')).toBe(within.length);
  });

  it('a settlement that cannot be reached gets no board and is on none', () => {
    const w = new G2World(M_PARAMS);
    const [x, y] = centreOf(w.state, 's/2').split(',').map(Number) as [number, number];
    edit(w, (draft) => {
      for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]] as const) {
        const key = `${String(x + dx)},${String(y + dy)}`;
        const cell = draft.get('cell', key);
        if (cell !== undefined) draft.put('cell', key, { ...cell, passable: false });
      }
    });
    expect(steps(w, 's/0', 's/2')).toBeNull();
    w.tickTo(4 * 40);
    const keys = w.state.rows('board').map((b) => `${b.host}>${b.about}`);
    expect(keys.sort()).toEqual(['s/0>s/1', 's/1>s/0']);
  });

  it('nothing is written outside a day start', () => {
    const w = new G2World(M_PARAMS);
    for (const c of w.tick(3)) expect(c.record.control.some((ch) => ch.table === 'board')).toBe(false);
  });
});

describe('NPCs learn of far markets from the boards in their window (§8)', () => {
  it('on the G2 fixture, NPCs come to believe in markets they have never been near, as the boards told them', () => {
    const w = new G2World(G2_PARAMS);
    w.tickTo(144 * 3);
    const homes = new Map(w.state.rows('npc').map((n) => [n.actorId, n.home]));
    const learnt = w.state.rows('belief').filter((b) => b.settlementId !== homes.get(b.actorId));
    expect(learnt.length).toBeGreaterThan(0);
    for (const b of learnt) {
      // seen at a day start, when a rumour was written, not at the tick it was thought
      const board = w.state.rows('board').find((x) => x.about === b.settlementId && x.host === homes.get(b.actorId));
      expect(board, `${b.actorId} believes in ${b.settlementId}`).toBeDefined();
      expect(BigInt(b.seenAt) % 144n).toBe(0n);
      expect(BigInt(b.seenAt) <= BigInt(board!.seenAt)).toBe(true);
    }
  });
});
