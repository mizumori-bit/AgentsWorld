// Cross-check against the independent reference implementation (profile §10, phase1-rules-m1 §8).
//
// Every fixtures/scenarios/<name>.json must have a same-named fixtures/golden/<name>.json
// and vice versa; each pair is run and deep-compared. The suite FAILS (never skips)
// when a pair is incomplete, when a directory is missing, or when one of the 14
// g1 baseline scenarios has disappeared. g2 scenarios (g2-*) are whatever pairs
// exist: each must match, and a missing half of a pair fails like any other.
// This test only reads those two directories; golden files are never produced
// or updated from here.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RULES_R2V2_DIGEST, RULES_R2_DIGEST, defaultRegistry, runScenario } from '../src/index.ts';
import type { RuleRegistry, ScenarioOutput } from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K2, adoption, cancel, command, indepH, paramsWith, stage, transfer } from './helpers.ts';

const SCENARIOS = new URL('../../../fixtures/scenarios/', import.meta.url);
const GOLDEN = new URL('../../../fixtures/golden/', import.meta.url);

/** The output of a g1 scenario (the profile §10 shape). */
const runG1 = (scenario: unknown, registry?: RuleRegistry): ScenarioOutput => runScenario(scenario, registry) as ScenarioOutput;

/** The scenarios that must always be present: the 14 names of the profile v2 §10 table. */
const REQUIRED = [
  's1-genesis',
  's2-baseline',
  's3-reversed',
  's4-overdraw',
  's5-budget',
  's6-cancel',
  's7-move',
  's8-idempotency',
  'x1-admission',
  'x2-intake',
  'x3-rules-decision',
  'x4-decision-ascii',
  'x5-fairness',
  'x6-cancel-at-limit',
];

const jsonNames = (dir: URL): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -'.json'.length))
        .sort()
    : [];

const scenarioNames = jsonNames(SCENARIOS);
const goldenNames = jsonNames(GOLDEN);
const allNames = [...new Set([...REQUIRED, ...scenarioNames, ...goldenNames])].sort();

describe('cross-check scenarios against fixtures/golden', () => {
  it('both fixture directories exist', () => {
    expect(existsSync(SCENARIOS), 'fixtures/scenarios is missing').toBe(true);
    expect(existsSync(GOLDEN), 'fixtures/golden is missing').toBe(true);
  });

  it('every scenario has a golden file and every golden file has a scenario', () => {
    expect(scenarioNames.filter((n) => !goldenNames.includes(n)), 'scenarios without a golden file').toEqual([]);
    expect(goldenNames.filter((n) => !scenarioNames.includes(n)), 'golden files without a scenario').toEqual([]);
  });

  it(`the ${String(REQUIRED.length)} baseline scenarios are all present`, () => {
    expect(REQUIRED.filter((n) => !scenarioNames.includes(n)), 'baseline scenarios missing from fixtures/scenarios').toEqual([]);
    expect(REQUIRED.filter((n) => !goldenNames.includes(n)), 'baseline scenarios missing from fixtures/golden').toEqual([]);
    expect(scenarioNames.length).toBeGreaterThanOrEqual(REQUIRED.length);
  });

  it('every g2-* name is a complete pair (scenario and golden), and every g2 golden is in a g2 form', () => {
    const g2Names = [...new Set([...scenarioNames, ...goldenNames])].filter((n) => n.startsWith('g2-'));
    for (const name of g2Names) {
      expect(scenarioNames.includes(name) && goldenNames.includes(name), `${name}: half of the pair is missing`).toBe(true);
      const golden = JSON.parse(readFileSync(new URL(`${name}.json`, GOLDEN), 'utf8')) as Record<string, unknown>;
      // either the genesis-failure form (no steps) or a run whose genesis carries the g2 additions
      if ('genesisError' in golden) expect(Object.keys(golden).sort(), name).toEqual(['genesisError', 'name', 'stage']);
      else expect(Object.keys(golden['genesis'] as object), name).toEqual(expect.arrayContaining(['cells', 'settlements']));
    }
  });

  // one case per name seen anywhere (or required): an incomplete pair fails here as well
  for (const name of allNames) {
    it(`${name}: output equals the golden file`, () => {
      const scenarioFile = new URL(`${name}.json`, SCENARIOS);
      const goldenFile = new URL(`${name}.json`, GOLDEN);
      expect(existsSync(scenarioFile), `fixtures/scenarios/${name}.json is missing`).toBe(true);
      expect(existsSync(goldenFile), `fixtures/golden/${name}.json is missing`).toBe(true);
      // the scenario document is decoded leniently on purpose (acceptRaw bodies may be malformed)
      const scenario: unknown = JSON.parse(readFileSync(scenarioFile, 'utf8'));
      const golden: unknown = JSON.parse(readFileSync(goldenFile, 'utf8'));
      const actual: unknown = JSON.parse(JSON.stringify(runScenario(scenario)));
      expect(actual).toEqual(golden);
      expect((golden as { name?: unknown }).name).toBe(name);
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
      { op: 'acceptRaw', as: 'pA', utf8: '{"schema":"cancel-v2","key":"c","key":"c","targetKey":"k1"}' }, // duplicate key
      { op: 'acceptRaw', as: 'pA', utf8: '{"schema":"cancel-v2","key":"c","targetKey":"k1","note":"e\u0301"}' }, // not NFC
      { op: 'tick', count: '0' },
      { op: 'tick', count: '6' },
    ],
  };
  const out = runG1(JSON.parse(JSON.stringify(scenario)));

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
    const receipt = { principalId: 'pA', kind: 'command', eligibleTick: '1', targetKey: null, outcome: null };
    expect(out.final).toEqual({
      balances: { A: '5', B: '3', G: '2' },
      bodies: { A: ['0', '0'], B: ['1', '0'] },
      orders: {
        'o/1': { status: 'completed', pc: '2', reason: null },
        'o/2': { status: 'failed', pc: '0', reason: 'INSUFFICIENT' },
      },
      receipts: {
        pA: {
          k1: { ...receipt, key: 'k1', payloadDigest: indepH('request-v1', K1), principalSeq: '1', status: 'completed', reason: null, resultTick: '5', pc: '2', stageCount: '2', deltaCount: '2' },
          k2: { ...receipt, key: 'k2', payloadDigest: indepH('request-v1', K2), principalSeq: '2', status: 'failed', reason: 'INSUFFICIENT', resultTick: '1', pc: '0', stageCount: '1', deltaCount: '0' },
        },
      },
    });
  });

  it('is deterministic and contains no JSON numbers', () => {
    const again = runG1(JSON.parse(JSON.stringify(scenario)));
    expect(JSON.stringify(again)).toBe(JSON.stringify(out));
    expect(JSON.stringify(out)).not.toMatch(/[:[,]\s*-?\d/);
  });

  it('a genesis-only scenario has no steps', () => {
    const g = runG1({ name: 'g', seed: G1_SEED, params: G1_PARAMS, steps: [] });
    expect(g.steps).toEqual([]);
    expect(g.final).toEqual({ balances: { A: '10', B: '0', G: '0' }, bodies: { A: ['0', '0'], B: ['1', '0'] }, orders: {}, receipts: {} });
    expect(g.genesis).toEqual(out.genesis);
  });

  it('final.receipts lists the public receipt of every inbox row by principal and key, cancels included', () => {
    const params = paramsWith({ balances: { B: '4' }, principals: { pA: ['A'], pB: ['B'], constructor: ['A'] } });
    const r = runG1(
      JSON.parse(
        JSON.stringify({
          name: 'r',
          seed: G1_SEED,
          params,
          steps: [
            { op: 'accept', as: 'pB', payload: command('b', 'B', 9, stage(0, transfer('A', 1))) },
            { op: 'accept', as: 'pA', payload: K1 },
            { op: 'accept', as: 'pA', payload: cancel('c1', 'k1') },
            { op: 'accept', as: 'constructor', payload: command('constructor', 'A', 9, stage(0, transfer('G', 1))) },
            { op: 'accept', as: 'pA', payload: cancel('c2', 'nope') }, // NOT_AVAILABLE: no receipt
            { op: 'tick', count: '1' },
          ],
        }),
      ),
    );
    expect(r.steps.map((s) => s.code)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'NOT_AVAILABLE', 'TICKED']);
    const receipts = r.final.receipts;
    expect(Object.keys(receipts).sort()).toEqual(['constructor', 'pA', 'pB']);
    expect(Object.keys(receipts['pA']!).sort()).toEqual(['c1', 'k1']);
    expect(receipts['pA']!['c1']).toEqual({
      principalId: 'pA',
      key: 'c1',
      kind: 'cancel',
      payloadDigest: indepH('request-v1', cancel('c1', 'k1')),
      principalSeq: '2',
      eligibleTick: '1',
      status: 'completed',
      reason: null,
      resultTick: null,
      pc: null,
      stageCount: null,
      deltaCount: null,
      targetKey: 'k1',
      outcome: 'cancelled',
    });
    expect(receipts['pA']!['k1']).toMatchObject({ principalSeq: '1', status: 'cancelled', reason: 'CANCELLED', pc: '1', deltaCount: '1' });
    expect(receipts['pB']!['b']).toMatchObject({ principalSeq: '1', status: 'completed' }); // its own sequence, although accepted first
    expect(receipts['constructor']!['constructor']).toMatchObject({ principalSeq: '1', status: 'completed' });
    expect(JSON.stringify(r)).not.toMatch(/acceptSeq|orderId|jobId|deltaSeq/);
  });

  it('rejects malformed scenario documents', () => {
    expect(() => runG1(null)).toThrow(/scenario/);
    expect(() => runG1({ name: 'x', seed: G1_SEED, params: G1_PARAMS })).toThrow(/steps/);
    expect(() => runG1({ name: 'x', seed: G1_SEED, params: G1_PARAMS, steps: [{ op: 'jump' }] })).toThrow(/op is unknown/);
    expect(() => runG1({ name: 'x', seed: G1_SEED, params: G1_PARAMS, steps: [{ op: 'tick', count: 1 }] })).toThrow(/count/);
    expect(() => runG1({ name: 'x', seed: 'zz', params: G1_PARAMS, steps: [] })).toThrow(/seed/);
    expect(() => runG1({ name: 'x', seed: G1_SEED, params: { ...G1_PARAMS, width: 3 }, steps: [] })).toThrow(/width/);
  });
});

describe('scenario runner: acceptRaw hex, switchRules and adopt steps', () => {
  const hexOf = (text: string): string => Buffer.from(text, 'utf8').toString('hex');
  const run = (steps: object[], extra: object = {}): ScenarioOutput =>
    runG1(JSON.parse(JSON.stringify({ name: 'x', seed: G1_SEED, params: G1_PARAMS, steps, ...extra })));

  it('acceptRaw.hex carries raw bytes, including invalid UTF-8 and non-NFC bytes', () => {
    const k1Hex = hexOf(JSON.stringify(K1));
    const out = run([
      { op: 'acceptRaw', as: 'pA', hex: k1Hex },
      { op: 'acceptRaw', as: 'pA', hex: k1Hex }, // DUPLICATE
      { op: 'acceptRaw', as: 'pA', hex: `${hexOf('{"schema":"cancel-v2","key":"c","targetKey":"k1","x":"')}ff${hexOf('"}')}` }, // invalid UTF-8
      { op: 'acceptRaw', as: 'pA', hex: `efbbbf${k1Hex}` }, // BOM
      { op: 'acceptRaw', as: 'pA', hex: `${hexOf('{"schema":"cancel-v2","key":"c","targetKey":"k1","x":"e')}cc81${hexOf('"}')}` }, // e + U+0301: not NFC
      { op: 'acceptRaw', as: 'pA', hex: '' },
      { op: 'acceptRaw', as: 'pA', hex: hexOf('{"schema":"cancel-v2","key":"c1","targetKey":"k1"}\n') }, // trailing newline is JSON whitespace
      { op: 'acceptRaw', as: 'pA', hex: hexOf('{"schema":"cancel-v2","key":"c2\\n","targetKey":"k1"}') }, // newline inside the Id
      { op: 'acceptRaw', as: 'pA', hex: hexOf('{"schema":"cancel-v1","key":"c3","orderId":"o/1"}') }, // the v1 cancel: unknown schema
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
      { op: 'switchRules', rules: RULES_R2_DIGEST },
      { op: 'accept', as: 'pA', payload: K1 },
      { op: 'switchRules', rules: RULES_R2V2_DIGEST },
      { op: 'tick', count: '5' },
      { op: 'switchRules', rules: RULES_R2V2_DIGEST },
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
    // the genesis block always reports the generating bundle, r2 version 1
    expect(out.genesis.rulesDigest).toBe(RULES_R2_DIGEST);
  });

  it('adoptRaw hands utf8 text or hex bytes to adoptDecision unchanged (no `as`), like acceptRaw', () => {
    const okText = JSON.stringify(adoption('d1'));
    // a non-ASCII object key inside request.input: outside the C1 domain, so only a raw body can carry it
    const badKey = JSON.stringify(adoption('d2')).replace('"question"', '"本文"');
    const out = run([
      { op: 'adoptRaw', hex: hexOf(badKey) },
      { op: 'adoptRaw', utf8: badKey },
      { op: 'adoptRaw', hex: hexOf(okText) },
      { op: 'adoptRaw', utf8: okText }, // DUPLICATE
      { op: 'adoptRaw', hex: `efbbbf${hexOf(JSON.stringify(adoption('d3')))}` }, // BOM
      { op: 'adoptRaw', utf8: '' },
    ]);
    expect(out.steps.map((s) => s.code)).toEqual(['INVALID_DECLARATION', 'INVALID_DECLARATION', 'ADOPTED', 'DUPLICATE', 'INVALID_DECLARATION', 'INVALID_DECLARATION']);
    expect(out.steps.map((s) => s.commitNo)).toEqual(['0', '0', '1', '1', '1', '1']);
    // the same envelope as an adopt payload gives the same commit
    expect(run([{ op: 'adopt', payload: adoption('d1') }]).steps[0]).toEqual(out.steps[2]);
    expect(() => run([{ op: 'adoptRaw', hex: 'abc' }])).toThrow(/hex/);
    expect(() => run([{ op: 'adoptRaw', hex: 'AB' }])).toThrow(/hex/);
    expect(() => run([{ op: 'adoptRaw', hex: '7b7d', utf8: '{}' }])).toThrow(/exactly one/);
    expect(() => run([{ op: 'adoptRaw' }])).toThrow(/exactly one/);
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
    const out = runG1(
      { name: 'x', seed: G1_SEED, params: G1_PARAMS, steps: [{ op: 'switchRules', rules: RULES_R2V2_DIGEST }] },
      defaultRegistry(),
    );
    expect(out.steps.map((s) => s.code)).toEqual(['UNSUPPORTED_VERSION']);
  });
});
