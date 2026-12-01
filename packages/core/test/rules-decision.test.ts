// Profile §11: switchRules and adoptDecision at the pure layer.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  R2V2_RULES,
  R2_RULES,
  RULES_R2V2_DIGEST,
  RULES_R2_DIGEST,
  RuleRegistry,
  UnsupportedVersionError,
  adoptionShapeProblem,
  applyCommit,
  defaultRegistry,
  genesis,
  makeEnv,
  publicReceiptOf as receiptOf,
  testRegistry,
} from '../src/index.ts';
import type { AdoptResult, SwitchRulesResult } from '../src/index.ts';
import {
  G1_PARAMS,
  G1_SEED,
  K1,
  K2,
  WORLD_ID,
  World,
  adoption,
  cancel,
  command,
  expectRootsConsistent,
  indepC1,
  indepH,
  paramsWith,
  snapshotOf,
  stage,
  transfer,
} from './helpers.ts';

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const V1 = sha('["rules-v1",{"id":"r2","version":"1"}]');
const V2 = sha('["rules-v1",{"id":"r2","version":"2"}]');

/** Run an operation that must be rejected and assert that nothing at all happened. */
function expectNothingRecorded<T extends SwitchRulesResult | AdoptResult>(w: World, run: () => T, code: T['code']): T {
  const before = w.state;
  const snapshot = snapshotOf(before);
  const commits = w.commits.length;
  const result = run();
  expect(result.code).toBe(code);
  expect(w.state).toBe(before);
  expect(snapshotOf(w.state)).toBe(snapshot);
  expect(w.commits).toHaveLength(commits);
  expect('state' in result).toBe(false);
  expect('commit' in result).toBe(false);
  return result;
}

describe('rule bundle digests and registries', () => {
  it('r2 version 2 is the test-only alias H("rules-v1", {"id":"r2","version":"2"})', () => {
    expect(RULES_R2_DIGEST).toBe(V1);
    expect(RULES_R2V2_DIGEST).toBe(V2);
    expect(R2V2_RULES).toMatchObject({ id: 'r2', version: '2', digest: V2 });
    expect(R2_RULES).toMatchObject({ id: 'r2', version: '1', digest: V1 });
    // same implementation behind both digests
    const impl = (r: typeof R2_RULES): unknown[] => [Reflect.get(r, 'accept'), Reflect.get(r, 'tick')];
    expect(impl(R2V2_RULES)[0]).toBe(impl(R2_RULES)[0]);
    expect(impl(R2V2_RULES)[1]).toBe(impl(R2_RULES)[1]);
  });

  it('the alias can be registered but is not part of defaultRegistry()', () => {
    const G1 = indepH('gen-v1', { id: 'g1', version: '2' });
    expect(defaultRegistry().digestsFor(G1)).toEqual([V1]);
    expect(defaultRegistry().has(V2)).toBe(false);
    expect(testRegistry().digestsFor(G1)).toEqual([V1, V2].sort());
    expect(new RuleRegistry().register(R2_RULES).register(R2V2_RULES).has(V2)).toBe(true);
  });
});

describe('switchRules (profile §11.1)', () => {
  it('checks run in order: shape, registry, no change, quiescence', () => {
    const w = new World();
    for (const bad of ['zz', '', V2.toUpperCase(), V2.slice(1), `${V2}0`]) {
      expectNothingRecorded(w, () => w.switchRules(bad), 'INVALID_DECLARATION');
    }
    expectNothingRecorded(w, () => w.switchRules('1'.repeat(64)), 'UNSUPPORTED_VERSION');
    expectNothingRecorded(w, () => w.switchRules(V1), 'NO_CHANGE');
    w.mustAccept('pA', K1);
    // with a live order: malformed, unknown and unchanged are still reported first
    expectNothingRecorded(w, () => w.switchRules('zz'), 'INVALID_DECLARATION');
    expectNothingRecorded(w, () => w.switchRules('1'.repeat(64)), 'UNSUPPORTED_VERSION');
    expectNothingRecorded(w, () => w.switchRules(V1), 'NO_CHANGE');
    expectNothingRecorded(w, () => w.switchRules(V2), 'NOT_QUIESCENT'); // pending
    w.tick();
    expect(w.order('o/1').status).toBe('waiting');
    expectNothingRecorded(w, () => w.switchRules(V2), 'NOT_QUIESCENT'); // waiting
    w.tick(4);
    expect(w.order('o/1').status).toBe('completed');
    expect(w.switchRules(V2).code).toBe('RULES_SWITCHED');
  });

  it('a world whose registry lacks the alias cannot switch to it', () => {
    const w = new World(G1_PARAMS, G1_SEED, defaultRegistry());
    expectNothingRecorded(w, () => w.switchRules(V2), 'UNSUPPORTED_VERSION');
  });

  it('terminal orders (failed, cancelled, expired) do not block; pending cancel jobs do not either', () => {
    const w = new World(paramsWith({ limits: { tickBudget: '16' } }));
    w.mustAccept('pA', command('one', 'A', 9, stage(0, transfer('B', 1)))); // completes (cost 4)
    w.mustAccept('pA', command('bad', 'A', 9, stage(0, transfer('B', 99)))); // fails (cost 4)
    w.mustAccept('pA', K1); // cost 7
    w.mustAccept('pA', cancel('c1', 'k1')); // cancels k1 after its first stage (cost 1): 16 in all
    w.tick();
    expect(w.state.rows('order').map((o) => o.status)).toEqual(['completed', 'failed', 'cancelled']);
    // a cancel job left pending after its order ended: two orders of cost 8 use the whole budget, the cancel is deferred
    const three = stage(0, transfer('B', 1), transfer('B', 1), transfer('B', 1));
    w.mustAccept('pA', command('last', 'A', 9, three));
    w.mustAccept('pA', command('last2', 'A', 9, three));
    w.mustAccept('pA', cancel('c2', 'last'));
    w.tick();
    expect(w.state.rows('order').map((o) => o.status)).toEqual(['completed', 'failed', 'cancelled', 'completed', 'completed']);
    expect(w.pendingJobs()).toEqual(['c/7']); // a pending cancel job is not an order
    expect(w.switchRules(V2).code).toBe('RULES_SWITCHED');
    const [c] = w.tick(); // the cancel job is processed under the new bundle
    expect(c!.record.executed).toEqual([{ jobId: 'c/7', outcome: 'already_terminal', reason: null, deltaSeq: null }]);
    expect(c!.record.rules).toBe(V2);
  });

  it('the rules commit changes only the rules row; nothing else moves', () => {
    const w = new World();
    w.mustAccept('pA', K2);
    w.tick(3);
    const before = w.state;
    const result = w.switchRules(V2);
    if (result.code !== 'RULES_SWITCHED') throw new Error(result.code);
    const rulesBefore = before.get('rules', 'rules')!;
    const expectedRecord = {
      commitNo: '5',
      kind: 'rules',
      tickBefore: '3',
      tickAfter: '3',
      cutoff: '1',
      input: { rules: V2 },
      executed: [],
      deltas: [],
      control: [
        {
          table: 'rules',
          key: 'rules',
          before: rulesBefore,
          after: { ...rulesBefore, rules: V2, effectiveTick: '4' },
        },
      ],
      stateRoot: before.stateRoot,
      controlRoot: result.state.controlRoot,
      rules: V2,
    };
    expect(result.commit.record).toEqual(expectedRecord);
    expect(result.commit.hash).toBe(indepH('commit-v2', before.logHead, expectedRecord));
    expect(result.commit.prevHash).toBe(before.logHead);
    expect(result.commit.deltas).toEqual([]);
    expect(result.commit.stateChanges).toEqual([]);
    expect(result.commit.controlChanges).toEqual(expectedRecord.control);
    expect(result.state.get('rules', 'rules')).toEqual({
      id: 'rules',
      gen: rulesBefore.gen,
      rules: V2,
      params: rulesBefore.params,
      canon: 'c1',
      rng: 'r1',
      effectiveTick: '4',
    });
    expect(result.state.head()).toEqual({ ...before.head(), commitNo: '5', rules: V2, controlRoot: result.state.controlRoot, logHead: result.commit.hash });
    expect(result.state.controlRoot).not.toBe(before.controlRoot);
    expectRootsConsistent(result.state);
    // only the rules table differs
    for (const t of ['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'principal'] as const) {
      expect(result.state.tableHash(t)).toBe(before.tableHash(t));
    }
  });

  it('AC-11: after the switch, acceptance and ticks run under the new digest; old deltas keep the old one', () => {
    const w = new World();
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('B', 1))));
    const [t1] = w.tick();
    expect(t1!.deltas[0]!.rules).toBe(V1);
    expect(t1!.record.rules).toBe(V1);
    expect(w.switchRules(V2).code).toBe('RULES_SWITCHED');
    expectNothingRecorded(w, () => w.switchRules(V2), 'NO_CHANGE');
    const accepted = w.accept('pA', command('b', 'A', 9, stage(0, transfer('B', 2)), stage(1, transfer('G', 1))));
    if (accepted.code !== 'ACCEPTED') throw new Error(accepted.code);
    expect(accepted.commit.record.rules).toBe(V2);
    const [t2] = w.tick();
    expect(t2!.record.rules).toBe(V2);
    expect(t2!.deltas[0]).toMatchObject({ deltaSeq: '2', rules: V2 });
    expectNothingRecorded(w, () => w.switchRules(V1), 'NOT_QUIESCENT'); // order b is waiting
    w.tick();
    expect(w.abg()).toBe('6/3/1');
    // back to version 1 at the next quiescent point
    const back = w.switchRules(V1);
    if (back.code !== 'RULES_SWITCHED') throw new Error(back.code);
    expect(back.commit.record).toMatchObject({ kind: 'rules', input: { rules: V1 }, rules: V1, tickBefore: '3', tickAfter: '3' });
    expect(w.state.get('rules', 'rules')).toMatchObject({ rules: V1, effectiveTick: '4' });
    // the recorded deltas are untouched history: digests stay as they were written
    expect(w.commits.flatMap((c) => c.deltas.map((d) => d.rules))).toEqual([V1, V2, V2]);
    expect(w.commits.map((c) => c.record.rules)).toEqual([V1, V1, V1, V2, V2, V2, V2, V1]);
  });

  it('the alias has the same meaning: a switched history ends in the same world rows', () => {
    const run = (switchAt: number | null): World => {
      const w = new World();
      w.mustAccept('pA', K2);
      w.tick();
      if (switchAt === 1) w.switchRules(V2);
      w.mustAccept('pA', command('next', 'A', 20, stage(0, transfer('G', 1)), stage(2, transfer('B', 1))));
      w.tick(4);
      return w;
    };
    const plain = run(null);
    const switched = run(1);
    expect(switched.abg()).toBe(plain.abg());
    expect(indepC1(switched.state.dump().state)).toBe(indepC1(plain.state.dump().state));
    // state rows are equal, so the state root is equal; the control root differs (rules row)
    expect(switched.state.stateRoot).toBe(plain.state.stateRoot);
    expect(switched.state.controlRoot).not.toBe(plain.state.controlRoot);
    expect(receiptOf(switched.state, 'pA', 'next')).toEqual(receiptOf(plain.state, 'pA', 'next'));
  });

  it('a state under an unregistered bundle refuses acceptance and ticks, and replays without any registry', () => {
    const w = new World();
    w.switchRules(V2);
    const v1Only = makeEnv(G1_SEED, G1_PARAMS, defaultRegistry());
    expect(() => new World(G1_PARAMS, G1_SEED, defaultRegistry()).env.registry.get(V2)).toThrow(UnsupportedVersionError);
    const stranded = new World(G1_PARAMS, G1_SEED, defaultRegistry());
    stranded.state = w.state; // a world that was switched elsewhere
    expect(() => stranded.tick()).toThrow(UnsupportedVersionError);
    expect(() => stranded.accept('pA', K1)).toThrow(UnsupportedVersionError);
    // replay evaluates no rule, so it needs no rule implementation
    let replayed = genesis(v1Only).state;
    for (const c of w.commits.slice(1)) replayed = applyCommit(replayed, JSON.parse(JSON.stringify(c)));
    expect(replayed.head()).toEqual(w.state.head());
  });
});

describe('adoptDecision (profile §11.2)', () => {
  it('ADOPTED: one decision row, one decision commit, nothing else moves', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.tick(2);
    const before = w.state;
    const envelope = adoption('d1', { observedTick: '2', deadlineTick: '3', use: 'npc-choice', role: 'npc/7', subject: 'B', allowedResultType: 'choice' }, { value: 'go-north', evidenceRefs: ['ev/1', 'ev/2'], providerId: 'stub/swap', providerVersion: '2', policyVersion: 'p9' });
    const result = w.adopt(envelope);
    if (result.code !== 'ADOPTED') throw new Error(JSON.stringify(result));
    const row = {
      requestId: 'd1',
      use: 'npc-choice',
      role: 'npc/7',
      subject: 'B',
      inputDigest: envelope.request.inputDigest,
      resultType: 'choice',
      providerId: 'stub/swap',
      providerVersion: '2',
      policyVersion: 'p9',
      value: 'go-north',
      evidenceRefs: ['ev/1', 'ev/2'],
      observedTick: '2',
      deadlineTick: '3',
      adoptedAtTick: '2',
    };
    const expectedRecord = {
      commitNo: '4',
      kind: 'decision',
      tickBefore: '2',
      tickAfter: '2',
      cutoff: '1',
      input: { principalId: 'sys/router', payload: envelope },
      executed: [],
      deltas: [],
      control: [{ table: 'decision', key: 'd1', before: null, after: row }],
      stateRoot: before.stateRoot,
      controlRoot: result.state.controlRoot,
      rules: V1,
    };
    expect(result.commit.record).toEqual(expectedRecord);
    expect(result.commit.hash).toBe(indepH('commit-v2', before.logHead, expectedRecord));
    expect(result.commit.deltas).toEqual([]);
    expect(result.commit.stateChanges).toEqual([]);
    expect(result.state.rows('decision')).toEqual([row]);
    expect(result.state.head()).toEqual({ ...before.head(), commitNo: '4', controlRoot: result.state.controlRoot, logHead: result.commit.hash });
    for (const t of ['authority', 'clock', 'counters', 'inbox', 'job', 'order', 'principal', 'rules'] as const) {
      expect(result.state.tableHash(t)).toBe(before.tableHash(t));
    }
    expectRootsConsistent(result.state);
    // the order continues exactly as without the decision
    w.tick(3);
    expect(w.abg()).toBe('5/3/2');
  });

  it('accepts bytes and any key order; the input digest is H("decision-input-v1", input)', () => {
    const w = new World();
    const envelope = adoption('d1');
    expect(envelope.request.inputDigest).toBe(sha(`["decision-input-v1",${indepC1(envelope.request.input)}]`));
    const reordered = JSON.stringify({ result: envelope.result, request: envelope.request, schema: envelope.schema }, null, 1);
    expect(w.adopt(new TextEncoder().encode(reordered)).code).toBe('ADOPTED');
    expect(w.commits.at(-1)!.record.input).toEqual({ principalId: 'sys/router', payload: envelope });
  });

  it.each([
    ['boolean', true],
    ['boolean', false],
    ['choice', 'option-a'],
    ['score', '0'],
    ['score', '9223372036854775807'],
    ['nli', 'entailment'],
    ['nli', 'neutral'],
    ['nli', 'contradiction'],
  ] as const)('value typing: %s accepts %j', (resultType, value) => {
    const w = new World();
    expect(w.adopt(adoption('d1', { allowedResultType: resultType }, { value })).code).toBe('ADOPTED');
    expect(w.state.get('decision', 'd1')).toMatchObject({ resultType, value });
  });

  it.each([
    ['boolean', 'true'],
    ['boolean', null],
    ['choice', true],
    ['choice', 'not an id'],
    ['choice', ''],
    ['score', '-1'],
    ['score', '01'],
    ['score', '9223372036854775808'],
    ['score', true],
    ['nli', 'maybe'],
    ['nli', false],
    ['boolean', ['x']],
    ['boolean', { v: true }],
  ] as const)('value typing: %s rejects %j as INVALID_DECLARATION', (resultType, value) => {
    const w = new World();
    expectNothingRecorded(w, () => w.adopt(adoption('d1', { allowedResultType: resultType }, { value: value as never })), 'INVALID_DECLARATION');
  });

  it('step 1: size cap, strict parsing, exact schema, enumerations', () => {
    const w = new World();
    const base = adoption('d1');
    const text = JSON.stringify(base);
    const invalid = (body: object | string | Uint8Array): void => void expectNothingRecorded(w, () => w.adopt(body), 'INVALID_DECLARATION');
    invalid('');
    invalid('{');
    invalid('[]');
    invalid(text.replace('"schemaVersion":"1"', '"schemaVersion":1'));
    invalid(text.replace('"value":true', '"value":true,"value":true'));
    invalid(String.fromCharCode(0xfeff) + text);
    invalid(Uint8Array.from([0xff, 0xfe, 0x7b, 0x7d]));
    invalid({ ...base, schema: 'decision-adoption-v2' });
    invalid({ ...base, key: 'k' });
    invalid({ schema: base.schema, request: base.request });
    invalid({ ...base, request: { ...base.request, extra: '1' } });
    invalid({ ...base, result: { ...base.result, extra: '1' } });
    for (const field of Object.keys(base.request)) {
      const request: Record<string, unknown> = { ...base.request };
      Reflect.deleteProperty(request, field);
      invalid({ ...base, request });
    }
    for (const field of Object.keys(base.result)) {
      const result: Record<string, unknown> = { ...base.result };
      Reflect.deleteProperty(result, field);
      invalid({ ...base, result });
    }
    invalid(adoption('d1', { schemaVersion: '2' as never }));
    invalid(adoption('d1', { worldId: 'not an id' }));
    invalid(adoption('bad id'));
    invalid(adoption('d1', { use: 'oracle' as never }));
    invalid(adoption('d1', { role: '' }));
    invalid(adoption('d1', { subject: 'a b' }));
    invalid(adoption('d1', { observedTick: '00' }));
    invalid(adoption('d1', { deadlineTick: '-1' }));
    invalid(adoption('d1', { inputDigest: 'abc' }));
    invalid(adoption('d1', { allowedResultType: 'float' as never }));
    invalid(adoption('d1', {}, { status: 'maybe' as never }));
    invalid(adoption('d1', {}, { resultType: 'float' as never }));
    invalid(adoption('d1', {}, { providerId: '' }));
    invalid(adoption('d1', {}, { providerVersion: 'v 1' }));
    invalid(adoption('d1', {}, { policyVersion: null as never }));
    invalid(adoption('d1', {}, { evidenceRefs: 'ev/1' as never }));
    invalid(adoption('d1', {}, { evidenceRefs: ['ok', 'not ok'] }));
    invalid(adoption('d1', {}, { inputDigest: 'ZZ' }));
    // a non-resolved result must carry value null
    invalid(adoption('d1', {}, { status: 'abstained', value: true }));
    invalid(adoption('d1', {}, { status: 'unavailable', value: 'x' }));
    // the raw size cap comes first
    const small = new World(paramsWith({ limits: { maxCommandBytes: String(Buffer.byteLength(text)) } }));
    expectNothingRecorded(small, () => small.adopt(`${text} `), 'INVALID_DECLARATION');
    expect(small.adopt(text).code).toBe('ADOPTED');
  });

  it('step 1, profile v1: every string and object key of the envelope is printable ASCII, inside request.input too', () => {
    const w = new World();
    // a correct digest over the input, so that without the ASCII rule each of these would be ADOPTED
    const withInput = (requestId: string, input: object, request: object = {}, result: object = {}): ReturnType<typeof adoption> =>
      adoption(requestId, { input: input as never, inputDigest: indepH('decision-input-v1', input), ...request }, result);
    const rejected = (body: object | string | Uint8Array): void => {
      const r = expectNothingRecorded(w, () => w.adopt(body), 'INVALID_DECLARATION');
      if (r.code === 'INVALID_DECLARATION') expect(r.detail).toMatch(/printable ASCII|BAD_KEY/);
    };
    const hiragana = 'こんにちは'; // NFC
    rejected(withInput('d1', { question: 'is-greeting', utterance: { lang: 'ja', lines: [hiragana] } }));
    rejected(new TextEncoder().encode(JSON.stringify(withInput('d1', { lines: [hiragana] })))); // the same as raw UTF-8 bytes
    rejected(withInput('d1', { q: 'café' })); // precomposed e-acute: NFC, still not ASCII
    rejected(withInput('d1', { q: 'bell\u0007' })); // JSON.stringify writes it as the escape \u0007
    expect(JSON.stringify(withInput('d1', { q: 'bell\u0007' }))).toContain('\\u0007');
    rejected(withInput('d1', { q: 'del\u007f' })); // a raw U+007F parses, but is not printable
    expect(JSON.stringify(withInput('d1', { q: 'del\u007f' }))).toContain('\u007f');
    rejected(withInput('d1', { deep: [[{ k: ['ok', `x${hiragana}`] }]] }));
    rejected(withInput('d1', { q: 'x' }, { role: '審判' }));
    rejected(withInput('d1', { q: 'x' }, {}, { evidenceRefs: ['ev/1', '証拠'] }));
    // a non-ASCII object key inside input is outside the C1 domain: refused by the strict parser ...
    rejected(JSON.stringify(withInput('d1', { q: 'x' })).replace('"q"', `"${hiragana}"`));
    // ... and by the envelope check itself when handed an already decoded value
    expect(adoptionShapeProblem(withInput('d1', { [hiragana]: 'x' }) as never)).toMatch(/object key in envelope\.request\.input is not printable ASCII/);
    expect(adoptionShapeProblem(withInput('d1', { a: ['ok', '\u007f'] }) as never)).toMatch(/envelope\.request\.input\.a\[1\] is not printable ASCII/);
    // step 1 comes before the world check
    rejected(withInput('d1', { lines: [hiragana] }, { worldId: 'w-other' }, { worldId: 'w-other' }));
    // printable ASCII is admitted: space, tilde, punctuation, the empty string
    const ascii = withInput('d1', { q: 'konnichiwa ~', empty: '', punctuation: ' !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~', list: [''] });
    expect(adoptionShapeProblem(ascii as never)).toBeNull();
    expect(w.adopt(ascii).code).toBe('ADOPTED');
    expect(w.state.get('decision', 'd1')).toMatchObject({ inputDigest: ascii.request.inputDigest });
  });

  it('request.input may be any C1 value, including null, and is not stored (only its digest is)', () => {
    const w = new World();
    for (const [i, input] of [null, true, 'text', ['a', ['b']], {}, { deep: { list: [null, false] } }].entries()) {
      const envelope = adoption(`d${String(i)}`, { input, inputDigest: indepH('decision-input-v1', input) });
      expect(w.adopt(envelope).code).toBe('ADOPTED');
    }
    expect(Object.keys(w.state.get('decision', 'd5')!)).not.toContain('input');
  });

  it('step 2: world attribution → NOT_AVAILABLE', () => {
    const w = new World();
    expectNothingRecorded(w, () => w.adopt(adoption('d1'), 'w-other'), 'NOT_AVAILABLE');
    expectNothingRecorded(w, () => w.adopt(adoption('d1', { worldId: 'w-other' })), 'NOT_AVAILABLE'); // both parts name another world
    expectNothingRecorded(w, () => w.adopt(adoption('d1', {}, { worldId: 'w-other' })), 'NOT_AVAILABLE'); // only the result does
    const mixed = adoption('d1', { worldId: 'w-other' });
    mixed.result.worldId = WORLD_ID;
    expectNothingRecorded(w, () => w.adopt(mixed), 'NOT_AVAILABLE'); // only the request does
    expectNothingRecorded(w, () => w.adopt(adoption('d1'), ''), 'NOT_AVAILABLE');
    expect(w.adopt(adoption('d1')).code).toBe('ADOPTED');
  });

  it('step 3: correlation → DECISION_MISMATCH', () => {
    const w = new World();
    w.tick(2);
    const mismatch = (envelope: object): void => void expectNothingRecorded(w, () => w.adopt(envelope), 'DECISION_MISMATCH');
    mismatch(adoption('d1', {}, { requestId: 'd2' }));
    mismatch(adoption('d1', {}, { inputDigest: 'ab'.repeat(32) })); // result does not echo the request digest
    mismatch(adoption('d1', { inputDigest: 'ab'.repeat(32) })); // request digest (echoed by the result) is not H(input)
    const tampered = adoption('d1');
    tampered.request.input = { question: 'may-transfer', actor: 'A', to: 'B', qty: '300' }; // input changed after digesting
    mismatch(tampered);
    mismatch(adoption('d1', { allowedResultType: 'score' }, { resultType: 'boolean', value: true }));
    mismatch(adoption('d1', {}, { resultType: 'choice', value: 'x' }));
    mismatch(adoption('d1', { observedTick: '3' })); // observed in the future (t = 2)
    expect(w.adopt(adoption('d1', { observedTick: '2' })).code).toBe('ADOPTED');
  });

  it('step 4: a requestId is adopted at most once, whatever the later envelope says → DUPLICATE', () => {
    const w = new World();
    expect(w.adopt(adoption('d1')).code).toBe('ADOPTED');
    expectNothingRecorded(w, () => w.adopt(adoption('d1')), 'DUPLICATE'); // identical
    expectNothingRecorded(w, () => w.adopt(adoption('d1', {}, { value: false })), 'DUPLICATE'); // the opposite answer
    expectNothingRecorded(w, () => w.adopt(adoption('d1', {}, { providerId: 'stub/swap' })), 'DUPLICATE');
    expectNothingRecorded(w, () => w.adopt(adoption('d1', {}, { status: 'abstained', value: null })), 'DUPLICATE'); // before NOT_ADOPTABLE
    expectNothingRecorded(w, () => w.adopt(adoption('d1', { deadlineTick: '0' })), 'DUPLICATE'); // before EXPIRED
    w.tick(3);
    expectNothingRecorded(w, () => w.adopt(adoption('d1')), 'DUPLICATE');
    expect(w.state.rows('decision')).toHaveLength(1);
    expect(w.state.get('decision', 'd1')).toMatchObject({ value: true, providerId: 'stub/rule', adoptedAtTick: '0' });
    expect(w.commits.filter((c) => c.record.kind === 'decision')).toHaveLength(1);
  });

  it('step 5: only resolved results are adoptable → NOT_ADOPTABLE', () => {
    const w = new World();
    for (const status of ['abstained', 'needs_revision', 'unsupported', 'unavailable'] as const) {
      expectNothingRecorded(w, () => w.adopt(adoption('d1', {}, { status, value: null })), 'NOT_ADOPTABLE');
    }
    // ... and NOT_ADOPTABLE is reported before a passed deadline
    expectNothingRecorded(w, () => w.adopt(adoption('d1', { deadlineTick: '0' }, { status: 'abstained', value: null })), 'NOT_ADOPTABLE');
  });

  it('step 6: a decision is usable only while t + 1 <= deadlineTick → EXPIRED', () => {
    const w = new World();
    w.tick(4); // t = 4
    expectNothingRecorded(w, () => w.adopt(adoption('late', { deadlineTick: '4' })), 'EXPIRED'); // t + 1 = 5 > 4
    expectNothingRecorded(w, () => w.adopt(adoption('late', { deadlineTick: '0' })), 'EXPIRED');
    expect(w.adopt(adoption('late', { deadlineTick: '5' })).code).toBe('ADOPTED'); // t + 1 = 5 <= 5
    expect(w.state.get('decision', 'late')).toMatchObject({ adoptedAtTick: '4', deadlineTick: '5' });
  });

  it('precedence across steps follows the profile order', () => {
    const w = new World();
    w.adopt(adoption('d1'));
    // wrong world beats everything after step 1
    expectNothingRecorded(w, () => w.adopt(adoption('d1', { worldId: 'w-other', observedTick: '9', deadlineTick: '0' })), 'NOT_AVAILABLE');
    // a correlation problem beats DUPLICATE
    expectNothingRecorded(w, () => w.adopt(adoption('d1', { observedTick: '9' })), 'DECISION_MISMATCH');
    // a malformed envelope beats a wrong world
    expectNothingRecorded(w, () => w.adopt({ ...adoption('d1', { worldId: 'w-other' }), extra: '1' }), 'INVALID_DECLARATION');
  });

  it('adoption never causes an effect: the matching command is still checked against the current state (AC-18 core)', () => {
    const w = new World();
    const approved = adoption('ok-50', { input: { question: 'may-transfer', actor: 'A', to: 'B', qty: '50' }, inputDigest: indepH('decision-input-v1', { question: 'may-transfer', actor: 'A', to: 'B', qty: '50' }) });
    expect(w.adopt(approved).code).toBe('ADOPTED');
    expect(w.abg()).toBe('10/0/0');
    // insufficient funds: accepted as a unit, rejected at execution, zero deltas
    w.mustAccept('pA', command('big', 'A', 9, stage(0, transfer('B', 50))));
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([{ jobId: 'j/1/0', outcome: 'failed', reason: 'INSUFFICIENT', deltaSeq: null }]);
    expect(c!.deltas).toEqual([]);
    expect(w.abg()).toBe('10/0/0');
    // no machine authority: rejected before acceptance
    expect(w.accept('pB', command('big2', 'A', 9, stage(0, transfer('B', 1)))).code).toBe('NOT_AVAILABLE');
    expect(w.state.head().lastDelta).toBe('0');
  });

  it('the adoption port is separate: an adoption envelope sent through accept is an unknown schema, and vice versa', () => {
    const w = new World();
    expect(w.accept('pA', adoption('d1')).code).toBe('INVALID_DECLARATION');
    expect(w.accept('sys/router', adoption('d1')).code).toBe('INVALID_DECLARATION');
    expectNothingRecorded(w, () => w.adopt(K1), 'INVALID_DECLARATION');
    expect(w.commits).toHaveLength(1);
    expect(w.state.size('decision')).toBe(0);
  });

  it('decision commits replay through applyCommit like any other commit', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.adopt(adoption('d1'));
    w.tick();
    w.adopt(adoption('d2', { observedTick: '1' }, { value: false }));
    w.tick(4);
    w.switchRules(V2);
    w.adopt(adoption('d3', { observedTick: '5' }));
    let replayed = w.genesisState;
    for (const c of w.commits.slice(1)) replayed = applyCommit(replayed, JSON.parse(JSON.stringify(c)));
    expect(replayed.head()).toEqual(w.state.head());
    expect(indepC1(replayed.dump())).toBe(indepC1(w.state.dump()));
    expect(replayed.rows('decision').map((r) => (r as { requestId: string }).requestId)).toEqual(['d1', 'd2', 'd3']);
    expect(w.commits.map((c) => c.record.kind)).toEqual(['genesis', 'accept', 'decision', 'tick', 'decision', 'tick', 'tick', 'tick', 'tick', 'rules', 'decision']);
  });
});
