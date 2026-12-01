import { describe, expect, it } from 'vitest';
import { internalReceiptOf, publicReceiptOf } from '../src/index.ts';
import type { AcceptResult } from '../src/index.ts';
import {
  K1,
  K1_TEXT,
  K2,
  World,
  cancel,
  command,
  expectRootsConsistent,
  indepH,
  indepRowHash,
  move,
  paramsWith,
  snapshotOf,
  stage,
  transfer,
} from './helpers.ts';

/** Submit and assert that nothing at all happened: no commit, same state object, same rows. */
function expectRejected(w: World, as: string, body: object | string | Uint8Array, code: AcceptResult['code']): AcceptResult {
  const before = w.state;
  const snapshot = snapshotOf(before);
  const commits = w.commits.length;
  const result = w.accept(as, body);
  expect(result.code).toBe(code);
  expect(w.state).toBe(before);
  expect(snapshotOf(w.state)).toBe(snapshot);
  expect(w.commits).toHaveLength(commits);
  expect('state' in result).toBe(false);
  expect('commit' in result).toBe(false);
  return result;
}

describe('acceptance step 1: structure → INVALID_DECLARATION', () => {
  const w = new World();
  const k = JSON.parse(K1_TEXT) as Record<string, any>;
  const withK = (mutate: (c: Record<string, any>) => void): Record<string, any> => {
    const c = JSON.parse(K1_TEXT) as Record<string, any>;
    mutate(c);
    return c;
  };

  it('strict parsing: number tokens, duplicate keys, BOM, invalid UTF-8, non-NFC, lone surrogates', () => {
    expectRejected(w, 'pA', K1_TEXT.replace('"qty":"3"', '"qty":3'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', K1_TEXT.replace('"expiresTick":"9"', '"expiresTick":9'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', K1_TEXT.replace('"actor":"A"', '"actor":"A","actor":"A"'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', K1_TEXT.replace('"key":"k1"', '"key":"k1","\\u006bey":"k1"'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', `\ufeff${K1_TEXT}`, 'INVALID_DECLARATION');
    const bytes = new TextEncoder().encode(K1_TEXT);
    expectRejected(w, 'pA', Uint8Array.from([0xef, 0xbb, 0xbf, ...bytes]), 'INVALID_DECLARATION');
    const broken = Uint8Array.from(bytes);
    broken[bytes.indexOf(0x67)] = 0xff; // corrupt the "g" of "grain"
    expectRejected(w, 'pA', broken, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', K1_TEXT.replace('"key":"k1"', '"key":"k1","note":"e\\u0301"'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', K1_TEXT.replace('"k1"', '"k\\ud800"'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', '', 'INVALID_DECLARATION');
    expectRejected(w, 'pA', '{', 'INVALID_DECLARATION');
    expectRejected(w, 'pA', '"command-v1"', 'INVALID_DECLARATION');
    expectRejected(w, 'pA', '[]', 'INVALID_DECLARATION');
    expectRejected(w, 'pA', 'null', 'INVALID_DECLARATION');
  });

  it('the valid bytes of k1 are accepted as bytes too (sanity for the cases above)', () => {
    const fresh = new World();
    expect(fresh.accept('pA', new TextEncoder().encode(K1_TEXT)).code).toBe('ACCEPTED');
  });

  it('exact schema match: unknown schema, unknown and missing fields', () => {
    expectRejected(w, 'pA', { ...k, schema: 'command-v2' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, schema: 'cancel-v1' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, principal: 'pB' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, note: 'x' }, 'INVALID_DECLARATION');
    for (const field of ['schema', 'key', 'actor', 'expiresTick', 'plan']) {
      expectRejected(w, 'pA', withK((c) => Reflect.deleteProperty(c, field)), 'INVALID_DECLARATION');
    }
    expectRejected(w, 'pA', withK((c) => (c['plan'][0]['extra'] = '1')), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', withK((c) => delete c['plan'][0]['after']), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', withK((c) => (c['plan'][0]['ops'][0]['memo'] = 'x')), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', withK((c) => delete c['plan'][0]['ops'][0]['resource']), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { schema: 'cancel-v2', key: 'c1', targetKey: 'k1', extra: '1' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { schema: 'cancel-v2', key: 'c1' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { schema: 'cancel-v2', key: 'c1', orderId: 'o/1' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { schema: 'cancel-v2', key: 'c1', targetKey: 'k1', orderId: 'o/1' }, 'INVALID_DECLARATION');
    // profile §6.2: cancel-v1 is an unknown schema in v2, however well-formed
    const v1 = expectRejected(w, 'pA', { schema: 'cancel-v1', key: 'c1', orderId: 'o/1' }, 'INVALID_DECLARATION');
    expect(v1).toMatchObject({ detail: 'unknown schema' });
  });

  it('field types: Id, IntString, SignedIntString', () => {
    expectRejected(w, 'pA', { ...k, key: '' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, key: 'bad key' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, key: 'k'.repeat(65) }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, actor: '/A' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, actor: null }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, expiresTick: '09' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, expiresTick: '-1' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, expiresTick: '9223372036854775808' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, plan: {} }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { ...k, plan: 'x' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('m', 'A', 9, stage(0, move('1.0', 0))), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('m', 'A', 9, stage(0, move('-0', 0))), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('m', 'A', 9, stage(0, move('9223372036854775808', 0))), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('t', 'A', 9, stage(0, transfer('B', 1, 'gr ain'))), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('t', 'A', 9, stage(0, transfer('', 1))), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', cancel('c1', 'k 1'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', cancel('c1', ''), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', cancel('c 1', 'k1'), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { schema: 'cancel-v2', key: 'c1', targetKey: null }, 'INVALID_DECLARATION');
  });

  it('plan shape and limits: stage count, op count, after, span, qty', () => {
    expectRejected(w, 'pA', { ...k, plan: [] }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('e', 'A', 9, stage(0)), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('a', 'A', 9, stage(1, transfer('B', 1))), 'INVALID_DECLARATION'); // first after must be "0"
    expectRejected(w, 'pA', command('a', 'A', 9, stage(0, transfer('B', 1)), stage(0, transfer('B', 1))), 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('q', 'A', 9, stage(0, transfer('B', 0))), 'INVALID_DECLARATION');
    const nine = Array.from({ length: 9 }, (_, i) => stage(i === 0 ? 0 : 1, transfer('B', 1)));
    expectRejected(w, 'pA', command('s9', 'A', 99, ...nine), 'INVALID_DECLARATION'); // maxStages 8
    const nineOps = Array.from({ length: 9 }, () => transfer('B', 1));
    expectRejected(w, 'pA', command('o9', 'A', 99, stage(0, ...nineOps)), 'INVALID_DECLARATION'); // maxOpsPerStage 8
    expectRejected(w, 'pA', command('sp', 'A', 999, stage(0, transfer('B', 1)), stage(65, transfer('B', 1))), 'INVALID_DECLARATION'); // maxSpanTicks 64
    expectRejected(w, 'pA', command('sp', 'A', 999, stage(0, transfer('B', 1)), stage(32, transfer('B', 1)), stage(33, transfer('B', 1))), 'INVALID_DECLARATION');
  });

  it('boundaries that are still valid', () => {
    const fresh = new World();
    const eight = Array.from({ length: 8 }, (_, i) => stage(i === 0 ? 0 : 1, transfer('B', 1)));
    expect(fresh.accept('pA', command('s8', 'A', 99, ...eight)).code).toBe('ACCEPTED');
    const eightOps = Array.from({ length: 8 }, () => transfer('B', 1));
    expect(fresh.accept('pA', command('o8', 'A', 99, stage(0, ...eightOps))).code).toBe('ACCEPTED');
    expect(fresh.accept('pA', command('sp', 'A', 99, stage(0, transfer('B', 1)), stage(64, transfer('B', 1)))).code).toBe('ACCEPTED');
    expect(fresh.accept('pA', command('big', 'A', 99, stage(0, transfer('B', '9223372036854775807')))).code).toBe('ACCEPTED');
  });

  it('rootBudget and tickBudget are checked before acceptance', () => {
    // 8 stages x 8 ops: cost(0)=1+8+1+64+8=82, cost(1..6)=10, cost(7)=9 → rootCost 151 > 128
    const full = Array.from({ length: 8 }, (_, i) => stage(i === 0 ? 0 : 1, ...Array.from({ length: 8 }, () => transfer('B', 1))));
    expectRejected(w, 'pA', command('root', 'A', 99, ...full), 'INVALID_DECLARATION');
    const tight = new World(paramsWith({ limits: { rootBudget: '9', tickBudget: '7' } }));
    expect(tight.accept('pA', K1).code).toBe('ACCEPTED'); // rootCost 9, cost(0) 7: exactly at both limits
    const tighter = new World(paramsWith({ limits: { rootBudget: '8' } }));
    expectRejected(tighter, 'pA', K1, 'INVALID_DECLARATION');
    const slowTick = new World(paramsWith({ limits: { tickBudget: '6' } }));
    expectRejected(slowTick, 'pA', K1, 'INVALID_DECLARATION');
  });

  it('maxCommandBytes caps the raw input (before parsing) as well as the canonical bytes', () => {
    const exact = Buffer.byteLength(
      '{"actor":"A","expiresTick":"9","key":"k1","plan":[{"after":"0","ops":[{"kind":"TRANSFER","qty":"3","resource":"grain","to":"B"}]},{"after":"4","ops":[{"kind":"TRANSFER","qty":"2","resource":"grain","to":"G"}]}],"schema":"command-v1"}',
    );
    expect(Buffer.byteLength(K1_TEXT)).toBe(exact); // k1 has no insignificant whitespace
    const limit = (n: number): World => new World(paramsWith({ limits: { maxCommandBytes: String(n) } }));
    expect(limit(exact).accept('pA', K1_TEXT).code).toBe('ACCEPTED');
    expect(limit(exact).accept('pA', new TextEncoder().encode(K1_TEXT)).code).toBe('ACCEPTED');
    expectRejected(limit(exact - 1), 'pA', K1_TEXT, 'INVALID_DECLARATION');
    // the same command with insignificant whitespace is longer on the wire: rejected although C1(payload) fits
    expectRejected(limit(exact), 'pA', `${K1_TEXT} `, 'INVALID_DECLARATION');
    expectRejected(limit(exact), 'pA', new TextEncoder().encode(`\n${K1_TEXT}`), 'INVALID_DECLARATION');
    expect(limit(exact + 1).accept('pA', `${K1_TEXT} `).code).toBe('ACCEPTED');
    // the cap is on bytes, not characters: a 2-byte character in a string value counts twice
    const withNote = (note: string): string => K1_TEXT.replace('"key":"k1"', `"key":"${note}"`);
    expect(limit(exact + 1).accept('pA', withNote('k12')).code).toBe('ACCEPTED');
    expectRejected(limit(exact + 1), 'pA', withNote(`k${String.fromCharCode(0xe9)}`), 'INVALID_DECLARATION'); // too long, checked before the Id rule
    // oversized garbage is rejected by size alone, never parsed
    expectRejected(limit(exact), 'pA', '['.repeat(exact + 1), 'INVALID_DECLARATION');
    expectRejected(limit(exact), 'pA', new Uint8Array(exact + 1).fill(0xff), 'INVALID_DECLARATION');
  });
});

describe('acceptance step 2: idempotency (AC-05 at the pure layer)', () => {
  it('same body → DUPLICATE with the current receipt; different body → KEY_REUSED; no new seq', () => {
    const w = new World();
    const receipt = w.mustAccept('pA', K1);
    const dup = expectRejected(w, 'pA', K1_TEXT, 'DUPLICATE');
    if (dup.code === 'DUPLICATE') expect(dup.receipt).toEqual(receipt);
    // key order and whitespace do not matter: the canonical body is the same
    expectRejected(w, 'pA', JSON.stringify(K1, null, 2), 'DUPLICATE');
    const reordered = { plan: K1.plan, expiresTick: '9', actor: 'A', key: 'k1', schema: 'command-v1' };
    expectRejected(w, 'pA', reordered, 'DUPLICATE');
    expectRejected(w, 'pA', { ...K1, plan: [stage(0, transfer('B', 4)), K1.plan[1]] }, 'KEY_REUSED');
    expectRejected(w, 'pA', cancel('k1', 'k1'), 'KEY_REUSED'); // commands and cancels share the key space
    expect(w.state.head().lastAccept).toBe('1');
    expect(w.state.get('principal', 'pA')).toEqual({ principalId: 'pA', seq: '1' }); // no seq for a duplicate
    // the same key under another principal is a different unit, with its own principalSeq
    const pG = new World(paramsWith({ principals: { pA: ['A'], pA2: ['A'] } }));
    expect(pG.mustAccept('pA', K1).principalSeq).toBe('1');
    expect(pG.mustAccept('pA2', K1).principalSeq).toBe('1');
    expect(pG.state.head().lastAccept).toBe('2');
  });

  it('the duplicate receipt tracks progress, including terminal failure', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.mustAccept('pA', K2);
    w.tick();
    const dup1 = w.accept('pA', K1);
    const dup2 = w.accept('pA', K2);
    expect(dup1).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'waiting', pc: '1', deltaCount: '1' } });
    expect(dup2).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' } });
    w.tick(5);
    expect(w.accept('pA', K1)).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'completed', resultTick: '5' } });
    expect(w.abg()).toBe('5/3/2'); // re-sending never re-executes
    expect(w.state.head().lastDelta).toBe('2');
  });

  it('a duplicate is answered before authority, admission and reachability are looked at', () => {
    const w = new World(paramsWith({ limits: { maxAdmissionsPerPrincipalPerTick: '1' } }));
    w.mustAccept('pA', K1);
    expectRejected(w, 'pA', K2, 'BUSY');
    expectRejected(w, 'pA', K1, 'DUPLICATE'); // would be BUSY as a new unit
    w.tick(9); // k1 completed long ago; a fresh k1 would now be unreachable (INVALID_DECLARATION)
    expectRejected(w, 'pA', K1, 'DUPLICATE');
    expectRejected(w, 'pA', { ...K1, key: 'k1b' }, 'INVALID_DECLARATION');
  });

  it('a structurally invalid re-send is INVALID_DECLARATION even when the key exists', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    expectRejected(w, 'pA', K1_TEXT.replace('"qty":"3"', '"qty":3'), 'INVALID_DECLARATION');
  });
});

describe('acceptance step 3: machine authority → NOT_AVAILABLE', () => {
  it('missing authority and missing targets are not distinguished', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    const results = [
      expectRejected(w, 'pB', { ...K1, key: 'x1' }, 'NOT_AVAILABLE'), // pB has no authority over A
      expectRejected(w, 'pA', command('x2', 'B', 9, stage(0, transfer('A', 1))), 'NOT_AVAILABLE'),
      expectRejected(w, 'pA', command('x3', 'Z', 9, stage(0, transfer('A', 1))), 'NOT_AVAILABLE'), // no such actor
      expectRejected(w, 'pA', command('x4', 'G', 9, stage(0, transfer('A', 1))), 'NOT_AVAILABLE'),
      expectRejected(w, 'nobody', { ...K1, key: 'x5' }, 'NOT_AVAILABLE'), // unknown principal
      expectRejected(w, 'not an id', { ...K1, key: 'x6' }, 'NOT_AVAILABLE'),
    ];
    for (const r of results) expect(Object.keys(r).sort()).toEqual(['code', 'detail']);
    // cancel: another principal's key, a missing key, and a key that names a cancel all look the same
    const foreign = expectRejected(w, 'pB', cancel('c1', 'k1'), 'NOT_AVAILABLE');
    const missing = expectRejected(w, 'pB', cancel('c1', 'k999'), 'NOT_AVAILABLE');
    expect(foreign).toEqual(missing);
    expect(expectRejected(w, 'pA', cancel('c1', 'k999'), 'NOT_AVAILABLE')).toEqual(missing);
    expect(expectRejected(w, 'pA', cancel('c1', 'c1'), 'NOT_AVAILABLE')).toEqual(missing); // its own key: not yet accepted
    w.mustAccept('pA', cancel('c1', 'k1'));
    expect(expectRejected(w, 'pA', cancel('c2', 'c1'), 'NOT_AVAILABLE')).toEqual(missing); // a cancel is not a command
    expect(expectRejected(w, 'pA', cancel('c4', 'k1'), 'NOT_AVAILABLE')).toEqual(missing); // k1 already has a cancel pending
    // the internal order id is not a key: cancel-v2 cannot name an order directly
    expect(expectRejected(w, 'pA', cancel('c3', 'o/1'), 'NOT_AVAILABLE')).toEqual(missing);
  });

  it('only the issuer can cancel: another principal with cancel authority over the actor names its own keys only', () => {
    const w = new World(paramsWith({ principals: { pA: ['A'], pA2: ['A'], pB: ['B'] } }));
    w.mustAccept('pA', K1); // o/1
    expectRejected(w, 'pA2', cancel('c1', 'k1'), 'NOT_AVAILABLE');
    // pA2's own k1 is a different unit; pA2's cancel resolves to it, never to pA's order
    w.mustAccept('pA2', K1); // o/2
    w.mustAccept('pA2', cancel('c1', 'k1'));
    expect(internalReceiptOf(w.state, 'pA2', 'c1')).toMatchObject({ orderId: 'o/2', jobId: 'c/3' });
    w.tick();
    expect(w.order('o/1')).toMatchObject({ status: 'waiting', pc: '1' });
    expect(w.order('o/2')).toMatchObject({ status: 'cancelled', pc: '1' });
  });

  it('the cancel needs "cancel" authority over the target order\'s actor at E', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    const d = w.state.edit();
    d.put('authority', ['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['command'], fromTick: '0', untilTick: null, revision: '1' });
    w.state = d.build();
    expectRejected(w, 'pA', cancel('c1', 'k1'), 'NOT_AVAILABLE');
    const e = w.state.edit();
    e.put('authority', ['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['cancel'], fromTick: '0', untilTick: '1', revision: '2' });
    w.state = e.build();
    expectRejected(w, 'pA', cancel('c1', 'k1'), 'NOT_AVAILABLE'); // E (1) == untilTick: exclusive
    const f = w.state.edit();
    f.put('authority', ['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['cancel'], fromTick: '1', untilTick: '2', revision: '3' });
    w.state = f.build();
    expect(w.accept('pA', cancel('c1', 'k1')).code).toBe('ACCEPTED');
  });

  it('a cancel needs a running target without a pending cancel: an ended order is NOT_AVAILABLE, like a missing one', () => {
    const w = new World();
    w.mustAccept('pA', command('one', 'A', 9, stage(0, transfer('B', 1))));
    w.mustAccept('pA', K1);
    w.tick();
    expect(w.order('o/1').status).toBe('completed');
    expect(w.order('o/2').status).toBe('waiting');
    const missing = expectRejected(w, 'pA', cancel('c', 'nope'), 'NOT_AVAILABLE');
    expect(expectRejected(w, 'pA', cancel('c', 'one'), 'NOT_AVAILABLE')).toEqual(missing);
    // a waiting order can be cancelled once; a second cancel while the first is pending is refused
    expect(w.accept('pA', cancel('c', 'k1')).code).toBe('ACCEPTED');
    expect(w.state.pendingCancelCountFor('o/2')).toBe(1);
    expect(expectRejected(w, 'pA', cancel('c2', 'k1'), 'NOT_AVAILABLE')).toEqual(missing);
    w.tick();
    expect(w.order('o/2').status).toBe('cancelled');
    expect(w.state.pendingCancelCountFor('o/2')).toBe(0);
    expect(expectRejected(w, 'pA', cancel('c2', 'k1'), 'NOT_AVAILABLE')).toEqual(missing); // now it has ended
  });

  it('authority is evaluated at E = tick + 1 with an exclusive untilTick', () => {
    const w = new World();
    const limited = (fromTick: string, untilTick: string | null): World => {
      const d = w.genesisState.edit();
      d.put('authority', ['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['cancel', 'command'], fromTick, untilTick, revision: '1' });
      const x = new World();
      x.state = d.build();
      return x;
    };
    expect(limited('1', null).accept('pA', K1).code).toBe('ACCEPTED'); // fromTick <= E (1)
    expect(limited('2', null).accept('pA', K1).code).toBe('NOT_AVAILABLE');
    expect(limited('0', '2').accept('pA', K1).code).toBe('ACCEPTED'); // E (1) < untilTick
    expect(limited('0', '1').accept('pA', K1).code).toBe('NOT_AVAILABLE'); // E == untilTick: exclusive
    const d = w.genesisState.edit();
    d.put('authority', ['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['cancel'], fromTick: '0', untilTick: null, revision: '1' });
    const cancelOnly = new World();
    cancelOnly.state = d.build();
    expect(cancelOnly.accept('pA', K1).code).toBe('NOT_AVAILABLE');
  });
});

describe('acceptance step 4: per-principal admission limits → BUSY', () => {
  it('maxAdmissionsPerPrincipalPerTick counts the principal\'s own inbox rows with eligibleTick == E, commands and cancels alike', () => {
    const w = new World(paramsWith({ balances: { B: '5' }, limits: { maxAdmissionsPerPrincipalPerTick: '2' } }));
    w.mustAccept('pA', command('z', 'A', 20, stage(0, transfer('B', 1)), stage(9, transfer('B', 1))));
    w.tick(); // z waits for its second stage
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('B', 1))));
    w.mustAccept('pA', cancel('c', 'a'));
    const busy = expectRejected(w, 'pA', command('b', 'A', 9, stage(0, transfer('B', 1))), 'BUSY');
    expect(busy).toEqual({ code: 'BUSY', retryAfterTick: '2', detail: 'maxAdmissionsPerPrincipalPerTick reached' });
    expect(expectRejected(w, 'pA', cancel('c2', 'z'), 'BUSY')).toEqual(busy); // a cancel of a cancellable order: admissions apply
    // another principal is not affected by pA's admissions
    expect(w.mustAccept('pB', command('b', 'B', 9, stage(0, transfer('A', 1))))).toMatchObject({ principalSeq: '1', eligibleTick: '2' });
    expect(w.mustAccept('pB', command('b2', 'B', 9, stage(0, transfer('A', 1))))).toMatchObject({ principalSeq: '2' });
    expectRejected(w, 'pB', command('b3', 'B', 9, stage(0, transfer('A', 1))), 'BUSY');
    expect(w.state.head().lastAccept).toBe('5'); // BUSY issues no seq
    expect(w.state.get('principal', 'pA')).toEqual({ principalId: 'pA', seq: '3' });
    w.tick();
    const r = w.mustAccept('pA', command('b', 'A', 9, stage(0, transfer('B', 1))));
    expect(r).toMatchObject({ principalSeq: '4', eligibleTick: '3' });
  });

  it('maxLiveOrdersPerPrincipal counts the principal\'s pending/waiting orders, for commands only: at the limit it can still cancel', () => {
    const w = new World(paramsWith({ balances: { B: '5' }, limits: { maxLiveOrdersPerPrincipal: '2' } }));
    w.mustAccept('pA', K1);
    w.mustAccept('pA', command('k3', 'A', 20, stage(0, transfer('B', 1)), stage(5, transfer('B', 1))));
    expect(w.state.liveOrderCountOf('pA')).toBe(2);
    const busy = expectRejected(w, 'pA', K2, 'BUSY');
    expect(busy).toEqual({ code: 'BUSY', retryAfterTick: '1', detail: 'maxLiveOrdersPerPrincipal reached' });
    // at its limit, pA frees a slot by cancelling one of its own orders; the cancel itself takes no live slot
    expect(w.accept('pA', cancel('c1', 'k1')).code).toBe('ACCEPTED');
    expect([w.state.liveOrderCountOf('pA'), w.state.pendingCancelCountOf('pA')]).toEqual([2, 1]);
    expectRejected(w, 'pA', K2, 'BUSY'); // the slot is free only once the cancel has run
    // pB's slots are its own
    w.mustAccept('pB', command('b', 'B', 20, stage(0, transfer('A', 1)), stage(5, transfer('A', 1))));
    w.mustAccept('pB', command('b2', 'B', 20, stage(0, transfer('A', 1))));
    expectRejected(w, 'pB', command('b3', 'B', 20, stage(0, transfer('A', 1))), 'BUSY');
    w.tick(); // k1 stage 0 runs, then c1 stops it; k3 waits for its second stage
    expect(w.order('o/1')).toMatchObject({ status: 'cancelled', pc: '1' });
    expect([w.state.liveOrderCountOf('pA'), w.state.pendingCancelCountOf('pA')]).toEqual([1, 0]);
    expect(w.state.liveOrderCountOf('pB')).toBe(1); // b waits for its second stage
    expect(w.accept('pA', K2).code).toBe('ACCEPTED');
    expectRejected(w, 'pA', command('k4', 'A', 9, stage(0, transfer('B', 1))), 'BUSY');
    expect(w.accept('pA', cancel('c2', 'k2')).code).toBe('ACCEPTED'); // again at the limit, again it can cancel
  });

  it('live orders are checked before admissions (both are BUSY; only the detail differs); a cancel meets only the admission limit', () => {
    const w = new World(paramsWith({ limits: { maxLiveOrdersPerPrincipal: '1', maxAdmissionsPerPrincipalPerTick: '1' } }));
    w.mustAccept('pA', K1);
    expect(expectRejected(w, 'pA', K2, 'BUSY')).toMatchObject({ detail: 'maxLiveOrdersPerPrincipal reached' });
    expect(expectRejected(w, 'pA', cancel('c1', 'k1'), 'BUSY')).toMatchObject({ detail: 'maxAdmissionsPerPrincipalPerTick reached' });
    w.tick();
    expect(w.accept('pA', cancel('c1', 'k1')).code).toBe('ACCEPTED'); // at the live limit, within the admission limit
  });

  it('fairness (AC-14): another principal flooding at its limits neither blocks nor changes what pA sees', () => {
    const params = paramsWith({ balances: { B: '10' }, limits: { maxAdmissionsPerPrincipalPerTick: '4', maxLiveOrdersPerPrincipal: '16' } });
    const run = (flood: boolean): World => {
      const w = new World(params);
      for (let t = 0; t < 5; t++) {
        if (flood) {
          // pB: long-running commands and cancels of them, up to its own admission limit
          const long = (k: string): object => command(k, 'B', 99, stage(0, transfer('G', 1)), stage(50, transfer('G', 1)));
          const results = [
            w.accept('pB', long(`b${String(t)}`)),
            w.accept('pB', long(`d${String(t)}`)),
            w.accept('pB', cancel(`x${String(t)}`, `b${String(t)}`)),
            w.accept('pB', cancel(`y${String(t)}`, `d${String(t)}`)),
            w.accept('pB', long(`e${String(t)}`)),
          ];
          expect(results.map((r) => r.code)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'BUSY']);
        }
        expect(w.accept('pA', command(`a${String(t)}`, 'A', 99, stage(0, transfer('B', 1)))).code).toBe('ACCEPTED');
        w.tick();
      }
      return w;
    };
    const alone = run(false);
    const crowded = run(true);
    const receipts = (w: World): unknown[] => [0, 1, 2, 3, 4].map((t) => publicReceiptOf(w.state, 'pA', `a${String(t)}`));
    expect(receipts(crowded)).toEqual(receipts(alone));
    expect(receipts(alone).map((r) => (r as { principalSeq: string }).principalSeq)).toEqual(['1', '2', '3', '4', '5']);
    // the world-wide counters do differ: they are internal and never shown
    expect(crowded.state.head().lastAccept).not.toBe(alone.state.head().lastAccept);
    expect(internalReceiptOf(crowded.state, 'pA', 'a1')!.acceptSeq).not.toBe(internalReceiptOf(alone.state, 'pA', 'a1')!.acceptSeq);
  });

  it('a deferred cancel of the principal makes its next cancel BUSY until it has run (the counterexample of the first v2 draft)', () => {
    const w = new World(paramsWith({ limits: { tickBudget: '4', maxLiveOrdersPerPrincipal: '1' } }));
    const one = (key: string): object => command(key, 'A', 50, stage(0, transfer('B', 1))); // cost 4: the whole budget
    w.mustAccept('pA', one('k1'));
    w.mustAccept('pA', cancel('c1', 'k1'));
    w.tick(); // tick 1: k1 runs and completes; c1 is deferred (dueTick 1 <= t = 1)
    expect(w.order('o/1').status).toBe('completed');
    expect([w.state.liveOrderCountOf('pA'), w.state.pendingCancelCountOf('pA'), w.state.overdueCancelCountOf('pA', 1n)]).toEqual([0, 1, 1]);
    expect(w.mustAccept('pA', one('k2')).status).toBe('accepted'); // a command is not held back by a deferred cancel
    // k2 is running and has no cancel pending (step 3 passes), but c1 is still waiting to run (step 4): BUSY
    const busy = expectRejected(w, 'pA', cancel('c2', 'k2'), 'BUSY');
    expect(busy).toEqual({ code: 'BUSY', retryAfterTick: '2', detail: 'a cancel of this principal is still waiting to run' });
    expect(w.state.pendingCancelCountOf('pA')).toBe(1);
    // another principal's deferred cancel is not this principal's business
    expect(w.state.overdueCancelCountOf('pB', 1n)).toBe(0);
    const [t2] = w.tick(); // tick 2: c1 runs first (due 1) and finds k1 terminal; k2 (cost 4) does not fit any more
    expect(t2!.record.executed).toEqual([{ jobId: 'c/2', outcome: 'already_terminal', reason: null, deltaSeq: null }]);
    expect(w.state.overdueCancelCountOf('pA', 2n)).toBe(0);
    // the deferred cancel has run: the same cancel is accepted now
    expect(w.mustAccept('pA', cancel('c2', 'k2'))).toMatchObject({ kind: 'cancel', status: 'accepted', targetKey: 'k2' });
    expect(w.state.pendingCancelCountOf('pA')).toBeLessThanOrEqual(Number(w.env.params.limits.maxAdmissionsPerPrincipalPerTick));
  });

  it('step 4 order: live orders (commands), then a deferred cancel (cancels), then admissions (both)', () => {
    const w = new World(paramsWith({ limits: { tickBudget: '4', maxAdmissionsPerPrincipalPerTick: '2' } }));
    const one = (key: string): object => command(key, 'A', 50, stage(0, transfer('B', 1)));
    w.mustAccept('pA', one('k1'));
    w.mustAccept('pA', cancel('c1', 'k1'));
    w.tick(); // c1 deferred
    w.mustAccept('pA', one('k2'));
    w.mustAccept('pA', one('k3')); // admissions at E = 2 are now full as well
    // both (b) and (c) apply to this cancel: (b) is reported
    expect(expectRejected(w, 'pA', cancel('c2', 'k2'), 'BUSY')).toMatchObject({ detail: 'a cancel of this principal is still waiting to run' });
    expect(expectRejected(w, 'pA', one('k4'), 'BUSY')).toMatchObject({ detail: 'maxAdmissionsPerPrincipalPerTick reached' });
  });

  it('authority is checked before admission: an unauthorized sender learns nothing about load', () => {
    const w = new World(paramsWith({ limits: { maxAdmissionsPerPrincipalPerTick: '1' } }));
    w.mustAccept('pA', K1);
    expectRejected(w, 'pB', { ...K1, key: 'x' }, 'NOT_AVAILABLE');
    expectRejected(w, 'pA', K2, 'BUSY');
  });
});

describe('acceptance step 5: reachability → INVALID_DECLARATION', () => {
  it('requires E + Σafter < expiresTick', () => {
    const w = new World();
    expectRejected(w, 'pA', { ...K1, expiresTick: '5' }, 'INVALID_DECLARATION'); // 1 + 4 < 5 is false
    expectRejected(w, 'pA', { ...K1, expiresTick: '0' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', command('one', 'A', 1, stage(0, transfer('B', 1))), 'INVALID_DECLARATION'); // 1 < 1 is false
    expect(w.accept('pA', command('one', 'A', 2, stage(0, transfer('B', 1)))).code).toBe('ACCEPTED');
    expect(w.accept('pA', { ...K1, expiresTick: '6' }).code).toBe('ACCEPTED');
  });

  it('depends on the current tick', () => {
    const w = new World();
    w.tick(4); // E = 5 → 5 + 4 < 9 is false
    expectRejected(w, 'pA', K1, 'INVALID_DECLARATION');
    const earlier = new World();
    earlier.tick(3); // E = 4 → 8 < 9
    expect(earlier.accept('pA', K1).code).toBe('ACCEPTED');
  });

  it('is checked after authority and admission (profile order 3 → 4 → 5)', () => {
    const w = new World(paramsWith({ limits: { maxAdmissionsPerPrincipalPerTick: '1' } }));
    expectRejected(w, 'pB', { ...K1, expiresTick: '5' }, 'NOT_AVAILABLE');
    w.mustAccept('pA', K2);
    expectRejected(w, 'pA', { ...K1, expiresTick: '5' }, 'BUSY');
  });
});

describe('acceptance step 6: ACCEPTED', () => {
  it('a cancel creates an inbox row, a cancel job on the resolved order and the next principalSeq, no order', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    const result = w.accept('pA', cancel('c1', 'k1'));
    expect(result.code).toBe('ACCEPTED');
    if (result.code !== 'ACCEPTED') return;
    const payload = { schema: 'cancel-v2', key: 'c1', targetKey: 'k1' };
    const payloadDigest = indepH('request-v1', payload);
    expect(result.commit.record.control).toEqual([
      {
        table: 'counters',
        key: 'counters',
        beforeHash: indepRowHash('counters', 'counters', { id: 'counters', acceptSeq: '1', enqueueSeq: '1', deltaSeq: '0' }),
        after: { id: 'counters', acceptSeq: '2', enqueueSeq: '2', deltaSeq: '0' },
      },
      {
        table: 'inbox',
        key: ['pA', 'c1'],
        beforeHash: null,
        after: {
          principalId: 'pA',
          key: 'c1',
          kind: 'cancel',
          payloadDigest,
          principalSeq: '2',
          acceptSeq: '2',
          eligibleTick: '1',
          body: payload,
        },
      },
      {
        table: 'job',
        key: 'c/2',
        beforeHash: null,
        after: { jobId: 'c/2', kind: 'cancel', orderId: 'o/1', stage: null, issuer: ['pA', 'c1'], dueTick: '1', enqueueSeq: '2', status: 'pending', outcome: null },
      },
      {
        table: 'principal',
        key: 'pA',
        beforeHash: indepRowHash('principal', 'pA', { principalId: 'pA', seq: '1' }),
        after: { principalId: 'pA', seq: '2' },
      },
    ]);
    // profile §8.2: input carries only the digest; the body travels in the new inbox row
    expect(result.commit.record).toMatchObject({ kind: 'accept', cutoff: '2', tickBefore: '0', tickAfter: '0', input: { principalId: 'pA', payloadDigest } });
    expect(Object.keys(result.commit.record.input!).sort()).toEqual(['payloadDigest', 'principalId']);
    expect(result.commit.controlChanges).toEqual(result.commit.record.control);
    expect(result.receipt).toEqual({
      principalId: 'pA',
      key: 'c1',
      kind: 'cancel',
      payloadDigest,
      principalSeq: '2',
      eligibleTick: '1',
      status: 'accepted',
      reason: null,
      resultTick: null,
      pc: null,
      stageCount: null,
      deltaCount: null,
      targetKey: 'k1',
      outcome: null,
    });
    expect(w.state.size('order')).toBe(1);
    expectRootsConsistent(w.state);
  });

  it('a principal without a principal row gets one, created at seq "0" and incremented in the same commit', () => {
    const w = new World();
    const d = w.state.edit();
    d.put('authority', ['pZ', 'A'], { principalId: 'pZ', actorId: 'A', ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '1' });
    w.state = d.build(); // test-only edit: Genesis gives every principal with authority a row
    expect(w.state.get('principal', 'pZ')).toBeUndefined();
    const result = w.accept('pZ', K1);
    if (result.code !== 'ACCEPTED') throw new Error(result.code);
    expect(result.receipt.principalSeq).toBe('1');
    expect(result.commit.record.control.find((c) => c.table === 'principal')).toEqual({
      table: 'principal',
      key: 'pZ',
      beforeHash: null,
      after: { principalId: 'pZ', seq: '1' },
    });
  });

  it('acceptance during later ticks uses the current tick for eligibleTick and dueTick', () => {
    const w = new World();
    w.tick(3);
    const r = w.mustAccept('pA', command('late', 'A', 20, stage(0, transfer('B', 1)), stage(2, transfer('B', 1))));
    expect(r).toMatchObject({ principalSeq: '1', eligibleTick: '4', status: 'accepted' });
    expect(w.order('o/1')).toMatchObject({ issuer: ['pA', 'late'] });
    expect(w.job('j/1/0').dueTick).toBe('4');
    expect(w.commits.at(-1)!.record).toMatchObject({ commitNo: '4', tickBefore: '3', tickAfter: '3' });
    w.tick();
    expect(w.abg()).toBe('9/1/0');
    expect(w.job('j/1/1').dueTick).toBe('6');
    expect(publicReceiptOf(w.state, 'pA', 'nope')).toBeUndefined();
    expect(publicReceiptOf(w.state, 'pB', 'late')).toBeUndefined(); // another principal's key is not this principal's unit
  });
});

describe('public receipt and error bodies (profile §8.3, §9)', () => {
  const INTERNAL = /\b(acceptSeq|orderId|jobId|enqueueSeq|deltaSeqs?)\b/;

  it('the public receipt carries exactly the §8.3 fields and no world-wide sequence or internal id', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.mustAccept('pA', cancel('c1', 'k1'));
    w.tick();
    for (const key of ['k1', 'c1']) {
      const r = publicReceiptOf(w.state, 'pA', key)!;
      expect(Object.keys(r).sort()).toEqual(
        ['principalId', 'key', 'kind', 'payloadDigest', 'principalSeq', 'eligibleTick', 'status', 'reason', 'resultTick', 'pc', 'stageCount', 'deltaCount', 'targetKey', 'outcome'].sort(),
      );
      expect(JSON.stringify(r)).not.toMatch(/"(o|j|c)\/\d/);
    }
    expect(publicReceiptOf(w.state, 'pA', 'k1')).toMatchObject({ status: 'cancelled', reason: 'CANCELLED', pc: '1', stageCount: '2', deltaCount: '1', targetKey: null, outcome: null });
    expect(publicReceiptOf(w.state, 'pA', 'c1')).toMatchObject({ status: 'completed', outcome: 'cancelled', targetKey: 'k1', pc: null, deltaCount: null });
    // the developer-only receipt adds the internal ids
    expect(internalReceiptOf(w.state, 'pA', 'k1')).toMatchObject({ acceptSeq: '1', orderId: 'o/1', jobId: 'j/1/1', deltaSeqs: ['1'] });
    expect(internalReceiptOf(w.state, 'pA', 'c1')).toMatchObject({ acceptSeq: '2', orderId: 'o/1', jobId: 'c/2', deltaSeqs: null });
  });

  it('rejection details name no other principal, no count of other rows and no internal id', () => {
    const w = new World(paramsWith({ principals: { pA: ['A'], pB: ['B'], pSecret: ['A'] }, limits: { maxAdmissionsPerPrincipalPerTick: '2', maxLiveOrdersPerPrincipal: '2' } }));
    w.mustAccept('pSecret', command('hidden', 'A', 50, stage(0, transfer('B', 1)), stage(20, transfer('B', 1))));
    w.mustAccept('pA', K1);
    w.mustAccept('pA', K2);
    const details: string[] = [];
    const collect = (as: string, body: object | string): void => {
      const r = w.accept(as, body);
      if ('detail' in r) details.push(r.detail);
    };
    collect('pA', command('x', 'A', 9, stage(0, transfer('B', 1)))); // BUSY (live orders)
    collect('pA', cancel('c0', 'k1')); // BUSY (admissions: a cancel is not held to the live-order limit)
    collect('pA', cancel('c', 'hidden')); // another principal's key
    collect('pA', cancel('c', 'o/1'));
    collect('pB', cancel('c', 'k1'));
    collect('pB', { ...K1, key: 'z' }); // no authority over A
    collect('pA', { ...K1, plan: [stage(0, transfer('B', 3))], expiresTick: '9' }); // KEY_REUSED
    collect('pA', '{"schema":"cancel-v1","key":"c","orderId":"o/1"}');
    w.tick(); // k2 fails; k1 waits
    collect('pA', cancel('c', 'k2')); // an ended order
    w.mustAccept('pA', cancel('c1', 'k1'));
    collect('pA', cancel('c2', 'k1')); // a cancel is already pending
    collect('pA', { ...K1, key: 'u', expiresTick: '1' }); // unreachable
    collect('pA', command('y', 'A', 20, stage(0, transfer('B', 1)))); // accepted: the second live order
    collect('pA', command('y2', 'A', 20, stage(0, transfer('B', 1)))); // BUSY (live orders)
    expect(details).toContain('maxLiveOrdersPerPrincipal reached');
    expect(details).toContain('maxAdmissionsPerPrincipalPerTick reached');
    expect(details).toContain('plan cannot complete before expiresTick');
    expect(details.length).toBe(12);
    // the refused cancels (not found, someone else's, ended, already pending) all read the same
    expect(new Set(details.filter((d) => d.startsWith('targetKey'))).size).toBe(1);
    for (const d of details) {
      expect(d).not.toMatch(/pSecret|pB|hidden/);
      expect(d).not.toMatch(/\b[ojc]\/\d/);
      expect(d).not.toMatch(INTERNAL);
      expect(d).not.toMatch(/\d/); // no counts at all
    }
  });
});
