// Shared generators and a driver for random histories (AC-15, replay, verify, purity).
import fc from 'fast-check';
import { RULES_R2V2_DIGEST, RULES_R2_DIGEST, accept, adoptDecision, genesis, makeEnv, switchRules, testRegistry, tick } from '../src/index.ts';
import type { CommitBundle, DecisionResultType, DecisionStatus, DecisionUse, Env, G1Params, WorldState } from '../src/index.ts';
import { WORLD_ID, adoption, cancel, command, move, paramsWith, stage, transfer } from './helpers.ts';
import type { AdoptionJson, CancelJson, CommandJson, OpJson, StageJson } from './helpers.ts';

/**
 * Scripted actions. Some fields are resolved by the driver against the live
 * world so that a useful share of the units is actually accepted:
 *  - command.slack: expiresTick = currentTick + 1 + (sum of after) + slack
 *    (slack 1 is the tightest reachable expiry; 0 is unreachable), null keeps body.expiresTick;
 *  - cancel.pick: which existing order to target (named by its issuer's key, cancel-v2); `as` null acts
 *    as the issuer, another principal names the same key in its own inbox;
 *  - adopt: observedTick and deadlineTick are placed relative to the current tick.
 */
export type Action =
  | { readonly t: 'command'; readonly as: string; readonly body: CommandJson; readonly slack: number | null }
  | { readonly t: 'cancel'; readonly as: string | null; readonly key: string; readonly pick: number; readonly missing: boolean }
  | { readonly t: 'raw'; readonly as: string; readonly text: string }
  | { readonly t: 'tick'; readonly n: number }
  /** Re-submit an earlier submission unchanged (idempotent re-send). */
  | { readonly t: 'resend'; readonly back: number }
  | {
      readonly t: 'adopt';
      readonly requestId: string;
      readonly use: DecisionUse;
      readonly resultType: DecisionResultType;
      readonly status: DecisionStatus;
      /** deadlineTick = currentTick + deadlineSlack (0 is already too late). */
      readonly deadlineSlack: number;
      readonly flaw: 'none' | 'world' | 'requestId' | 'digest' | 'type' | 'future' | 'value' | 'shape';
    }
  | { readonly t: 'switch'; readonly to: 'v1' | 'v2' | 'unknown' | 'malformed' };

export type Scenario = { readonly seed: string; readonly params: G1Params; readonly actions: readonly Action[] };

/** What was actually handed to `accept`. */
export type Submission = { readonly as: string; readonly body: CommandJson | CancelJson | string };

const INT64_MAX = 9223372036854775807n;
const BOM = String.fromCharCode(0xfeff);

const principalArb = fc.constantFrom('pA', 'pA', 'pA', 'pA', 'pB', 'pB', 'pB', 'pG', 'pG', 'pX');
const actorArb = fc.constantFrom('A', 'B', 'G', 'Z');
const keyArb = fc.integer({ min: 0, max: 19 }).map((n) => `k${String(n)}`);

const qtyArb = fc.oneof(
  { weight: 40, arbitrary: fc.integer({ min: 1, max: 5 }).map(String) },
  { weight: 2, arbitrary: fc.constantFrom(INT64_MAX.toString(), '9223372036854775800', '30', '12') },
  { weight: 1, arbitrary: fc.constantFrom('0', '-1', '01', '9223372036854775808') },
);

const opArb: fc.Arbitrary<OpJson> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc
      .tuple(
        // OTHER1 / OTHER2 are replaced by the two actors other than the sender; SELF by the sender
        fc.oneof(
          { weight: 18, arbitrary: fc.constantFrom('OTHER1', 'OTHER2') },
          { weight: 1, arbitrary: fc.constantFrom('SELF', 'Z') },
        ),
        qtyArb,
        fc.oneof({ weight: 15, arbitrary: fc.constant('grain') }, { weight: 1, arbitrary: fc.constant('gold') }),
      )
      .map(([to, qty, resource]) => transfer(to, qty, resource)),
  },
  {
    weight: 1,
    arbitrary: fc
      .oneof(
        { weight: 6, arbitrary: fc.tuple(fc.integer({ min: 0, max: 2 }), fc.constant(0)) },
        { weight: 2, arbitrary: fc.tuple(fc.integer({ min: 0, max: 2 }), fc.constant(1)) },
        { weight: 1, arbitrary: fc.tuple(fc.integer({ min: -1, max: 4 }), fc.integer({ min: -1, max: 3 })) },
      )
      .map(([x, y]) => move(x, y)),
  },
);

const afterArb = fc.oneof({ weight: 30, arbitrary: fc.integer({ min: 1, max: 3 }) }, { weight: 1, arbitrary: fc.constant(0) });
const firstAfterArb = fc.oneof({ weight: 40, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.constant(1) });

const planArb: fc.Arbitrary<StageJson[]> = fc
  .tuple(
    firstAfterArb,
    fc.array(fc.tuple(afterArb, fc.array(opArb, { minLength: 1, maxLength: 2 })), { minLength: 1, maxLength: 3 }),
  )
  .map(([first, stages]) => stages.map(([after, ops], i) => stage(i === 0 ? first : after, ...ops)));

const ownActor = (principal: string, fallback: string): string =>
  principal === 'pA' ? 'A' : principal === 'pB' ? 'B' : principal === 'pG' ? 'G' : fallback;

const commandArb: fc.Arbitrary<Action> = fc
  .tuple(
    principalArb,
    keyArb,
    actorArb,
    fc.oneof({ weight: 9, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
    // mostly a reachable expiry relative to "now" (1 = tightest), sometimes unreachable (0) or absolute
    fc.oneof(
      { weight: 14, arbitrary: fc.constantFrom(1, 1, 2, 3, 10) },
      { weight: 1, arbitrary: fc.constant(0) },
      { weight: 1, arbitrary: fc.constant(null) },
    ),
    fc.integer({ min: 1, max: 30 }),
    planArb,
  )
  .map(([as, key, anyActor, align, slack, absolute, plan]) => {
    const actor = align ? ownActor(as, anyActor) : anyActor;
    const others = ['A', 'B', 'G'].filter((a) => a !== actor);
    const to = (name: string): string =>
      name === 'OTHER1' ? others[0]! : name === 'OTHER2' ? others[1]! : name === 'SELF' ? actor : name;
    const resolved = plan.map((s) => ({
      after: s.after,
      ops: s.ops.map((op) => (op.kind === 'TRANSFER' ? { ...op, to: to(op.to) } : op)),
    }));
    return { t: 'command', as, slack, body: command(key, actor, absolute, ...resolved) };
  });

const cancelArb: fc.Arbitrary<Action> = fc
  .tuple(
    fc.oneof({ weight: 4, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: principalArb }),
    keyArb,
    fc.nat({ max: 1000 }),
    fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  )
  .map(([as, key, pick, missing]) => ({ t: 'cancel', as, key: `c${key}`, pick, missing }));

const rawArb: fc.Arbitrary<Action> = fc
  .tuple(
    principalArb,
    fc.constantFrom(
      '',
      '{',
      '{"schema":"command-v1","key":"k0","actor":"A","expiresTick":9,"plan":[]}',
      '{"schema":"cancel-v2","key":"k0","key":"k0","targetKey":"k1"}',
      '{"schema":"cancel-v2","key":"k0","targetKey":"k1","extra":null}',
      '{"schema":"cancel-v1","key":"k0","orderId":"o/1"}', // the v1 cancel is an unknown schema now
      '{"schema":"other-v1"}',
      `${BOM}{"schema":"cancel-v2","key":"k0","targetKey":"k1"}`,
    ),
  )
  .map(([as, text]) => ({ t: 'raw', as, text }));

const tickArb: fc.Arbitrary<Action> = fc
  .oneof({ weight: 5, arbitrary: fc.constant(1) }, { weight: 2, arbitrary: fc.constant(2) }, { weight: 1, arbitrary: fc.constant(3) })
  .map((n) => ({ t: 'tick', n }));

const adoptArb: fc.Arbitrary<Action> = fc
  .record({
    requestId: fc.integer({ min: 0, max: 7 }).map((n) => `r${String(n)}`),
    use: fc.constantFrom<DecisionUse>('exec-condition', 'npc-choice', 'precedent', 'nli', 'classification'),
    resultType: fc.constantFrom<DecisionResultType>('boolean', 'choice', 'score', 'nli'),
    status: fc.oneof(
      { weight: 8, arbitrary: fc.constant<DecisionStatus>('resolved') },
      { weight: 1, arbitrary: fc.constantFrom<DecisionStatus>('abstained', 'needs_revision', 'unsupported', 'unavailable') },
    ),
    deadlineSlack: fc.constantFrom(0, 1, 1, 2, 5, 5),
    flaw: fc.oneof(
      { weight: 10, arbitrary: fc.constant('none' as const) },
      { weight: 3, arbitrary: fc.constantFrom('world', 'requestId', 'digest', 'type', 'future', 'value', 'shape') },
    ),
  })
  .map((a) => ({ t: 'adopt', ...a }));

const switchArb: fc.Arbitrary<Action> = fc
  .oneof(
    { weight: 5, arbitrary: fc.constantFrom('v1' as const, 'v2' as const, 'v2' as const) },
    { weight: 1, arbitrary: fc.constantFrom('unknown' as const, 'malformed' as const) },
  )
  .map((to) => ({ t: 'switch', to }));

export const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 12, arbitrary: commandArb },
  { weight: 4, arbitrary: cancelArb },
  { weight: 1, arbitrary: rawArb },
  { weight: 7, arbitrary: tickArb },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 5 }).map((back): Action => ({ t: 'resend', back })) },
  { weight: 2, arbitrary: adoptArb },
  { weight: 2, arbitrary: switchArb },
);

/** Three balances whose sum stays within int64 (profile §4.1); sometimes the sum is exactly the maximum. */
const balancesArb = fc
  .tuple(
    fc.integer({ min: 0, max: 40 }),
    fc.integer({ min: 0, max: 40 }),
    fc.integer({ min: 0, max: 40 }),
    fc.oneof({ weight: 12, arbitrary: fc.constant(-1) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 2 }) }),
  )
  .map(([a, b, g, rich]) => {
    const q = [BigInt(a), BigInt(b), BigInt(g)];
    if (rich >= 0) q[rich] = INT64_MAX - q.reduce((sum, x, i) => (i === rich ? sum : sum + x), 0n);
    return { A: q[0]!.toString(), B: q[1]!.toString(), G: q[2]!.toString() };
  });

export const paramsArb: fc.Arbitrary<G1Params> = fc
  .record({
    balances: balancesArb,
    tickBudget: fc.constantFrom('7', '12', '12', '12', '20', '20', '128', '128'),
    maxAdmissionsPerPrincipalPerTick: fc.constantFrom('2', '4'),
    maxLiveOrdersPerPrincipal: fc.constantFrom('2', '3', '16'),
    lifespanEnd: fc.constantFrom('6', '1000', '1000', '1000'),
    wide: fc.boolean(),
  })
  .map((p) =>
    paramsWith({
      balances: p.balances,
      lifespanEnd: p.lifespanEnd,
      principals: { pA: ['A'], pB: ['B'], pG: ['G'] },
      ...(p.wide ? { width: '4', height: '3' } : {}),
      limits: {
        tickBudget: p.tickBudget,
        maxAdmissionsPerPrincipalPerTick: p.maxAdmissionsPerPrincipalPerTick,
        maxLiveOrdersPerPrincipal: p.maxLiveOrdersPerPrincipal,
      },
    }),
  );

const seedArb = fc.integer({ min: 0, max: 7 }).map((n) => n.toString(16).padStart(64, '0'));

export const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  seed: seedArb,
  params: paramsArb,
  actions: fc.array(actionArb, { minLength: 6, maxLength: 45, size: 'max' }),
});

/** fast-check parameters; a failing run prints its seed and path, which can be fed back through the environment. */
export function fcParams(numRuns: number): fc.Parameters<unknown> {
  const seed = process.env['MW_FC_SEED'];
  const path = process.env['MW_FC_PATH'];
  const runs = process.env['MW_FC_RUNS'];
  return {
    numRuns: runs === undefined ? numRuns : Number(runs),
    ...(seed === undefined ? {} : { seed: Number(seed) }),
    ...(path === undefined ? {} : { path }),
    verbose: fc.VerbosityLevel.Verbose, // on failure, print the counterexample together with the seed and path
  };
}

export type Step =
  | {
      readonly kind: 'accept';
      readonly submission: Submission;
      readonly code: string;
      readonly before: WorldState;
      readonly after: WorldState;
      readonly commit: CommitBundle | null;
    }
  | { readonly kind: 'tick'; readonly code: 'TICKED'; readonly before: WorldState; readonly after: WorldState; readonly commit: CommitBundle }
  /** switchRules or adoptDecision: never touches state rows, the tick or acceptSeq. */
  | MetaStep<'rules'>
  | MetaStep<'decision'>;

type MetaStep<K extends 'rules' | 'decision'> = {
  readonly kind: K;
  readonly code: string;
  readonly before: WorldState;
  readonly after: WorldState;
  readonly commit: CommitBundle | null;
};

function resolve(action: Extract<Action, { t: 'command' | 'cancel' | 'raw' }>, state: WorldState): Submission {
  if (action.t === 'raw') return { as: action.as, body: action.text };
  if (action.t === 'command') {
    if (action.slack === null) return { as: action.as, body: action.body };
    let span = 0n;
    for (const s of action.body.plan) span += BigInt(s.after);
    const expiresTick = (BigInt(state.head().tick) + 1n + span + BigInt(action.slack)).toString();
    return { as: action.as, body: { ...action.body, expiresTick } };
  }
  const all = state.rows('order');
  const live = all.filter((o) => o.status === 'pending' || o.status === 'waiting');
  // prefer an order that can still be stopped; every third pick may hit a terminal one
  const orders = live.length > 0 && action.pick % 3 !== 0 ? live : all;
  const target = action.missing || orders.length === 0 ? undefined : orders[action.pick % orders.length];
  // cancel-v2 names the target by the key its issuer used; a missing target is a key nobody used
  const targetKey = target === undefined ? `k${String(900 + (action.pick % 9))}` : target.issuer[1];
  const as = action.as ?? target?.issuer[0] ?? 'pA';
  return { as, body: cancel(action.key, targetKey) };
}

const VALUES: { readonly [T in DecisionResultType]: string | boolean } = { boolean: true, choice: 'option-a', score: '42', nli: 'neutral' };

/** The envelope (as JSON text) an `adopt` action stands for at the given tick. */
export function adoptionText(action: Extract<Action, { t: 'adopt' }>, tick: bigint): string {
  const resolved = action.status === 'resolved';
  const envelope: AdoptionJson = adoption(
    action.requestId,
    {
      use: action.use,
      allowedResultType: action.resultType,
      observedTick: (action.flaw === 'future' ? tick + 1n : tick).toString(),
      deadlineTick: (tick + BigInt(action.deadlineSlack)).toString(),
      ...(action.flaw === 'world' ? { worldId: 'w-other' } : {}),
    },
    { status: action.status, value: resolved ? VALUES[action.resultType] : null },
  );
  if (action.flaw === 'requestId') envelope.result.requestId = `${action.requestId}x`;
  if (action.flaw === 'digest') envelope.request.input = { changed: 'after-digest' };
  if (action.flaw === 'type') envelope.result.resultType = action.resultType === 'boolean' ? 'score' : 'boolean';
  if (action.flaw === 'type' && resolved) envelope.result.value = action.resultType === 'boolean' ? '42' : true;
  if (action.flaw === 'value' && resolved) envelope.result.value = action.resultType === 'boolean' ? 'yes' : false;
  if (action.flaw === 'shape') (envelope as unknown as Record<string, unknown>)['extra'] = '1';
  return JSON.stringify(envelope);
}

const SWITCH_TARGET = { v1: RULES_R2_DIGEST, v2: RULES_R2V2_DIGEST, unknown: 'e'.repeat(64), malformed: 'not-a-digest' } as const;

/**
 * Drive a scenario through the pure transitions, reporting every step to
 * `onStep`. The registry knows r2 v1 and the test alias v2; adoptions are
 * checked against the world id "w-test".
 */
export function drive(
  scenario: Scenario,
  onStep: (step: Step, env: Env) => void = () => undefined,
): { env: Env; genesisState: WorldState; genesisCommit: CommitBundle; state: WorldState; commits: CommitBundle[] } {
  const env = makeEnv(scenario.seed, scenario.params, testRegistry());
  const g = genesis(env);
  let state = g.state;
  const commits: CommitBundle[] = [g.commit];
  const submitted: Submission[] = [];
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
    if (action.t === 'switch' || action.t === 'adopt') {
      const result =
        action.t === 'switch'
          ? switchRules(state, env, SWITCH_TARGET[action.to])
          : adoptDecision(state, env, WORLD_ID, adoptionText(action, BigInt(state.head().tick)));
      const kind = action.t === 'switch' ? 'rules' : 'decision';
      if ('commit' in result) {
        commits.push(result.commit);
        onStep({ kind, code: result.code, before: state, after: result.state, commit: result.commit }, env);
        state = result.state;
      } else {
        onStep({ kind, code: result.code, before: state, after: state, commit: null }, env);
      }
      continue;
    }
    let submission: Submission | undefined;
    if (action.t === 'resend') {
      submission = submitted.length === 0 ? undefined : submitted[submitted.length - 1 - (action.back % submitted.length)];
      if (submission === undefined) continue;
    } else {
      submission = resolve(action, state);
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
