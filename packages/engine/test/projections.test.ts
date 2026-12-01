import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { publicReceiptOf } from '@mw/core';
import { WorldView, failureOf } from '../src/index.ts';
import { BASELINE_STEPS, G1_PARAMS, K1_TEXT, K2_TEXT, WORLD, controlRun, initG1, openEngine, openView, req, tempDir, transferCommand } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const NOT_AVAILABLE = { code: 'NOT_AVAILABLE', retryable: false };

/** The §7 world at tick 6, plus one command of pB. */
function baselineWorld(patch: Parameters<typeof initG1>[0] = {}, extra: (submit: (p: string, body: string) => void) => void = () => undefined): string {
  const dir = initG1(patch);
  const engine = openEngine(dir);
  engine.accept(req('pA', K1_TEXT));
  engine.accept(req('pA', K2_TEXT));
  extra((p, body) => {
    expect(engine.accept(req(p, body)).code).toBe('ACCEPTED');
  });
  engine.step(6);
  engine.close();
  return dir;
}

describe('observe (architecture §7)', () => {
  it('pA sees its own actor (position, balances), its own receipts and the current tick — nothing else', () => {
    const view = openView(baselineWorld());
    const seen = view.observe({ worldId: WORLD, principalId: 'pA' });
    const final = control.states[8]!;
    expect(seen).toEqual({
      code: 'OK',
      retryable: false,
      tick: '6',
      actors: [{ actorId: 'A', position: { x: '0', y: '0' }, balances: [{ resource: 'grain', qty: '5' }] }],
      receipts: [publicReceiptOf(final, 'pA', 'k1')!, publicReceiptOf(final, 'pA', 'k2')!],
    });
    expect(seen.code === 'OK' && seen.receipts.map((r) => [r.key, r.status, r.reason])).toEqual([
      ['k1', 'completed', null],
      ['k2', 'failed', 'INSUFFICIENT'],
    ]);
    // public receipts (profile v2 §8.3) carry the principal's own sequence and a delta count, never a world-wide sequence or internal id
    expect(seen.code === 'OK' && seen.receipts.map((r) => [r.principalSeq, r.deltaCount])).toEqual([
      ['1', '2'],
      ['2', '0'],
    ]);
    for (const r of seen.code === 'OK' ? seen.receipts : []) {
      for (const hidden of ['acceptSeq', 'orderId', 'jobId', 'enqueueSeq', 'deltaSeq', 'deltaSeqs']) expect(r).not.toHaveProperty(hidden);
    }
    // only the documented fields: no hashes, no rule digests, no roots, nobody else's rows
    expect(Object.keys(seen).sort()).toEqual(['actors', 'code', 'receipts', 'retryable', 'tick']);
    const text = JSON.stringify(seen);
    for (const secret of [control.heads[8]!.stateRoot, control.heads[8]!.controlRoot, control.heads[8]!.logHead, control.heads[8]!.rules]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain('"actorId":"B"');
    expect(text).not.toContain('"actorId":"G"');
  });

  it('pB sees B, not A; a principal over an organisation sees it without a position', () => {
    const dir = baselineWorld({ params: { ...G1_PARAMS, principals: { pA: ['A'], pB: ['B'], pG: ['G'], pAll: ['A', 'B', 'G'] } } });
    const view = openView(dir);
    expect(view.observe({ worldId: WORLD, principalId: 'pB' })).toEqual({
      code: 'OK',
      retryable: false,
      tick: '6',
      actors: [{ actorId: 'B', position: { x: '1', y: '0' }, balances: [{ resource: 'grain', qty: '3' }] }],
      receipts: [],
    });
    expect(view.observe({ worldId: WORLD, principalId: 'pG' })).toMatchObject({
      actors: [{ actorId: 'G', position: null, balances: [{ resource: 'grain', qty: '2' }] }],
      receipts: [],
    });
    const all = view.observe({ worldId: WORLD, principalId: 'pAll' });
    expect(all.code === 'OK' && all.actors.map((a) => a.actorId)).toEqual(['A', 'B', 'G']);
    expect(view.observe({ worldId: WORLD, principalId: 'pAll', actorId: 'B' })).toMatchObject({ actors: [{ actorId: 'B' }] });
    expect(all.code === 'OK' && all.receipts).toEqual([]); // receipts belong to the principal that issued them, not to the actor
  });

  it('pA cannot see B: unknown principal, foreign actor, unknown actor and wrong world are one and the same answer', () => {
    const view = openView(baselineWorld());
    const answers = [
      view.observe({ worldId: WORLD, principalId: 'pA', actorId: 'B' }), // exists, not pA's
      view.observe({ worldId: WORLD, principalId: 'pA', actorId: 'G' }),
      view.observe({ worldId: WORLD, principalId: 'pA', actorId: 'Z' }), // does not exist
      view.observe({ worldId: WORLD, principalId: 'pNobody' }), // unknown principal
      view.observe({ worldId: WORLD, principalId: 'pNobody', actorId: 'A' }),
      view.observe({ worldId: WORLD, principalId: 'p' }), // a prefix of a real id is not that id
      view.observe({ worldId: WORLD, principalId: 'pA"' }),
      view.observe({ worldId: WORLD, principalId: '' }),
      view.observe({ worldId: 'w-other', principalId: 'pA' }),
      view.observe({ worldId: WORLD, principalId: 'pA', actorId: 'not an id' }),
    ];
    for (const a of answers) expect(a).toEqual(NOT_AVAILABLE);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(view.observe({ worldId: WORLD, principalId: 'pA', actorId: 'A' })).toMatchObject({ code: 'OK', actors: [{ actorId: 'A' }] });
  });

  it('what pA observes does not depend on what others privately hold', () => {
    // two worlds with the same visible history for pA; B's and G's private holdings differ
    const rich = { ...G1_PARAMS, balances: { A: '10', B: '500', G: '77' } };
    const a = openView(baselineWorld());
    const b = openView(baselineWorld({ params: rich }));
    const seenA = a.observe({ worldId: WORLD, principalId: 'pA' });
    const seenB = b.observe({ worldId: WORLD, principalId: 'pA' });
    expect(JSON.stringify(seenB)).toBe(JSON.stringify(seenA));
    for (const probe of [
      { worldId: WORLD, principalId: 'pA', actorId: 'B' },
      { worldId: WORLD, principalId: 'pA', actorId: 'G' },
      { worldId: WORLD, principalId: 'pX' },
    ]) {
      expect(JSON.stringify(b.observe(probe))).toBe(JSON.stringify(a.observe(probe)));
    }
    // sanity: the worlds really differ underneath
    expect(b.head().stateRoot).not.toBe(a.head().stateRoot);
  });
});

describe('receipt', () => {
  it('returns the principal\'s own receipt; someone else\'s key and an unknown key look the same', () => {
    const dir = baselineWorld({}, (submit) => {
      submit('pB', transferCommand('kb', 'B', 'A', 1, 9));
    });
    const view = openView(dir);
    const own = view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k2' });
    expect(own).toMatchObject({ code: 'OK', retryable: false, receipt: { key: 'k2', status: 'failed', reason: 'INSUFFICIENT' } });
    expect(view.receipt({ worldId: WORLD, principalId: 'pB', key: 'kb' })).toMatchObject({ code: 'OK', receipt: { principalId: 'pB' } });
    const answers = [
      view.receipt({ worldId: WORLD, principalId: 'pA', key: 'kb' }), // pB's key
      view.receipt({ worldId: WORLD, principalId: 'pB', key: 'k1' }), // pA's key
      view.receipt({ worldId: WORLD, principalId: 'pA', key: 'never' }),
      view.receipt({ worldId: WORLD, principalId: 'pNobody', key: 'k1' }),
      view.receipt({ worldId: 'w-other', principalId: 'pA', key: 'k1' }),
      view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k 1' }),
    ];
    for (const a of answers) expect(a).toEqual(NOT_AVAILABLE);
  });
});

describe('inspect (developer only) and reading beside a live writer', () => {
  it('dumps the manifest, the head and every row', () => {
    const view = openView(baselineWorld());
    const dump = view.inspect();
    expect(dump).toMatchObject({ code: 'OK', manifest: { worldId: WORLD }, head: control.heads[8], unicode: process.versions.unicode });
    expect(dump.code === 'OK' && canonicalize({ state: dump.state, control: dump.control })).toBe(canonicalize(control.states[8]!.dump()));
    expect(view.inspect({ worldId: 'w-other' })).toEqual(NOT_AVAILABLE);
    expect(view.manifest().worldId).toBe(WORLD);
  });

  it('projections follow the writer commit by commit without taking its lock', () => {
    const dir = initG1();
    const engine = openEngine(dir);
    const view = openView(dir);
    expect(view.observe({ worldId: WORLD, principalId: 'pA' })).toMatchObject({ tick: '0', receipts: [] });
    engine.accept(req('pA', K1_TEXT));
    expect(view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k1' })).toMatchObject({ receipt: { status: 'accepted', eligibleTick: '1' } });
    engine.tick();
    expect(view.observe({ worldId: WORLD, principalId: 'pA' })).toMatchObject({
      tick: '1',
      actors: [{ balances: [{ qty: '7' }] }],
      receipts: [{ key: 'k1', status: 'waiting', pc: '1' }],
    });
    expect(view.head()).toEqual(engine.head());
  });

  it('a directory without a world is reported, not created', () => {
    const dir = tempDir();
    let failure: unknown;
    try {
      WorldView.open(dir);
    } catch (e) {
      failure = failureOf(e);
    }
    expect(failure).toEqual({ code: 'NOT_AVAILABLE', retryable: false, reason: 'NO_WORLD' });
  });
});
