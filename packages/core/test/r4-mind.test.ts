// Rule bundle r4's minds (phase1-rules-m2 §5, §6, §9): the Controller on
// hand-built perception views, the perception boundary as a property, the
// think phase and mind orders in running worlds, and the in-memory simulation.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  InvalidParamsError,
  RULES_R4_DIGEST,
  decide,
  desiresOf,
  genesis,
  makeWorldEnv,
  mindConstants,
  perceive,
  rootCost,
  simulate,
  stageCost,
  testRegistry,
  thinkPhase,
  tick,
} from '../src/index.ts';
import type { CommitBundle, G2Env, G2Params, MindConstants, PerceptionView, StateDraft, WorldState } from '../src/index.ts';
import { G2World, G2_PARAMS, G2_SEED, RULES_R4V2, T_PARAMS, g2Command, g2Stage, g2With, work } from './g2-helpers.ts';
import { driveG2, g2ScenarioArb } from './g2-history.ts';
import { G1_SEED, K1, World, cancel, expectIndexesMatchRows, expectRootsConsistent, indepC1, indepH, paramsWith } from './helpers.ts';
import { fcParams } from './history.ts';

// ---------------------------------------------------------------------------
// The Controller on hand-built views (§6.3–§6.7)
// ---------------------------------------------------------------------------

const K: MindConstants = {
  seed: G2_SEED,
  rulesDigest: RULES_R4_DIGEST,
  sightRadius: 2n,
  maxStages: 8n,
  ticksPerStep: 2n,
  ticksPerDay: 4n,
  restTicks: 36n,
  tickBudget: 128n,
  rootBudget: 128n,
  maxSpanTicks: 64n,
};

type ViewPatch = {
  holdings?: Partial<PerceptionView['holdings']>;
  vital?: Partial<PerceptionView['vital']>;
  traits?: Partial<PerceptionView['traits']>;
  walls?: string[];
  sites?: { x: number; y: number; kind: string; avail: number }[];
  centres?: { x: number; y: number }[];
  tick?: string;
};

/** A 5 x 5 window around (2, 2), all plains unless walled off. */
function view(p: ViewPatch = {}): PerceptionView {
  const walls = new Set(p.walls ?? []);
  const cells = [];
  for (let y = 0; y <= 4; y++) {
    for (let x = 0; x <= 4; x++) {
      const key = `${String(x)},${String(y)}`;
      cells.push({ x: String(x), y: String(y), terrain: walls.has(key) ? 'water' : 'plains', passable: !walls.has(key) });
    }
  }
  return {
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
    expect(d).toEqual({ kind: 'rest', key: 'rest', utility: 100n + 200n + 450n, thinkAt: '46', truncatedFrom: null });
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

describe('ties are broken by draw64("mind", C1([actorId, T, key])) under the active rules digest (§6.6)', () => {
  const draw = (k: MindConstants, tickText: string, key: string): bigint =>
    BigInt(`0x${indepH('draw-v1', k.seed, k.rulesDigest, 'mind', indepC1(['n/0/1', tickText, key]), tickText, '0').slice(0, 16)}`);

  it('two fields at the same distance: the smaller draw wins, at every tick and under each digest', () => {
    let left = 0;
    for (let t = 1; t <= 40; t++) {
      for (const rulesDigest of [RULES_R4_DIGEST, indepH('rules-v1', { id: 'r4', version: '2' })]) {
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
 * Change every row the NPC must not perceive (§6.2): other actors' balances,
 * vitals, positions, npc rows and minds; sites outside its window; the ledger;
 * other actors' orders.
 */
function changeOutside(state: WorldState, env: G2Env, actorId: string, T: bigint, r: (n: number) => number): WorldState {
  const v = perceive(state, env, actorId, T);
  const inWindow = new Set(v.cells.map((c) => `${c.x},${c.y}`));
  const passable = state.rows('cell').filter((c) => c.passable);
  const draft = state.edit();
  for (const b of state.rows('balance')) if (b.actorId !== actorId) draft.put('balance', [b.actorId, b.resource], { ...b, qty: String(r(40)) });
  for (const x of state.rows('vital')) if (x.actorId !== actorId) draft.put('vital', x.actorId, { ...x, hunger: String(r(4)), fatigue: String(r(4)) });
  for (const b of state.rows('body')) {
    if (b.actorId === actorId) continue;
    const c = passable[r(passable.length)]!;
    draft.put('body', b.actorId, { ...b, x: c.x, y: c.y });
  }
  for (const n of state.rows('npc')) if (n.actorId !== actorId) draft.put('npc', n.actorId, { ...n, traits: { caution: String(r(10)), diligence: String(r(10)), thrift: String(r(10)) } });
  for (const m of state.rows('mind')) if (m.actorId !== actorId) draft.put('mind', m.actorId, { ...m, thinkAt: String(r(50)) });
  for (const s of state.rows('site')) if (!inWindow.has(`${s.x},${s.y}`)) draft.put('site', `${s.x},${s.y}`, { ...s, stock: String(r(5)), asOfDay: '0' });
  for (const l of state.rows('ledger')) draft.put('ledger', l.resource, { ...l, genesis: String(r(1000)), sinks: { ...l.sinks, eat: String(r(1000)) } });
  for (const o of state.rows('order')) if (o.actorId !== actorId) draft.put('order', o.orderId, { ...o, budgetUsed: String(r(99)), expiresTick: String(r(99)) });
  return draft.build();
}

/** The mind order (and its first job, without the world-wide enqueueSeq) and mind row the think phase writes for `actorId`. */
function thoughtOf(state: WorldState, env: G2Env, actorId: string, T: bigint): string {
  const draft: StateDraft = state.edit();
  let seq = 1000n;
  thinkPhase(draft, env, T, RULES_R4_DIGEST, () => (seq += 1n).toString());
  const orderId = `m/${T.toString()}/${actorId}`;
  const job = draft.get('job', `${orderId}/0`);
  return indepC1({
    order: draft.get('order', orderId) ?? null,
    job: job === undefined ? null : { ...job, enqueueSeq: '-' },
    mind: draft.get('mind', actorId) ?? null,
  });
}

describe('§9 the perception boundary: rows outside the view cannot change what an NPC decides', () => {
  it('property: two states that differ only outside an NPC\'s view give the same view, the same decision and the same mind order', () => {
    let decisionsChangedByOwnRows = 0;
    fc.assert(
      fc.property(g2ScenarioArb, fc.nat(), (scenario, mutationSeed) => {
        const run = driveG2(scenario);
        const env = run.env as G2Env;
        const T = BigInt(run.state.head().tick) + 1n;
        for (const actorId of ['n/0/3', 'n/1/3']) {
          const s1 = readyToThink(run.state, actorId, T);
          const s2 = changeOutside(s1, env, actorId, T, rng(mutationSeed));
          expect(s2.stateRoot).not.toBe(s1.stateRoot); // something really changed
          const v1 = perceive(s1, env, actorId, T);
          expect(indepC1(perceive(s2, env, actorId, T))).toBe(indepC1(v1));
          const k = mindConstants(env, RULES_R4_DIGEST);
          expect(decide(perceive(s2, env, actorId, T), k)).toEqual(decide(v1, k));
          expect(thoughtOf(s2, env, actorId, T)).toBe(thoughtOf(s1, env, actorId, T));
          // guard against a vacuous property: the NPC's own rows do matter
          const fed = s1.edit();
          fed.put('vital', actorId, { ...s1.get('vital', actorId)!, hunger: '0', fatigue: '9' });
          if (decide(perceive(fed.build(), env, actorId, T), k).key !== decide(v1, k).key) decisionsChangedByOwnRows += 1;
        }
      }),
      fcParams(40),
    );
    expect(decisionsChangedByOwnRows).toBeGreaterThan(0);
  }, 240_000);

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
    expect(Object.keys(v).sort()).toEqual(['actorId', 'cells', 'centres', 'day', 'holdings', 'home', 'position', 'season', 'sites', 'tick', 'traits', 'vital']);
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
    expect(w.state.rows('mind')).toEqual([{ actorId: thinker, thinkAt: '1' }]);
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([]);
    expect(c!.deltas).toEqual([]);
    expect(c!.stateChanges).toEqual([]);
    const tables = c!.record.control.map((ch) => ch.table);
    const mind = w.state.get('mind', thinker)!;
    const order = w.state.get('order', `m/1/${thinker}`);
    if (order === undefined) {
      // it chose to rest
      expect(tables.sort()).toEqual(['clock', 'mind']);
      expect(mind.thinkAt).toBe('37');
      return;
    }
    expect(tables.sort()).toEqual(['clock', 'counters', 'job', 'mind', 'order']);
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
    expect(decide(v, { ...K, tickBudget: 3n })).toEqual({ kind: 'rest', key: 'rest', utility: 1090n, thinkAt: '46', truncatedFrom: 'harvest:4,2' });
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
  w.tick(30);
  const before = w.state;
  const live = before.rows('order').filter((o) => o.status === 'pending' || o.status === 'waiting');

  it('live mind orders do not block the switch; it cancels them all in the same commit', () => {
    expect(live.length).toBeGreaterThan(3);
    expect(live.every((o) => o.issuer[0] === 'sys/mind')).toBe(true);
    const result = w.switchRules(RULES_R4V2);
    expect(result.code).toBe('RULES_SWITCHED');
    if (result.code !== 'RULES_SWITCHED') return;
    const c = result.commit;
    expect(c.record).toMatchObject({ kind: 'rules', tickBefore: '30', tickAfter: '30', executed: [], deltas: [], input: { rules: RULES_R4V2 } });
    expect(c.stateChanges).toEqual([]);
    for (const o of live) {
      expect(w.state.get('order', o.orderId)).toEqual({ ...o, status: 'cancelled', reason: 'RULES_SWITCHED', resultTick: '30' });
      expect(w.state.get('mind', o.actorId)!.thinkAt).toBe('31');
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
    for (const d of deltas) expect(d.rules).toBe(RULES_R4V2);
  });

  it('a principal order still blocks the switch (NOT_QUIESCENT)', () => {
    const x = new G2World(G2_PARAMS);
    x.tick(3);
    x.mustAccept('pA', g2Command('k', 'n/0/0', 99, g2Stage(0, work('0,0')), g2Stage(5, work('0,0'))));
    expect(x.switchRules(RULES_R4V2).code).toBe('NOT_QUIESCENT');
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
  }, 240_000);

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
  }, 240_000);
});

// ---------------------------------------------------------------------------
// §9 determinism over a world-year: G2, ticksPerDay 144, 51,840 ticks, no principal acting
// ---------------------------------------------------------------------------

function ledgerBalanced(state: WorldState): boolean {
  for (const l of state.rows('ledger')) {
    let total = 0n;
    for (const b of state.rows('balance')) if (b.resource === l.resource) total += BigInt(b.qty);
    const want = BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear);
    if (total !== want) return false;
  }
  return true;
}

describe('§9 determinism: a world-year of G2 without principals', () => {
  const days = Number(process.env['MW_YEAR_DAYS'] ?? '360');

  it(`the sealed path and an independent simulated run agree at every 30th day; the ledger balances at every day boundary (${String(days)} days)`, () => {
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
      if (day % 30 === 0 || day === days) {
        simulated = simulate(simulated, envAgain, BigInt(144 * (day - simulatedDay)));
        simulatedDay = day;
        expect([simulated.stateRoot, simulated.controlRoot], `day ${String(day)}`).toEqual([sealed.stateRoot, sealed.controlRoot]);
      }
    }
    expect(sealed.head().tick).toBe(String(144 * days));
    expect(BigInt(sealed.head().commitNo)).toBe(BigInt(144 * days));
    expect(sealed.size('order')).toBeGreaterThan(0);
    expect(sealed.size('inbox')).toBe(0); // no principal acted
  }, 900_000);
});
