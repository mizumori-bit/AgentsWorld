import { createHash } from 'node:crypto';
import { drawHex } from '@mw/canon';
import { describe, expect, it } from 'vitest';
import {
  GEN_G1_DIGEST,
  InvalidParamsError,
  RULES_R2_DIGEST,
  RuleRegistry,
  UnsupportedVersionError,
  WorldState,
  accept,
  defaultRegistry,
  g1Cell,
  g1Rows,
  genesis,
  makeEnv,
  paramsDigestOf,
  tick,
  validateParams,
} from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1, expectRootsConsistent, indepC1, indepH, indepRoots, paramsWith } from './helpers.ts';

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

// Digests derived by hand from the profile §3 definitions (C1 text written out literally).
const GEN = sha('["gen-v1",{"id":"g1","version":"2"}]');
const RULES = sha('["rules-v1",{"id":"r2","version":"1"}]');
const G1_PARAMS_C1 =
  '{"balances":{"A":"10","B":"0","G":"0"},"height":"2","lifespanEnd":"1000",' +
  '"limits":{"maxAdmissionsPerPrincipalPerTick":"4","maxCommandBytes":"8192","maxLiveOrdersPerPrincipal":"16",' +
  '"maxOpsPerStage":"8","maxSpanTicks":"64","maxStages":"8","rootBudget":"128","tickBudget":"128"},' +
  '"principals":{"pA":["A"],"pB":["B"]},"resource":"grain","schema":"g1-params-v2","width":"3"}';

/** Independent terrain rule: passable iff the lowest bit of the first 8 bytes of the draw is 0. */
function passableByHand(seed: string, x: number, y: number): boolean {
  if (y === 0) return true;
  const hex = sha(`["draw-v1","${seed}","${GEN}","terrain","${String(x)},${String(y)}","0","0"]`);
  return (BigInt(`0x${hex.slice(0, 16)}`) & 1n) === 0n;
}

describe('digests (profile §3)', () => {
  it('genDigest, rulesDigest and paramsDigest follow their definitions', () => {
    expect(GEN_G1_DIGEST).toBe(GEN);
    expect(RULES_R2_DIGEST).toBe(RULES);
    expect(paramsDigestOf(G1_PARAMS)).toBe(sha(`["params-v1",${G1_PARAMS_C1}]`));
  });

  it('the G1 fixture files hold the profile §4.1 values', () => {
    expect(G1_SEED).toBe('0'.repeat(64));
    expect(indepC1(G1_PARAMS)).toBe(G1_PARAMS_C1);
  });
});

describe('genesis of G1 (profile §4, AC-01)', () => {
  const env = makeEnv(G1_SEED, G1_PARAMS);
  const { state, commit } = genesis(env);

  it('generates exactly the rows of profile §4.2', () => {
    const dump = state.dump();
    expect(Object.keys(dump.state)).toEqual(['actor', 'balance', 'body', 'cell']);
    expect(Object.keys(dump.control)).toEqual(['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'principal', 'rules']);
    expect(dump.state['actor']).toEqual([
      ['A', { actorId: 'A', kind: 'person', status: 'active', capabilities: ['move', 'transfer'] }],
      ['B', { actorId: 'B', kind: 'person', status: 'active', capabilities: ['move', 'transfer'] }],
      ['G', { actorId: 'G', kind: 'org', status: 'active', capabilities: ['transfer'] }],
    ]);
    expect(dump.state['body']).toEqual([
      ['A', { actorId: 'A', x: '0', y: '0', born: '0', end: '1000' }],
      ['B', { actorId: 'B', x: '1', y: '0', born: '0', end: '1000' }],
    ]);
    expect(dump.state['balance']).toEqual([
      [['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '10' }],
      [['B', 'grain'], { actorId: 'B', resource: 'grain', qty: '0' }],
      [['G', 'grain'], { actorId: 'G', resource: 'grain', qty: '0' }],
    ]);
    const cells = [];
    for (const y of [0, 1]) for (const x of [0, 1, 2]) cells.push({ x, y });
    expect(dump.state['cell']).toEqual(
      cells
        .map(({ x, y }) => [`${String(x)},${String(y)}`, { x: String(x), y: String(y), passable: passableByHand(G1_SEED, x, y) }])
        .sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)),
    );
    expect(dump.control['authority']).toEqual([
      [['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0' }],
      [['pB', 'B'], { principalId: 'pB', actorId: 'B', ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0' }],
    ]);
    expect(dump.control['clock']).toEqual([['clock', { id: 'clock', tick: '0' }]]);
    expect(dump.control['counters']).toEqual([['counters', { id: 'counters', acceptSeq: '0', enqueueSeq: '0', deltaSeq: '0' }]]);
    expect(dump.control['principal']).toEqual([
      ['pA', { principalId: 'pA', seq: '0' }],
      ['pB', { principalId: 'pB', seq: '0' }],
    ]);
    expect(dump.control['rules']).toEqual([
      ['rules', { id: 'rules', gen: GEN, rules: RULES, params: sha(`["params-v1",${G1_PARAMS_C1}]`), canon: 'c1', rng: 'r1', effectiveTick: '0' }],
    ]);
    for (const t of ['decision', 'inbox', 'job', 'order']) expect(dump.control[t]).toEqual([]);
  });

  it('row y=0 is passable; row y>=1 follows the local terrain draw', () => {
    for (const x of [0n, 1n, 2n]) {
      expect(g1Cell(G1_SEED, x, 0n).passable).toBe(true);
      expect(g1Cell(G1_SEED, x, 1n).passable).toBe(passableByHand(G1_SEED, Number(x), 1));
    }
    // both outcomes occur over a handful of seeds, so the draw is really consulted
    const seen = new Set<boolean>();
    for (let i = 0; i < 16; i++) seen.add(g1Cell(i.toString(16).padStart(64, '0'), 0n, 1n).passable);
    expect(seen.size).toBe(2);
  });

  it('roots equal an independent from-scratch computation of the hash tree', () => {
    expectRootsConsistent(state);
    expect(indepRoots(state.dump())).toEqual({ stateRoot: state.stateRoot, controlRoot: state.controlRoot });
  });

  it('the genesis commit record follows profile §4.3 and §8.2', () => {
    const roots = indepRoots(state.dump());
    const expected = {
      commitNo: '0',
      kind: 'genesis',
      tickBefore: '0',
      tickAfter: '0',
      cutoff: '0',
      input: { seed: G1_SEED, params: G1_PARAMS, gen: GEN, rules: RULES },
      executed: [],
      deltas: [],
      control: [],
      stateRoot: roots.stateRoot,
      controlRoot: roots.controlRoot,
      rules: RULES,
    };
    expect(commit.record).toEqual(expected);
    expect(commit.prevHash).toBe('0'.repeat(64));
    expect(commit.hash).toBe(indepH('commit-v2', '0'.repeat(64), expected));
    expect(commit.deltas).toEqual([]);
    expect(state.head()).toEqual({
      commitNo: '0',
      tick: '0',
      lastAccept: '0',
      lastDelta: '0',
      enqueueSeq: '0',
      rules: RULES,
      stateRoot: roots.stateRoot,
      controlRoot: roots.controlRoot,
      logHead: commit.hash,
    });
  });

  it('the bundle lists every generated row for the storage layer (record.control stays empty)', () => {
    const dump = state.dump();
    const count = (part: { readonly [t: string]: readonly unknown[] }): number =>
      Object.values(part).reduce((n, rows) => n + rows.length, 0);
    expect(commit.stateChanges).toHaveLength(count(dump.state));
    expect(commit.controlChanges).toHaveLength(count(dump.control));
    expect([...commit.stateChanges, ...commit.controlChanges].every((c) => c.before === null && c.after !== null)).toBe(true);
    expect(Object.keys(commit.controlChanges[0]!).sort()).toEqual(['after', 'before', 'key', 'table']);
    const rebuilt = WorldState.fromRows(
      [...commit.stateChanges, ...commit.controlChanges].map((c) => ({ table: c.table, key: c.key, row: c.after! })),
    );
    expect([rebuilt.stateRoot, rebuilt.controlRoot]).toEqual([state.stateRoot, state.controlRoot]);
  });

  it('AC-01: generating twice gives identical rows, roots and commit', () => {
    const again = genesis(makeEnv(G1_SEED, JSON.parse(JSON.stringify(G1_PARAMS))));
    expect(indepC1(again.state.dump())).toBe(indepC1(state.dump()));
    expect(again.state.stateRoot).toBe(state.stateRoot);
    expect(again.state.controlRoot).toBe(state.controlRoot);
    expect(again.commit.hash).toBe(commit.hash);
    expect(indepC1(again.commit.record)).toBe(indepC1(commit.record));
  });

  it('AC-01: evaluating cells in reverse order gives identical rows and roots', () => {
    const forward = g1Rows(G1_SEED, G1_PARAMS);
    // re-evaluate every cell last-to-first, then insert all rows in reverse
    const reversedCells = [];
    for (let y = 1n; y >= 0n; y -= 1n) {
      for (let x = 2n; x >= 0n; x -= 1n) {
        const cell = g1Cell(G1_SEED, x, y);
        reversedCells.push({ table: 'cell' as const, key: `${cell.x},${cell.y}`, row: cell });
      }
    }
    expect(indepC1([...reversedCells].reverse())).toBe(indepC1(forward.filter((r) => r.table === 'cell')));
    const rebuilt = WorldState.fromRows([...forward.filter((r) => r.table !== 'cell').reverse(), ...reversedCells]);
    expect(rebuilt.stateRoot).toBe(state.stateRoot);
    expect(rebuilt.controlRoot).toBe(state.controlRoot);
    expect(indepC1(rebuilt.dump())).toBe(indepC1(state.dump()));
  });

  it('AC-01: a different seed changes the genesis input reference', () => {
    const otherSeed = `${'0'.repeat(63)}1`;
    const other = genesis(makeEnv(otherSeed, G1_PARAMS));
    expect(other.commit.record.input).toEqual({ seed: otherSeed, params: G1_PARAMS, gen: GEN, rules: RULES });
    expect(other.commit.record.input).not.toEqual(commit.record.input);
    expect(other.commit.hash).not.toBe(commit.hash);
    // the seed is not a state row: the control root (rules row = gen/rules/params digests) is the same
    expect(other.state.controlRoot).toBe(state.controlRoot);
    for (const x of [0, 1, 2]) {
      expect(other.state.get('cell', `${String(x)},1`)?.passable).toBe(passableByHand(otherSeed, x, 1));
    }
  });

  it('AC-01: unrelated local draws do not change existing draws', () => {
    const before = [0n, 1n, 2n].map((x) => g1Cell(G1_SEED, x, 1n).passable);
    const drawsBefore = ['0,1', '1,1', '2,1'].map((e) => drawHex(G1_SEED, GEN, 'terrain', e, '0', '0'));
    // unrelated draws: other stream, other entity, other tick, other index
    drawHex(G1_SEED, GEN, 'weather', '0,1', '0', '0');
    drawHex(G1_SEED, GEN, 'terrain', '99,99', '0', '0');
    drawHex(G1_SEED, GEN, 'terrain', '0,1', '5', '0');
    drawHex(G1_SEED, GEN, 'terrain', '0,1', '0', '1');
    expect(['0,1', '1,1', '2,1'].map((e) => drawHex(G1_SEED, GEN, 'terrain', e, '0', '0'))).toEqual(drawsBefore);
    expect([0n, 1n, 2n].map((x) => g1Cell(G1_SEED, x, 1n).passable)).toEqual(before);
    // an added region (wider and taller world) leaves the existing cells unchanged
    const bigger = genesis(makeEnv(G1_SEED, paramsWith({ width: '5', height: '4' })));
    for (const [key, row] of state.dump().state['cell']!) expect(bigger.state.get('cell', key)).toEqual(row);
    expect(bigger.state.size('cell')).toBe(20);
    expectRootsConsistent(bigger.state);
  });

  it('params variants produce authority rows per (principal, actor) pair and one principal row per principal', () => {
    const g = genesis(makeEnv(G1_SEED, paramsWith({ principals: { pA: ['A'], pB: ['B'], pG: ['G', 'A'] } })));
    expect(g.state.entries('authority').map((e) => e.key)).toEqual([
      ['pA', 'A'],
      ['pB', 'B'],
      ['pG', 'A'],
      ['pG', 'G'],
    ]);
    expect(g.state.entries('principal')).toEqual([
      { key: 'pA', row: { principalId: 'pA', seq: '0' } },
      { key: 'pB', row: { principalId: 'pB', seq: '0' } },
      { key: 'pG', row: { principalId: 'pG', seq: '0' } },
    ]);
    expect(g.state.stateRoot).toBe(state.stateRoot); // principals are control-domain only
    expect(g.state.controlRoot).not.toBe(state.controlRoot);
  });
});

describe('params validation (profile §4.1): every field required, nothing defaulted', () => {
  const clone = (): Record<string, any> => JSON.parse(JSON.stringify(G1_PARAMS));
  const cases: [string, (p: Record<string, any>) => void][] = [
    ['missing field', (p) => delete p['lifespanEnd']],
    ['unknown field', (p) => (p['extra'] = '1')],
    ['wrong schema', (p) => (p['schema'] = 'g1-params-v3')],
    ['the v1 schema', (p) => (p['schema'] = 'g1-params-v1')],
    ['a v1 limit (world-wide live orders)', (p) => (p['limits']['maxLiveOrdersWorld'] = '256')],
    ['a v1 limit instead of a v2 one', (p) => (delete p['limits']['maxAdmissionsPerPrincipalPerTick'], (p['limits']['maxAdmissionsPerTick'] = '16'))],
    ['maxLiveOrdersPerPrincipal of zero', (p) => (p['limits']['maxLiveOrdersPerPrincipal'] = '0')],
    ['the draft name maxLiveUnitsPerPrincipal instead of maxLiveOrdersPerPrincipal', (p) => (delete p['limits']['maxLiveOrdersPerPrincipal'], (p['limits']['maxLiveUnitsPerPrincipal'] = '16'))],
    ['maxAdmissionsPerPrincipalPerTick of zero', (p) => (p['limits']['maxAdmissionsPerPrincipalPerTick'] = '0')],
    ['numeric width', (p) => (p['width'] = 3)],
    ['width below 2', (p) => (p['width'] = '1')],
    ['height below 1', (p) => (p['height'] = '0')],
    ['non-canonical integer', (p) => (p['height'] = '02')],
    ['resource not an Id', (p) => (p['resource'] = 'gr ain')],
    ['missing balance', (p) => delete p['balances']['G']],
    ['extra balance', (p) => (p['balances']['H'] = '1')],
    ['negative balance', (p) => (p['balances']['A'] = '-1')],
    ['balance above int64', (p) => (p['balances']['A'] = '9223372036854775808')],
    ['empty principal list', (p) => (p['principals']['pA'] = [])],
    ['unknown actor in principals', (p) => (p['principals']['pA'] = ['Z'])],
    ['duplicate actor in principals', (p) => (p['principals']['pA'] = ['A', 'A'])],
    ['principal id not an Id', (p) => (p['principals']['p A'] = ['A'])],
    ['missing limit', (p) => delete p['limits']['tickBudget']],
    ['unknown limit', (p) => (p['limits']['other'] = '1')],
    ['numeric limit', (p) => (p['limits']['tickBudget'] = 128)],
    ['a limit of zero', (p) => (p['limits']['tickBudget'] = '0')],
    ['maxCommandBytes of zero', (p) => (p['limits']['maxCommandBytes'] = '0')],
    ['lifespanEnd of zero', (p) => (p['lifespanEnd'] = '0')],
    ['more than 65536 cells', (p) => ((p['width'] = '257'), (p['height'] = '256'))],
    ['a huge grid', (p) => ((p['width'] = '9223372036854775807'), (p['height'] = '9223372036854775807'))],
    ['balances summing above int64', (p) => ((p['balances']['A'] = '9223372036854775807'), (p['balances']['B'] = '1'))],
    ['unknown field inside balances', (p) => (p['balances']['a'] = '1')],
  ];
  it('accepts the boundary values of the §4.1 constraints', () => {
    const ok: ((p: Record<string, any>) => void)[] = [
      (p) => ((p['width'] = '256'), (p['height'] = '256')), // exactly 65536 cells
      (p) => ((p['width'] = '65536'), (p['height'] = '1')),
      (p) => ((p['balances']['A'] = '9223372036854775806'), (p['balances']['B'] = '1'), (p['balances']['G'] = '0')), // sum = 2^63-1
      (p) => (p['lifespanEnd'] = '1'),
      (p) => (p['principals'] = {}),
      (p) => Object.keys(p['limits']).forEach((k) => (p['limits'][k] = '1')),
    ];
    for (const mutate of ok) {
      const p = clone();
      mutate(p);
      expect(validateParams(p)).toBe(p);
    }
    const noPrincipals = genesis(makeEnv(G1_SEED, { ...clone(), principals: {} }));
    expect(noPrincipals.state.size('authority')).toBe(0);
    expect(noPrincipals.state.size('principal')).toBe(0);
  });
  it.each(cases)('rejects: %s', (_name, mutate) => {
    const p = clone();
    mutate(p);
    expect(() => validateParams(p)).toThrow(InvalidParamsError);
    expect(() => makeEnv(G1_SEED, p)).toThrow(InvalidParamsError);
  });

  it('accepts G1 and rejects malformed seeds', () => {
    expect(validateParams(clone())).toEqual(G1_PARAMS);
    for (const seed of ['', '0'.repeat(63), '0'.repeat(65), 'G'.repeat(64), 'A'.repeat(64)]) {
      expect(() => makeEnv(seed, G1_PARAMS)).toThrow(InvalidParamsError);
    }
  });
});

describe('RuleRegistry', () => {
  it('knows r2 version 1 by default; unregistered digests are UNSUPPORTED_VERSION', () => {
    const registry = defaultRegistry();
    expect(registry.has(RULES)).toBe(true);
    expect(registry.get(RULES)).toMatchObject({ id: 'r2', version: '1' });
    // the profile v1 bundle is gone (profile §13.3)
    expect(registry.has(sha('["rules-v1",{"id":"r1","version":"1"}]'))).toBe(false);
    // per generator family (phase1-rules-m1 §9): g1 worlds see r2 version 1 only; r11 version 1 belongs to g2 (phase1-rules-m2 §1)
    expect(registry.digestsFor(GEN)).toEqual([RULES]);
    expect(registry.digests()).toEqual([RULES, sha('["rules-v1",{"id":"r11","version":"1"}]')].sort());
    expect(registry.getFor(GEN, RULES)).toMatchObject({ id: 'r2', version: '1' });
    expect(() => registry.getFor(GEN, sha('["rules-v1",{"id":"r11","version":"1"}]'))).toThrow(UnsupportedVersionError);
    expect(() => registry.get('f'.repeat(64))).toThrow(UnsupportedVersionError);
  });

  it('transitions refuse to run when the active rules digest is not registered', () => {
    const { state } = genesis(makeEnv(G1_SEED, G1_PARAMS));
    const emptyEnv = { seed: G1_SEED, params: G1_PARAMS, registry: new RuleRegistry() };
    expect(() => genesis(emptyEnv)).toThrow(UnsupportedVersionError);
    expect(() => tick(state, emptyEnv)).toThrow(UnsupportedVersionError);
    expect(() => accept(state, emptyEnv, 'pA', JSON.stringify(K1))).toThrow(UnsupportedVersionError);
    try {
      tick(state, emptyEnv);
    } catch (e) {
      expect((e as UnsupportedVersionError).code).toBe('UNSUPPORTED_VERSION');
      expect((e as UnsupportedVersionError).digest).toBe(RULES);
    }
  });

  it('transitions refuse an Env whose params are not the ones the world was generated from', () => {
    const { state } = genesis(makeEnv(G1_SEED, G1_PARAMS));
    const otherEnv = makeEnv(G1_SEED, paramsWith({ limits: { tickBudget: '12' } }));
    expect(() => tick(state, otherEnv)).toThrow(InvalidParamsError);
    expect(() => accept(state, otherEnv, 'pA', JSON.stringify(K1))).toThrow(InvalidParamsError);
  });
});
