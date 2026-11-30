import { describe, expect, it } from 'vitest';
import { receiptOf } from '../src/index.ts';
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
    expectRejected(w, 'pA', { schema: 'cancel-v1', key: 'c1', orderId: 'o/1', extra: '1' }, 'INVALID_DECLARATION');
    expectRejected(w, 'pA', { schema: 'cancel-v1', key: 'c1' }, 'INVALID_DECLARATION');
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
    expectRejected(w, 'pA', cancel('c1', 'o 1'), 'INVALID_DECLARATION');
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
    expectRejected(w, 'pA', cancel('k1', 'o/1'), 'KEY_REUSED'); // commands and cancels share the key space
    expect(w.state.head().lastAccept).toBe('1');
    // the same key under another principal is a different unit
    const pG = new World(paramsWith({ principals: { pA: ['A'], pA2: ['A'] } }));
    pG.mustAccept('pA', K1);
    expect(pG.mustAccept('pA2', K1).acceptSeq).toBe('2');
  });

  it('the duplicate receipt tracks progress, including terminal failure', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.mustAccept('pA', K2);
    w.tick();
    const dup1 = w.accept('pA', K1);
    const dup2 = w.accept('pA', K2);
    expect(dup1).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'waiting', pc: '1', deltaSeqs: ['1'] } });
    expect(dup2).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'failed', reason: 'INSUFFICIENT', deltaSeqs: [] } });
    w.tick(5);
    expect(w.accept('pA', K1)).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'completed', resultTick: '5' } });
    expect(w.abg()).toBe('5/3/2'); // re-sending never re-executes
    expect(w.state.head().lastDelta).toBe('2');
  });

  it('a duplicate is answered before authority, admission and reachability are looked at', () => {
    const w = new World(paramsWith({ limits: { maxAdmissionsPerTick: '1' } }));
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
    // cancel: someone else's order and a missing order look the same
    const foreign = expectRejected(w, 'pB', cancel('c1', 'o/1'), 'NOT_AVAILABLE');
    const missing = expectRejected(w, 'pB', cancel('c1', 'o/999'), 'NOT_AVAILABLE');
    expect(foreign).toEqual(missing);
    expect(expectRejected(w, 'pA', cancel('c1', 'o/999'), 'NOT_AVAILABLE')).toEqual(missing);
  });

  it('any principal with cancel authority over the actor may cancel, not only the issuer', () => {
    const w = new World(paramsWith({ principals: { pA: ['A'], pA2: ['A'], pB: ['B'] } }));
    w.mustAccept('pA', K1);
    expect(w.accept('pA2', cancel('c1', 'o/1')).code).toBe('ACCEPTED');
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

describe('acceptance step 4: admission limits → BUSY', () => {
  it('maxAdmissionsPerTick counts inbox rows with eligibleTick == E, commands and cancels alike', () => {
    const w = new World(paramsWith({ limits: { maxAdmissionsPerTick: '2' } }));
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('B', 1))));
    w.mustAccept('pA', cancel('c', 'o/1'));
    const busy = expectRejected(w, 'pA', command('b', 'A', 9, stage(0, transfer('B', 1))), 'BUSY');
    expect(busy).toMatchObject({ code: 'BUSY', retryAfterTick: '1' });
    expectRejected(w, 'pB', command('b', 'B', 9, stage(0, transfer('A', 1))), 'BUSY');
    expectRejected(w, 'pA', cancel('c2', 'o/1'), 'BUSY');
    expect(w.state.head().lastAccept).toBe('2'); // BUSY issues no seq
    w.tick();
    const r = w.mustAccept('pA', command('b', 'A', 9, stage(0, transfer('B', 1))));
    expect(r).toMatchObject({ acceptSeq: '3', eligibleTick: '2' });
  });

  it('maxLiveOrdersPerPrincipal counts pending/waiting orders of the principal (commands only)', () => {
    const w = new World(paramsWith({ limits: { maxLiveOrdersPerPrincipal: '1' } }));
    w.mustAccept('pA', K1);
    expect(expectRejected(w, 'pA', K2, 'BUSY')).toMatchObject({ retryAfterTick: '1' });
    expect(w.accept('pB', command('b', 'B', 9, stage(0, transfer('A', 1)))).code).toBe('ACCEPTED');
    expect(w.accept('pA', cancel('c', 'o/1')).code).toBe('ACCEPTED'); // a cancel is not an order
    w.tick(); // k1 waits (still live); the cancel then stops it
    expect(w.order('o/1').status).toBe('cancelled');
    expect(w.accept('pA', K2).code).toBe('ACCEPTED'); // the slot is free again
  });

  it('maxLiveOrdersWorld counts live orders of every principal', () => {
    const w = new World(paramsWith({ balances: { B: '5' }, limits: { maxLiveOrdersWorld: '2' } }));
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('B', 1))));
    w.mustAccept('pB', command('b', 'B', 9, stage(0, transfer('A', 1))));
    expectRejected(w, 'pA', command('a2', 'A', 9, stage(0, transfer('B', 1))), 'BUSY');
    expectRejected(w, 'pB', command('b2', 'B', 9, stage(0, transfer('A', 1))), 'BUSY');
    w.tick(); // both complete
    expect(w.accept('pA', command('a2', 'A', 9, stage(0, transfer('B', 1)))).code).toBe('ACCEPTED');
  });

  it('authority is checked before admission: an unauthorized sender learns nothing about load', () => {
    const w = new World(paramsWith({ limits: { maxAdmissionsPerTick: '1' } }));
    w.mustAccept('pA', K1);
    expectRejected(w, 'pB', { ...K1, key: 'x' }, 'NOT_AVAILABLE');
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
    const w = new World(paramsWith({ limits: { maxAdmissionsPerTick: '1' } }));
    expectRejected(w, 'pB', { ...K1, expiresTick: '5' }, 'NOT_AVAILABLE');
    w.mustAccept('pA', K2);
    expectRejected(w, 'pA', { ...K1, expiresTick: '5' }, 'BUSY');
  });
});

describe('acceptance step 6: ACCEPTED', () => {
  it('a cancel creates an inbox row and a cancel job, no order', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    const result = w.accept('pA', cancel('c1', 'o/1'));
    expect(result.code).toBe('ACCEPTED');
    if (result.code !== 'ACCEPTED') return;
    const payload = { schema: 'cancel-v1', key: 'c1', orderId: 'o/1' };
    expect(result.commit.record.control).toEqual([
      {
        table: 'counters',
        key: 'counters',
        before: { id: 'counters', acceptSeq: '1', enqueueSeq: '1', deltaSeq: '0' },
        after: { id: 'counters', acceptSeq: '2', enqueueSeq: '2', deltaSeq: '0' },
      },
      {
        table: 'inbox',
        key: ['pA', 'c1'],
        before: null,
        after: {
          principalId: 'pA',
          key: 'c1',
          kind: 'cancel',
          payloadDigest: indepH('request-v1', payload),
          acceptSeq: '2',
          eligibleTick: '1',
          body: payload,
        },
      },
      {
        table: 'job',
        key: 'c/2',
        before: null,
        after: { jobId: 'c/2', kind: 'cancel', orderId: 'o/1', stage: null, issuer: ['pA', 'c1'], dueTick: '1', enqueueSeq: '2', status: 'pending', outcome: null },
      },
    ]);
    expect(result.commit.record).toMatchObject({ kind: 'accept', cutoff: '2', tickBefore: '0', tickAfter: '0', input: { principalId: 'pA', payload } });
    expect(result.receipt).toEqual({
      principalId: 'pA',
      key: 'c1',
      kind: 'cancel',
      payloadDigest: indepH('request-v1', payload),
      acceptSeq: '2',
      eligibleTick: '1',
      status: 'accepted',
      reason: null,
      resultTick: null,
      orderId: 'o/1',
      pc: null,
      stageCount: null,
      deltaSeqs: null,
      outcome: null,
    });
    expect(w.state.size('order')).toBe(1);
    expectRootsConsistent(w.state);
  });

  it('acceptance during later ticks uses the current tick for eligibleTick and dueTick', () => {
    const w = new World();
    w.tick(3);
    const r = w.mustAccept('pA', command('late', 'A', 20, stage(0, transfer('B', 1)), stage(2, transfer('B', 1))));
    expect(r).toMatchObject({ acceptSeq: '1', eligibleTick: '4', orderId: 'o/1' });
    expect(w.job('j/1/0').dueTick).toBe('4');
    expect(w.commits.at(-1)!.record).toMatchObject({ commitNo: '4', tickBefore: '3', tickAfter: '3' });
    w.tick();
    expect(w.abg()).toBe('9/1/0');
    expect(w.job('j/1/1').dueTick).toBe('6');
    expect(receiptOf(w.state, 'pA', 'nope')).toBeUndefined();
  });
});
