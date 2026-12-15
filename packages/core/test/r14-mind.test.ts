// Rule bundle r4's minds (phase1-rules-m2 §5, §6, §9): the Controller on
// hand-built perception views, the perception boundary as a property, the
// think phase and mind orders in running worlds, and the in-memory simulation.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  InvalidParamsError,
  RULES_R14_DIGEST,
  beliefsAfter,
  candidatesOf,
  craftSaleOf,
  decide,
  desiresOf,
  genesis,
  intentAtThinking,
  makeWorldEnv,
  mindConstants,
  perceive,
  rootCost,
  searchWindow,
  simulate,
  stageCost,
  testRegistry,
  thinkPhase,
  tick,
} from '../src/index.ts';
import type { CommitBundle, G2Env, G2Params, MindConstants, PerceptionView, StateDraft, WorldState } from '../src/index.ts';
import { BELIEF_PARAMS, BELIEF_SEED, G2World, G2_PARAMS, G2_SEED, RULES_R14V2, T_PARAMS, g2Command, g2Stage, g2With, sell, work } from './g2-helpers.ts';
import { driveG2, g2ScenarioArb } from './g2-history.ts';
import { G1_SEED, K1, World, cancel, expectIndexesMatchRows, expectRootsConsistent, indepC1, indepH, paramsWith } from './helpers.ts';
import { fcParams } from './history.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

// ---------------------------------------------------------------------------
// The Controller on hand-built views (§6.3–§6.7)
// ---------------------------------------------------------------------------

const K: MindConstants = {
  seed: G2_SEED,
  rulesDigest: RULES_R14_DIGEST,
  sightRadius: 2n,
  maxStages: 8n,
  ticksPerStep: 2n,
  ticksPerDay: 4n,
  restTicks: 36n,
  tickBudget: 128n,
  rootBudget: 128n,
  maxSpanTicks: 64n,
  stepCost: 15n,
  bidPerMille: 900n,
  maxTradeQty: 10n,
  keep: { grain: 8n, ore: 1n, tools: 1n, wood: 2n },
  // no reserve: the r9-era cases keep their quantities; phase2-rules-m4 §3 has its own cases
  keepCoin: 0n,
};

type Prices = { grain: string; ore: string; tools: string; wood: string };
const PRICES: Prices = { grain: '2', ore: '6', tools: '30', wood: '4' };

type ViewPatch = {
  holdings?: Partial<PerceptionView['holdings']>;
  vital?: Partial<PerceptionView['vital']>;
  traits?: Partial<PerceptionView['traits']>;
  walls?: string[];
  sites?: { x: number; y: number; kind: string; avail: number }[];
  centres?: { x: number; y: number }[];
  tick?: string;
  /** Map width (default 5: the map is the window); the window stays x 0..4. */
  mapWidth?: number;
  /** Depths default to DEEP (99 of everything): only the tests about depth set them. */
  markets?: { settlementId: string; x: number; y: number; prices?: Partial<Prices>; bidDepth?: Partial<Prices>; askDepth?: Partial<Prices> }[];
  beliefs?: { settlementId: string; x: number; y: number; prices?: Partial<Prices>; bidDepth?: Partial<Prices>; askDepth?: Partial<Prices>; seenAt?: string }[];
  intent?: PerceptionView['intent'];
  lastFailure?: PerceptionView['lastFailure'];
  boards?: PerceptionView['boards'];
};

const DEEP: Prices = { grain: '99', ore: '99', tools: '99', wood: '99' };

/** A 5-row map, all plains unless walled off, and the 5 x 5 window around (2, 2). */
function view(p: ViewPatch = {}): PerceptionView {
  const walls = new Set(p.walls ?? []);
  const width = p.mapWidth ?? 5;
  const cells = [];
  for (let y = 0; y <= 4; y++) {
    for (let x = 0; x <= 4; x++) {
      const key = `${String(x)},${String(y)}`;
      cells.push({ x: String(x), y: String(y), terrain: walls.has(key) ? 'water' : 'plains', passable: !walls.has(key) });
    }
  }
  const terrain: string[] = [];
  const passable: string[] = [];
  for (let y = 0; y <= 4; y++) {
    let t = '';
    let q = '';
    for (let x = 0; x < width; x++) {
      const wall = walls.has(`${String(x)},${String(y)}`);
      t += wall ? 'w' : 'p';
      q += wall ? '0' : '1';
    }
    terrain.push(t);
    passable.push(q);
  }
  return {
    markets: (p.markets ?? []).map((m) => ({
      settlementId: m.settlementId,
      x: String(m.x),
      y: String(m.y),
      prices: { ...PRICES, ...m.prices },
      bidDepth: { ...DEEP, ...m.bidDepth },
      askDepth: { ...DEEP, ...m.askDepth },
    })),
    beliefs: (p.beliefs ?? []).map((b) => ({
      settlementId: b.settlementId,
      x: String(b.x),
      y: String(b.y),
      prices: { ...PRICES, ...b.prices },
      bidDepth: { ...DEEP, ...b.bidDepth },
      askDepth: { ...DEEP, ...b.askDepth },
      seenAt: b.seenAt ?? '0',
    })),
    intent: p.intent ?? null,
    lastFailure: p.lastFailure ?? null,
    boards: p.boards ?? [],
    map: { width: String(width), height: '5', terrain, passable },
    actorId: 'n/0/1',
    tick: p.tick ?? '10',
    day: '2',
    season: '0',
    position: { x: '2', y: '2' },
    holdings: { coin: '0', grain: '0', ore: '0', tools: '0', wood: '0', ...p.holdings },
    vital: { fatigue: '0', hunger: '0', toolWear: '0', ...p.vital },
    home: 's/0',
    traits: { caution: '0', diligence: '0', thrift: '0', ...p.traits },
    cells,
    sites: (p.sites ?? []).map((s) => ({ x: String(s.x), y: String(s.y), kind: s.kind, avail: String(s.avail) })),
    centres: (p.centres ?? []).map((c) => ({ x: String(c.x), y: String(c.y) })),
  };
}

const move = (key: string): object => {
  const [x, y] = key.split(',');
  return { kind: 'MOVE', toX: x, toY: y };
};

describe('desires and utilities (§6.4, §6.5), worked out by hand', () => {
  it('F, H, W', () => {
    // F = min(1000, 250·1 + 100·(5 − 2)) = 550; H = 2 + 2·1 + 3·1 + 10·0 = 7; W = 300 + 40·5 − 5·7 = 465
    expect(desiresOf(view({ holdings: { grain: '2', wood: '1', ore: '1' }, vital: { hunger: '1' }, traits: { thrift: '5' } }))).toEqual({ F: 550n, H: 7n, W: 465n });
    // the caps: F at 1000, W at 0 and at 1000
    expect(desiresOf(view({ vital: { hunger: '9' } })).F).toBe(1000n);
    expect(desiresOf(view({ holdings: { tools: '9' } })).W).toBe(0n);
    expect(desiresOf(view({ traits: { thrift: '9' } })).W).toBe(660n);
    expect(desiresOf(view({ traits: { thrift: '9' }, holdings: { grain: '0' } })).W).toBe(660n);
  });

  it('hungry, thrifty and diligent: harvesting beats chopping, mining and resting', () => {
    // F = 550, W = 300 + 200 − 10 = 490 (W div 2 = 245), d = 4 (10d = 40), c = 2
    // harvest at 2 steps: 550 + 245 + 40 − 30 = 805; chop at 1: 400 + 245 + 40 − 15 = 670;
    // mine at 3: 400 + 245 + 40 − 45 − 20 = 620; rest: 100 + 25·5 = 225
    const v = view({
      holdings: { grain: '2' },
      vital: { hunger: '1' },
      traits: { caution: '2', diligence: '4', thrift: '5' },
      sites: [
        { x: 2, y: 4, kind: 'field', avail: 3 },
        { x: 3, y: 2, kind: 'woodlot', avail: 9 },
        { x: 4, y: 3, kind: 'mine', avail: 100 },
      ],
    });
    const d = decide(v, K);
    expect(d).toMatchObject({ kind: 'act', key: 'harvest:2,4', utility: 805n, goal: '2,4' });
    if (d.kind !== 'act') return;
    expect(d.plan).toEqual([
      { after: '0', ops: [move('2,3')] },
      { after: '2', ops: [move('2,4')] },
      { after: '2', ops: [{ kind: 'WORK', site: '2,4' }] },
    ]);
    // expiresTick = T + 1 + Σafter + ticksPerDay = 10 + 1 + 4 + 4
    expect([d.expiresTick, d.thinkAt]).toEqual(['19', '11']);
  });

  it('a fed NPC without a tool goes for wood (Nw = 400) unless it already has two; caution lowers mining', () => {
    // grain 10: F = 0; H = 10, W = 250 (125); d = 9 (90)
    const sites = [
      { x: 3, y: 2, kind: 'field', avail: 5 },
      { x: 1, y: 2, kind: 'woodlot', avail: 5 },
      { x: 2, y: 1, kind: 'mine', avail: 5 },
    ];
    const base = { holdings: { grain: '10' }, traits: { diligence: '9', caution: '9' }, sites };
    // field 0 + 125 + 90 − 15 = 200; chop 400 + 125 + 90 − 15 = 600; mine 400 + 125 + 90 − 15 − 90 = 510; rest 100
    expect(decide(view(base), K)).toMatchObject({ key: 'chop:1,2', utility: 600n });
    // with two wood: chop drops to 200, mine (ore < 1) is 400 + 115 + 90 − 15 − 90 = 500 (H = 14: W = 230, 115)
    expect(decide(view({ ...base, holdings: { grain: '10', wood: '2' } }), K)).toMatchObject({ key: 'mine:2,1', utility: 500n });
    // with a tool neither bonus applies: H = 20, W = 200 (100): field 175 = chop 175 > mine 85; tie broken by the draw
    const tied = decide(view({ ...base, holdings: { grain: '10', tools: '1' } }), K);
    expect(tied.utility).toBe(175n);
    expect(['harvest:3,2', 'chop:1,2']).toContain(tied.key);
  });

  it('crafting needs no tool, two wood and one ore, and a reachable centre: 900 − 15·dist', () => {
    const v = view({ holdings: { wood: '2', ore: '1' }, centres: [{ x: 0, y: 0 }], sites: [{ x: 3, y: 2, kind: 'woodlot', avail: 5 }] });
    expect(decide(v, K)).toMatchObject({ key: 'craft:0,0', utility: 840n });
    const d = decide(v, K);
    if (d.kind === 'act') expect(d.plan.at(-1)).toEqual({ after: '2', ops: [{ kind: 'CRAFT', recipe: 'tools' }] });
    expect(decide(view({ holdings: { wood: '2', ore: '1', tools: '1' }, centres: [{ x: 0, y: 0 }] }), K).key).not.toMatch(/^craft/);
    expect(decide(view({ holdings: { wood: '1', ore: '1' }, centres: [{ x: 0, y: 0 }] }), K).key).not.toMatch(/^craft/);
  });

  it('resting: 100 + 25·(9 − d) + 150·fatigue; no order, thinkAt = T + restTicks', () => {
    const d = decide(view({ vital: { fatigue: '3' }, traits: { diligence: '1' }, sites: [{ x: 3, y: 2, kind: 'field', avail: 1 }] }), K);
    expect(d).toEqual({ kind: 'rest', key: 'rest', utility: 100n + 200n + 450n, thinkAt: '46', truncatedFrom: null, intent: null });
  });

  it('empty sites, unreachable sites and sites outside the view are no candidates', () => {
    const v = view({
      walls: ['3,1', '3,2', '3,3', '4,1', '4,3', '2,4', '4,4', '3,4'],
      sites: [
        { x: 4, y: 2, kind: 'field', avail: 9 }, // walled in
        { x: 1, y: 2, kind: 'field', avail: 0 }, // nothing to take
        { x: 0, y: 2, kind: 'mine', avail: 0 },
      ],
    });
    expect(decide(v, K).key).toBe('rest');
  });
});

describe('distance and path (§6.3), plans and the maxStages split (§6.7)', () => {
  // a wall at (3,2): the shortest way to (4,2) is 4 steps; the search tries (+1,0), (0,+1), (−1,0), (0,−1)
  const v = view({ walls: ['3,2'], vital: { hunger: '4' }, sites: [{ x: 4, y: 2, kind: 'field', avail: 5 }] });

  it('the first path found in neighbour order goes down first: (2,3), (3,3), (4,3), (4,2)', () => {
    const d = decide(v, K);
    expect(d).toMatchObject({ kind: 'act', key: 'harvest:4,2', path: ['2,3', '3,3', '4,3', '4,2'] });
    if (d.kind === 'act') expect(d.plan.map((s) => s.ops[0])).toEqual([move('2,3'), move('3,3'), move('4,3'), move('4,2'), { kind: 'WORK', site: '4,2' }]);
  });

  it('n <= S − 1: n moves and the act; n >= S: the first S moves only', () => {
    const at = (S: bigint): unknown => {
      const d = decide(v, { ...K, maxStages: S });
      return d.kind === 'act' ? d.plan.map((s) => (s.ops[0] as { kind: string }).kind) : d.kind;
    };
    expect(at(5n)).toEqual(['MOVE', 'MOVE', 'MOVE', 'MOVE', 'WORK']);
    expect(at(4n)).toEqual(['MOVE', 'MOVE', 'MOVE', 'MOVE']);
    expect(at(3n)).toEqual(['MOVE', 'MOVE', 'MOVE']);
    const d = decide(v, { ...K, maxStages: 3n });
    // Σafter = 2·2 = 4: expiresTick = 10 + 1 + 4 + 4
    if (d.kind === 'act') expect([d.plan.map((s) => s.after), d.expiresTick]).toEqual([['0', '2', '2'], '19']);
  });

  it('standing on the site: one stage, the act alone', () => {
    const d = decide(view({ vital: { hunger: '4' }, sites: [{ x: 2, y: 2, kind: 'field', avail: 5 }] }), K);
    if (d.kind !== 'act') throw new Error('expected an act');
    expect(d.plan).toEqual([{ after: '0', ops: [{ kind: 'WORK', site: '2,2' }] }]);
    expect(d.expiresTick).toBe(String(10 + 1 + 0 + 4));
  });
});

describe('markets and beliefs in the Controller (phase1-rules-m3 §7), worked out by hand', () => {
  // d = 9 keeps the rest at 100; t = 0
  const base = { traits: { diligence: '9' } };

  it('beliefs: markets in the window are remembered as they are now (seenAt = T); the others are kept; new ones are added', () => {
    const v = view({
      mapWidth: 12,
      markets: [
        { settlementId: 's/0', x: 2, y: 2, prices: { grain: '7' }, bidDepth: { grain: '3' }, askDepth: { ore: '0' } },
        { settlementId: 's/2', x: 1, y: 1 },
      ],
      beliefs: [
        { settlementId: 's/0', x: 2, y: 2, prices: { grain: '99' }, bidDepth: { grain: '50' }, seenAt: '0' },
        { settlementId: 's/1', x: 9, y: 2, prices: { wood: '20' }, askDepth: { wood: '1' }, seenAt: '3' },
      ],
    });
    // phase1-rules-m3 §7.2: prices and both depths are replaced together
    expect(beliefsAfter(v)).toEqual([
      { settlementId: 's/0', x: '2', y: '2', prices: { ...PRICES, grain: '7' }, bidDepth: { ...DEEP, grain: '3' }, askDepth: { ...DEEP, ore: '0' }, seenAt: '10' },
      { settlementId: 's/1', x: '9', y: '2', prices: { ...PRICES, wood: '20' }, bidDepth: DEEP, askDepth: { ...DEEP, wood: '1' }, seenAt: '3' },
      { settlementId: 's/2', x: '1', y: '1', prices: PRICES, bidDepth: DEEP, askDepth: DEEP, seenAt: '10' },
    ]);
  });

  it('sell a surplus: q = min(hold − keep, maxTradeQty), U = 150 + (bid·q) div 2 + 10t − stepCost·travel', () => {
    // grain 12, keep 8: q = 4; grain at 10 → bid 9: 150 + 36 div 2 = 168 > rest 100
    const d = decide(view({ ...base, holdings: { grain: '12' }, beliefs: [{ settlementId: 's/0', x: 2, y: 2, prices: { grain: '10' } }] }), K);
    expect(d).toMatchObject({ kind: 'act', key: 'sell:grain:s/0', utility: 168n });
    if (d.kind === 'act') expect(d.plan).toEqual([{ after: '0', ops: [{ kind: 'SELL', resource: 'grain', qty: '4' }] }]);
  });

  it('buy grain when short: F + 100 − stepCost·travel, BUY grain 4; buy a tool when there is none: 700 − stepCost·travel', () => {
    // grain 0: F = 500 → 600; coin 20 ≥ 4·2, < 30 for a tool
    const g = decide(view({ ...base, holdings: { coin: '20' }, beliefs: [{ settlementId: 's/0', x: 2, y: 2 }] }), K);
    expect(g).toMatchObject({ key: 'buygrain:s/0', utility: 600n });
    if (g.kind === 'act') expect(g.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'grain', qty: '4' });
    // grain 5, coin 40: no buygrain (grain >= 3); buytools 700
    const t = decide(view({ ...base, holdings: { coin: '40', grain: '5' }, beliefs: [{ settlementId: 's/0', x: 2, y: 2 }] }), K);
    expect(t).toMatchObject({ key: 'buytools:s/0', utility: 700n });
    if (t.kind === 'act') expect(t.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'tools', qty: '1' });
  });

  it('trade: buy where it is cheap to sell where it is dear; U = 100 + 5πq + 20t − stepCost·(travel + D)', () => {
    // wood at 2 here (s/0), believed 20 at s/1 seven steps east (bid 18): π = 16, q = min(10, 10 div 2) = 5,
    // U = 100 + 400 − 15·7 = 395
    const d = decide(
      view({
        ...base,
        mapWidth: 12,
        holdings: { coin: '10', grain: '5' },
        beliefs: [
          { settlementId: 's/0', x: 2, y: 2, prices: { wood: '2' } },
          { settlementId: 's/1', x: 9, y: 2, prices: { wood: '20' } },
        ],
      }),
      K,
    );
    expect(d).toMatchObject({ kind: 'act', key: 'trade:wood:s/0:s/1', utility: 395n });
    if (d.kind === 'act') expect(d.plan).toEqual([{ after: '0', ops: [{ kind: 'BUY', resource: 'wood', qty: '5' }] }]);
    // §7.5: choosing it sets the intent: sell wood at s/1 until T + ticksPerDay + (ticksPerStep + 1)·(travel + D)
    // (phase1-rules-m4 §8b) = 10 + 4 + 3·(0 + 7)
    expect(d.intent).toEqual({ resource: 'wood', from: 's/0', to: 's/1', untilTick: '35' });
  });

  it('a trade cut down to no stage sets no intent; one cut down to moves does (§7.5, §11.1)', () => {
    // s/0 two steps west of the NPC, s/1 seven steps east of s/0: D = 7; U = 100 + 5·16·5 − 15·(2 + 7) = 365
    const v = view({
      ...base,
      mapWidth: 12,
      holdings: { coin: '10', grain: '5' },
      beliefs: [
        { settlementId: 's/0', x: 0, y: 2, prices: { wood: '2' } },
        { settlementId: 's/1', x: 7, y: 2, prices: { wood: '20' } },
      ],
    });
    const whole = decide(v, K);
    expect(whole).toMatchObject({ kind: 'act', key: 'trade:wood:s/0:s/1', utility: 365n });
    // untilTick = 10 + 4 + 3·(2 + 7): travel(s/0) = 2 from (2,2) to (0,2)
    expect(whole.intent).toEqual({ resource: 'wood', from: 's/0', to: 's/1', untilTick: '41' });
    // a tick budget of 3 keeps no stage: a rest, and no intent
    expect(decide(v, { ...K, tickBudget: 3n })).toEqual({ kind: 'rest', key: 'rest', utility: 365n, thinkAt: '46', truncatedFrom: 'trade:wood:s/0:s/1', intent: null });
    // Σafter ≤ 2 keeps two moves and drops the BUY: the order is created, so the intent is set
    const moves = decide(v, { ...K, maxSpanTicks: 2n });
    expect(moves.kind).toBe('act');
    if (moves.kind === 'act') expect(moves.plan.map((st) => (st.ops[0] as { kind: string }).kind)).toEqual(['MOVE', 'MOVE']);
    expect(moves.intent).toEqual({ resource: 'wood', from: 's/0', to: 's/1', untilTick: '41' });
  });

  it('depth caps the quantities (§7.4): sell by bidDepth, buygrain by askDepth, buytools needs one in stock', () => {
    // grain 20, keep 8: 12, maxTradeQty 10, bidDepth 3 → SELL grain 3; grain at 10 (bid 9): 150 + 27 div 2 = 163
    const sell = (bidDepth: string): PerceptionView =>
      view({ ...base, holdings: { grain: '20' }, beliefs: [{ settlementId: 's/0', x: 2, y: 2, prices: { grain: '10' }, bidDepth: { grain: bidDepth } }] });
    const d = decide(sell('3'), K);
    expect(d).toMatchObject({ kind: 'act', key: 'sell:grain:s/0', utility: 163n });
    if (d.kind === 'act') expect(d.plan[0]!.ops[0]).toEqual({ kind: 'SELL', resource: 'grain', qty: '3' });
    // a market that cannot pay for one is no candidate
    expect(candidatesOf(sell('0'), new Map(), K, beliefsAfter(sell('0'))).map((c) => c.key)).not.toContain('sell:grain:s/0');
    // buygrain: q = min(4, maxTradeQty, askDepth, coin div ask) = min(4, 10, 2, 5 div 2) = 2
    const short = (askDepth: string, coin = '5'): PerceptionView =>
      view({ ...base, holdings: { coin }, beliefs: [{ settlementId: 's/0', x: 2, y: 2, askDepth: { grain: askDepth } }] });
    const g = decide(short('2'), K);
    expect(g).toMatchObject({ key: 'buygrain:s/0', utility: 600n });
    if (g.kind === 'act') expect(g.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'grain', qty: '2' });
    expect(decide(short('0'), K).key).toBe('rest');
    // what it can pay for (§11.1): coin 3 buys 3 div 2 = 1; coin 1 buys none
    const poor = decide(short('2', '3'), K);
    expect(poor.key).toBe('buygrain:s/0');
    if (poor.kind === 'act') expect(poor.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'grain', qty: '1' });
    expect(decide(short('99', '7'), K).key).toBe('buygrain:s/0');
    const seven = decide(short('99', '7'), K);
    if (seven.kind === 'act') expect(seven.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'grain', qty: '3' });
    expect(decide(short('99', '1'), K).key).toBe('rest');
    // maxTradeQty 3 caps buygrain below 4
    const three = decide(short('99', '20'), { ...K, maxTradeQty: 3n });
    expect(three.key).toBe('buygrain:s/0');
    if (three.kind === 'act') expect(three.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'grain', qty: '3' });
    // buytools: none in stock → no candidate
    const tools = (askDepth: string): PerceptionView =>
      view({ ...base, holdings: { coin: '40', grain: '5' }, beliefs: [{ settlementId: 's/0', x: 2, y: 2, askDepth: { tools: askDepth } }] });
    expect(decide(tools('1'), K).key).toBe('buytools:s/0');
    expect(decide(tools('0'), K).key).toBe('rest');
  });

  it('trade: q is capped by the stock where it buys and the coin where it sells (§7.4)', () => {
    const trade = (askDepth: string, bidDepth: string): PerceptionView =>
      view({
        ...base,
        mapWidth: 12,
        holdings: { coin: '10', grain: '5' },
        beliefs: [
          { settlementId: 's/0', x: 2, y: 2, prices: { wood: '2' }, askDepth: { wood: askDepth } },
          { settlementId: 's/1', x: 9, y: 2, prices: { wood: '20' }, bidDepth: { wood: bidDepth } },
        ],
      });
    // q = min(10, 10 div 2, 3, 99) = 3: U = 100 + 5·16·3 − 105 = 235
    const a = decide(trade('3', '99'), K);
    expect(a).toMatchObject({ key: 'trade:wood:s/0:s/1', utility: 235n });
    if (a.kind === 'act') expect(a.plan[0]!.ops[0]).toEqual({ kind: 'BUY', resource: 'wood', qty: '3' });
    // q = min(10, 5, 99, 2) = 2: U = 100 + 160 − 105 = 155
    expect(decide(trade('99', '2'), K)).toMatchObject({ key: 'trade:wood:s/0:s/1', utility: 155n });
    expect(decide(trade('0', '99'), K).key).toBe('rest');
    expect(decide(trade('99', '0'), K).key).toBe('rest');
  });

  describe('the trade intent (§7.5) and the carrier\'s commitment (phase1-rules-m4 §8b)', () => {
    const INTENT = { resource: 'wood', from: 's/0', to: 's/1', untilTick: '18' };
    // wood 20 at both markets (bid 18); standing at s/0, s/1 two steps east
    const carrying = (p: ViewPatch = {}): PerceptionView =>
      view({
        ...base,
        holdings: { wood: '3', coin: '100', grain: '5', tools: '1' },
        beliefs: [
          { settlementId: 's/0', x: 2, y: 2, prices: { wood: '20' } },
          { settlementId: 's/1', x: 4, y: 2, prices: { wood: '20' } },
        ],
        intent: INTENT,
        ...p,
      });
    const keys = (v: PerceptionView): string[] => candidatesOf(v, new Map(), K, beliefsAfter(v)).map((c) => c.key);

    it('is dropped at the start of thinking when nothing of it is held or T > untilTick', () => {
      expect(intentAtThinking(carrying())).toEqual(INTENT);
      expect(intentAtThinking(carrying({ tick: '18' }))).toEqual(INTENT);
      expect(intentAtThinking(carrying({ tick: '19' }))).toBeNull();
      expect(intentAtThinking(carrying({ holdings: { wood: '0', coin: '100', grain: '5', tools: '1' } }))).toBeNull();
      expect(intentAtThinking(carrying({ intent: null }))).toBeNull();
      // the decision carries the intent after thinking
      expect(decide(carrying({ tick: '19' }), K).intent).toBeNull();
      expect(decide(carrying(), K).intent).toEqual(INTENT);
    });

    it('a carrier has one candidate only: sell all of it at "to" (no rest, no other work, no trade)', () => {
      const v = carrying();
      expect(keys(v)).toEqual(['sell:wood:s/1']);
      // committed even when resting would score higher: tired and idle, rest would be 100 + 150·9
      expect(decide(carrying({ vital: { fatigue: '9' } }), K).key).toBe('sell:wood:s/1');
      // q = min(3, 10, 99) = 3 (keep is not held back): U = 150 + 54 div 2 − 15·2 = 147
      const d = decide(v, K);
      expect(d).toMatchObject({ kind: 'act', key: 'sell:wood:s/1', utility: 147n });
      if (d.kind === 'act') expect(d.plan.at(-1)!.ops[0]).toEqual({ kind: 'SELL', resource: 'wood', qty: '3' });
      // without the intent: the surplus over keep (1) at the nearer market, 150 + 18 div 2 = 159
      const free = decide(carrying({ intent: null }), K);
      expect(free).toMatchObject({ key: 'sell:wood:s/0', utility: 159n });
      expect(free.intent).toBeNull();
      // the cap by depth still applies at "to"
      const shallow = carrying({
        beliefs: [
          { settlementId: 's/0', x: 2, y: 2, prices: { wood: '20' } },
          { settlementId: 's/1', x: 4, y: 2, prices: { wood: '20' }, bidDepth: { wood: '2' } },
        ],
      });
      const s = decide(shallow, K);
      expect(s.key).toBe('sell:wood:s/1');
      if (s.kind === 'act') expect(s.plan.at(-1)!.ops[0]).toEqual({ kind: 'SELL', resource: 'wood', qty: '2' });
      // no trade in any resource while committed, however good
      const ore = carrying({
        beliefs: [
          { settlementId: 's/0', x: 2, y: 2, prices: { wood: '2', ore: '2' } },
          { settlementId: 's/1', x: 4, y: 2, prices: { wood: '20', ore: '40' } },
        ],
      });
      expect(keys(ore)).toEqual(['sell:wood:s/1']);
      expect(decide(ore, K).intent).toEqual(INTENT);
      const free2 = keys(carrying({ intent: null, beliefs: ore.beliefs.map((b) => ({ ...b, x: Number(b.x), y: Number(b.y) })) }));
      expect(free2).toContain('trade:wood:s/0:s/1');
      expect(free2).toContain('trade:ore:s/0:s/1');
      // a grain carrier holding grain sells it at "to": buygrain is no candidate any more (§8b replaces M3 §11.1)
      const grain = carrying({ holdings: { grain: '2', coin: '100', tools: '1' }, intent: { ...INTENT, resource: 'grain' } });
      expect(keys(grain)).toEqual(['sell:grain:s/1']);
    });

    it('an impossible committed sale drops the intent, and the NPC chooses as anyone: no belief, unreachable, or q = 0', () => {
      const cases: ViewPatch[] = [
        { beliefs: [{ settlementId: 's/0', x: 2, y: 2, prices: { wood: '20' } }] }, // no belief about "to"
        {
          beliefs: [
            { settlementId: 's/0', x: 2, y: 2, prices: { wood: '20' } },
            { settlementId: 's/1', x: 4, y: 2, prices: { wood: '20' }, bidDepth: { wood: '0' } },
          ],
        }, // the market at "to" cannot pay for one
        { walls: ['4,1', '3,2', '4,3'], mapWidth: 5 }, // "to" walled in (4,2 has only 4,1 / 3,2 / 4,3 as neighbours on a 5-wide map)
      ];
      for (const patch of cases) {
        const v = carrying(patch);
        const ks = keys(v);
        expect(ks).not.toEqual(['sell:wood:s/1']);
        expect(ks).toContain('rest');
        const d = decide(v, K);
        expect(d.intent).toBeNull();
        // the surplus over keep can go to the nearer market as usual
        if (patch.beliefs?.length === 1 || patch.walls !== undefined) expect(d.key).toBe('sell:wood:s/0');
      }
    });
  });

  describe('learning from the boards in the window (phase1-rules-m4 §8.2)', () => {
    const board = (host: string, about: string, seenAt: string, grain: string, x = 9) => ({
      host,
      about,
      x: String(x),
      y: '2',
      prices: { ...PRICES, grain },
      bidDepth: DEEP,
      askDepth: { ...DEEP, grain: '5' },
      seenAt,
    });
    const told = (about: string, seenAt: string, grain: string, x = 9) => ({
      settlementId: about,
      x: String(x),
      y: '2',
      prices: { ...PRICES, grain },
      bidDepth: DEEP,
      askDepth: { ...DEEP, grain: '5' },
      seenAt,
    });

    it('a board row about a market it has no belief about creates one, as the board says (seenAt included)', () => {
      const v = view({ mapWidth: 12, boards: [board('s/0', 's/1', '8', '7')] });
      expect(beliefsAfter(v)).toEqual([told('s/1', '8', '7')]);
    });

    it('a newer board replaces the belief; an older one or one seen at the same tick does not', () => {
      const belief = { settlementId: 's/1', x: 9, y: 2, prices: { grain: '3' }, seenAt: '6' };
      expect(beliefsAfter(view({ mapWidth: 12, beliefs: [belief], boards: [board('s/0', 's/1', '8', '7')] }))).toEqual([told('s/1', '8', '7')]);
      for (const seenAt of ['6', '4']) {
        const kept = beliefsAfter(view({ mapWidth: 12, beliefs: [belief], boards: [board('s/0', 's/1', seenAt, '7')] }));
        expect(kept[0]).toMatchObject({ prices: { grain: '3' }, seenAt: '6' });
      }
    });

    it('two boards in sight about the same market: the newer wins, whichever host comes first', () => {
      const v = view({ mapWidth: 12, boards: [board('s/0', 's/2', '12', '9'), board('s/1', 's/2', '8', '4')] });
      expect(beliefsAfter(v)).toEqual([told('s/2', '12', '9')]);
      const w = view({ mapWidth: 12, boards: [board('s/0', 's/2', '8', '4'), board('s/1', 's/2', '12', '9')] });
      expect(beliefsAfter(w)).toEqual([told('s/2', '12', '9')]);
    });

    it('order (§8.2, §8c): a failure is learnt first and dated T, so no board (written at T or before) undoes it; a market in sight overrides both', () => {
      const belief = { settlementId: 's/1', x: 9, y: 2, bidDepth: { ore: '8' }, seenAt: '4' };
      const failure = { settlementId: 's/1', side: 'SELL' as const, resource: 'ore' };
      for (const seenAt of ['2', '8', '10']) {
        const after = beliefsAfter(view({ mapWidth: 12, beliefs: [belief], lastFailure: failure, boards: [board('s/0', 's/1', seenAt, '7')] }));
        expect(after[0]).toMatchObject({ bidDepth: { ore: '0' }, seenAt: '10', prices: PRICES });
      }
      // without the failure the board (seen at 8, after the belief) is taken
      const newer = beliefsAfter(view({ mapWidth: 12, beliefs: [belief], boards: [board('s/0', 's/1', '8', '7')] }));
      expect(newer[0]).toEqual(told('s/1', '8', '7'));
      // a board about a market in sight: the market itself wins (seenAt = T)
      const here = beliefsAfter(view({ markets: [{ settlementId: 's/1', x: 2, y: 2 }], boards: [board('s/0', 's/1', '8', '7', 2)] }));
      expect(here).toEqual([{ settlementId: 's/1', x: '2', y: '2', prices: PRICES, bidDepth: DEEP, askDepth: DEEP, seenAt: '10' }]);
    });

    it('what the board tells can change the decision: a far market where grain sells at 50', () => {
      const v = view({ ...{ traits: { diligence: '9' } }, mapWidth: 12, holdings: { grain: '12' }, boards: [board('s/0', 's/1', '8', '50', 4)] });
      expect(decide(view({ traits: { diligence: '9' }, mapWidth: 12, holdings: { grain: '12' } }), K).key).toBe('rest');
      expect(decide(v, K).key).toBe('sell:grain:s/1');
    });
  });

  describe('learning from a failed market order (§7.2 失敗からの学習)', () => {
    const remote = { settlementId: 's/1', x: 9, y: 2, prices: { ore: '6' }, bidDepth: { ore: '8' }, askDepth: { grain: '7' }, seenAt: '4' };

    it('a SELL that failed MARKET_EMPTY zeroes the believed bidDepth of that resource there, dated T (phase1-rules-m4 §8c); a BUY the askDepth', () => {
      const sold = view({ mapWidth: 12, beliefs: [remote], lastFailure: { settlementId: 's/1', side: 'SELL', resource: 'ore' } });
      expect(beliefsAfter(sold)).toEqual([
        { settlementId: 's/1', x: '9', y: '2', prices: { ...PRICES, ore: '6' }, bidDepth: { ...DEEP, ore: '0' }, askDepth: { ...DEEP, grain: '7' }, seenAt: '10' },
      ]);
      const bought = view({ mapWidth: 12, beliefs: [remote], lastFailure: { settlementId: 's/1', side: 'BUY', resource: 'grain' } });
      expect(beliefsAfter(bought)).toEqual([
        { settlementId: 's/1', x: '9', y: '2', prices: { ...PRICES, ore: '6' }, bidDepth: { ...DEEP, ore: '8' }, askDepth: { ...DEEP, grain: '0' }, seenAt: '10' },
      ]);
      // no belief about the failed market: nothing is created
      expect(beliefsAfter(view({ lastFailure: { settlementId: 's/1', side: 'SELL', resource: 'ore' } }))).toEqual([]);
    });

    it('a market in the window overwrites what was learnt with its current depth', () => {
      const here = view({
        beliefs: [{ ...remote, settlementId: 's/0', x: 2, y: 2 }],
        markets: [{ settlementId: 's/0', x: 2, y: 2, bidDepth: { ore: '3' } }],
        lastFailure: { settlementId: 's/0', side: 'SELL', resource: 'ore' },
      });
      expect(beliefsAfter(here)[0]).toMatchObject({ bidDepth: { ...DEEP, ore: '3' }, seenAt: '10' });
    });

    it('the same sale is no candidate any more; other resources there still are', () => {
      // s/1 two steps east: ore 6 − keep 1 = 5 at bid 5: 150 + 12 − 30 = 132 > rest 100; wood 3 at bid 3: 124
      const near = { ...remote, x: 4, prices: { ore: '6', wood: '4' } };
      const v = view({ ...base, mapWidth: 12, holdings: { ore: '6', wood: '5' }, beliefs: [near] });
      expect(decide(v, K).key).toBe('sell:ore:s/1');
      const after = view({ ...base, mapWidth: 12, holdings: { ore: '6', wood: '5' }, beliefs: [near], lastFailure: { settlementId: 's/1', side: 'SELL', resource: 'ore' } });
      const ks = candidatesOf(after, new Map(), K, beliefsAfter(after)).map((c) => c.key);
      expect(ks).not.toContain('sell:ore:s/1');
      expect(ks).toContain('sell:wood:s/1');
    });
  });

  it('a believed market outside the window is reached over the whole map; an unreachable one is no candidate', () => {
    // grain 12 to sell at s/1 (9,2), believed at 100 (bid 90): 150 + 180 − 15·7 = 225
    const far = { ...base, mapWidth: 12, holdings: { grain: '12' }, beliefs: [{ settlementId: 's/1', x: 9, y: 2, prices: { grain: '100' } }] };
    const d = decide(view(far), K);
    expect(d).toMatchObject({ kind: 'act', key: 'sell:grain:s/1', utility: 225n });
    if (d.kind === 'act') {
      expect(d.path).toEqual(['3,2', '4,2', '5,2', '6,2', '7,2', '8,2', '9,2']); // leaves the 5 x 5 window
      expect(d.plan.map((st) => (st.ops[0] as { kind: string }).kind)).toEqual(['MOVE', 'MOVE', 'MOVE', 'MOVE', 'MOVE', 'MOVE', 'MOVE', 'SELL']);
    }
    // a wall across the map from row 0 to row 4 at x = 6: s/1 cannot be reached
    expect(decide(view({ ...far, walls: ['6,0', '6,1', '6,2', '6,3', '6,4'] }), K).key).toBe('rest');
  });

  it('a stale belief drives the choice until the market is seen: what the NPC sees now replaces it', () => {
    const stale = { ...base, holdings: { grain: '12' }, beliefs: [{ settlementId: 's/0', x: 2, y: 2, prices: { grain: '100' } }] };
    expect(decide(view(stale), K).key).toBe('sell:grain:s/0');
    // standing at s/0, it sees grain at 2 (bid 1): 150 + 4 div 2 = 152 — still a sale, but at the seen price
    const seen = decide(view({ ...stale, markets: [{ settlementId: 's/0', x: 2, y: 2 }] }), K);
    expect(seen).toMatchObject({ key: 'sell:grain:s/0', utility: 152n });
  });

  it('stepCost replaces the 15 of the M2 utilities', () => {
    const v = view({ vital: { hunger: '4' }, sites: [{ x: 4, y: 2, kind: 'field', avail: 5 }] });
    expect(decide(v, K).utility).toBe(1000n + 150n - 15n * 2n);
    expect(decide(v, { ...K, stepCost: 100n }).utility).toBe(1000n + 150n - 100n * 2n);
  });
});

describe('ties are broken by draw64("mind", C1([actorId, T, key])) under the active rules digest (§6.6)', () => {
  const draw = (k: MindConstants, tickText: string, key: string): bigint =>
    BigInt(`0x${indepH('draw-v1', k.seed, k.rulesDigest, 'mind', indepC1(['n/0/1', tickText, key]), tickText, '0').slice(0, 16)}`);

  it('two fields at the same distance: the smaller draw wins, at every tick and under each digest', () => {
    let left = 0;
    for (let t = 1; t <= 40; t++) {
      for (const rulesDigest of [RULES_R14_DIGEST, indepH('rules-v1', { id: 'r14', version: '2' })]) {
        const k = { ...K, rulesDigest };
        const v = view({ tick: String(t), vital: { hunger: '2' }, sites: [{ x: 1, y: 2, kind: 'field', avail: 5 }, { x: 3, y: 2, kind: 'field', avail: 5 }] });
        const want = draw(k, String(t), 'harvest:1,2') < draw(k, String(t), 'harvest:3,2') ? 'harvest:1,2' : 'harvest:3,2';
        expect(decide(v, k).key).toBe(want);
        if (want === 'harvest:1,2') left += 1;
      }
    }
    expect(left).toBeGreaterThan(10); // both sides win sometimes
    expect(left).toBeLessThan(70);
  });
});

// ---------------------------------------------------------------------------
// The perception boundary (§6.2, §9)
// ---------------------------------------------------------------------------

/** A small deterministic generator for the mutations (test code only). */
function rng(seed: number): (n: number) => number {
  let s = (seed * 2654435761 + 1) >>> 0;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
}

/** Make `actorId` ready to think at T: thinkAt = T, and no live mind order (a live one is marked completed). */
function readyToThink(state: WorldState, actorId: string, T: bigint): WorldState {
  const draft = state.edit();
  const mind = state.get('mind', actorId)!;
  draft.put('mind', actorId, { ...mind, thinkAt: T.toString() });
  for (const o of state.rows('order')) {
    if (o.issuer[0] === 'sys/mind' && o.actorId === actorId && (o.status === 'pending' || o.status === 'waiting')) {
      draft.put('order', o.orderId, { ...o, status: 'completed', resultTick: (T - 1n).toString() });
      for (const j of state.rows('job')) if (j.orderId === o.orderId && j.status === 'pending') draft.put('job', j.jobId, { ...j, status: 'done', outcome: 'ok' });
    }
  }
  return draft.build();
}

/**
 * Change every row the NPC must not perceive (§6.2): other actors' balances
 * (except the stock and coin of the markets in its window, which it sees as
 * depth, phase1-rules-m3 §7.1), vitals, positions, npc rows and minds (their
 * thinkAt, trade intents and last orders); sites outside its window; the ledger; other
 * actors' orders; other NPCs' beliefs and the markets outside the window;
 * the background populations and the boards of settlements outside the window.
 */
function changeOutside(state: WorldState, env: G2Env, actorId: string, T: bigint, r: (n: number) => number): WorldState {
  const v = perceive(state, env, actorId, T);
  const inWindow = new Set(v.cells.map((c) => `${c.x},${c.y}`));
  const passable = state.rows('cell').filter((c) => c.passable);
  const seen = new Set(v.markets.map((m) => m.settlementId));
  const draft = state.edit();
  for (const b of state.rows('balance')) {
    if (b.actorId !== actorId && !seen.has(b.actorId)) draft.put('balance', [b.actorId, b.resource], { ...b, qty: String(r(40)) });
  }
  for (const x of state.rows('vital')) if (x.actorId !== actorId) draft.put('vital', x.actorId, { ...x, hunger: String(r(4)), fatigue: String(r(4)) });
  for (const b of state.rows('body')) {
    if (b.actorId === actorId) continue;
    const c = passable[r(passable.length)]!;
    draft.put('body', b.actorId, { ...b, x: c.x, y: c.y });
  }
  for (const n of state.rows('npc')) if (n.actorId !== actorId) draft.put('npc', n.actorId, { ...n, traits: { caution: String(r(10)), diligence: String(r(10)), thrift: String(r(10)) } });
  for (const m of state.rows('mind')) {
    if (m.actorId === actorId) continue;
    const intent = r(2) === 0 ? null : { resource: 'wood', from: 's/0', to: 's/1', untilTick: String(r(50)) };
    draft.put('mind', m.actorId, { ...m, thinkAt: String(r(50)), intent, lastOrder: r(2) === 0 ? null : `m/${String(r(9))}/${m.actorId}` });
  }
  for (const s of state.rows('site')) if (!inWindow.has(`${s.x},${s.y}`)) draft.put('site', `${s.x},${s.y}`, { ...s, stock: String(r(5)), asOfDay: '0' });
  for (const l of state.rows('ledger')) draft.put('ledger', l.resource, { ...l, genesis: String(r(1000)), sinks: { ...l.sinks, eat: String(r(1000)) } });
  for (const o of state.rows('order')) if (o.actorId !== actorId) draft.put('order', o.orderId, { ...o, budgetUsed: String(r(99)), expiresTick: String(r(99)) });
  // phase1-rules-m3 §7.1, §10: other NPCs' beliefs and the markets outside the window
  const price = (): { grain: string; ore: string; tools: string; wood: string } => ({ grain: String(1 + r(50)), ore: String(1 + r(50)), tools: String(1 + r(50)), wood: String(1 + r(50)) });
  for (const b of state.rows('belief')) {
    if (b.actorId !== actorId) draft.put('belief', [b.actorId, b.settlementId], { ...b, prices: price(), bidDepth: price(), askDepth: price(), seenAt: String(r(5)) });
  }
  for (const m of state.rows('market')) if (!seen.has(m.settlementId)) draft.put('market', m.settlementId, { ...m, prices: price() });
  // phase1-rules-m4 §8.1, §11: the background populations (never perceived) and the boards of settlements outside the window
  for (const row of state.rows('population')) {
    draft.put('population', row.settlementId, { ...row, count: String(r(500)), hungerDays: String(r(9)), births: String(r(9)), deaths: String(r(9)) });
  }
  for (const host of state.rows('settlement')) {
    if (seen.has(host.settlementId)) continue;
    for (const about of state.rows('settlement')) {
      if (about.settlementId === host.settlementId) continue;
      draft.put('board', [host.settlementId, about.settlementId], {
        host: host.settlementId,
        about: about.settlementId,
        x: about.x,
        y: about.y,
        prices: price(),
        bidDepth: price(),
        askDepth: price(),
        seenAt: String(T - 1n),
      });
    }
  }
  return draft.build();
}

/** The mind order (and its first job, without the world-wide enqueueSeq) and mind row the think phase writes for `actorId`. */
function thoughtOf(state: WorldState, env: G2Env, actorId: string, T: bigint): string {
  const draft: StateDraft = state.edit();
  let seq = 1000n;
  thinkPhase(draft, env, T, RULES_R14_DIGEST, () => (seq += 1n).toString());
  const orderId = `m/${T.toString()}/${actorId}`;
  const job = draft.get('job', `${orderId}/0`);
  return indepC1({
    order: draft.get('order', orderId) ?? null,
    job: job === undefined ? null : { ...job, enqueueSeq: '-' },
    mind: draft.get('mind', actorId) ?? null,
  });
}

/** How often the NPC's own rows, beliefs and boards in sight changed a decision (the guards of the boundary property). */
type BoundaryGuards = { ownRows: number; ownBeliefs: number; boards: number };

describe('§9 the perception boundary: rows outside the view cannot change what an NPC decides', () => {
  /**
   * The property for one random history: two states that differ only outside the NPC's view give the same view,
   * decision and mind order; and how often its own rows, beliefs and boards in sight do change the decision.
   */
  const boundaryCase =
    (guards: BoundaryGuards) =>
    (scenario: Parameters<typeof driveG2>[0], mutationSeed: number): void => {
        const run = driveG2(scenario);
        const env = run.env as G2Env;
        const T = BigInt(run.state.head().tick) + 1n;
        for (const actorId of ['n/0/3', 'n/1/3']) {
          const s1 = readyToThink(run.state, actorId, T);
          const s2 = changeOutside(s1, env, actorId, T, rng(mutationSeed));
          expect(s2.stateRoot).not.toBe(s1.stateRoot); // something really changed
          const v1 = perceive(s1, env, actorId, T);
          expect(indepC1(perceive(s2, env, actorId, T))).toBe(indepC1(v1));
          const k = mindConstants(env, RULES_R14_DIGEST);
          expect(decide(perceive(s2, env, actorId, T), k)).toEqual(decide(v1, k));
          expect(thoughtOf(s2, env, actorId, T)).toBe(thoughtOf(s1, env, actorId, T));
          // guard against a vacuous property: the NPC's own rows do matter — its vital, and its beliefs
          // (a remembered market outside the window where everything costs 1)
          const remote = s1.rows('settlement').find((x) => !v1.markets.some((m) => m.settlementId === x.settlementId));
          if (remote !== undefined) {
            const believing = s1.edit();
            const lots = { grain: '50', ore: '50', tools: '50', wood: '50' };
            believing.put('belief', [actorId, remote.settlementId], {
              actorId,
              settlementId: remote.settlementId,
              x: remote.x,
              y: remote.y,
              prices: { grain: '1', ore: '1', tools: '1', wood: '1' },
              bidDepth: lots,
              askDepth: lots,
              seenAt: '0',
            });
            if (decide(perceive(believing.build(), env, actorId, T), k).key !== decide(v1, k).key) guards.ownBeliefs += 1;
          }
          // …and a board in sight can (phase1-rules-m4 §11): its own market's board tells of a remote market where
          // everything costs 1, seen just now
          const host = v1.markets[0]?.settlementId;
          if (remote !== undefined && host !== undefined && host !== remote.settlementId) {
            const told = s1.edit();
            const lots = { grain: '50', ore: '50', tools: '50', wood: '50' };
            told.put('board', [host, remote.settlementId], {
              host,
              about: remote.settlementId,
              x: remote.x,
              y: remote.y,
              prices: { grain: '1', ore: '1', tools: '1', wood: '1' },
              bidDepth: lots,
              askDepth: lots,
              seenAt: String(T - 1n),
            });
            if (decide(perceive(told.build(), env, actorId, T), k).key !== decide(v1, k).key) guards.boards += 1;
          }
          const fed = s1.edit();
          fed.put('vital', actorId, { ...s1.get('vital', actorId)!, hunger: '0', fatigue: '9' });
          if (decide(perceive(fed.build(), env, actorId, T), k).key !== decide(v1, k).key) guards.ownRows += 1;
        }
      };

  it('property: two states that differ only outside an NPC\'s view give the same view, the same decision and the same mind order', () => {
    fc.assert(fc.property(g2ScenarioArb, fc.nat(), boundaryCase({ ownRows: 0, ownBeliefs: 0, boards: 0 })), fcParams(40));
  }, 600_000);

  it('the property is not vacuous: on a fixed sample, the NPC\'s own rows, its beliefs and a board in sight do change decisions', () => {
    // a fixed sample (the property above draws a new one on every run, and a small random sample may miss a guard)
    const guards: BoundaryGuards = { ownRows: 0, ownBeliefs: 0, boards: 0 };
    fc.assert(fc.property(g2ScenarioArb, fc.nat(), boundaryCase(guards)), { numRuns: 40, seed: 1 });
    expect(guards.ownRows).toBeGreaterThan(0);
    expect(guards.ownBeliefs).toBeGreaterThan(0);
    expect(guards.boards).toBeGreaterThan(0);
  }, 600_000);

  it('on the G2 fixture after two days, for every internal NPC', () => {
    const env = makeWorldEnv(G2_SEED, G2_PARAMS, testRegistry()) as G2Env;
    let state = genesis(env).state;
    for (let i = 0; i < 300; i++) state = tick(state, env).state;
    const T = BigInt(state.head().tick) + 1n;
    const internal = state.rows('npc').filter((n) => n.controller === 'internal').map((n) => n.actorId);
    expect(internal).toHaveLength(22);
    internal.forEach((actorId, i) => {
      const s1 = readyToThink(state, actorId, T);
      const s2 = changeOutside(s1, env, actorId, T, rng(i));
      expect(indepC1(perceive(s2, env, actorId, T))).toBe(indepC1(perceive(s1, env, actorId, T)));
      expect(thoughtOf(s2, env, actorId, T)).toBe(thoughtOf(s1, env, actorId, T));
    });
  });

  it('the view holds the window and nothing farther: a site just outside the sight radius is not perceived', () => {
    const env = makeWorldEnv(G2_SEED, G2_PARAMS, testRegistry()) as G2Env;
    const state = genesis(env).state;
    const v = perceive(state, env, 'n/0/1', 1n);
    const [px, py] = [Number(v.position.x), Number(v.position.y)];
    for (const c of v.cells) expect(Math.max(Math.abs(Number(c.x) - px), Math.abs(Number(c.y) - py))).toBeLessThanOrEqual(6);
    const all = state.rows('site').filter((s) => Math.max(Math.abs(Number(s.x) - px), Math.abs(Number(s.y) - py)) <= 6);
    expect(v.sites.map((s) => `${s.x},${s.y}`)).toEqual(all.sort((a, b) => Number(a.y) - Number(b.y) || Number(a.x) - Number(b.x)).map((s) => `${s.x},${s.y}`));
    expect(v.centres).toEqual([{ x: v.position.x, y: v.position.y }]);
    expect(Object.keys(v).sort()).toEqual(['actorId', 'beliefs', 'boards', 'cells', 'centres', 'day', 'holdings', 'home', 'intent', 'lastFailure', 'map', 'markets', 'position', 'season', 'sites', 'tick', 'traits', 'vital']);
    // phase1-rules-m3 §7.1: its home market (the centre is its position) with its published depth, its own beliefs,
    // the whole map, no intent. Depth by hand (§4): coin 200; bids 2·900 div 1000 = 1, 5, 27, 3 → 200, 40, 7, 66,
    // each capped at 2·target − stock (phase1-rules-m5 §4): 80 − 40, 20 − 10, 8 − 4, 40 − 20 → 40, 10, 4, 20;
    // ask depth = the stock 40, 10, 4, 20.
    const prices = { grain: '2', ore: '6', tools: '30', wood: '4' };
    const bidDepth = { grain: '40', ore: '10', tools: '4', wood: '20' };
    const askDepth = { grain: '40', ore: '10', tools: '4', wood: '20' };
    expect(v.markets).toEqual([{ settlementId: 's/0', x: v.position.x, y: v.position.y, prices, bidDepth, askDepth }]);
    expect(v.beliefs).toEqual([{ settlementId: 's/0', x: v.position.x, y: v.position.y, prices, bidDepth, askDepth, seenAt: '0' }]);
    expect(v.intent).toBeNull();
    expect(v.lastFailure).toBeNull();
    expect(v.boards).toEqual([]); // no rumour before the first day
    expect([v.map.width, v.map.height, v.map.terrain.length, v.map.passable[0]!.length]).toEqual(['48', '32', 32, 48]);
  });
});

// ---------------------------------------------------------------------------
// The think phase and mind orders in a running world (§5, §6.1, §6.7)
// ---------------------------------------------------------------------------

/** T_PARAMS with one internal NPC: n/0/1 is nobody's, everybody else stays external. */
const ONE_MIND = g2With({
  principals: {
    pA: ['n/0/0', 'n/0/2', 'n/0/3', 'n/0/4', 'n/0/5', 'n/0/6', 'n/0/7'],
    pB: T_PARAMS.principals['pB']! as string[],
    pC: T_PARAMS.principals['pC']! as string[],
  },
}, T_PARAMS);

describe('the think phase (§6.1) and mind orders (§5)', () => {
  const w = new G2World(ONE_MIND);
  const thinker = 'n/0/1';

  it('only the internal NPC has a mind row; it thinks at tick 1, after the jobs, in control rows only', () => {
    expect(w.state.rows('mind')).toEqual([{ actorId: thinker, thinkAt: '1', intent: null, lastOrder: null }]);
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([]);
    expect(c!.deltas).toEqual([]);
    expect(c!.stateChanges).toEqual([]);
    const tables = c!.record.control.map((ch) => ch.table);
    const mind = w.state.get('mind', thinker)!;
    const order = w.state.get('order', `m/1/${thinker}`);
    if (order === undefined) {
      // it chose to rest
      expect(tables.sort()).toEqual(['belief', 'clock', 'mind']);
      expect(mind.thinkAt).toBe('37');
      expect(mind.lastOrder).toBeNull();
      return;
    }
    expect(mind.lastOrder).toBe(`m/1/${thinker}`); // phase1-rules-m3 §7.2
    expect(tables.sort()).toEqual(['belief', 'clock', 'counters', 'job', 'mind', 'order']);
    // it saw its home market at tick 1 (phase1-rules-m3 §7.2)
    expect(w.state.get('belief', [thinker, 's/0'])?.seenAt).toBe('1');
    expect(mind.thinkAt).toBe('2');
    expect(order).toMatchObject({ orderId: `m/1/${thinker}`, issuer: ['sys/mind', thinker], actorId: thinker, pc: '0', status: 'pending', budgetUsed: '0', reason: null, resultTick: null, deltaSeqs: [] });
    expect(order.stageCount).toBe(String(order.plan!.length));
    expect(w.state.get('job', `m/1/${thinker}/0`)).toEqual({
      jobId: `m/1/${thinker}/0`,
      kind: 'stage',
      orderId: `m/1/${thinker}`,
      stage: '0',
      issuer: ['sys/mind', thinker],
      dueTick: '2',
      enqueueSeq: '1',
      status: 'pending',
      outcome: null,
    });
    expect(w.state.head().enqueueSeq).toBe('1');
    expect(w.state.size('inbox')).toBe(0); // no inbox row, no acceptSeq
    expect(w.state.head().lastAccept).toBe('0');
  });

  it('the mind order runs stage by stage under the same rules as any order, then the NPC thinks again', () => {
    const order = w.state.get('order', `m/1/${thinker}`);
    if (order === undefined) return;
    const n = order.plan!.length;
    const commits: CommitBundle[] = [];
    for (let i = 0; i < 2 * n + 1; i++) commits.push(...w.tick());
    const done = w.state.get('order', `m/1/${thinker}`)!;
    expect(done.status).toBe('completed');
    expect(done.deltaSeqs).toHaveLength(n);
    const stageJobs = commits.flatMap((c) => c.record.executed.filter((e) => e.jobId.startsWith(`m/1/${thinker}/`)).map((e) => e.jobId));
    expect(stageJobs).toEqual(order.plan!.map((_, i) => `m/1/${thinker}/${String(i)}`));
    // after the last stage the NPC thinks in the same tick: a new order or a rest
    const resultTick = BigInt(done.resultTick!);
    const mind = w.state.get('mind', thinker)!;
    expect(BigInt(mind.thinkAt) > resultTick).toBe(true);
    expectRootsConsistent(w.state);
    expectIndexesMatchRows(w.state);
  });

  it('principals cannot cancel a mind order (it has no inbox row) and external NPCs never get one', () => {
    w.tick(20);
    for (const o of w.state.rows('order')) expect(o.actorId).toBe(thinker);
    expect(w.accept('pA', JSON.stringify({ schema: 'cancel-v2', key: 'c1', targetKey: `m/1/${thinker}` })).code).toBe('NOT_AVAILABLE');
    let live = 0;
    for (const o of w.state.rows('order')) if (o.status === 'pending' || o.status === 'waiting') live += 1;
    expect(live).toBeLessThanOrEqual(1);
  });

  it('a mind order of an NPC that is not internal fails NOT_AVAILABLE at tick time (§5)', () => {
    // forge: n/0/0 (external) holding a mind order; the rules refuse to run it
    const s = w.state;
    const T = BigInt(s.head().tick);
    const draft = s.edit();
    const orderId = `m/${T.toString()}/n/0/0`;
    const issuer = ['sys/mind', 'n/0/0'] as const;
    draft.put('order', orderId, { orderId, issuer, actorId: 'n/0/0', plan: [{ after: '0', ops: [{ kind: 'MOVE', toX: '0', toY: '0' }] }], pc: '0', stageCount: '1', status: 'pending', reason: null, expiresTick: '999', budgetUsed: '0', resultTick: null, deltaSeqs: [] });
    draft.put('job', `${orderId}/0`, { jobId: `${orderId}/0`, kind: 'stage', orderId, stage: '0', issuer, dueTick: (T + 1n).toString(), enqueueSeq: '0', status: 'pending', outcome: null });
    const next = tick(draft.build(), w.env);
    expect(next.state.get('order', orderId)).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
  });
});

describe('plans are cut down to the structural limits of a command (§6.7 上限への切り詰め)', () => {
  // the hand-built view: a field 4 steps away behind a wall, so the full plan is 4 MOVEs and a WORK (5 stages)
  const v = view({ walls: ['3,2'], vital: { hunger: '4' }, sites: [{ x: 4, y: 2, kind: 'field', avail: 5 }] });
  const kinds = (d: ReturnType<typeof decide>): string[] => (d.kind === 'act' ? d.plan.map((s) => (s.ops[0] as { kind: string }).kind) : [d.kind]);

  it('cost(0) <= tickBudget: n one-op stages cost 2n + 3 at stage 0, so a budget of 10 keeps 3 stages and drops the act', () => {
    expect(kinds(decide(v, K))).toEqual(['MOVE', 'MOVE', 'MOVE', 'MOVE', 'WORK']); // 13 <= 128
    const d = decide(v, { ...K, tickBudget: 10n });
    expect(kinds(d)).toEqual(['MOVE', 'MOVE', 'MOVE']);
    // expiresTick follows the truncated plan: 10 + 1 + 2·2 + 4
    if (d.kind === 'act') expect([d.key, d.expiresTick]).toEqual(['harvest:4,2', '19']);
    expect(kinds(decide(v, { ...K, tickBudget: 11n }))).toEqual(['MOVE', 'MOVE', 'MOVE', 'MOVE']);
  });

  it('rootCost <= rootBudget: 3 stages cost 9 + 3 + 2 = 14 in all, 2 stages 7 + 2 = 9', () => {
    expect(kinds(decide(v, { ...K, rootBudget: 14n, tickBudget: 9n }))).toEqual(['MOVE', 'MOVE', 'MOVE']);
    expect(kinds(decide(v, { ...K, rootBudget: 13n, tickBudget: 9n }))).toEqual(['MOVE', 'MOVE']);
  });

  it('Σafter <= maxSpanTicks: with ticksPerStep 2 and maxSpanTicks 5, at most 3 stages; a large ticksPerStep leaves one', () => {
    expect(kinds(decide(v, { ...K, maxSpanTicks: 5n }))).toEqual(['MOVE', 'MOVE', 'MOVE']);
    expect(kinds(decide(v, { ...K, maxSpanTicks: 64n, ticksPerStep: 40n }))).toEqual(['MOVE', 'MOVE']);
    expect(kinds(decide(v, { ...K, maxSpanTicks: 64n, ticksPerStep: 65n }))).toEqual(['MOVE']);
  });

  it('a plan cut down to no stage is a rest (thinkAt = T + restTicks), noting the candidate it came from', () => {
    // a single one-op stage costs 4: a tick budget of 3 admits no stage at all
    expect(decide(v, { ...K, tickBudget: 3n })).toEqual({ kind: 'rest', key: 'rest', utility: 1090n, thinkAt: '46', truncatedFrom: 'harvest:4,2', intent: null });
    expect(decide(v, { ...K, rootBudget: 3n })).toMatchObject({ kind: 'rest', truncatedFrom: 'harvest:4,2' });
  });

  it('in running worlds: every mind order fits the limits; with a tick budget of 3 nobody ever gets an order', () => {
    for (const limits of [{ tickBudget: '9' }, { maxSpanTicks: '3' }, { rootBudget: '12' }]) {
      const w = new G2World(g2With({ limits, laws: { ticksPerStep: '2' } }, G2_PARAMS));
      w.tick(150);
      const orders = w.state.rows('order');
      expect(orders.length).toBeGreaterThan(5);
      for (const o of orders) {
        const plan = o.plan!;
        expect(stageCost(plan, 0) <= BigInt(w.env.params.limits.tickBudget)).toBe(true);
        expect(rootCost(plan) <= BigInt(w.env.params.limits.rootBudget)).toBe(true);
        let span = 0n;
        for (const s of plan) span += BigInt(s.after);
        expect(span <= BigInt(w.env.params.limits.maxSpanTicks)).toBe(true);
      }
    }
    const big = new G2World(g2With({ laws: { ticksPerStep: '40' } }, G2_PARAMS));
    big.tick(100);
    expect(big.state.rows('order').every((o) => o.plan!.length <= 2)).toBe(true); // 64 / 40: one gap at most
    const none = new G2World(g2With({ limits: { tickBudget: '3' } }, G2_PARAMS));
    none.tick(80);
    expect(none.state.size('order')).toBe(0);
    expect(none.state.size('job')).toBe(0);
    // everybody rested at tick 1 (thinkAt 1 + 36) and again at tick 37 (thinkAt 73)
    expect(new Set(none.state.rows('mind').map((m) => m.thinkAt))).toEqual(new Set(['109']));
  });
});

describe('a sale planned on a stale belief about a market out of sight (phase1-rules-m3 §7.2 失敗からの学習, §11.1)', () => {
  // The g2-belief world (one settlement, sight radius 1, n/0/1 internal, n/0/0 pA's; under g2 v10 / r14 on
  // seed 0x05b with a market of 30 coin and ore at its target, see BELIEF_PARAMS) plus one sale by pA after
  // tick 11: n/0/0 sells its tool at s/0 (7,2), draining the market's coin. n/0/1, at (5,4), last saw s/0
  // at T = 5 (ore bidDepth 6) and plans at T = 15 to walk back and sell 6 ore at bid 5: 30 is more than
  // the market has left, so the stage-0 dry run fails MARKET_EMPTY before any MOVE. Without learning the NPC never got close
  // enough to refresh its belief and rebuilt the same plan every tick (the reference implementer saw it from
  // T = 15 to 25 under M3); now it fails once. (Below its target a price is held at what the market can pay
  // for the shortfall, phase1-rules-m4 §8a: the drain has to come after the day's adjustment, and ore at its
  // target is not capped.)
  const scenario = { seed: BELIEF_SEED, params: BELIEF_PARAMS };
  const run = (extraSale: boolean): { w: G2World; commits: CommitBundle[] } => {
    const w = new G2World(scenario.params, scenario.seed);
    const commits: CommitBundle[] = [];
    for (let T = 1; T <= 30; T++) {
      if (T === 12 && extraSale) w.order('pA', 'n/0/0', sell('tools', 1));
      commits.push(...w.tick());
    }
    return { w, commits };
  };
  const failuresOf = (w: G2World): { orderId: string; resultTick: string | null; last: unknown }[] =>
    w.state
      .rows('order')
      .filter((o) => o.actorId === 'n/0/1' && o.reason === 'MARKET_EMPTY')
      .map((o) => ({ orderId: o.orderId, resultTick: o.resultTick, last: o.plan!.at(-1)!.ops[0] }));

  it('fails once with MARKET_EMPTY, learns bidDepth.ore = "0" (dated T, lastOrder cleared), and does not repeat', () => {
    const { w, commits } = run(true);
    expect(w.state.head().tick).toBe('30');
    const failures = failuresOf(w);
    expect(failures).toEqual([{ orderId: 'm/15/n/0/1', resultTick: '16', last: { kind: 'SELL', resource: 'ore', qty: '6' } }]);
    // planned out of sight: s/0's centre is two cells away diagonally, the sight radius 1
    const centre = w.state.get('settlement', 's/0')!;
    expect([centre.x, centre.y]).toEqual(['7', '2']);
    expect(w.position('n/0/1')).toBe('5,4');
    // the think at T = 16 learnt from the failure: the ore bid depth is 0, dated 16 (phase1-rules-m4 §8c)
    const atFailure = commits.find((c) => c.record.tickAfter === '16')!;
    const learnt = atFailure.record.control.find((ch) => ch.table === 'belief' && indepC1(ch.key) === indepC1(['n/0/1', 's/0']))!;
    const before = learnt.before as { bidDepth: Record<string, string>; seenAt: string };
    expect(before.bidDepth['ore']).toBe('6');
    expect(before.seenAt).toBe('5');
    expect(learnt.after).toEqual({ ...before, bidDepth: { ...before.bidDepth, ore: '0' }, seenAt: '16' });
    const mind = atFailure.record.control.find((ch) => ch.table === 'mind')!;
    expect((mind.before as { lastOrder: string | null }).lastOrder).toBe('m/15/n/0/1');
    expect((mind.after as { lastOrder: string | null }).lastOrder).toBeNull();
    expect(w.state.get('belief', ['n/0/1', 's/0'])).toMatchObject({ seenAt: '16', bidDepth: { ore: '0' } });
    // and no market order of n/0/1 failed again up to T = 30
    expect(commits.flatMap((c) => c.record.executed).filter((e) => e.jobId.includes('/n/0/1/') && e.reason === 'MARKET_EMPTY')).toHaveLength(1);
  });

  it('without the extra sale the same plan reaches the market and the market pays: no failure, nothing to learn', () => {
    const { w, commits } = run(false);
    expect(failuresOf(w)).toEqual([]);
    expect(w.state.get('order', 'm/15/n/0/1')).toMatchObject({ status: 'completed', resultTick: '20' });
    // the think at T = 20 sees the market itself: the belief is refreshed
    const at20 = commits.find((c) => c.record.tickAfter === '20')!;
    const seen = at20.record.control.find((ch) => ch.table === 'belief' && indepC1(ch.key) === indepC1(['n/0/1', 's/0']))!;
    expect((seen.after as { seenAt: string }).seenAt).toBe('20');
  });
});

describe('reserved "sys/" principals (profile v2 §6, phase1-rules-m2 §11)', () => {
  it('a principals key starting with "sys/" is INVALID_PARAMS for g1 and g2', () => {
    expect(() => makeWorldEnv(G1_SEED, paramsWith({ principals: { 'sys/me': ['A'] } }))).toThrow(InvalidParamsError);
    expect(() => makeWorldEnv(G2_SEED, g2With({ principals: { 'sys/mind': ['n/0/0'] } }))).toThrow(InvalidParamsError);
    expect(() => makeWorldEnv(G2_SEED, g2With({ principals: { sys: ['n/0/0'], 'sysop/x': ['n/0/1'] } }))).not.toThrow();
  });

  it('acceptance from a "sys/" principal is NOT_AVAILABLE (after the structural check), whatever it names', () => {
    const g1 = new World();
    expect(g1.accept('sys/mind', K1).code).toBe('NOT_AVAILABLE');
    expect(g1.accept('sys/router', cancel('c', 'k1')).code).toBe('NOT_AVAILABLE');
    expect(g1.accept('sys/x', '{').code).toBe('INVALID_DECLARATION');
    const g2 = new G2World(G2_PARAMS);
    expect(g2.accept('sys/mind', g2Command('k', 'n/0/1', 99, g2Stage(0, work('0,0')))).code).toBe('NOT_AVAILABLE');
    expect(g2.state.size('inbox')).toBe(0);
  });
});

describe('switching rules in a world of busy NPCs (phase1-rules-m2 §11)', () => {
  const w = new G2World(G2_PARAMS);
  w.tick(10); // nine NPCs are busy with mind orders at T = 10 on G2 v4
  const before = w.state;
  const live = before.rows('order').filter((o) => o.status === 'pending' || o.status === 'waiting');

  it('live mind orders do not block the switch; it cancels them all in the same commit', () => {
    expect(live.length).toBeGreaterThan(3);
    expect(live.every((o) => o.issuer[0] === 'sys/mind')).toBe(true);
    const result = w.switchRules(RULES_R14V2);
    expect(result.code).toBe('RULES_SWITCHED');
    if (result.code !== 'RULES_SWITCHED') return;
    const c = result.commit;
    expect(c.record).toMatchObject({ kind: 'rules', tickBefore: '10', tickAfter: '10', executed: [], deltas: [], input: { rules: RULES_R14V2 } });
    expect(c.stateChanges).toEqual([]);
    for (const o of live) {
      expect(w.state.get('order', o.orderId)).toEqual({ ...o, status: 'cancelled', reason: 'RULES_SWITCHED', resultTick: '10' });
      expect(w.state.get('mind', o.actorId)!.thinkAt).toBe('11');
    }
    const cancelledJobs = c.record.control.filter((ch) => ch.table === 'job');
    expect(cancelledJobs).toHaveLength(live.length); // one pending stage job per live order
    for (const ch of cancelledJobs) expect([(ch.before as any).status, (ch.after as any).status, (ch.after as any).outcome]).toEqual(['pending', 'cancelled', null]);
    expect(w.state.liveOrderCount()).toBe(0);
    expectIndexesMatchRows(w.state);
  });

  it('at the next tick those NPCs think again under the new bundle', () => {
    const [c] = w.tick();
    const created = c!.record.control.filter((ch) => ch.table === 'order' && ch.before === null).map((ch) => (ch.after as any).actorId as string);
    const rethought = c!.record.control.filter((ch) => ch.table === 'mind').map((ch) => ch.key as string);
    for (const o of live) expect(rethought).toContain(o.actorId);
    expect(created.length).toBeGreaterThan(0);
    w.tick(5);
    const deltas = w.commits.slice(-6).flatMap((x) => x.deltas);
    expect(deltas.length).toBeGreaterThan(0);
    for (const d of deltas) expect(d.rules).toBe(RULES_R14V2);
  });

  it('a principal order still blocks the switch (NOT_QUIESCENT)', () => {
    const x = new G2World(G2_PARAMS);
    x.tick(3);
    x.mustAccept('pA', g2Command('k', 'n/0/0', 99, g2Stage(0, work('0,0')), g2Stage(5, work('0,0'))));
    expect(x.switchRules(RULES_R14V2).code).toBe('NOT_QUIESCENT');
  });
});

// ---------------------------------------------------------------------------
// Simulation (no commit records) gives the roots of the sealed path
// ---------------------------------------------------------------------------

describe('simulate: the same rows as sealed ticks, without commit records', () => {
  it('on the G2 fixture, at every day boundary of ten days', () => {
    const env = makeWorldEnv(G2_SEED, G2_PARAMS, testRegistry());
    let sealed = genesis(env).state;
    let simulated = sealed;
    for (let day = 1; day <= 10; day++) {
      for (let i = 0; i < 144; i++) sealed = tick(sealed, env).state;
      simulated = simulate(simulated, env, 144n);
      expect([simulated.stateRoot, simulated.controlRoot]).toEqual([sealed.stateRoot, sealed.controlRoot]);
    }
    expect(indepC1(simulated.dump())).toBe(indepC1(sealed.dump()));
    expect(simulated.recomputeRoots()).toEqual({ stateRoot: sealed.stateRoot, controlRoot: sealed.controlRoot });
    simulated.assertIndexesConsistent();
    expect(simulated.commitNo).toBe(0n); // no commit was made
  }, 600_000);

  it('on random small worlds, after the history, for a few odd lengths', () => {
    fc.assert(
      fc.property(g2ScenarioArb, fc.integer({ min: 1, max: 30 }), (scenario, n) => {
        const run = driveG2(scenario);
        let sealed = run.state;
        for (let i = 0; i < n; i++) sealed = tick(sealed, run.env).state;
        const simulated = simulate(run.state, run.env, BigInt(n));
        expect([simulated.stateRoot, simulated.controlRoot]).toEqual([sealed.stateRoot, sealed.controlRoot]);
      }),
      fcParams(25),
    );
  }, 600_000);
});

// ---------------------------------------------------------------------------
// §9 determinism over a world-year: G2, ticksPerDay 144, 51,840 ticks, no principal acting
// ---------------------------------------------------------------------------

function ledgerBalanced(state: WorldState): boolean {
  for (const l of state.rows('ledger')) {
    let total = 0n;
    for (const b of state.rows('balance')) if (b.resource === l.resource) total += BigInt(b.qty);
    const want = BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear) - BigInt(l.sinks.build);
    if (total !== want) return false;
  }
  return true;
}

describe('§9 determinism: G2 without principals, a world-year sealed and simulated (phase1-rules-m3 §10, phase1-rules-m4 §11)', () => {
  // With the published depth (phase1-rules-m3 §4, §11) NPCs no longer retry sales to a market
  // without coin every tick: a G2 world-year (g2 v5 / r14, with populations, taxes and rumours) makes
  // some 3,000–5,000 orders (M4: about 4,800; M5a: about 3,200); a sealed year takes about 30–40 s, a simulated one about 17 s.
  // `MW_YEAR_DAYS` shortens both runs for quick local checks.
  const days = Number(process.env['MW_YEAR_DAYS'] ?? '360');
  const every = days >= 30 ? 30 : days;
  /** Roots of the simulated run of the first test, every `every` days. */
  const simulatedRoots: string[] = [];

  it(`the sealed path and an independent simulated run agree every ${String(every)} days; the ledger balances at every day boundary (${String(days)} days)`, () => {
    const params: G2Params = G2_PARAMS;
    expect(params.calendar.ticksPerDay).toBe('144');
    const env = makeWorldEnv(G2_SEED, JSON.parse(JSON.stringify(params)) as G2Params, testRegistry());
    const envAgain = makeWorldEnv(G2_SEED, JSON.parse(JSON.stringify(params)) as G2Params, testRegistry());
    let sealed = genesis(env).state;
    let simulated = genesis(envAgain).state;
    let simulatedDay = 0;
    for (let day = 1; day <= days; day++) {
      for (let i = 0; i < 144; i++) sealed = tick(sealed, env).state;
      expect(ledgerBalanced(sealed), `ledger on day ${String(day)}`).toBe(true);
      if (day % every === 0 || day === days) {
        simulated = simulate(simulated, envAgain, BigInt(144 * (day - simulatedDay)));
        simulatedDay = day;
        expect([simulated.stateRoot, simulated.controlRoot], `day ${String(day)}`).toEqual([sealed.stateRoot, sealed.controlRoot]);
        simulatedRoots.push(`${simulated.stateRoot} ${simulated.controlRoot}`);
      }
    }
    expect(sealed.head().tick).toBe(String(144 * days));
    expect(BigInt(sealed.head().commitNo)).toBe(BigInt(144 * days));
    expect(sealed.size('order')).toBeGreaterThan(0);
    expect(sealed.size('inbox')).toBe(0); // no principal acted
    // no retry loop: MARKET_EMPTY stays a minority (in M3 it ended 99 % of some 690,000 orders; with the M4
    // round-2 rules about 7 %, with M5a about 0.7 % of the year's orders fail so, mostly NPCs selling after another has just
    // emptied the same market in the same tick)
    const orders = sealed.rows('order');
    const empty = orders.filter((o) => o.reason === 'MARKET_EMPTY').length;
    expect(empty * 4 < orders.length).toBe(true);
  }, 600_000);

  it(`a second independent simulated run reaches the same roots every ${String(every)} days`, () => {
    expect(simulatedRoots.length).toBeGreaterThan(0);
    const env = makeWorldEnv(G2_SEED, JSON.parse(JSON.stringify(G2_PARAMS)) as G2Params, testRegistry());
    let state = genesis(env).state;
    const roots: string[] = [];
    let at = 0;
    for (let day = every; at < days; day = Math.min(day + every, days)) {
      state = simulate(state, env, BigInt(144 * (day - at)));
      at = day;
      expect(ledgerBalanced(state)).toBe(true);
      roots.push(`${state.stateRoot} ${state.controlRoot}`);
    }
    expect(roots).toEqual(simulatedRoots);
  }, 600_000);
});

// ---------------------------------------------------------------------------
// phase2-rules-m4 §3–§4: crafting to sell (A, K), buying the materials (A2), spendable (R)
// ---------------------------------------------------------------------------

describe('crafting to sell, buying materials and spendable coin on hand-built views (phase2-rules-m4 §3, §4)', () => {
  // default asks: tools 30 (bid 27), wood 4 (bid 3), ore 6 (bid 5); M = 27 − 2·3 − 5 = 16, S = min(600, 320) = 320
  const here = { settlementId: 's/0', x: 2, y: 2 };
  const terms = (p: ViewPatch, k: MindConstants = K) => {
    const v = view(p);
    return craftSaleOf(v, k, beliefsAfter(v));
  };
  const cands = (p: ViewPatch, k: MindConstants = K) => {
    const v = view(p);
    return candidatesOf(v, searchWindow(v).dist, k, beliefsAfter(v));
  };
  const keys = (p: ViewPatch, k: MindConstants = K): string[] => cands(p, k).map((c) => c.key);
  const R100: MindConstants = { ...K, keepCoin: 100n };

  it('bestBid counts only markets that buy (bidDepth ≥ 1); mt is the first in settlementId order at the highest bid', () => {
    const two = [
      { ...here, settlementId: 's/1' },
      { settlementId: 's/0', x: 4, y: 2 },
    ];
    expect(terms({ holdings: { tools: '1' }, beliefs: two })).toEqual({ bestBid: { ore: 5n, tools: 27n, wood: 3n }, mt: 's/0', open: true, M: 16n, S: 320n, spendable: 0n });
    // a dearer market that does not buy tools is ignored; one that does becomes mt
    expect(terms({ holdings: { tools: '1' }, beliefs: [here, { settlementId: 's/1', x: 4, y: 2, prices: { tools: '40' }, bidDepth: { tools: '0' } }] })).toMatchObject({ mt: 's/0', M: 16n });
    expect(terms({ holdings: { tools: '1' }, beliefs: [here, { settlementId: 's/1', x: 4, y: 2, prices: { tools: '40' } }] })).toMatchObject({ mt: 's/1', M: 36n - 11n, S: 500n });
    // nobody buys tools: no mt, not open, M = S = 0
    expect(terms({ holdings: { tools: '1' }, beliefs: [{ ...here, bidDepth: { tools: '0' } }] })).toMatchObject({ mt: null, open: false, M: 0n, S: 0n });
  });

  it('K: open while tools − keep[tools] < bidDepth_b(mt, tools), compared as signed integers; tools 0 is never open', () => {
    expect(terms({ holdings: { tools: '3' }, beliefs: [{ ...here, bidDepth: { tools: '2' } }] })).toMatchObject({ open: false, M: 0n, S: 0n });
    expect(terms({ holdings: { tools: '2' }, beliefs: [{ ...here, bidDepth: { tools: '2' } }] })).toMatchObject({ open: true, M: 16n });
    expect(terms({ holdings: { tools: '1' }, beliefs: [{ ...here, bidDepth: { tools: '1' } }] }, { ...K, keep: { ...K.keep, tools: 2n } })).toMatchObject({ open: true });
    expect(terms({ holdings: { tools: '0' }, beliefs: [here] })).toMatchObject({ mt: 's/0', open: false, M: 0n });
  });

  it('S = min(600, 20 × M) for M ≥ 1, else 0 (M may be negative while open)', () => {
    expect(terms({ holdings: { tools: '1' }, beliefs: [{ ...here, prices: { tools: '60' } }] })).toMatchObject({ M: 54n - 11n, S: 600n });
    expect(terms({ holdings: { tools: '1' }, beliefs: [{ ...here, prices: { tools: '12' } }] })).toMatchObject({ open: true, M: -1n, S: 0n });
  });

  it('chop and mine: Nw / No are 400 for an own tool (tools 0), S for one to sell (tools ≥ 1), 0 when the material is there', () => {
    const sites = [
      { x: 3, y: 2, kind: 'woodlot', avail: 5 },
      { x: 1, y: 2, kind: 'mine', avail: 5 },
    ];
    const u = (p: ViewPatch, key: string): bigint => {
      const c = cands(p).find((x) => x.key === key)!;
      const W = desiresOf(view(p)).W;
      return c.utility - (W / 2n - 15n); // the N term (d = c = 0, one step)
    };
    expect([u({ sites, beliefs: [here], holdings: { tools: '1' } }, 'chop:3,2'), u({ sites, beliefs: [here], holdings: { tools: '1' } }, 'mine:1,2')]).toEqual([320n, 320n]);
    expect([u({ sites, beliefs: [here] }, 'chop:3,2'), u({ sites, beliefs: [here] }, 'mine:1,2')]).toEqual([400n, 400n]);
    expect(u({ sites, beliefs: [here], holdings: { tools: '1', wood: '2' } }, 'chop:3,2')).toBe(0n);
    // closed by K: no push
    expect(u({ sites, beliefs: [{ ...here, bidDepth: { tools: '0' } }], holdings: { tools: '1' } }, 'chop:3,2')).toBe(0n);
  });

  it('craftsell:x,y when M ≥ 1, wood ≥ 2 and ore ≥ 1: U = 200 + S − stepCost × dist, CRAFT tools, chosen over rest', () => {
    const p: ViewPatch = { holdings: { tools: '1', wood: '2', ore: '1', grain: '5' }, beliefs: [here], centres: [{ x: 3, y: 2 }] };
    expect(cands(p).find((c) => c.key === 'craftsell:3,2')).toMatchObject({ utility: 200n + 320n - 15n, op: { kind: 'CRAFT', recipe: 'tools' }, goal: '3,2', route: 'window' });
    expect(decide(view(p), K)).toMatchObject({ kind: 'act', key: 'craftsell:3,2', utility: 505n });
    // not without materials, not when closed by K, not when M < 1, never with tools 0 (that is r9's craft)
    expect(keys({ ...p, holdings: { tools: '1', wood: '1', ore: '1' } })).not.toContain('craftsell:3,2');
    expect(keys({ ...p, holdings: { tools: '2', wood: '2', ore: '1' }, beliefs: [{ ...here, bidDepth: { tools: '1' } }] })).not.toContain('craftsell:3,2');
    expect(keys({ ...p, beliefs: [{ ...here, prices: { tools: '12' } }] })).not.toContain('craftsell:3,2');
    expect(keys({ ...p, holdings: { tools: '0', wood: '2', ore: '1' } })).toEqual(expect.arrayContaining(['craft:3,2']));
    expect(keys({ ...p, holdings: { tools: '0', wood: '2', ore: '1' } })).not.toContain('craftsell:3,2');
  });

  it('buymat:r:s: Ms = bestBid(tools) − 2·ask(wood) − ask(ore); q = min(maxTradeQty, askDepth, spendable div ask) ≥ lack', () => {
    // Ms = 27 − 8 − 6 = 13: U = 200 + 260 − 0; wood q = min(10, 99, 30 div 4) = 7, ore q = min(10, 99, 30 div 6) = 5
    const p: ViewPatch = { holdings: { tools: '1', coin: '30' }, beliefs: [here] };
    const got = cands(p).filter((c) => c.key.startsWith('buymat:'));
    expect(got.map((c) => [c.key, c.utility, c.op, c.goal, c.route])).toEqual([
      ['buymat:wood:s/0', 460n, { kind: 'BUY', resource: 'wood', qty: '7' }, '2,2', 'map'],
      ['buymat:ore:s/0', 460n, { kind: 'BUY', resource: 'ore', qty: '5' }, '2,2', 'map'],
    ]);
    // q = lack − 1: none; q = lack: there (wood lacks 2 at ask 4)
    expect(keys({ holdings: { tools: '1', coin: '4', ore: '1' }, beliefs: [here] })).not.toContain('buymat:wood:s/0');
    expect(keys({ holdings: { tools: '1', coin: '8', ore: '1' }, beliefs: [here] })).toContain('buymat:wood:s/0');
    expect(keys({ holdings: { tools: '1', coin: '30', wood: '1', ore: '1' }, beliefs: [here] })).toContain('buymat:wood:s/0'); // lack 1
    expect(keys({ holdings: { tools: '1', coin: '30' }, beliefs: [{ ...here, askDepth: { wood: '1' } }] })).not.toContain('buymat:wood:s/0');
    // spendable: coin exactly keep.coin leaves 0
    expect(keys({ holdings: { tools: '1', coin: '100' }, beliefs: [here] }, R100).filter((k) => k.startsWith('buymat:'))).toEqual([]);
    expect(keys({ holdings: { tools: '1', coin: '106' }, beliefs: [here] }, R100).filter((k) => k.startsWith('buymat:'))).toEqual(['buymat:ore:s/0']);
    // open with M < 1 (wood dear at s/1) still buys where the materials are cheap: Ms(s/0) = 13, Ms(s/1) = 27 − 40 − 6 < 1
    const dearWood = { holdings: { tools: '1', coin: '30' }, beliefs: [here, { settlementId: 's/1', x: 4, y: 2, prices: { wood: '20' } }] };
    expect(terms(dearWood)).toMatchObject({ open: true, M: 27n - 36n - 5n });
    expect(keys(dearWood).filter((k) => k.startsWith('buymat:'))).toEqual(['buymat:wood:s/0', 'buymat:ore:s/0']);
    // not open, or nothing lacking: none
    expect(keys({ holdings: { tools: '0', coin: '30' }, beliefs: [here] }).filter((k) => k.startsWith('buymat:'))).toEqual([]);
    expect(keys({ holdings: { tools: '1', coin: '30', wood: '2', ore: '1' }, beliefs: [here] }).filter((k) => k.startsWith('buymat:'))).toEqual([]);
  });

  it('trade:r:s:u spends only spendable = max(0, coin − keep.coin); buygrain and buytools still use coin', () => {
    const trade = (coin: string): PerceptionView =>
      view({
        traits: { diligence: '9' },
        mapWidth: 12,
        // a tool and the materials: nothing to buy for crafting, and buytools is out
        holdings: { coin, grain: '5', tools: '1', wood: '2', ore: '1' },
        beliefs: [
          { settlementId: 's/0', x: 2, y: 2, prices: { wood: '2' } },
          { settlementId: 's/1', x: 9, y: 2, prices: { wood: '20' } },
        ],
      });
    // spendable 10: q = min(10, 10 div 2) = 5, U = 100 + 5·16·5 − 15·7 = 395 (with coin 110; coin itself would allow 10)
    expect(decide(trade('110'), R100)).toMatchObject({ key: 'trade:wood:s/0:s/1', utility: 395n });
    const none = trade('100');
    expect(candidatesOf(none, new Map(), R100, beliefsAfter(none)).map((c) => c.key).filter((k) => k.startsWith('trade:'))).toEqual([]);
    // buygrain (grain < 3) and buytools (tools 0) are not limited by the reserve
    const poor = view({ holdings: { coin: '100', grain: '0' }, beliefs: [here] });
    expect(candidatesOf(poor, new Map(), R100, beliefsAfter(poor)).map((c) => c.key)).toEqual(expect.arrayContaining(['buygrain:s/0', 'buytools:s/0']));
  });

  it('a carrier with a possible sale has its committed sale only: no craftsell, buymat or boosted chop (phase1-rules-m4 §8b)', () => {
    const v = view({
      holdings: { tools: '1', wood: '2', ore: '1', coin: '30', grain: '5' },
      beliefs: [here, { settlementId: 's/1', x: 4, y: 2 }],
      centres: [{ x: 2, y: 2 }],
      sites: [{ x: 3, y: 2, kind: 'woodlot', avail: 5 }],
      intent: { resource: 'wood', from: 's/0', to: 's/1', untilTick: '99' },
    });
    expect(candidatesOf(v, searchWindow(v).dist, K, beliefsAfter(v)).map((c) => c.key)).toEqual(['sell:wood:s/1']);
  });
});
