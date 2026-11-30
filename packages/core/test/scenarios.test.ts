// Cross-check against the independent reference implementation (profile §10).
//
// For every fixtures/scenarios/<name>.json that has a same-named file in
// fixtures/golden/, run the scenario and deep-compare with the golden output.
// Scenarios without a golden file are reported as todo. This test only reads
// those two directories; golden files are never produced or updated from here.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runScenario } from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K2 } from './helpers.ts';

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
