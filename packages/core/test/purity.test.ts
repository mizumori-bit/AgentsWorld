import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { accept, applyCommit, genesis, makeEnv, tick } from '../src/index.ts';
import type { G1Params, WorldState } from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K1_TEXT, K2, cancel, expectRootsConsistent, snapshotOf } from './helpers.ts';
import { drive, fcParams, scenarioArb } from './history.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

describe('purity: transitions never mutate their inputs', () => {
  it('works with deeply frozen params and leaves every earlier state intact', () => {
    const params = deepFreeze(JSON.parse(JSON.stringify(G1_PARAMS)) as G1Params);
    const env = makeEnv(G1_SEED, params);
    const states: { state: WorldState; snapshot: string }[] = [];
    const keep = (state: WorldState): WorldState => {
      states.push({ state, snapshot: snapshotOf(state) });
      return state;
    };

    let state = keep(genesis(env).state);
    for (const [as, body] of [
      ['pA', K1_TEXT],
      ['pA', JSON.stringify(K2)],
      ['pA', JSON.stringify(cancel('c1', 'k2'))],
    ] as const) {
      const result = accept(state, env, as, body);
      if (result.code !== 'ACCEPTED') throw new Error(result.code);
      state = keep(result.state);
    }
    for (let i = 0; i < 6; i++) state = keep(tick(state, env).state);

    // every state ever produced is still exactly what it was, and its hash tree is still right
    for (const { state: s, snapshot } of states) {
      expect(snapshotOf(s)).toBe(snapshot);
      expectRootsConsistent(s);
    }
    expect(new Set(states.map((s) => s.state.logHead)).size).toBe(states.length);
  });

  it('rejected and duplicate submissions leave the state untouched', () => {
    const env = makeEnv(G1_SEED, G1_PARAMS);
    const first = accept(genesis(env).state, env, 'pA', K1_TEXT);
    if (first.code !== 'ACCEPTED') throw new Error(first.code);
    const state = first.state;
    const snapshot = snapshotOf(state);
    const bodies: [string, string | Uint8Array][] = [
      ['pA', K1_TEXT], // DUPLICATE
      ['pA', K1_TEXT.replace('"qty":"3"', '"qty":"4"')], // KEY_REUSED
      ['pB', JSON.stringify({ ...K1, key: 'x' })], // NOT_AVAILABLE
      ['pA', '{"schema":"command-v1"'], // INVALID_DECLARATION
      ['pA', Uint8Array.from([0xff, 0xfe])], // INVALID_DECLARATION
      ['pA', JSON.stringify({ ...K1, key: 'y', expiresTick: '2' })], // unreachable
    ];
    const codes = bodies.map(([as, body]) => accept(state, env, as, body).code);
    expect(codes).toEqual(['DUPLICATE', 'KEY_REUSED', 'NOT_AVAILABLE', 'INVALID_DECLARATION', 'INVALID_DECLARATION', 'INVALID_DECLARATION']);
    expect(snapshotOf(state)).toBe(snapshot);
    expectRootsConsistent(state);
  });

  it('the same input state can be advanced repeatedly and along different branches', () => {
    const env = makeEnv(G1_SEED, G1_PARAMS);
    const g = genesis(env).state;
    const a1 = accept(g, env, 'pA', K1_TEXT);
    const a2 = accept(g, env, 'pA', K1_TEXT);
    if (a1.code !== 'ACCEPTED' || a2.code !== 'ACCEPTED') throw new Error('expected ACCEPTED');
    expect(a2.commit.hash).toBe(a1.commit.hash); // deterministic
    expect(a2.state).not.toBe(a1.state);
    const branchB = accept(g, env, 'pA', JSON.stringify(K2));
    if (branchB.code !== 'ACCEPTED') throw new Error(branchB.code);
    expect(branchB.commit.hash).not.toBe(a1.commit.hash);
    // both branches carry on independently from the shared ancestor
    expect(tick(a1.state, env).state.get('balance', ['A', 'grain'])?.qty).toBe('7');
    expect(tick(branchB.state, env).state.get('balance', ['A', 'grain'])?.qty).toBe('2');
    expect(tick(g, env).state.get('balance', ['A', 'grain'])?.qty).toBe('10');
    expect(tick(a1.state, env).commit.hash).toBe(tick(a2.state, env).commit.hash);
    expect(g.head()).toMatchObject({ commitNo: '0', tick: '0', lastAccept: '0' });
  });

  it('rows handed out by a state are frozen all the way down', () => {
    const env = makeEnv(G1_SEED, G1_PARAMS);
    const accepted = accept(genesis(env).state, env, 'pA', K1_TEXT);
    if (accepted.code !== 'ACCEPTED') throw new Error(accepted.code);
    const state = tick(accepted.state, env).state;
    const visit = (v: unknown): void => {
      if (typeof v !== 'object' || v === null) return;
      expect(Object.isFrozen(v)).toBe(true);
      for (const k of Object.keys(v)) visit((v as Record<string, unknown>)[k]);
    };
    const dump = state.dump();
    for (const part of [dump.state, dump.control]) {
      for (const rows of Object.values(part)) for (const [key, row] of rows) {
        visit(key);
        visit(row);
      }
    }
    const order = state.get('order', 'o/1')!;
    expect(() => ((order as { status: string }).status = 'completed')).toThrow(TypeError);
    expect(() => (order.deltaSeqs as string[]).push('9')).toThrow(TypeError);
    const inbox = state.get('inbox', ['pA', 'k1'])!;
    expect(() => ((inbox.body as { key: string }).key = 'zz')).toThrow(TypeError);
    expect(state.get('order', 'o/1')?.status).toBe('waiting');
  });

  it('property: over random histories no transition (accept, tick, applyCommit) alters a state it was given', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const kept: { state: WorldState; snapshot: string }[] = [];
        const result = drive(scenario, (step) => {
          if (step.commit !== null) kept.push({ state: step.before, snapshot: snapshotOf(step.before) });
        });
        // replay as well: applyCommit must not touch its input either
        let replayed = genesis(makeEnv(scenario.seed, scenario.params)).state;
        for (const bundle of result.commits.slice(1)) {
          const snapshot = snapshotOf(replayed);
          const next = applyCommit(replayed, bundle);
          expect(snapshotOf(replayed)).toBe(snapshot);
          replayed = next;
        }
        for (const { state, snapshot } of kept) {
          expect(snapshotOf(state)).toBe(snapshot);
          state.assertIndexesConsistent(); // no later transition leaked into an earlier state's indexes
        }
      }),
      fcParams(40),
    );
  });
});
