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
import { RULES_R2_DIGEST, RULES_R14V2_DIGEST, RULES_R14_DIGEST, accept, g2Layout, genesis, incarnate, makeWorldEnv, switchRules, testRegistry, tick } from '../src/index.ts';
import type { CommitBundle, G2Params, WorldEnv, WorldState } from '../src/index.ts';
import { g2With, movesAlong, pathTo } from './g2-helpers.ts';
import type { AttentionJson, ConfigJson, G2CommandJson, G2OpJson, G2StageJson } from './g2-helpers.ts';
import { cancel } from './helpers.ts';
import type { CancelJson } from './helpers.ts';

const SMALL = g2With({
  map: { width: '16', height: '12', lattice: '4' },
  settlements: { count: '2', radius: '2', minSpacing: '5' },
  npcsPerSettlement: '4',
  // pD shares n/0/1 with pA, its owner (phase2-rules-m1 §4.1): pD's commands are not the owner's
  principals: { pA: ['n/0/0', 'n/0/1'], pB: ['n/1/0', 'n/1/1'], pC: ['n/0/2', 'n/1/2'], pD: ['n/0/1'] },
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

const PRINCIPALS = ['pA', 'pB', 'pC', 'pX', 'pM', 'pN', 'pD'] as const;
/** Who asks for an incarnation: pA already has bodies (ALREADY_INCARNATE), pM / pN are new Muses, "sys/x" is reserved. */
const INCARNATING = ['pA', 'pM', 'pN', 'pM', 'pN', 'sys/x'] as const;
const b64 = (bytes: number[]): string => Buffer.from(bytes).toString('base64');
const utf8 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
/** Speech of phase2-rules-m1 §6: valid (1-, 2-, 3- and 4-byte characters), too long for a small maxSpeechBytes, and invalid. */
export const SAY_TEXTS: readonly string[] = [
  utf8('hi'),
  utf8('\u00e9'),
  utf8('\u3053\u3093\u306b\u3061\u306f'),
  utf8('\u{1f642}'),
  utf8('hello there'),
  'aGl=', // non-canonical trailing bits
  'aGk', // unpadded
  '', // no bytes
  b64([0xc0, 0x80]), // overlong
  b64([0xed, 0xa0, 0x80]), // a surrogate
];
const LEVELS = ['low', 'notify', 'wake'] as const;
/** Who sends a config: mostly the Muses of this history's incarnations, whose bodies can end (lifespanTicks). */
const CONFIGURING = ['pA', 'pB', 'pC', 'pX', 'pM', 'pN', 'pM', 'pN'] as const;
const OWN: { readonly [p: string]: readonly string[] } = { pA: ['n/0/0', 'n/0/1'], pB: ['n/1/0', 'n/1/1'], pC: ['n/0/2', 'n/1/2'], pX: ['n/0/0'], pD: ['n/0/1'] };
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
    // phase2-rules-m3 §2, §4: low enough for bodies to wear out
    fatigueMax: fc.constantFrom('1', '2', '4', '12'),
    tickBudget: fc.constantFrom('12', '20', '128', '128'),
    maxAdmissionsPerPrincipalPerTick: fc.constantFrom('2', '4'),
    maxLiveOrdersPerPrincipal: fc.constantFrom('3', '16'),
    // phase1-rules-m3 §2
    stepCost: fc.constantFrom('0', '15', '15', '40'),
    marketCoin: fc.constantFrom('0', '20', '200', '200'),
    pricing: fc.constantFrom('fixture' as const, 'fixture' as const, 'tight' as const),
    bidPerMille: fc.constantFrom('500', '900', '1000'),
    maxTradeQty: fc.constantFrom('1', '4', '10'),
    // phase2-rules-m4 §2: keep.coin, the reserve a purchase for gain leaves (0 lets the small worlds trade and buy materials)
    keep: fc.record({ grain: small(0, 8), ore: small(0, 2), tools: small(0, 1), wood: small(0, 3), coin: fc.constantFrom('0', '0', '1', '3') }),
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
    // phase2-rules-m1 §2, §3
    mindBudget: fc.constantFrom('5', '8', '12', '128', '128'),
    muse: fc.record({
      lifespanTicks: fc.constantFrom('6', '6', '12', '5184000'),
      hearRadius: fc.constantFrom('0', '1', '3', '20'),
      maxSpeechBytes: fc.constantFrom('4', '280'),
      maxRoutineRuns: fc.constantFrom('1', '3', '1000', '1000'),
    }),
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
          fatigueMax: p.fatigueMax,
          growingSeasons: Array.from({ length: p.seasons }, (_, s) => s)
            .filter((s) => (p.growingMask >> s) & 1)
            .map(String),
        },
        limits: {
          tickBudget: p.tickBudget,
          maxAdmissionsPerPrincipalPerTick: p.maxAdmissionsPerPrincipalPerTick,
          maxLiveOrdersPerPrincipal: p.maxLiveOrdersPerPrincipal,
          mindBudget: p.mindBudget,
        },
        muse: p.muse,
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
  | { readonly t: 'switch'; readonly to: 'v1' | 'v2' | 'r2' }
  /**
   * phase2-rules-m1 §5: an operator incarnates a principal at a settlement (2: one that does not exist); with
   * `routine`, the new Muse at once gives its body a long-lived speaking routine (so that bodies outlive routines
   * and routines outlive bodies).
   */
  | { readonly t: 'incarnate'; readonly as: number; readonly settlement: number; readonly routine: boolean }
  /** phase2-rules-m1 §6: SAY where the actor stands, or after one step, or after one stage. */
  | { readonly t: 'say'; readonly as: number; readonly actor: number; readonly text: number; readonly move: boolean; readonly split: boolean }
  /** phase2-rules-m1 §7: config-v1 with attention and/or a routine (or a null routine, or a malformed one). */
  | {
      readonly t: 'config';
      readonly as: number;
      readonly actor: number;
      readonly attention: readonly [number, number, number, number, number, number] | null;
      readonly routine: 'none' | 'null' | 'work' | 'say' | 'trip' | 'market' | 'bad';
      readonly maxRuns: number;
      readonly until: number;
      readonly stopHunger: number;
      readonly every: number;
      readonly failures: number;
    };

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
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant('incarnate' as const), as: fc.nat({ max: INCARNATING.length - 1 }), settlement: fc.nat({ max: 2 }), routine: fc.boolean() }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant('say' as const),
      as: fc.nat({ max: PRINCIPALS.length - 1 }),
      actor: fc.nat({ max: 1 }),
      text: fc.nat({ max: SAY_TEXTS.length - 1 }),
      move: fc.boolean(),
      split: fc.boolean(),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constant('config' as const),
      as: fc.nat({ max: CONFIGURING.length - 1 }),
      actor: fc.nat({ max: 1 }),
      // mostly valid settings, sometimes not (hungerWake 0, maxRuns 0 or above maxRoutineRuns, stopIfHungerAtLeast 0, untilTick <= E)
      attention: fc.option(fc.tuple(fc.nat({ max: 2 }), fc.nat({ max: 2 }), fc.constantFrom(1, 1, 2, 3, 3, 0), fc.nat({ max: 2 }), fc.nat({ max: 2 }), fc.nat({ max: 2 })), { freq: 3 }),
      routine: fc.constantFrom('none' as const, 'null' as const, 'work' as const, 'work' as const, 'say' as const, 'trip' as const, 'trip' as const, 'market' as const, 'bad' as const),
      maxRuns: fc.constantFrom(1, 2, 3, 3, 1000, 1000, 0),
      until: fc.constantFrom(2, 3, 5, 12, 30, 30, 0),
      stopHunger: fc.constantFrom(1, 2, 3, 99, 99, 0),
      // phase2-rules-m3 §5.1
      every: fc.constantFrom(1, 1, 2, 4),
      failures: fc.constantFrom(1, 2, 99, 99, 0),
    }),
  },
);

export type G2Scenario = { readonly seed: string; readonly params: G2Params; readonly actions: readonly G2Action[] };

export const g2ScenarioArb: fc.Arbitrary<G2Scenario> = fc.record({
  seed: fc.constantFrom(...G2_SMALL_SEEDS),
  params: g2ParamsArb,
  actions: fc.array(actionArb, { minLength: 8, maxLength: 40, size: 'max' }),
});

export type G2Submission = { readonly as: string; readonly body: G2CommandJson | CancelJson | ConfigJson | string };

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
  | { readonly kind: 'rules'; readonly code: string; readonly before: WorldState; readonly after: WorldState; readonly commit: CommitBundle | null }
  | {
      readonly kind: 'incarnate';
      readonly code: string;
      readonly principal: string;
      readonly settlement: string;
      readonly before: WorldState;
      readonly after: WorldState;
      readonly commit: CommitBundle | null;
    };

function positionOf(state: WorldState, actor: string): string {
  const body = state.get('body', actor);
  return body === undefined ? '0,0' : `${body.x},${body.y}`;
}

/** Split ops into stages of at most 8 ops (after 1 between stages when `split`, else one stage when it fits). */
/**
 * Ops as an r14 plan of at most 8 stages (phase2-rules-m3 §3.4: one body op per stage, at least ticksPerStep
 * after a MOVE — 2 here, the largest ticksPerStep of the random worlds); with `split`, non-body ops get
 * stages of their own too.
 */
function stagesOf(ops: readonly G2OpJson[], split: boolean): G2StageJson[] {
  const body = (op: G2OpJson): boolean => op.kind === 'MOVE' || op.kind === 'WORK' || op.kind === 'CRAFT';
  const out: G2StageJson[] = [];
  for (const op of ops) {
    const current = out.at(-1);
    if (current === undefined || split || (body(op) && current.ops.some(body))) {
      out.push({ after: current === undefined ? '0' : current.ops.some((o) => o.kind === 'MOVE') ? '2' : '1', ops: [op] });
    } else current.ops.push(op);
  }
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

function resolve(
  action: Exclude<G2Action, { t: 'tick' | 'resend' | 'switch' | 'incarnate' }>,
  state: WorldState,
  centres: readonly string[],
  own: ReadonlyMap<string, readonly string[]>,
): G2Submission {
  if (action.t === 'raw') return { as: PRINCIPALS[action.as]!, body: action.text };
  if (action.t === 'config') return configFor(action, state, own);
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
  const bodies = own.get(as) ?? ['m/1'];
  const actor = bodies[action.actor % bodies.length]!;
  const at = positionOf(state, actor);
  // a neighbouring passable cell (the first step towards the nearest other site), or null
  const step = (): string | null => {
    for (const s of state.rows('site')) {
      const key = `${s.x},${s.y}`;
      if (key === at) continue;
      const path = pathTo(state, at, key);
      if (path !== null && path.length >= 1) return path[0]!;
    }
    return null;
  };
  if (action.t === 'say') {
    const text = SAY_TEXTS[action.text]!;
    const next = action.move ? step() : null;
    const ops: G2OpJson[] = next === null ? [] : movesAlong([next]);
    if (action.split && next !== null) return commandFor(state, as, actor, [{ after: '0', ops }, { after: '2', ops: [{ kind: 'SAY', textB64: text }] }]);
    return commandFor(state, as, actor, [{ after: '0', ops: [...ops, { kind: 'SAY', textB64: text }] }]);
  }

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
    // under r14 one body op a stage and 8 stages a plan (phase2-rules-m3 §3.4): the materials of a tool are
    // gathered phase by phase, one command each — wood, then ore, then home to craft
    const ops: G2OpJson[] = [];
    const held = (r: string): bigint => BigInt(state.get('balance', [actor, r])?.qty ?? '0');
    const home = centres[Number(actor.split('/')[1])] ?? centres[0]!;
    const woodlot = nearest(at, 'woodlot');
    const mine = nearest(at, 'mine');
    const back = at === home ? [] : pathTo(state, at, home);
    if (held('wood') < 2n && woodlot !== null) ops.push(...movesAlong(woodlot.path), { kind: 'WORK', site: woodlot.key }, { kind: 'WORK', site: woodlot.key });
    else if (held('ore') < 1n && mine !== null) ops.push(...movesAlong(mine.path), { kind: 'WORK', site: mine.key });
    else ops.push(...movesAlong((back ?? []).slice(0, 7)), { kind: 'CRAFT', recipe: 'tools' });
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

/** A config-v1 (phase2-rules-m1 §7) of the action's principal for one of its bodies. */
function configFor(action: Extract<G2Action, { t: 'config' }>, state: WorldState, own: ReadonlyMap<string, readonly string[]>): G2Submission {
  const as = CONFIGURING[action.as]!;
  const bodies = own.get(as) ?? ['m/1'];
  const actor = bodies[action.actor % bodies.length]!;
  const at = positionOf(state, actor);
  const step = (): string | null => {
    for (const s of state.rows('site')) {
      const key = `${s.x},${s.y}`;
      if (key === at) continue;
      const path = pathTo(state, at, key);
      if (path !== null && path.length >= 1) return path[0]!;
    }
    return null;
  };
  keyCounter += 1;
  const body: ConfigJson = { schema: 'config-v1', key: `g${String(keyCounter % 40)}`, actor };
  if (action.attention !== null) {
    const [d, h, w, od, of, rs] = action.attention;
    const attention: AttentionJson = { contract: LEVELS[(d + h) % 3]!, daily: LEVELS[d]!, heard: LEVELS[h]!, hungerWake: String(w), org: LEVELS[(h + od) % 3]!, orderDone: LEVELS[od]!, orderFailed: LEVELS[of]!, research: LEVELS[(of + rs) % 3]!, routineStopped: LEVELS[rs]! };
    body.attention = attention;
  }
  const now = BigInt(state.head().tick);
  const routine = (plan: G2StageJson[]): void => {
    body.routine = {
      plan,
      maxRuns: String(action.maxRuns),
      untilTick: (now + BigInt(action.until)).toString(),
      stopIfHungerAtLeast: String(action.stopHunger),
      everyTicks: String(action.every),
      // phase2-rules-m3 §5.1: 1 <= stopAfterFailures <= maxRuns (99: as many as maxRuns)
      stopAfterFailures: action.failures === 99 ? String(action.maxRuns) : String(action.failures),
    };
  };
  if (action.routine === 'null') body.routine = null;
  else if (action.routine === 'work') routine([{ after: '0', ops: [{ kind: 'WORK', site: at }] }]);
  else if (action.routine === 'say') routine([{ after: '0', ops: [{ kind: 'SAY', textB64: SAY_TEXTS[0]! }] }]);
  else if (action.routine === 'market') routine([{ after: '0', ops: [{ kind: 'SELL', resource: 'grain', qty: '1' }] }]);
  else if (action.routine === 'bad') routine([{ after: '0', ops: [{ kind: 'SAY', textB64: 'aGl=' }] }]);
  else if (action.routine === 'trip') {
    const next = step();
    const [x, y] = at.split(',') as [string, string];
    routine(next === null ? [{ after: '0', ops: [{ kind: 'WORK', site: at }] }] : [{ after: '0', ops: movesAlong([next]) }, { after: '2', ops: [{ kind: 'MOVE', toX: x, toY: y }] }]);
  }
  return { as, body };
}

const SWITCH_TARGET = { v1: RULES_R14_DIGEST, v2: RULES_R14V2_DIGEST, r2: RULES_R2_DIGEST } as const;

/** Drive a g2 scenario through the pure transitions (testRegistry), reporting every step. */
export function driveG2(
  scenario: G2Scenario,
  onStep: (step: G2Step, env: WorldEnv) => void = () => undefined,
): { env: WorldEnv; genesisState: WorldState; genesisCommit: CommitBundle; state: WorldState; commits: CommitBundle[] } {
  keyCounter = 0;
  const env = makeWorldEnv(scenario.seed, scenario.params, testRegistry());
  const g = genesis(env);
  const centres = [0, 1].map((k) => positionOf(g.state, `n/${String(k)}/0`));
  // the bodies each principal tries to drive: its own (and pX's forged claim), plus those incarnated in this history
  const own = new Map<string, string[]>(Object.entries(OWN).map(([p, a]) => [p, [...a]]));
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
    if (action.t === 'incarnate') {
      const principal = INCARNATING[action.as]!;
      const settlement = action.settlement === 2 ? 's/9' : `s/${String(action.settlement)}`;
      const result = incarnate(state, env, principal, settlement);
      if (result.code === 'INCARNATED') {
        commits.push(result.commit);
        own.set(principal, [result.actorId, ...(own.get(principal) ?? [])]);
        onStep({ kind: 'incarnate', code: result.code, principal, settlement, before: state, after: result.state, commit: result.commit }, env);
        state = result.state;
        if (action.routine) {
          keyCounter += 1;
          const until = (BigInt(state.head().tick) + 40n).toString();
          const body: ConfigJson = {
            schema: 'config-v1',
            key: `g${String(keyCounter % 40)}`,
            actor: result.actorId,
            routine: {
              plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: SAY_TEXTS[0]! }] }],
              maxRuns: scenario.params.muse.maxRoutineRuns,
              untilTick: until,
              stopIfHungerAtLeast: '99',
              everyTicks: '1',
              stopAfterFailures: scenario.params.muse.maxRoutineRuns,
            },
          };
          const submission: G2Submission = { as: principal, body };
          submitted.push(submission);
          const r = accept(state, env, principal, JSON.stringify(body));
          if (r.code === 'ACCEPTED') {
            commits.push(r.commit);
            onStep({ kind: 'accept', submission, code: r.code, before: state, after: r.state, commit: r.commit }, env);
            state = r.state;
          } else {
            onStep({ kind: 'accept', submission, code: r.code, before: state, after: state, commit: null }, env);
          }
        }
      } else {
        onStep({ kind: 'incarnate', code: result.code, principal, settlement, before: state, after: state, commit: null }, env);
      }
      continue;
    }
    let submission: G2Submission | undefined;
    if (action.t === 'resend') {
      submission = submitted.length === 0 ? undefined : submitted[submitted.length - 1 - (action.back % submitted.length)];
      if (submission === undefined) continue;
    } else {
      submission = resolve(action, state, centres, own);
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
