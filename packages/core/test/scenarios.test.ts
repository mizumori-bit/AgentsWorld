// Cross-check against the independent reference implementation (profile §10).
//
// For every fixtures/scenarios/<name>.json that has a same-named file in
// fixtures/golden/, run the scenario and deep-compare with the golden output.
// Scenarios without a golden file are reported as todo. This test only reads
// those two directories; golden files are never produced or updated from here.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RULES_R1V2_DIGEST, RULES_R1_DIGEST, defaultRegistry, runScenario } from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K2, adoption } from './helpers.ts';

const SCENARIOS = new URL('../../../fixtures/scenarios/', import.meta.url);
const GOLDEN = new URL('../../../fixtures/golden/', import.meta.url);

const names = existsSync(SCENARIOS)
  ? readdirSync(SCENARIOS)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort()
  : [];

describe('cross-check scenarios against fixtures/golden', () => {
  if (names.length === 0) {
    it.todo('no scenario files found in fixtures/scenarios yet');
  }
  for (const name of names) {
    const goldenFile = new URL(`${name}.json`, GOLDEN);
    if (!existsSync(goldenFile)) {
      it.todo(`${name}: no golden file in fixtures/golden`);
      continue;
    }
    it(`${name}: output equals the golden file`, () => {
      // the scenario document is decoded leniently on purpose (acceptRaw bodies may be malformed)
      const scenario: unknown = JSON.parse(readFileSync(new URL(`${name}.json`, SCENARIOS), 'utf8'));
      const golden: unknown = JSON.parse(readFileSync(goldenFile, 'utf8'));
      const actual: unknown = JSON.parse(JSON.stringify(runScenario(scenario)));
      expect(actual).toEqual(golden);
    });
  }
});

describe('scenario runner (profile §10 format)', () => {
  const scenario = {
    name: 'inline-baseline',
    seed: G1_SEED,
    params: G1_PARAMS,
    steps: [
      { op: 'accept', as: 'pA', payload: K1 },
      { op: 'accept', as: 'pA', payload: K2 },
      { op: 'accept', as: 'pA', payload: K1 }, // DUPLICATE
      { op: 'accept', as: 'pA', payload: { ...K1, expiresTick: '10' } }, // KEY_REUSED
      { op: 'accept', as: 'pB', payload: { ...K1, key: 'k3' } }, // NOT_AVAILABLE
      { op: 'accept', as: 'pA', payload: { ...K1, key: 'k4', expiresTick: 9 } }, // number token
      { op: 'acceptRaw', as: 'pA', utf8: '{"schema":"cancel-v1","key":"c","key":"c","orderId":"o/1"}' }, // duplicate key
      { op: 'acceptRaw', as: 'pA', utf8: '{"schema":"cancel-v1","key":"c","orderId":"o/1","note":"e\u0301"}' }, // not NFC
      { op: 'tick', count: '0' },
      { op: 'tick', count: '6' },
    ],
  };
  const out = runScenario(JSON.parse(JSON.stringify(scenario)));

  it('emits one output step per input step, with tick counts expanded', () => {
    expect(out.name).toBe('inline-baseline');
    expect(out.steps.map((s) => s.code)).toEqual([
      'ACCEPTED',
      'ACCEPTED',
      'DUPLICATE',
      'KEY_REUSED',
      'NOT_AVAILABLE',
      'INVALID_DECLARATION',
      'INVALID_DECLARATION',
      'INVALID_DECLARATION',
      'TICKED',
      'TICKED',
      'TICKED',
      'TICKED',
      'TICKED',
      'TICKED',
    ]);
    expect(out.steps.map((s) => s.commitNo)).toEqual(['1', '2', '2', '2', '2', '2', '2', '2', '3', '4', '5', '6', '7', '8']);
    expect(out.steps.map((s) => s.tick)).toEqual(['0', '0', '0', '0', '0', '0', '0', '0', '1', '2', '3', '4', '5', '6']);
    for (const s of out.steps) {
      expect(Object.keys(s)).toEqual(['code', 'commitNo', 'tick', 'stateRoot', 'controlRoot', 'logHead']);
    }
  });

  it('rejected and duplicate steps repeat the previous head values', () => {
    for (const i of [2, 3, 4, 5, 6, 7]) {
      const { code: _code, ...head } = out.steps[i]!;
      const { code: _prev, ...previous } = out.steps[1]!;
      expect(head).toEqual(previous);
    }
    expect(out.steps[0]!.stateRoot).toBe(out.genesis.stateRoot); // acceptance does not touch state rows
    expect(out.steps[0]!.controlRoot).not.toBe(out.genesis.controlRoot);
    expect(new Set(out.steps.map((s) => s.logHead)).size).toBe(8);
  });

  it('reports genesis digests and the final projection', () => {
    expect(Object.keys(out.genesis)).toEqual(['genDigest', 'rulesDigest', 'paramsDigest', 'stateRoot', 'controlRoot', 'logHead']);
    for (const v of Object.values(out.genesis)) expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(out.final).toEqual({
      balances: { A: '5', B: '3', G: '2' },
      bodies: { A: ['0', '0'], B: ['1', '0'] },
      orders: {
        'o/1': { status: 'completed', pc: '2', reason: null },
        'o/2': { status: 'failed', pc: '0', reason: 'INSUFFICIENT' },
      },
    });
  });

  it('is deterministic and contains no JSON numbers', () => {
    const again = runScenario(JSON.parse(JSON.stringify(scenario)));
    expect(JSON.stringify(again)).toBe(JSON.stringify(out));
    expect(JSON.stringify(out)).not.toMatch(/[:[,]\s*-?\d/);
  });

  it('a genesis-only scenario has no steps', () => {
    const g = runScenario({ name: 'g', seed: G1_SEED, params: G1_PARAMS, steps: [] });
    expect(g.steps).toEqual([]);
    expect(g.final).toEqual({ balances: { A: '10', B: '0', G: '0' }, bodies: { A: ['0', '0'], B: ['1', '0'] }, orders: {} });
    expect(g.genesis).toEqual(out.genesis);
  });

  it('rejects malformed scenario documents', () => {
    expect(() => runScenario(null)).toThrow(/scenario/);
    expect(() => runScenario({ name: 'x', seed: G1_SEED, params: G1_PARAMS })).toThrow(/steps/);
    expect(() => runScenario({ name: 'x', seed: G1_SEED, params: G1_PARAMS, steps: [{ op: 'jump' }] })).toThrow(/op is unknown/);
    expect(() => runScenario({ name: 'x', seed: G1_SEED, params: G1_PARAMS, steps: [{ op: 'tick', count: 1 }] })).toThrow(/count/);
    expect(() => runScenario({ name: 'x', seed: 'zz', params: G1_PARAMS, steps: [] })).toThrow(/seed/);
    expect(() => runScenario({ name: 'x', seed: G1_SEED, params: { ...G1_PARAMS, width: 3 }, steps: [] })).toThrow(/width/);
  });
});

describe('scenario runner: acceptRaw hex, switchRules and adopt steps', () => {
  const hexOf = (text: string): string => Buffer.from(text, 'utf8').toString('hex');
  const run = (steps: object[], extra: object = {}): ReturnType<typeof runScenario> =>
    runScenario(JSON.parse(JSON.stringify({ name: 'x', seed: G1_SEED, params: G1_PARAMS, steps, ...extra })));

  it('acceptRaw.hex carries raw bytes, including invalid UTF-8 and non-NFC bytes', () => {
    const k1Hex = hexOf(JSON.stringify(K1));
    const out = run([
      { op: 'acceptRaw', as: 'pA', hex: k1Hex },
      { op: 'acceptRaw', as: 'pA', hex: k1Hex }, // DUPLICATE
      { op: 'acceptRaw', as: 'pA', hex: `${hexOf('{"schema":"cancel-v1","key":"c","orderId":"o/1","x":"')}ff${hexOf('"}')}` }, // invalid UTF-8
      { op: 'acceptRaw', as: 'pA', hex: `efbbbf${k1Hex}` }, // BOM
      { op: 'acceptRaw', as: 'pA', hex: `${hexOf('{"schema":"cancel-v1","key":"c","orderId":"o/1","x":"e')}cc81${hexOf('"}')}` }, // e + U+0301: not NFC
      { op: 'acceptRaw', as: 'pA', hex: '' },
      { op: 'acceptRaw', as: 'pA', hex: hexOf('{"schema":"cancel-v1","key":"c1","orderId":"o/1"}\n') }, // trailing newline is JSON whitespace
      { op: 'acceptRaw', as: 'pA', hex: hexOf('{"schema":"cancel-v1","key":"c2\\n","orderId":"o/1"}') }, // newline inside the Id
    ]);
    expect(out.steps.map((s) => s.code)).toEqual([
      'ACCEPTED',
      'DUPLICATE',
      'INVALID_DECLARATION',
      'INVALID_DECLARATION',
      'INVALID_DECLARATION',
      'INVALID_DECLARATION',
      'ACCEPTED',
      'INVALID_DECLARATION',
    ]);
  });

  it('rejects malformed hex and ambiguous acceptRaw steps as scenario errors', () => {
    expect(() => run([{ op: 'acceptRaw', as: 'pA', hex: 'abc' }])).toThrow(/hex/);
    expect(() => run([{ op: 'acceptRaw', as: 'pA', hex: 'ZZ' }])).toThrow(/hex/);
    expect(() => run([{ op: 'acceptRaw', as: 'pA', hex: 'AB' }])).toThrow(/hex/); // lowercase only
    expect(() => run([{ op: 'acceptRaw', as: 'pA', hex: '7b7d', utf8: '{}' }])).toThrow(/exactly one/);
    expect(() => run([{ op: 'acceptRaw', as: 'pA' }])).toThrow(/exactly one/);
  });

  it('switchRules and adopt steps report their codes; the default world id is "w-test"', () => {
    const steps = [
      { op: 'adopt', payload: adoption('d1') },
      { op: 'adopt', payload: adoption('d1') },
      { op: 'adopt', payload: adoption('d2', { worldId: 'w-other' }) },
      { op: 'switchRules', rules: 'zz' },
      { op: 'switchRules', rules: '1'.repeat(64) },
      { op: 'switchRules', rules: RULES_R1_DIGEST },
      { op: 'accept', as: 'pA', payload: K1 },
      { op: 'switchRules', rules: RULES_R1V2_DIGEST },
      { op: 'tick', count: '5' },
      { op: 'switchRules', rules: RULES_R1V2_DIGEST },
      { op: 'adopt', payload: adoption('d3', { observedTick: '5', deadlineTick: '5' }) },
    ];
    const out = run(steps);
    expect(out.steps.map((s) => s.code)).toEqual([
      'ADOPTED',
      'DUPLICATE',
      'NOT_AVAILABLE',
      'INVALID_DECLARATION',
      'UNSUPPORTED_VERSION',
      'NO_CHANGE',
      'ACCEPTED',
      'NOT_QUIESCENT',
      'TICKED',
      'TICKED',
      'TICKED',
      'TICKED',
      'TICKED',
      'RULES_SWITCHED',
      'EXPIRED',
    ]);
    expect(out.steps.map((s) => s.commitNo)).toEqual(['1', '1', '1', '1', '1', '1', '2', '2', '3', '4', '5', '6', '7', '8', '8']);
    expect(out.steps.at(-1)!.tick).toBe('5');
    // neither kind touches state rows
    expect(out.steps[0]!.stateRoot).toBe(out.genesis.stateRoot);
    expect(out.steps[13]!.stateRoot).toBe(out.steps[12]!.stateRoot);
    expect(out.steps[13]!.controlRoot).not.toBe(out.steps[12]!.controlRoot);
    expect(out.final.balances).toEqual({ A: '5', B: '3', G: '2' });
    // the genesis block always reports the generating bundle, r1 version 1
    expect(out.genesis.rulesDigest).toBe(RULES_R1_DIGEST);
  });

  it('the top-level worldId selects the world for adopt and changes nothing else', () => {
    const steps = [{ op: 'adopt', payload: adoption('d1', { worldId: 'w-x' }) }, { op: 'tick', count: '1' }];
    const named = run(steps, { worldId: 'w-x' });
    const unnamed = run(steps);
    expect(named.steps.map((s) => s.code)).toEqual(['ADOPTED', 'TICKED']);
    expect(unnamed.steps.map((s) => s.code)).toEqual(['NOT_AVAILABLE', 'TICKED']);
    expect(named.genesis).toEqual(unnamed.genesis); // world identity is outside the hash domain
    expect(() => run(steps, { worldId: 7 })).toThrow(/worldId/);
  });

  it('with a registry that lacks the test alias, switching to it is UNSUPPORTED_VERSION', () => {
    const out = runScenario(
      { name: 'x', seed: G1_SEED, params: G1_PARAMS, steps: [{ op: 'switchRules', rules: RULES_R1V2_DIGEST }] },
      defaultRegistry(),
    );
    expect(out.steps.map((s) => s.code)).toEqual(['UNSUPPORTED_VERSION']);
  });
});
