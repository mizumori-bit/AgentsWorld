// Pure fixtures shared by the tests and by the child-process scripts (no vitest import here):
// the G1 inputs, the spec ﾂｧ7 commands and histories computed by @mw/core alone (the control group).
import { readFileSync } from 'node:fs';
import { H } from '@mw/canon';
import { GEN_G1_DIGEST, RULES_R2_DIGEST, accept, genesis, makeEnv, tick } from '@mw/core';
import type { CommitBundle, Env, G1Params, Head, WorldState } from '@mw/core';
import { ARCHIVE_FORMAT, ENGINE_ABI, MANIFEST_SCHEMA } from '../src/index.ts';
import type { WorldManifest } from '../src/index.ts';

export const G1_PARAMS = JSON.parse(
  readFileSync(new URL('../../../fixtures/g1/params.json', import.meta.url), 'utf8'),
) as G1Params;
export const G1_SEED = readFileSync(new URL('../../../fixtures/g1/seed.txt', import.meta.url), 'utf8').trim();

/** The spec ﾂｧ7 commands. */
export const K1_TEXT =
  '{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}';
export const K2_TEXT =
  '{"schema":"command-v1","key":"k2","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"8"}]}]}';

/** Every per-principal admission limit of the G1 Parameters (profile v2 §6.4) set to `value`. */
export function perPrincipalLimits(value: string): Partial<G1Params['limits']> {
  return Object.fromEntries(Object.keys(G1_PARAMS.limits).filter((k) => k.includes('PerPrincipal')).map((k) => [k, value]));
}

export function transferCommand(key: string, actor: string, to: string, qty: number, expiresTick: number): string {
  return JSON.stringify({
    schema: 'command-v1',
    key,
    actor,
    expiresTick: String(expiresTick),
    plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to, resource: 'grain', qty: String(qty) }] }],
  });
}

// ---------------------------------------------------------------------------
// Control group: histories computed by @mw/core alone
// ---------------------------------------------------------------------------
export type Control = {
  readonly env: Env;
  /** commits[n] is the bundle of commit n; states[n] / heads[n] the state after it. */
  readonly commits: CommitBundle[];
  readonly states: WorldState[];
  readonly heads: Head[];
};

export type ControlStep = { readonly accept: readonly [principal: string, body: string] } | { readonly tick: number };

export function controlRun(steps: readonly ControlStep[], params: G1Params = G1_PARAMS, seed: string = G1_SEED): Control {
  const env = makeEnv(seed, params);
  const g = genesis(env);
  const commits = [g.commit];
  const states = [g.state];
  let state = g.state;
  for (const step of steps) {
    if ('accept' in step) {
      const r = accept(state, env, step.accept[0], step.accept[1]);
      if (r.code !== 'ACCEPTED') throw new Error(`control: expected ACCEPTED, got ${r.code}`);
      state = r.state;
      commits.push(r.commit);
      states.push(state);
    } else {
      for (let i = 0; i < step.tick; i++) {
        const r = tick(state, env);
        state = r.state;
        commits.push(r.commit);
        states.push(state);
      }
    }
  }
  return { env, commits, states, heads: states.map((s) => s.head()) };
}

/** Spec ﾂｧ7: accept k1, accept k2, six ticks 竊・commits 0..8. */
export const BASELINE_STEPS: readonly ControlStep[] = [{ accept: ['pA', K1_TEXT] }, { accept: ['pA', K2_TEXT] }, { tick: 6 }];

// ---------------------------------------------------------------------------
// Implementation profile v1 (superseded; profile v2 §13.3): what v1 worlds recorded in their manifests
// ---------------------------------------------------------------------------
export const V1_GEN_DIGEST = H('gen-v1', { id: 'g1', version: '1' });
export const V1_RULES_DIGEST = H('rules-v1', { id: 'r1', version: '1' });
export const V1_PARAMS = {
  schema: 'g1-params-v1',
  width: '3',
  height: '2',
  resource: 'grain',
  balances: { A: '10', B: '0', G: '0' },
  lifespanEnd: '1000',
  principals: { pA: ['A'], pB: ['B'] },
  limits: {
    maxStages: '8',
    maxOpsPerStage: '8',
    maxSpanTicks: '64',
    maxCommandBytes: '8192',
    rootBudget: '128',
    tickBudget: '128',
    maxLiveOrdersWorld: '256',
    maxLiveOrdersPerPrincipal: '16',
    maxAdmissionsPerTick: '16',
  },
} as const;

/** A world-manifest-v1 value as a profile v1 world recorded it (generator g1 v1, g1-params-v1, rules r1). */
export function v1ManifestOf(manifest: WorldManifest): unknown {
  return { ...manifest, params: V1_PARAMS, gen: V1_GEN_DIGEST, rules: V1_RULES_DIGEST };
}

export function manifestFor(genesisBundle: CommitBundle, env: Env, patch: Partial<WorldManifest> = {}): WorldManifest {
  return {
    schema: MANIFEST_SCHEMA,
    worldId: 'w-test',
    lineageId: 'l-test',
    generation: '1',
    kind: 'development',
    parent: null,
    season: { basis: 'utc', startsAt: null, endsAt: null },
    seed: env.seed,
    params: env.params,
    gen: GEN_G1_DIGEST,
    rules: RULES_R2_DIGEST,
    canon: 'c1',
    rng: 'r1',
    engineAbi: ENGINE_ABI,
    archiveFormat: ARCHIVE_FORMAT,
    genesisHash: genesisBundle.hash,
    ...patch,
  };
}
