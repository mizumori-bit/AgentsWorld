// Random g2 histories: generators and a driver (ledger property, purity, replay, verify).
//
// Worlds are small (16 x 12, two settlements of four people) with short days and
// seasons, so that random histories cross many day boundaries and seasons, deplete
// sites, wear tools out and starve people. Three people per settlement are driven
// by the principals pA, pB, pC; the fourth (n/0/3, n/1/3) is internal and thinks
// for itself (phase1-rules-m2 §6), so mind orders mix with principal orders.
// Actions are resolved against the live world by the driver so that a useful
// share of the WORK / CRAFT ops can succeed.
import fc from 'fast-check';
import { RULES_R2_DIGEST, RULES_R7V2_DIGEST, RULES_R7_DIGEST, accept, g2Layout, genesis, makeWorldEnv, switchRules, testRegistry, tick } from '../src/index.ts';
import type { CommitBundle, G2Params, WorldEnv, WorldState } from '../src/index.ts';
import { g2With, movesAlong, pathTo } from './g2-helpers.ts';
import type { G2CommandJson, G2OpJson, G2StageJson } from './g2-helpers.ts';
import { cancel } from './helpers.ts';
import type { CancelJson } from './helpers.ts';

const SMALL = g2With({
  map: { width: '16', height: '12', lattice: '4' },
  settlements: { count: '2', radius: '2', minSpacing: '5' },
  npcsPerSettlement: '4',
  principals: { pA: ['n/0/0', 'n/0/1'], pB: ['n/1/0', 'n/1/1'], pC: ['n/0/2', 'n/1/2'] },
});

/** Seeds for which the small map places both settlements (found once, by trying). */
export const G2_SMALL_SEEDS: readonly string[] = (() => {
  const out: string[] = [];
  for (let n = 0; n < 200 && out.length < 6; n++) {
    const seed = n.toString(16).padStart(64, '0');
    try {
      g2Layout(seed, SMALL);
      out.push(seed);
    } catch {
      // placement refused for this seed
    }
  }
  if (out.length < 3) throw new Error('too few seeds place the settlements of the small test map');
  return out;
})();

const PRINCIPALS = ['pA', 'pB', 'pC', 'pX'] as const;
const OWN: { readonly [p: string]: readonly string[] } = { pA: ['n/0/0', 'n/0/1'], pB: ['n/1/0', 'n/1/1'], pC: ['n/0/2', 'n/1/2'], pX: ['n/0/0'] };
const ACTORS = ['n/0/0', 'n/0/1', 'n/0/2', 'n/1/0', 'n/1/1', 'n/1/2', 'n/0/3', 's/0', 's/1'];
const RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood', 'wood', 'ore', 'gold'];

const small = (min: number, max: number): fc.Arbitrary<string> => fc.integer({ min, max }).map(String);

export const g2ParamsArb: fc.Arbitrary<G2Params> = fc
  .record({
    ticksPerDay: fc.constantFrom(1, 2, 2, 3),
    daysPerSeason: fc.constantFrom(1, 2),
    seasons: fc.constantFrom(2, 3),
    growingMask: fc.nat({ max: 7 }),
    grain: small(0, 3),
    coin: small(0, 4),
    toolsEvery: small(1, 3),
    fieldCap: small(0, 8),
    fieldGrowth: small(0, 3),
    timberCap: small(0, 6),
    timberGrowth: small(0, 2),
    oreMin: small(0, 3),
    oreSpan: small(1, 3),
    yieldField: small(0, 4),
    yieldWood: small(0, 4),
    yieldOre: small(0, 3),
    toolBonus: small(0, 3),
    toolLife: small(1, 3),
    hungerMax: small(1, 3),
    sightRadius: small(1, 4),
    ticksPerStep: small(1, 2),
    restTicks: small(1, 6),
    fatigueRecovery: small(0, 2),
    tickBudget: fc.constantFrom('12', '20', '128', '128'),
    maxAdmissionsPerPrincipalPerTick: fc.constantFrom('2', '4'),
    maxLiveOrdersPerPrincipal: fc.constantFrom('3', '16'),
    // phase1-rules-m3 §2
    stepCost: fc.constantFrom('0', '15', '15', '40'),
    marketCoin: fc.constantFrom('0', '20', '200', '200'),
    pricing: fc.constantFrom('fixture' as const, 'fixture' as const, 'tight' as const),
    bidPerMille: fc.constantFrom('500', '900', '1000'),
    maxTradeQty: fc.constantFrom('1', '4', '10'),
    keep: fc.record({ grain: small(0, 8), ore: small(0, 2), tools: small(0, 1), wood: small(0, 3) }),
    // phase1-rules-m4 §2: populations that may go hungry within a few days, tax, rumour speed
    population: fc.record({
      start: fc.constantFrom('0', '5', '30', '100'),
      grainPerMille: fc.constantFrom('0', '40', '500', '1000'),
      workPerMille: fc.constantFrom('0', '60', '500', '1000'),
      toolWearPerMille: fc.constantFrom('0', '5', '200'),
      woodPerBirth: fc.constantFrom('0', '1', '5'),
      birthPerMille: fc.constantFrom('0', '100', '500'),
      birthEveryDays: fc.constantFrom('1', '2', '30'),
      starveDays: fc.constantFrom('1', '2', '3'),
      deathPerMille: fc.constantFrom('0', '50', '300'),
      migrateDays: fc.constantFrom('1', '2', '5'),
      migratePerMille: fc.constantFrom('0', '100', '500'),
    }),
    tax: fc.record({ head: fc.constantFrom('0', '1', '3'), wealthPerMille: fc.constantFrom('0', '20', '500', '1000') }),
    cellsPerDay: fc.constantFrom('1', '3', '10'),
  })
  .map((p) =>
    g2With(
      {
        calendar: { ticksPerDay: String(p.ticksPerDay), daysPerSeason: String(p.daysPerSeason), daysPerYear: String(p.daysPerSeason * p.seasons) },
        start: { grain: p.grain, coin: p.coin, toolsEvery: p.toolsEvery },
        laws: {
          fieldCap: p.fieldCap,
          fieldGrowth: p.fieldGrowth,
          timberCap: p.timberCap,
          timberGrowth: p.timberGrowth,
          oreMin: p.oreMin,
          oreSpan: p.oreSpan,
          yieldField: p.yieldField,
          yieldWood: p.yieldWood,
          yieldOre: p.yieldOre,
          toolBonus: p.toolBonus,
          toolLife: p.toolLife,
          hungerMax: p.hungerMax,
          sightRadius: p.sightRadius,
          ticksPerStep: p.ticksPerStep,
          restTicks: p.restTicks,
          fatigueRecovery: p.fatigueRecovery,
          stepCost: p.stepCost,
          growingSeasons: Array.from({ length: p.seasons }, (_, s) => s)
            .filter((s) => (p.growingMask >> s) & 1)
            .map(String),
        },
        limits: {
          tickBudget: p.tickBudget,
          maxAdmissionsPerPrincipalPerTick: p.maxAdmissionsPerPrincipalPerTick,
          maxLiveOrdersPerPrincipal: p.maxLiveOrdersPerPrincipal,
        },
        // "tight" pins prices into [2, 8] so that the daily moves hit both bounds
        market: {
          coin: p.marketCoin,
          bidPerMille: p.bidPerMille,
          maxTradeQty: p.maxTradeQty,
          ...(p.pricing === 'tight' ? { priceMin: '2', priceMax: '8', price: { grain: '2', ore: '6', tools: '8', wood: '4' } } : {}),
        },
        keep: p.keep,
        population: p.population,
        tax: p.tax,
        rumour: { cellsPerDay: p.cellsPerDay },
      },
      SMALL,
    ),
  );

export type G2Action =
  /** Walk to the pick-th nearest site of a kind, work it `works` times, maybe walk home and craft. */
  | { readonly t: 'trip'; readonly as: number; readonly actor: number; readonly kind: string; readonly pick: number; readonly works: number; readonly home: boolean; readonly split: boolean }
  /** Woodlot (work twice), then mine (work once), then home and CRAFT: the materials of one tool. */
  | { readonly t: 'supply'; readonly as: number; readonly actor: number }
  /** SELL or BUY (phase1-rules-m3 §5) where the actor stands, or after walking home first. */
  | { readonly t: 'market'; readonly as: number; readonly actor: number; readonly side: 'SELL' | 'BUY'; readonly resource: number; readonly qty: number; readonly home: boolean }
  | { readonly t: 'here'; readonly as: number; readonly actor: number; readonly op: 'work' | 'craft' | 'wrong-site' }
  | { readonly t: 'transfer'; readonly as: number; readonly actor: number; readonly to: number; readonly resource: number; readonly qty: number }
  | { readonly t: 'cancel'; readonly pick: number }
  | { readonly t: 'raw'; readonly as: number; readonly text: string }
  | { readonly t: 'tick'; readonly n: number }
  | { readonly t: 'resend'; readonly back: number }
  | { readonly t: 'switch'; readonly to: 'v1' | 'v2' | 'r2' };

const actionArb: fc.Arbitrary<G2Action> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({
      t: fc.constant('trip' as const),
      as: fc.nat({ max: 3 }),
      actor: fc.nat({ max: 1 }),
      kind: fc.constantFrom('field', 'field', 'woodlot', 'mine', 'any'),
      pick: fc.nat({ max: 2 }),
      works: fc.integer({ min: 1, max: 3 }),
      home: fc.boolean(),
      split: fc.boolean(),
    }),
  },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('supply' as const), as: fc.nat({ max: 2 }), actor: fc.nat({ max: 1 }) }) },
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant('market' as const),
      as: fc.nat({ max: 2 }),
      actor: fc.nat({ max: 1 }),
      side: fc.constantFrom('SELL' as const, 'BUY' as const),
      resource: fc.nat({ max: 4 }),
      qty: fc.integer({ min: 1, max: 6 }),
      home: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({ t: fc.constant('here' as const), as: fc.nat({ max: 3 }), actor: fc.nat({ max: 1 }), op: fc.constantFrom('work' as const, 'craft' as const, 'craft' as const, 'wrong-site' as const) }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant('transfer' as const),
      as: fc.nat({ max: 3 }),
      actor: fc.nat({ max: 1 }),
      to: fc.nat({ max: ACTORS.length - 1 }),
      resource: fc.nat({ max: RESOURCES.length - 1 }),
      qty: fc.integer({ min: 1, max: 3 }),
    }),
  },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('cancel' as const), pick: fc.nat({ max: 1000 }) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('raw' as const),
      as: fc.nat({ max: 3 }),
      text: fc.constantFrom(
        '{"schema":"command-v1","key":"r1","actor":"n/0/0","expiresTick":"99","plan":[{"after":"0","ops":[{"kind":"WORK","site":"01,2"}]}]}',
        '{"schema":"command-v1","key":"r2","actor":"n/0/0","expiresTick":"99","plan":[{"after":"0","ops":[{"kind":"CRAFT","recipe":"axe"}]}]}',
        '{"schema":"command-v1","key":"r3","actor":"n/0/0","expiresTick":"99","plan":[{"after":"0","ops":[{"kind":"WORK","site":"1,2","n":"1"}]}]}',
      ),
    }),
  },
  { weight: 8, arbitrary: fc.record({ t: fc.constant('tick' as const), n: fc.integer({ min: 1, max: 4 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('resend' as const), back: fc.nat({ max: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('switch' as const), to: fc.constantFrom('v1' as const, 'v2' as const, 'v2' as const, 'r2' as const) }) },
);

export type G2Scenario = { readonly seed: string; readonly params: G2Params; readonly actions: readonly G2Action[] };

export const g2ScenarioArb: fc.Arbitrary<G2Scenario> = fc.record({
  seed: fc.constantFrom(...G2_SMALL_SEEDS),
  params: g2ParamsArb,
  actions: fc.array(actionArb, { minLength: 8, maxLength: 40, size: 'max' }),
});

export type G2Submission = { readonly as: string; readonly body: G2CommandJson | CancelJson | string };

export type G2Step =
  | {
      readonly kind: 'accept';
      readonly submission: G2Submission;
      readonly code: string;
      readonly before: WorldState;
      readonly after: WorldState;
      readonly commit: CommitBundle | null;
    }
  | { readonly kind: 'tick'; readonly code: 'TICKED'; readonly before: WorldState; readonly after: WorldState; readonly commit: CommitBundle }
  | { readonly kind: 'rules'; readonly code: string; readonly before: WorldState; readonly after: WorldState; readonly commit: CommitBundle | null };

function positionOf(state: WorldState, actor: string): string {
  const body = state.get('body', actor);
  return body === undefined ? '0,0' : `${body.x},${body.y}`;
}

/** Split ops into stages of at most 8 ops (after 1 between stages when `split`, else one stage when it fits). */
function stagesOf(ops: readonly G2OpJson[], split: boolean): G2StageJson[] {
  const size = split ? 3 : 8;
  const out: G2StageJson[] = [];
  for (let i = 0; i < ops.length; i += size) out.push({ after: out.length === 0 ? '0' : '1', ops: ops.slice(i, i + size) });
  return out.slice(0, 8);
}

let keyCounter = 0;

function commandFor(state: WorldState, as: string, actor: string, plan: G2StageJson[]): G2Submission {
  keyCounter += 1;
  let span = 0n;
  for (const s of plan) span += BigInt(s.after);
  const expiresTick = (BigInt(state.head().tick) + 2n + span).toString();
  return { as, body: { schema: 'command-v1', key: `k${String(keyCounter % 40)}`, actor, expiresTick, plan } };
}

function resolve(action: Exclude<G2Action, { t: 'tick' | 'resend' | 'switch' }>, state: WorldState, centres: readonly string[]): G2Submission {
  if (action.t === 'raw') return { as: PRINCIPALS[action.as]!, body: action.text };
  if (action.t === 'cancel') {
    const orders = state.rows('order');
    // live principal orders (a mind order's issuer is a reserved sys/ principal: its cancel is refused at acceptance)
    const live = orders.filter((o) => (o.status === 'pending' || o.status === 'waiting') && !o.issuer[0].startsWith('sys/'));
    const pool = live.length > 0 && action.pick % 3 !== 0 ? live : orders;
    const target = pool.length === 0 ? undefined : pool[action.pick % pool.length];
    keyCounter += 1;
    return { as: target?.issuer[0] ?? 'pA', body: cancel(`c${String(keyCounter % 40)}`, target?.issuer[1] ?? 'k999') };
  }
  const as = PRINCIPALS[action.as]!;
  const actor = OWN[as]![action.actor % OWN[as]!.length]!;
  const at = positionOf(state, actor);
  if (action.t === 'transfer') {
    const op: G2OpJson = { kind: 'TRANSFER', to: ACTORS[action.to]!, resource: RESOURCES[action.resource]!, qty: String(action.qty) };
    return commandFor(state, as, actor, [{ after: '0', ops: [op] }]);
  }
  if (action.t === 'market') {
    const resource = ['grain', 'ore', 'tools', 'wood', 'grain'][action.resource] ?? 'grain';
    const ops: G2OpJson[] = [];
    if (action.home) {
      const home = centres[Number(actor.split('/')[1])] ?? centres[0]!;
      const path = at === home ? [] : pathTo(state, at, home);
      if (path !== null) ops.push(...movesAlong(path.slice(0, 6)));
    }
    ops.push({ kind: action.side, resource, qty: String(action.qty) });
    return commandFor(state, as, actor, stagesOf(ops, false));
  }
  if (action.t === 'supply') {
    const nearest = (from: string, kind: string): { key: string; path: string[] } | null => {
      let best: { key: string; path: string[] } | null = null;
      for (const s of state.rows('site')) {
        if (s.kind !== kind) continue;
        const key = `${s.x},${s.y}`;
        const path = key === from ? [] : pathTo(state, from, key);
        if (path !== null && path.length <= 6 && (best === null || path.length < best.path.length)) best = { key, path };
      }
      return best;
    };
    const ops: G2OpJson[] = [];
    const woodlot = nearest(at, 'woodlot');
    const mine = woodlot === null ? null : nearest(woodlot.key, 'mine');
    const home = centres[Number(actor.split('/')[1])] ?? centres[0]!;
    const back = mine === null ? null : pathTo(state, mine.key, home);
    if (woodlot === null || mine === null || back === null) ops.push({ kind: 'CRAFT', recipe: 'tools' });
    else {
      ops.push(...movesAlong(woodlot.path), { kind: 'WORK', site: woodlot.key }, { kind: 'WORK', site: woodlot.key });
      ops.push(...movesAlong(mine.path), { kind: 'WORK', site: mine.key }, ...movesAlong(back), { kind: 'CRAFT', recipe: 'tools' });
    }
    return commandFor(state, as, actor, stagesOf(ops, false));
  }
  if (action.t === 'here') {
    const sites = state.rows('site');
    const other = sites.find((s) => `${s.x},${s.y}` !== at);
    const op: G2OpJson =
      action.op === 'work' ? { kind: 'WORK', site: at } : action.op === 'craft' ? { kind: 'CRAFT', recipe: 'tools' } : { kind: 'WORK', site: other === undefined ? '0,0' : `${other.x},${other.y}` };
    return commandFor(state, as, actor, [{ after: '0', ops: [op] }]);
  }
  // trip: the pick-th nearest reachable site of the kind within 6 steps
  const candidates: { key: string; path: string[] }[] = [];
  for (const s of state.rows('site')) {
    if (action.kind !== 'any' && s.kind !== action.kind) continue;
    const key = `${s.x},${s.y}`;
    const path = key === at ? [] : pathTo(state, at, key);
    if (path !== null && path.length <= 6) candidates.push({ key, path });
  }
  candidates.sort((a, b) => a.path.length - b.path.length || (a.key < b.key ? -1 : 1));
  const target = candidates[action.pick % Math.max(1, candidates.length)];
  const ops: G2OpJson[] = [];
  if (target === undefined) ops.push({ kind: 'WORK', site: at });
  else {
    ops.push(...movesAlong(target.path));
    for (let i = 0; i < action.works; i++) ops.push({ kind: 'WORK', site: target.key });
    if (action.home) {
      const home = centres[Number(actor.split('/')[1])] ?? centres[0]!;
      const back = pathTo(state, target.key, home);
      if (back !== null && back.length <= 6) ops.push(...movesAlong(back), { kind: 'CRAFT', recipe: 'tools' });
    }
  }
  return commandFor(state, as, actor, stagesOf(ops, action.split));
}

const SWITCH_TARGET = { v1: RULES_R7_DIGEST, v2: RULES_R7V2_DIGEST, r2: RULES_R2_DIGEST } as const;

/** Drive a g2 scenario through the pure transitions (testRegistry), reporting every step. */
export function driveG2(
  scenario: G2Scenario,
  onStep: (step: G2Step, env: WorldEnv) => void = () => undefined,
): { env: WorldEnv; genesisState: WorldState; genesisCommit: CommitBundle; state: WorldState; commits: CommitBundle[] } {
  keyCounter = 0;
  const env = makeWorldEnv(scenario.seed, scenario.params, testRegistry());
  const g = genesis(env);
  const centres = [0, 1].map((k) => positionOf(g.state, `n/${String(k)}/0`));
  let state = g.state;
  const commits: CommitBundle[] = [g.commit];
  const submitted: G2Submission[] = [];
  for (const action of scenario.actions) {
    if (action.t === 'tick') {
      for (let i = 0; i < action.n; i++) {
        const result = tick(state, env);
        commits.push(result.commit);
        onStep({ kind: 'tick', code: 'TICKED', before: state, after: result.state, commit: result.commit }, env);
        state = result.state;
      }
      continue;
    }
    if (action.t === 'switch') {
      const result = switchRules(state, env, SWITCH_TARGET[action.to]);
      if ('commit' in result) {
        commits.push(result.commit);
        onStep({ kind: 'rules', code: result.code, before: state, after: result.state, commit: result.commit }, env);
        state = result.state;
      } else {
        onStep({ kind: 'rules', code: result.code, before: state, after: state, commit: null }, env);
      }
      continue;
    }
    let submission: G2Submission | undefined;
    if (action.t === 'resend') {
      submission = submitted.length === 0 ? undefined : submitted[submitted.length - 1 - (action.back % submitted.length)];
      if (submission === undefined) continue;
    } else {
      submission = resolve(action, state, centres);
      submitted.push(submission);
    }
    const text = typeof submission.body === 'string' ? submission.body : JSON.stringify(submission.body);
    const result = accept(state, env, submission.as, text);
    if (result.code === 'ACCEPTED') {
      commits.push(result.commit);
      onStep({ kind: 'accept', submission, code: result.code, before: state, after: result.state, commit: result.commit }, env);
      state = result.state;
    } else {
      onStep({ kind: 'accept', submission, code: result.code, before: state, after: state, commit: null }, env);
    }
  }
  return { env, genesisState: g.state, genesisCommit: g.commit, state, commits };
}
