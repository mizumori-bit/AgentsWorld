// Shared generators and a driver for random histories (AC-15, replay, purity).
import fc from 'fast-check';
import { accept, genesis, makeEnv, tick } from '../src/index.ts';
import type { AcceptCode, CommitBundle, Env, G1Params, WorldState } from '../src/index.ts';
import { cancel, command, move, paramsWith, stage, transfer } from './helpers.ts';
import type { CancelJson, CommandJson, OpJson, StageJson } from './helpers.ts';

/**
 * Scripted actions. Two fields are resolved by the driver against the live
 * world so that a useful share of the units is actually accepted:
 *  - command.slack: expiresTick = currentTick + 1 + Σafter + slack
 *    (slack 1 is the tightest reachable expiry; 0 is unreachable), null keeps body.expiresTick;
 *  - cancel.pick: which existing order to target, and whether to act as its issuer.
 */
export type Action =
  | { readonly t: 'command'; readonly as: string; readonly body: CommandJson; readonly slack: number | null }
  | { readonly t: 'cancel'; readonly as: string | null; readonly key: string; readonly pick: number; readonly missing: boolean }
  | { readonly t: 'raw'; readonly as: string; readonly text: string }
  | { readonly t: 'tick'; readonly n: number }
  /** Re-submit an earlier submission unchanged (idempotent re-send). */
  | { readonly t: 'resend'; readonly back: number };

export type Scenario = { readonly seed: string; readonly params: G1Params; readonly actions: readonly Action[] };

/** What was actually handed to `accept`. */
export type Submission = { readonly as: string; readonly body: CommandJson | CancelJson | string };

const INT64_MAX = '9223372036854775807';

const principalArb = fc.constantFrom('pA', 'pA', 'pA', 'pA', 'pB', 'pB', 'pB', 'pG', 'pG', 'pX');
const actorArb = fc.constantFrom('A', 'B', 'G', 'Z');
const keyArb = fc.integer({ min: 0, max: 19 }).map((n) => `k${String(n)}`);

const qtyArb = fc.oneof(
  { weight: 40, arbitrary: fc.integer({ min: 1, max: 5 }).map(String) },
  { weight: 2, arbitrary: fc.constantFrom(INT64_MAX, '9223372036854775800', '30', '12') },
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
      '{"schema":"cancel-v1","key":"k0","key":"k0","orderId":"o/1"}',
      '{"schema":"cancel-v1","key":"k0","orderId":"o/1","extra":null}',
      '{"schema":"other-v1"}',
      '\ufeff{"schema":"cancel-v1","key":"k0","orderId":"o/1"}',
    ),
  )
  .map(([as, text]) => ({ t: 'raw', as, text }));

const tickArb: fc.Arbitrary<Action> = fc
  .oneof({ weight: 5, arbitrary: fc.constant(1) }, { weight: 2, arbitrary: fc.constant(2) }, { weight: 1, arbitrary: fc.constant(3) })
  .map((n) => ({ t: 'tick', n }));

export const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 12, arbitrary: commandArb },
  { weight: 4, arbitrary: cancelArb },
  { weight: 1, arbitrary: rawArb },
  { weight: 7, arbitrary: tickArb },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 5 }).map((back): Action => ({ t: 'resend', back })) },
);

const balanceArb = fc.oneof(
  { weight: 10, arbitrary: fc.integer({ min: 0, max: 40 }).map(String) },
  { weight: 1, arbitrary: fc.constant('0') },
  { weight: 1, arbitrary: fc.constantFrom(INT64_MAX, '9223372036854775800') },
);

export const paramsArb: fc.Arbitrary<G1Params> = fc
  .record({
    A: balanceArb,
    B: balanceArb,
    G: balanceArb,
    tickBudget: fc.constantFrom('7', '12', '12', '12', '20', '20', '128', '128'),
    maxAdmissionsPerTick: fc.constantFrom('3', '16'),
    maxLiveOrdersPerPrincipal: fc.constantFrom('2', '16'),
    maxLiveOrdersWorld: fc.constantFrom('3', '256'),
    lifespanEnd: fc.constantFrom('6', '1000', '1000', '1000'),
    wide: fc.boolean(),
  })
  .map((p) =>
    paramsWith({
      balances: { A: p.A, B: p.B, G: p.G },
      lifespanEnd: p.lifespanEnd,
      principals: { pA: ['A'], pB: ['B'], pG: ['G'] },
      ...(p.wide ? { width: '4', height: '3' } : {}),
      limits: {
        tickBudget: p.tickBudget,
        maxAdmissionsPerTick: p.maxAdmissionsPerTick,
        maxLiveOrdersPerPrincipal: p.maxLiveOrdersPerPrincipal,
        maxLiveOrdersWorld: p.maxLiveOrdersWorld,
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
      readonly code: AcceptCode;
      readonly before: WorldState;
      readonly after: WorldState;
      readonly commit: CommitBundle | null;
    }
  | { readonly kind: 'tick'; readonly before: WorldState; readonly after: WorldState; readonly commit: CommitBundle };

function resolve(action: Exclude<Action, { t: 'tick' } | { t: 'resend' }>, state: WorldState): Submission {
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
  const orderId = target === undefined ? `o/${String(900 + (action.pick % 9))}` : target.orderId;
  const as = action.as ?? target?.issuer[0] ?? 'pA';
  return { as, body: cancel(action.key, orderId) };
}

/** Drive a scenario through the pure transitions, reporting every step to `onStep`. */
export function drive(
  scenario: Scenario,
  onStep: (step: Step, env: Env) => void = () => undefined,
): { env: Env; genesisState: WorldState; genesisCommit: CommitBundle; state: WorldState; commits: CommitBundle[] } {
  const env = makeEnv(scenario.seed, scenario.params);
  const g = genesis(env);
  let state = g.state;
  const commits: CommitBundle[] = [g.commit];
  const submitted: Submission[] = [];
  for (const action of scenario.actions) {
    if (action.t === 'tick') {
      for (let i = 0; i < action.n; i++) {
        const result = tick(state, env);
        commits.push(result.commit);
        onStep({ kind: 'tick', before: state, after: result.state, commit: result.commit }, env);
        state = result.state;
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
