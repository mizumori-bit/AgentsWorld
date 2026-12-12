// Markets (phase1-rules-m3 §3–§6): SELL and BUY at a settlement centre, their
// failures, acceptance of the ops, and the daily price adjustment. Expected
// values are worked out by hand from the M_PARAMS market (the G2 fixture's):
// coin 200, stock grain 20 / ore 5 / tools 2 / wood 10, targets 40 / 10 / 4 / 20,
// prices 2 / 6 / 30 / 4, bid = max(1, ask · 900 div 1000), maxTradeQty 10.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { adjustedPrice, affordablePrice, bidOf, publicReceiptOf } from '../src/index.ts';
import { G2World, G2_CENTRES, M_PARAMS, buy, g2Command, g2Stage, g2With, movesAlong, nearestSite, sell, work } from './g2-helpers.ts';
import { expectIndexesMatchRows, expectRootsConsistent, transfer } from './helpers.ts';

const CENTRE0 = G2_CENTRES[0]!;
const holdings = (w: G2World, actor: string): string[] => ['coin', 'grain', 'ore', 'tools', 'wood'].map((r) => w.qty(actor, r));
const ledgers = (w: G2World): string => JSON.stringify(w.state.rows('ledger'));

describe('prices (§4)', () => {
  it('bid = max(1, ask × bidPerMille div 1000)', () => {
    expect([bidOf(2n, 900n), bidOf(6n, 900n), bidOf(30n, 900n), bidOf(4n, 900n), bidOf(1n, 1n), bidOf(1000n, 1000n)]).toEqual([1n, 5n, 27n, 3n, 1n, 1000n]);
  });
});

describe('SELL and BUY with the market of the settlement an actor stands at (§5)', () => {
  const w = new G2World(M_PARAMS);
  const genesisLedgers = ledgers(w);

  it('SELL grain 2 at bid 1: the person gets 2 coin, the market 2 grain', () => {
    // n/0/0 starts with 10 coin and 2 grain, on the centre of s/0
    expect(w.position('n/0/0')).toBe(CENTRE0);
    w.order('pA', 'n/0/0', sell('grain', 2));
    const [c] = w.tick();
    expect(holdings(w, 'n/0/0')).toEqual(['12', '0', '0', '1', '0']);
    expect(holdings(w, 's/0')).toEqual(['198', '22', '5', '2', '10']);
    // a transfer: no ledger counter moves, nobody tires
    expect(ledgers(w)).toBe(genesisLedgers);
    expect(w.fatigue('n/0/0')).toBe('0');
    expect(c!.deltas[0]!.changes.map((ch) => `${ch.table} ${JSON.stringify(ch.key)}`)).toEqual([
      'balance ["n/0/0","coin"]',
      'balance ["n/0/0","grain"]',
      'balance ["s/0","coin"]',
      'balance ["s/0","grain"]',
    ]);
  });

  it('BUY grain 4 at ask 2 costs 8 coin; prices do not move within a day, whatever the trades', () => {
    w.order('pA', 'n/0/1', buy('grain', 4), buy('grain', 1));
    w.tick();
    // n/0/1: 10 − 8 − 2 coin, 2 + 4 + 1 grain; s/0: 198 + 10 coin, 22 − 5 grain
    expect(holdings(w, 'n/0/1')).toEqual(['0', '7', '0', '0', '0']);
    expect(holdings(w, 's/0')).toEqual(['208', '17', '5', '2', '10']);
    expect(w.state.get('market', 's/0')?.prices).toEqual({ grain: '2', ore: '6', tools: '30', wood: '4' });
  });

  it('INSUFFICIENT: selling more than held, buying with too little coin', () => {
    const a = w.order('pA', 'n/0/2', sell('ore', 1));
    const b = w.order('pA', 'n/0/3', buy('tools', 1)); // 30 > 10 coin
    w.tick();
    expect([w.outcome('pA', a), w.outcome('pA', b)]).toEqual(['failed:INSUFFICIENT', 'failed:INSUFFICIENT']);
    expect(publicReceiptOf(w.state, 'pA', a)).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT' });
  });

  it('MARKET_EMPTY: buying more than the market holds; selling for more coin than it has', () => {
    // four people give n/0/4 their coin: 10 + 40 = 50 ≥ 42 for 6 ore at 7 (tick 4 started day 1: ore 6 → 7), but the market holds 5
    for (const giver of ['n/0/2', 'n/0/5', 'n/0/6', 'n/0/7']) w.order('pA', giver, transfer('n/0/4', 10, 'coin'));
    w.tick();
    expect(w.qty('n/0/4', 'coin')).toBe('50');
    expect(w.state.get('market', 's/0')?.prices.ore).toBe('7');
    const k = w.order('pA', 'n/0/4', buy('ore', 6));
    w.tick();
    expect(w.outcome('pA', k)).toBe('failed:MARKET_EMPTY');
    expect(publicReceiptOf(w.state, 'pA', k)).toMatchObject({ status: 'failed', reason: 'MARKET_EMPTY' });
    // a market without coin: s/0 of a world whose markets start with 1 coin
    const poor = new G2World(g2With({ market: { coin: '1' } }, M_PARAMS));
    const s = poor.order('pA', 'n/0/0', sell('grain', 2)); // bid 1 × 2 = 2 > 1
    poor.tick();
    expect(poor.outcome('pA', s)).toBe('failed:MARKET_EMPTY');
    const one = poor.order('pA', 'n/0/0', sell('grain', 1)); // exactly the 1 coin it has
    poor.tick();
    expect(poor.outcome('pA', one)).toBe('completed');
    expect(holdings(poor, 's/0')).toEqual(['0', '21', '5', '2', '10']);
  });

  it('NOT_AVAILABLE away from a centre; the checks come in the order of the §5 table', () => {
    const field = nearestSite(w.state, CENTRE0, 's/0', 'field');
    // away from the centre, even a sale of something not held is NOT_AVAILABLE, not INSUFFICIENT
    const k = w.order('pA', 'n/0/0', ...movesAlong(field.path), sell('ore', 5));
    w.tick();
    expect(w.outcome('pA', k)).toBe('failed:NOT_AVAILABLE');
    const away = w.order('pA', 'n/0/0', ...movesAlong(field.path));
    w.tick();
    expect(w.outcome('pA', away)).toBe('completed');
    // the BUY waits for the body's pace after the step (phase2-rules-m3 §3.3), then fails where it stands
    const { key: k2 } = w.run('pA', 'n/0/0', buy('grain', 1));
    expect(w.outcome('pA', k2)).toBe('failed:NOT_AVAILABLE');
    expectRootsConsistent(w.state);
    expectIndexesMatchRows(w.state);
  });

  it('any settlement centre trades with its own market', () => {
    const x = new G2World(M_PARAMS);
    x.order('pB', 'n/1/0', sell('grain', 1));
    x.tick();
    expect(holdings(x, 's/1')).toEqual(['199', '21', '5', '2', '10']);
    expect(holdings(x, 's/0')).toEqual(['200', '20', '5', '2', '10']);
  });
});

describe('the buying ceiling (phase1-rules-m5 §4): a market buys no more than 2 × target in stock', () => {
  // grain target 40: the market holds 75, room 80 − 75 = 5; its 200 coin would pay for 200 at bid 1
  const params = g2With({ start: { grain: '50' }, market: { stock: { grain: '75' } } }, M_PARAMS);

  it('a sale beyond the room fails MARKET_EMPTY although the coin is there; up to the room it goes through; then nothing more', () => {
    const w = new G2World(params);
    const over = w.order('pA', 'n/0/0', sell('grain', 6));
    w.tick();
    expect(w.outcome('pA', over)).toBe('failed:MARKET_EMPTY');
    expect(w.qty('s/0', 'grain')).toBe('75');
    const fits = w.order('pA', 'n/0/0', sell('grain', 5));
    w.tick();
    expect(w.outcome('pA', fits)).toBe('completed');
    expect(w.qty('s/0', 'grain')).toBe('80');
    const full = w.order('pA', 'n/0/1', sell('grain', 1));
    w.tick();
    expect(w.outcome('pA', full)).toBe('failed:MARKET_EMPTY');
    // buying from it is unchanged, and makes room again
    const bought = w.order('pA', 'n/0/2', buy('grain', 2));
    w.tick();
    expect(w.outcome('pA', bought)).toBe('completed');
    expect(w.qty('s/0', 'grain')).toBe('78');
  });

  it('the coin is checked first (same reason), and the published depth is min(coin div bid, max(0, 2·target − stock))', () => {
    const poor = new G2World(g2With({ market: { coin: '3' } }, params));
    const k = poor.order('pA', 'n/0/0', sell('grain', 4)); // 4 > 3 coin: MARKET_EMPTY before the room is looked at
    poor.tick();
    expect(poor.outcome('pA', k)).toBe('failed:MARKET_EMPTY');
    // the genesis belief of an internal NPC holds the capped depth: grain min(3, 5) = 3, ore min(0, 10) = 0, …
    const minds = new G2World(g2With({ principals: { pA: ['n/0/0'] }, market: { coin: '300' } }, params));
    const belief = minds.state.get('belief', ['n/0/1', 's/0'])!;
    // grain: min(300 div 1, 80 − 75) = 5; ore: min(300 div 5, 20 − 5) = 15; tools: min(300 div 27, 8 − 2) = 6; wood: min(300 div 3, 40 − 10) = 30
    expect(belief.bidDepth).toEqual({ grain: '5', ore: '15', tools: '6', wood: '30' });
  });
});

describe('acceptance of SELL and BUY (§5)', () => {
  const w = new G2World(M_PARAMS);
  const body = (op: object): string => JSON.stringify(g2Command('x', 'n/0/0', 99, g2Stage(0, op as never)));
  it.each([
    ['coin', { kind: 'SELL', resource: 'coin', qty: '1' }],
    ['an unknown resource', { kind: 'BUY', resource: 'gold', qty: '1' }],
    ['qty 0', { kind: 'SELL', resource: 'grain', qty: '0' }],
    ['qty above maxTradeQty', { kind: 'BUY', resource: 'grain', qty: '11' }],
    ['qty not an IntString', { kind: 'BUY', resource: 'grain', qty: '01' }],
    ['an extra field', { kind: 'SELL', resource: 'grain', qty: '1', price: '9' }],
    ['no qty', { kind: 'BUY', resource: 'grain' }],
  ])('%s is INVALID_DECLARATION', (_name, op) => {
    expect(w.accept('pA', body(op)).code).toBe('INVALID_DECLARATION');
  });
  it('qty = maxTradeQty is accepted', () => {
    expect(w.accept('pA', body({ kind: 'BUY', resource: 'wood', qty: '10' })).code).toBe('ACCEPTED');
  });
});

describe('the daily price adjustment (§6)', () => {
  it('worked out by hand: below target up by max(1, p(G − I) div 10G), above it down, equal unchanged, clamped', () => {
    const n = { priceMin: 1n, priceMax: 1000n };
    expect(adjustedPrice(n, 2n, 20n, 40n)).toBe(3n); // 2·20 div 400 = 0 → +1
    expect(adjustedPrice(n, 30n, 2n, 4n)).toBe(31n); // 30·2 div 40 = 1
    expect(adjustedPrice(n, 100n, 0n, 10n)).toBe(110n); // 100·10 div 100 = 10
    expect(adjustedPrice(n, 100n, 30n, 10n)).toBe(80n); // 100·20 div 100 = 20
    expect(adjustedPrice(n, 2n, 100n, 40n)).toBe(1n); // −max(1, 2·60 div 400 = 0)
    expect(adjustedPrice(n, 1n, 100n, 40n)).toBe(1n); // stays at priceMin
    expect(adjustedPrice(n, 7n, 10n, 10n)).toBe(7n);
    expect(adjustedPrice({ priceMin: 1n, priceMax: 31n }, 30n, 0n, 4n)).toBe(31n); // 30 + 30·4 div 40 = 33 → 31
    expect(adjustedPrice({ priceMin: 5n, priceMax: 1000n }, 6n, 1000n, 10n)).toBe(5n);
  });

  it('runs in the daily delta after meals and rest, settlements in byte order, prices only there', () => {
    const w = new G2World(M_PARAMS);
    const [c1, c2, c3] = w.tick(3);
    for (const c of [c1!, c2!, c3!]) for (const d of c.deltas) for (const ch of d.changes) expect(ch.table).not.toBe('market');
    const [c4] = w.tick(); // T = 4 starts day 1
    const daily = c4!.deltas[0]!;
    expect(daily.cause.orderId).toBeNull();
    const markets = daily.changes.filter((ch) => ch.table === 'market');
    expect(markets.map((ch) => ch.key)).toEqual(['s/0', 's/1', 's/2']);
    // every market: grain 20 < 40 → 3, ore 5 < 10 → 7, tools 2 < 4 → 31, wood 10 < 20 → 5
    for (const ch of markets) expect((ch.after as any).prices).toEqual({ grain: '3', ore: '7', tools: '31', wood: '5' });
    // one delta, its rows in table order: balance (meals), ledger, market, vital
    const tables = daily.changes.map((ch) => ch.table);
    expect(tables).toEqual([...tables].sort());
  });

  it('phase1-rules-m4 §8a: below its target a price is held at what the market can pay for the shortfall', () => {
    const n = { priceMin: 1n, priceMax: 1000n, bidPerMille: 900n };
    // c = 200 div 4 = 50; 50·1000 div 900 = 55
    expect(affordablePrice(n, 200n, 4n)).toBe(55n);
    expect(affordablePrice(n, 0n, 4n)).toBe(1n); // no coin: priceMin
    expect(affordablePrice(n, 10n ** 9n, 1n)).toBe(1000n); // priceMax
    expect(affordablePrice({ priceMin: 7n, priceMax: 1000n, bidPerMille: 1000n }, 3n, 1n)).toBe(7n);
    // a market with 10 coin, short of 20 grain and 2 tools: grain 2 → 3 by M3 §6, capped at max(1, (10 div 20)·1000 div 900) = 1;
    // tools 30 → 31, capped at (10 div 2)·1000 div 900 = 5; ore and wood likewise
    const w = new G2World(g2With({ market: { coin: '10' } }, M_PARAMS));
    w.tickTo(4);
    const prices = w.state.get('market', 's/0')!.prices;
    expect(prices).toEqual({ grain: '1', ore: '2', tools: '5', wood: '1' }); // ore: (10 div 5)·1000 div 900 = 2; wood: (10 div 10)·1000 div 900 = 1
    // bid × shortfall never exceeds the coin, unless the price is at priceMin
    expect(bidOf(5n, 900n) * 2n <= 10n).toBe(true);
    expect(bidOf(2n, 900n) * 5n <= 10n).toBe(true);
  });

  it('property: prices stay within [priceMin, priceMax] over many days and stocks', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 0, max: 50 }), fc.integer({ min: 1, max: 30 }), fc.integer({ min: 0, max: 60 }), (lo, span, G, I) => {
        const n = { priceMin: BigInt(lo), priceMax: BigInt(lo + span) };
        let p = BigInt(lo);
        for (let day = 0; day < 60; day++) {
          p = adjustedPrice(n, p, BigInt(I), BigInt(G));
          expect(p >= n.priceMin && p <= n.priceMax).toBe(true);
        }
        if (I < G) expect(p).toBe(n.priceMax);
        if (I > G) expect(p).toBe(n.priceMin);
      }),
      { numRuns: 300, seed: 3 },
    );
  });

  it('WORK still works next to the market: nothing about trade changes the M1 / M2 ops', () => {
    const w = new G2World(M_PARAMS);
    const field = nearestSite(w.state, CENTRE0, 's/0', 'field');
    const { key: k } = w.run('pA', 'n/0/0', ...movesAlong(field.path), work(field.key)); // the step, then the work
    expect(w.outcome('pA', k)).toBe('completed');
    expect(w.fatigue('n/0/0')).toBe('1');
  });
});
