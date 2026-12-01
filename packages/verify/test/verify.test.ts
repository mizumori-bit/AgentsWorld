import { describe, expect, it, vi } from 'vitest';
import {
  R2V2_RULES,
  R2_RULES,
  RULES_R2V2_DIGEST,
  RULES_R2_DIGEST,
  RuleRegistry,
  UnsupportedVersionError,
  accept,
  defaultRegistry,
  testRegistry,
  tick,
} from '../../core/src/index.ts';
import type { WorldState } from '../../core/src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K2, WORLD_ID, World, cancel, command, indepC1, indepH, indepRowHash, paramsWith, stage, transfer } from '../../core/test/helpers.ts';
// Test-only use of the decision package: @mw/verify itself must not depend on it (see structure.test.ts).
import { ProviderRegistry, adoptionBody, buildRequest, decide, ruleStub, swapStub, unavailableStub } from '../../decision/src/index.ts';
import { HistoryRangeError, MemoryHistory, replay, snapshotOf, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { MANIFEST, Recorder, asRecorded, forgeOn, historyOf, loose, rechain, reseal } from './forge.ts';

/** commit 0 genesis, 1 accept k1, 2 accept k2, 3..8 ticks 1..6 (spec §7). */
function baseline(): { w: World; states: WorldState[] } {
  const w = new World();
  const rec = new Recorder(w);
  rec.run((x) => x.mustAccept('pA', K1));
  rec.run((x) => x.mustAccept('pA', K2));
  for (let i = 0; i < 6; i++) rec.run((x) => x.tick());
  return { w, states: rec.states };
}

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what: string; table?: string | null; key?: unknown; field?: string | null }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

describe('verify: a truthful history', () => {
  const { w, states } = baseline();

  it('verifies the spec §7 baseline from Genesis and says what it covered', () => {
    const result = verify(historyOf(w), defaultRegistry());
    expect(result).toEqual({
      ok: true,
      code: 'VERIFIED',
      basis: 'genesis',
      trustedBoundary: null,
      scope: 'full history: Genesis regenerated from seed and params, every later commit re-evaluated',
      verifiedCommits: '9',
      throughCommit: '8',
      head: w.state.head(),
    });
  });

  it('throughCommit limits the range', () => {
    const result = verify(historyOf(w), defaultRegistry(), { throughCommit: 4n });
    expect(result).toMatchObject({ ok: true, verifiedCommits: '5', throughCommit: '4', head: states[4]!.head() });
    expect(verify(historyOf(w), defaultRegistry(), { throughCommit: '0' })).toMatchObject({ ok: true, verifiedCommits: '1', throughCommit: '0' });
    expect(() => verify(historyOf(w), defaultRegistry(), { throughCommit: 9n })).toThrow(HistoryRangeError);
    expect(() => verify(new MemoryHistory(MANIFEST), defaultRegistry())).toThrow(HistoryRangeError);
  });

  it('from a snapshot the result is labelled as starting at a trusted boundary', () => {
    const h = historyOf(w, [snapshotOf(states[6]!)]);
    const result = verify(h, defaultRegistry(), { fromSnapshot: 6n });
    expect(result).toMatchObject({ ok: true, code: 'VERIFIED', basis: 'trusted-boundary', trustedBoundary: '6', verifiedCommits: '2', throughCommit: '8', head: w.state.head() });
    expect(result.scope).toMatch(/^from trusted boundary: started at the snapshot of commit 6/);
    expect(result.scope).toMatch(/nothing before it was verified/);
    expect(() => verify(h, defaultRegistry(), { fromSnapshot: 5n })).toThrow(/no snapshot at commit 5/);
    expect(() => verify(h, defaultRegistry(), { fromSnapshot: 6n, throughCommit: 5n })).toThrow(HistoryRangeError);
  });

  it('a snapshot is trusted, not verified: a forged snapshot passes from the boundary but not from Genesis', () => {
    // a snapshot in which A holds 1000 grain, made self-consistent
    const draft = states[6]!.edit();
    draft.put('balance', ['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '1000' });
    const fake = draft.build();
    const tail = rechain(fake, w.commits.slice(7), true);
    // a tail-only source (commit 6 is not held): the boundary cannot be compared with anything and is trusted;
    // tick 5 then moves 2 of the 1000 → the recorded before-image (7) is not what the rules see
    const tailOnly = new MemoryHistory(MANIFEST, tail.commits.map(asRecorded), [snapshotOf(fake)]);
    expectMismatch(verify(tailOnly, defaultRegistry(), { fromSnapshot: 6n }), { commitNo: '7', what: 'delta', table: 'balance', key: ['A', 'grain'] });
    // when the source holds commit 6, the snapshot must stand on it: its roots contradict the recorded ones
    const h = new MemoryHistory(MANIFEST, [...w.commits.slice(0, 7), ...tail.commits.map(asRecorded)], [snapshotOf(fake)]);
    expectMismatch(verify(h, defaultRegistry(), { fromSnapshot: 6n }), { commitNo: '6', what: 'snapshot' });
    // a snapshot whose own rows and head disagree is refused as a starting point
    const broken = JSON.parse(JSON.stringify(snapshotOf(states[6]!)));
    broken.state.balance[0][1].qty = '1000';
    const result = verify(historyOf(w, [broken]), defaultRegistry(), { fromSnapshot: 6n });
    expectMismatch(result, { commitNo: '6', what: 'snapshot' });
    expect(result).toMatchObject({ basis: 'trusted-boundary', verifiedCommits: '0' });
  });

  it('a history under other params or another seed fails at commit 0', () => {
    expectMismatch(verify(new MemoryHistory({ ...MANIFEST, seed: `${'0'.repeat(63)}1` }, w.commits), defaultRegistry()), { commitNo: '0', what: 'record', field: 'input' });
    const cheap = paramsWith({ balances: { A: '1000' } });
    expectMismatch(verify(new MemoryHistory({ ...MANIFEST, params: cheap }, w.commits), defaultRegistry()), { commitNo: '0', what: 'record', field: 'input' });
    expectMismatch(verify(new MemoryHistory({ ...MANIFEST, params: { ...cheap, width: '1' } }, w.commits), defaultRegistry()), { commitNo: '0', what: 'manifest' });
    expectMismatch(verify(new MemoryHistory(MANIFEST, w.commits.slice(1)), defaultRegistry()), { commitNo: '0', what: 'missing' });
    expectMismatch(verify(historyOf(w).remove(4n), defaultRegistry()), { commitNo: '4', what: 'missing' });
  });
});

describe('AC-10 (1): verify localises an alteration to commit, table and key', () => {
  const { w, states } = baseline();

  it('an altered state row', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[0]!.after!['qty'] = '8';
    h.put(asRecorded(c));
    const result = verify(h, defaultRegistry());
    expectMismatch(result, { commitNo: '3', what: 'delta', field: 'deltas[0].changes', table: 'balance', key: ['A', 'grain'] });
    expect(result).toMatchObject({ verifiedCommits: '3' }); // commits 0..2 verified
    // the same, however thoroughly it was re-sealed
    const sealed = historyOf(w);
    const forged = forgeOn(states[2]!, c);
    sealed.put(asRecorded(forged.commit));
    for (const later of rechain(forged.state, w.commits.slice(4), true).commits) sealed.put(asRecorded(later));
    expectMismatch(verify(sealed, defaultRegistry()), { commitNo: '3', what: 'delta', table: 'balance', key: ['A', 'grain'] });
  });

  it('an altered control row, an altered record field, an altered hash', () => {
    const control = historyOf(w);
    const c1 = loose(control.commit(3n)!);
    c1.record.control.find((ch) => ch.table === 'order' && ch.key === 'o/2')!.after!['reason'] = 'NOT_AVAILABLE';
    control.put(asRecorded(reseal(c1)));
    expectMismatch(verify(control, defaultRegistry()), { commitNo: '3', what: 'control', table: 'order', key: 'o/2' });

    const executed = historyOf(w);
    const c2 = loose(executed.commit(3n)!);
    c2.record.executed[1]!.reason = 'NOT_AVAILABLE';
    executed.put(asRecorded(reseal(c2)));
    expectMismatch(verify(executed, defaultRegistry()), { commitNo: '3', what: 'record', field: 'executed', table: null, key: null });
    // replay cannot see this one: `executed` is not a row, and the roots still match
    const rechained = historyOf(w);
    const forged = forgeOn(states[2]!, c2);
    rechained.put(asRecorded(forged.commit));
    for (const later of rechain(forged.state, w.commits.slice(4), true).commits) rechained.put(asRecorded(later));
    expect(replay(rechained, { resume: true }).head.stateRoot).toBe(w.state.stateRoot);
    expectMismatch(verify(rechained, defaultRegistry()), { commitNo: '3', what: 'record', field: 'executed' });

    const cutoff = historyOf(w);
    const c3 = loose(cutoff.commit(4n)!);
    c3.record.cutoff = '1';
    cutoff.put(asRecorded(reseal(c3)));
    expectMismatch(verify(cutoff, defaultRegistry()), { commitNo: '4', what: 'record', field: 'cutoff' });

    const hash = historyOf(w);
    const c4 = loose(hash.commit(4n)!);
    c4.hash = 'f'.repeat(64);
    hash.put(asRecorded(c4));
    expectMismatch(verify(hash, defaultRegistry()), { commitNo: '4', what: 'hash', field: 'hash' });

    // profile §8.2: the accepted body is the after-image of the new inbox row; input carries only its digest
    const inboxOf = (c: ReturnType<typeof loose>): Record<string, any> => c.record.control.find((ch) => ch.table === 'inbox')!.after!;
    const body = historyOf(w);
    const c5 = loose(body.commit(1n)!);
    inboxOf(c5)['body'].plan[0].ops[0].qty = '4'; // the carried body no longer hashes to input.payloadDigest
    body.put(asRecorded(reseal(c5)));
    const bodyResult = verify(body, defaultRegistry());
    expectMismatch(bodyResult, { commitNo: '1', what: 'reexecution', field: 'input', table: 'inbox', key: ['pA', 'k1'] });
    if (!bodyResult.ok && bodyResult.code === 'CORRUPT_HISTORY') expect(bodyResult.mismatch.detail).toMatch(/does not hash to input\.payloadDigest/);
    const digest = historyOf(w);
    const c5b = loose(digest.commit(1n)!);
    c5b.record.input!['payloadDigest'] = 'ab'.repeat(32); // the digest altered instead of the body
    digest.put(asRecorded(reseal(c5b)));
    expectMismatch(verify(digest, defaultRegistry()), { commitNo: '1', what: 'reexecution', field: 'input', table: 'inbox', key: ['pA', 'k1'] });
    // body and input digest replaced consistently, but the inbox row's own payloadDigest field left: the row is not what the rules write
    const both = historyOf(w);
    const c5c = loose(both.commit(1n)!);
    inboxOf(c5c)['body'].plan[0].ops[0].qty = '4';
    c5c.record.input!['payloadDigest'] = indepH('request-v1', inboxOf(c5c)['body']);
    both.put(asRecorded(reseal(c5c)));
    expectMismatch(verify(both, defaultRegistry()), { commitNo: '1', what: 'control', table: 'inbox', key: ['pA', 'k1'] });
    // a forged principalSeq (row and counter agree with each other, not with the rules)
    const seq = historyOf(w);
    const c5d = loose(seq.commit(1n)!);
    inboxOf(c5d)['principalSeq'] = '7';
    c5d.record.control.find((ch) => ch.table === 'principal')!.after!['seq'] = '7';
    seq.put(asRecorded(reseal(c5d)));
    expectMismatch(verify(seq, defaultRegistry()), { commitNo: '1', what: 'control', table: 'inbox', key: ['pA', 'k1'] });

    const number = historyOf(w);
    const c6 = loose(number.commit(3n)!);
    (c6.record as unknown as Record<string, unknown>)['cutoff'] = 2; // a JSON number in a record
    number.put(asRecorded(c6));
    expectMismatch(verify(number, defaultRegistry()), { commitNo: '3', what: 'record', field: 'cutoff' });
  });

  it('extra, missing and unknown commits', () => {
    // a tick that never happened, appended consistently: verify re-runs a tick and gets the same thing — it IS valid
    const extra = historyOf(w);
    const produced = tick(w.state, w.env);
    extra.put(produced.commit);
    expect(verify(extra, defaultRegistry())).toMatchObject({ ok: true, verifiedCommits: '10' });
    // an accept recorded twice
    const twice = historyOf(w);
    const again = forgeOn(w.state, loose(w.commits[1]!));
    twice.put(asRecorded(again.commit));
    expect(() => replay(twice, { resume: true })).toThrow(/commit 9: (tickBefore does not match|before-image mismatch)/); // replay sees it too
    expectMismatch(verify(twice, defaultRegistry()), { commitNo: '9', what: 'reexecution', table: 'inbox', key: ['pA', 'k1'] });
    // an unknown commit kind
    const unknown = historyOf(w);
    const odd = loose(tick(w.state, w.env).commit);
    odd.record.kind = 'miracle';
    unknown.put(asRecorded(reseal(odd)));
    expectMismatch(verify(unknown, defaultRegistry()), { commitNo: '9', what: 'reexecution' });
    // a second genesis
    const regen = historyOf(w);
    const g = loose(w.commits[0]!);
    g.record.commitNo = '9';
    regen.put(asRecorded(reseal(g, w.state.logHead)));
    expectMismatch(verify(regen, defaultRegistry()), { commitNo: '9', what: 'reexecution' });
  });
});

describe('AC-10 (2): internally consistent forgeries pass replay and fail verify', () => {
  it('a balance driven negative: k2 "succeeds" although A cannot afford it', () => {
    const { w, states } = baseline();
    // Forge tick 1 (commit 3): the failed k2 (A→B 8 with only 7 left) is recorded as a success.
    const forged = loose(w.commits[3]!);
    forged.deltas.push({
      deltaSeq: '2',
      tick: '1',
      execIndex: '1',
      class: 'V',
      cause: { jobId: 'j/2/0', orderId: 'o/2', stage: '0' },
      rules: RULES_R2_DIGEST,
      ops: [{ kind: 'TRANSFER', to: 'B', resource: 'grain', qty: '8' }],
      changes: [
        {
          table: 'balance',
          key: ['A', 'grain'],
          beforeHash: indepRowHash('balance', ['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '7' }),
          after: { actorId: 'A', resource: 'grain', qty: '-1' },
        },
        {
          table: 'balance',
          key: ['B', 'grain'],
          beforeHash: indepRowHash('balance', ['B', 'grain'], { actorId: 'B', resource: 'grain', qty: '3' }),
          after: { actorId: 'B', resource: 'grain', qty: '11' },
        },
      ],
      rng: [],
    });
    forged.record.executed[1] = { jobId: 'j/2/0', outcome: 'ok', reason: null, deltaSeq: '2' };
    const row = (table: string, key: string): Record<string, unknown> => forged.record.control.find((ch) => ch.table === table && ch.key === key)!.after!;
    Object.assign(row('order', 'o/2'), { status: 'completed', reason: null, pc: '1', deltaSeqs: ['2'] });
    Object.assign(row('job', 'j/2/0'), { outcome: 'ok' });
    Object.assign(row('counters', 'counters'), { deltaSeq: '2' });
    const first = forgeOn(states[2]!, forged);
    // the forger keeps running the real rules on top of the forged state, so the rest of the chain is consistent
    const commits = [...w.commits.slice(0, 3).map((c) => loose(c)), first.commit];
    let state = first.state;
    for (let i = 0; i < 5; i++) {
      const next = tick(state, w.env);
      commits.push(loose(next.commit));
      state = next.state;
    }
    const h = new MemoryHistory(MANIFEST, commits.map(asRecorded));

    // Replay: every before-image, both roots and the chain are consistent → accepted, negative balance and all
    const replayed = replay(h, { resume: true });
    expect(replayed.commitNo).toBe('8');
    expect(replayed.state.get('balance', ['A', 'grain'])?.qty).toBe('-1');
    expect(replayed.head).toEqual(state.head());

    // Verify: the rules do not produce that delta
    const result = verify(h, defaultRegistry());
    expectMismatch(result, { commitNo: '3', what: 'delta', field: 'deltas[1]', table: 'balance', key: ['A', 'grain'] });
    expect(result).toMatchObject({ code: 'CORRUPT_HISTORY', basis: 'genesis', verifiedCommits: '3' });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(result.mismatch.detail).toMatch(/record contains a delta that the rules do not produce/);
    // stopping before the forged commit still verifies
    expect(verify(h, defaultRegistry(), { throughCommit: 2n }).ok).toBe(true);
  });

  it('an effect beyond the issuer\'s authority: pB commands actor A', () => {
    const w = new World();
    const env = w.env;
    const body = JSON.stringify(command('steal', 'A', 9, stage(0, transfer('B', 5))));
    expect(accept(w.state, env, 'pB', body).code).toBe('NOT_AVAILABLE'); // what the real rules say

    // The forger's engine pretends pB has authority over A, and copies the resulting commits onto the real history.
    const lax = w.state.edit();
    lax.put('authority', ['pB', 'A'], { principalId: 'pB', actorId: 'A', ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0' });
    const laxState = lax.build();
    const laxAccept = accept(laxState, env, 'pB', body);
    if (laxAccept.code !== 'ACCEPTED') throw new Error(laxAccept.code);
    const laxTick = tick(laxAccept.state, env);
    expect(laxTick.commit.deltas).toHaveLength(1); // in the forger's world the transfer happens

    const c1 = forgeOn(w.state, loose(laxAccept.commit));
    const c2 = forgeOn(c1.state, loose(laxTick.commit));
    const h = new MemoryHistory(MANIFEST, [w.commits[0]!, asRecorded(c1.commit), asRecorded(c2.commit)]);

    // Replay accepts: 5 grain moved from A to B on pB's word
    const replayed = replay(h, { resume: true });
    expect(replayed.state.get('balance', ['A', 'grain'])?.qty).toBe('5');
    expect(replayed.state.get('balance', ['B', 'grain'])?.qty).toBe('5');
    expect(replayed.state.get('authority', ['pB', 'A'])).toBeUndefined(); // no authority row was ever recorded

    // Verify re-evaluates the recorded input and refuses at the accept commit
    const result = verify(h, defaultRegistry());
    expectMismatch(result, { commitNo: '1', what: 'reexecution', field: 'input', table: 'inbox', key: ['pB', 'steal'] });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(result.mismatch.detail).toMatch(/NOT_AVAILABLE/);

    // Hiding the accept does not help: forge only the tick, on top of a truthful acceptance by pA of another order
    const honest = new World();
    honest.mustAccept('pA', command('small', 'A', 9, stage(0, transfer('B', 1))));
    const forgedTick = loose(tick(honest.state, env).commit);
    forgedTick.deltas[0]!.ops[0]!['qty'] = '9'; // "the order moved 9"
    forgedTick.deltas[0]!.changes[0]!.after!['qty'] = '1';
    forgedTick.deltas[0]!.changes[1]!.after!['qty'] = '9';
    const t = forgeOn(honest.state, forgedTick);
    const h2 = new MemoryHistory(MANIFEST, [...honest.commits, asRecorded(t.commit)]);
    expect(replay(h2, { resume: true }).state.get('balance', ['B', 'grain'])?.qty).toBe('9');
    expectMismatch(verify(h2, defaultRegistry()), { commitNo: '2', what: 'delta', table: 'balance', key: ['A', 'grain'] });
  });

  it('a forged accept whose carried body does not match payloadDigest: replay applies it, verify refuses it', () => {
    const w = new World();
    const honest = w.accept('pA', K1);
    if (honest.code !== 'ACCEPTED') throw new Error(honest.code);
    // The forger swaps the carried body for a bigger transfer (A→B 8 instead of 3), keeping input.payloadDigest,
    // and keeps every root and hash consistent; the inbox row's payloadDigest field is the honest one.
    const forged = loose(honest.commit);
    (forged.record.control.find((ch) => ch.table === 'inbox')!.after as Record<string, any>)['body'].plan[0].ops[0].qty = '8';
    const c1 = forgeOn(w.genesisState, forged);
    const t = forgeOn(c1.state, loose(tick(c1.state, w.env).commit));
    const h = new MemoryHistory(MANIFEST, [w.commits[0]!, asRecorded(c1.commit), asRecorded(t.commit)]);
    expect(replay(h, { resume: true }).state.get('balance', ['B', 'grain'])?.qty).toBe('8'); // the tick ran the carried body
    const result = verify(h, defaultRegistry());
    expectMismatch(result, { commitNo: '1', what: 'reexecution', field: 'input', table: 'inbox', key: ['pA', 'k1'] });
    expect(result).toMatchObject({ verifiedCommits: '1' });
  });

  it('a forged accept with two new inbox rows (or none): replay applies it, verify refuses it', () => {
    const w = new World();
    const honest = w.accept('pA', K1);
    if (honest.code !== 'ACCEPTED') throw new Error(honest.code);
    // a second, unpaid-for unit smuggled into the same accept commit
    const two = loose(honest.commit);
    const inbox = two.record.control.find((ch) => ch.table === 'inbox')!;
    const smuggled = JSON.parse(JSON.stringify(inbox)) as typeof inbox;
    smuggled.key = ['pA', 'k9'];
    smuggled.after!['key'] = 'k9';
    smuggled.after!['body'] = { ...K2, key: 'k9' };
    smuggled.after!['payloadDigest'] = indepH('request-v1', { ...K2, key: 'k9' });
    two.record.control.splice(two.record.control.indexOf(inbox) + 1, 0, smuggled);
    const forgedTwo = forgeOn(w.genesisState, two);
    const h2 = new MemoryHistory(MANIFEST, [w.commits[0]!, asRecorded(forgedTwo.commit)]);
    expect(replay(h2, { resume: true }).state.get('inbox', ['pA', 'k9'])).toBeDefined();
    const r2 = verify(h2, defaultRegistry());
    expectMismatch(r2, { commitNo: '1', what: 'reexecution', field: 'control', table: 'inbox', key: ['pA', 'k9'] });
    if (!r2.ok && r2.code === 'CORRUPT_HISTORY') expect(r2.mismatch.detail).toMatch(/creates 2 inbox rows/);
    // the same with the smuggled row listed first: still refused, the other row is named
    const swapped = loose(honest.commit);
    swapped.record.control.splice(swapped.record.control.findIndex((ch) => ch.table === 'inbox'), 0, smuggled);
    expectMismatch(verify(new MemoryHistory(MANIFEST, [w.commits[0]!, asRecorded(forgeOn(w.genesisState, swapped).commit)]), defaultRegistry()), {
      commitNo: '1',
      what: 'reexecution',
      field: 'control',
      table: 'inbox',
      key: ['pA', 'k1'],
    });
    // an accept commit that creates no inbox row records no body at all
    const none = loose(honest.commit);
    none.record.control = none.record.control.filter((ch) => ch.table !== 'inbox');
    const r0 = verify(new MemoryHistory(MANIFEST, [w.commits[0]!, asRecorded(forgeOn(w.genesisState, none).commit)]), defaultRegistry());
    expectMismatch(r0, { commitNo: '1', what: 'reexecution', field: 'control', table: 'inbox', key: null });
    // an inbox row that is modified rather than created does not count as the carrier
    const modified = loose(honest.commit);
    modified.record.control.find((ch) => ch.table === 'inbox')!.beforeHash = 'cd'.repeat(32);
    expectMismatch(verify(new MemoryHistory(MANIFEST, [w.commits[0]!, asRecorded(forgeOn(w.genesisState, modified).commit)]), defaultRegistry()), {
      commitNo: '1',
      what: 'reexecution',
      field: 'control',
    });
  });

  it('a forged rules switch in the middle of a live order', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.tick(); // o/1 is waiting
    expect(w.switchRules(RULES_R2V2_DIGEST).code).toBe('NOT_QUIESCENT');
    // take a legitimate switch from a quiescent world and transplant it here
    const quiet = new World();
    quiet.tick();
    const legit = quiet.switchRules(RULES_R2V2_DIGEST);
    if (legit.code !== 'RULES_SWITCHED') throw new Error(legit.code);
    const forged = forgeOn(w.state, loose(legit.commit));
    const h = new MemoryHistory(MANIFEST, [...w.commits, asRecorded(forged.commit)]);
    expect(replay(h, { resume: true }).head.rules).toBe(RULES_R2V2_DIGEST);
    const result = verify(h, testRegistry());
    expectMismatch(result, { commitNo: '3', what: 'reexecution', table: 'rules', key: 'rules' });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(result.mismatch.detail).toMatch(/NOT_QUIESCENT/);
  });
});

describe('AC-10 (3) / AC-19: recorded decisions are read from the history, never re-asked', () => {
  /** A history with routed and adopted decisions, built with spied provider stubs. */
  function withDecisions(): { w: World; spies: ReturnType<typeof vi.spyOn>[]; calls: () => number } {
    const rule = ruleStub([{ when: { subject: 'A' }, value: true, evidenceRefs: ['ev/1'] }]);
    const swap = swapStub([{ value: 'option-b' }], { uses: ['npc-choice'], resultTypes: ['choice'] });
    const down = unavailableStub({ uses: ['nli'] });
    const spies = [vi.spyOn(rule, 'decide'), vi.spyOn(swap, 'decide'), vi.spyOn(down, 'decide')];
    const registry = new ProviderRegistry([rule, swap, down]);
    const policy = { policyVersion: 'p1', routes: { 'exec-condition': ['stub/rule'], 'npc-choice': ['stub/swap'], nli: ['stub/down'] } };
    const w = new World();
    const ask = (requestId: string, use: 'exec-condition' | 'npc-choice' | 'nli', type: 'boolean' | 'choice' | 'nli'): void => {
      const request = buildRequest({ worldId: WORLD_ID, requestId, use, role: 'judge', subject: 'A', observedTick: w.tickNo, input: { q: requestId }, allowedResultType: type, deadlineTick: '50' });
      const result = decide(request, registry, policy);
      w.adopt(adoptionBody(request, result));
    };
    w.mustAccept('pA', K1);
    ask('d1', 'exec-condition', 'boolean'); // adopted
    w.tick();
    ask('d2', 'npc-choice', 'choice'); // adopted
    ask('d3', 'nli', 'nli'); // provider unavailable → NOT_ADOPTABLE, nothing recorded
    w.tick(4);
    ask('d4', 'exec-condition', 'boolean'); // adopted
    w.tick();
    return { w, spies, calls: () => spies.reduce((n, s) => n + s.mock.calls.length, 0) };
  }

  it('replay and verify succeed with zero provider calls', () => {
    const { w, spies, calls } = withDecisions();
    expect(calls()).toBe(4); // while the history was being made: one call per request
    expect(w.state.rows('decision').map((r) => (r as { requestId: string }).requestId)).toEqual(['d1', 'd2', 'd4']);
    expect(w.commits.filter((c) => c.record.kind === 'decision')).toHaveLength(3);
    spies.forEach((s) => s.mockClear());

    const h = historyOf(w);
    const replayed = replay(h, { resume: true });
    expect(replayed.head).toEqual(w.state.head());
    expect(indepC1(replayed.state.dump())).toBe(indepC1(w.state.dump()));
    const verified = verify(h, defaultRegistry());
    expect(verified).toMatchObject({ ok: true, verifiedCommits: String(w.commits.length), head: w.state.head() });

    expect(calls()).toBe(0);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    // the adopted values are in the history itself
    expect(replayed.state.get('decision', 'd1')).toMatchObject({ value: true, providerId: 'stub/rule', evidenceRefs: ['ev/1'], policyVersion: 'p1' });
    expect(replayed.state.get('decision', 'd2')).toMatchObject({ value: 'option-b', providerId: 'stub/swap' });
  });

  it('removing or altering the adopted value in the record is detected', () => {
    const { w } = withDecisions();
    const n = w.commits.findIndex((c) => c.record.kind === 'decision'); // adoption of d1
    const prior = replay(historyOf(w), { atCommit: BigInt(n - 1) }).state;
    const tamper = (mutate: (c: ReturnType<typeof loose>) => void, sealRoots: boolean): MemoryHistory => {
      const c = loose(w.commits[n]!);
      mutate(c);
      const h = historyOf(w);
      if (!sealRoots) {
        h.put(asRecorded(reseal(c)));
        return h;
      }
      const forged = forgeOn(prior, c);
      h.put(asRecorded(forged.commit));
      for (const later of rechain(forged.state, w.commits.slice(n + 1), true).commits) h.put(asRecorded(later));
      return h;
    };
    const no = String(n);

    // the adopted value flipped in the decision row, everything re-sealed: replay is satisfied, verify is not
    const flipped = tamper((c) => (c.record.control[0]!.after!['value'] = false), true);
    expect(replay(flipped, { resume: true }).state.get('decision', 'd1')).toMatchObject({ value: false });
    expectMismatch(verify(flipped, defaultRegistry()), { commitNo: no, what: 'control', table: 'decision', key: 'd1' });

    // the value flipped in the recorded envelope instead (the row left as it was)
    const envelope = tamper((c) => (c.record.input!['payload'].result.value = false), true);
    expectMismatch(verify(envelope, defaultRegistry()), { commitNo: no, what: 'control', table: 'decision', key: 'd1' });

    // the value removed from the row
    const dropped = tamper((c) => delete c.record.control[0]!.after!['value'], true);
    expect(replay(dropped, { resume: true }).commitNo).toBe(String(w.commits.length - 1));
    expectMismatch(verify(dropped, defaultRegistry()), { commitNo: no, what: 'control', table: 'decision', key: 'd1' });

    // the value removed from the recorded envelope: the adoption can no longer be re-established
    const noValue = tamper((c) => delete c.record.input!['payload'].result.value, true);
    const result = verify(noValue, defaultRegistry());
    expectMismatch(result, { commitNo: no, what: 'reexecution', table: 'decision', key: 'd1' });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(result.mismatch.detail).toMatch(/INVALID_DECLARATION/);

    // the whole decision row removed from the commit (the commit kept as an empty "decision")
    const noRow = tamper((c) => (c.record.control = []), true);
    expectMismatch(verify(noRow, defaultRegistry()), { commitNo: no, what: 'control', table: 'decision', key: 'd1' });

    // without re-sealing the roots, replay already notices
    expect(() => replay(tamper((c) => (c.record.control[0]!.after!['value'] = false), false), { resume: true })).toThrow(/controlRoot mismatch/);
  });

  it('a decision recorded for another world, after its deadline, twice, or uncorrelated does not verify', () => {
    const { w } = withDecisions();
    // the same history filed under another world id: the adoption envelope names "w-test"
    const moved = new MemoryHistory({ ...MANIFEST, worldId: 'w-elsewhere' }, w.commits);
    const n = w.commits.findIndex((c) => c.record.kind === 'decision');
    const result = verify(moved, defaultRegistry());
    expectMismatch(result, { commitNo: String(n), what: 'reexecution', table: 'decision', key: 'd1' });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(result.mismatch.detail).toMatch(/NOT_AVAILABLE/);
    expect(replay(moved, { resume: true }).head).toEqual(w.state.head()); // world identity is outside the hash domain

    // an adoption appended a second time
    const last = [...w.commits].reverse().find((c) => c.record.kind === 'decision')!;
    const twice = historyOf(w);
    twice.put(asRecorded(forgeOn(w.state, loose(last)).commit));
    const dup = verify(twice, defaultRegistry());
    expectMismatch(dup, { commitNo: String(w.commits.length), what: 'reexecution', table: 'decision', key: 'd4' });
    if (!dup.ok && dup.code === 'CORRUPT_HISTORY') expect(dup.mismatch.detail).toMatch(/DUPLICATE/);

    // an adoption moved to a point after its deadline
    const late = new World();
    late.tick(3);
    const lateCommit = loose(w.commits[n]!);
    lateCommit.record.input!['payload'].request.deadlineTick = '3';
    lateCommit.record.control[0]!.after!['deadlineTick'] = '3';
    lateCommit.record.control[0]!.after!['adoptedAtTick'] = '3';
    lateCommit.record.tickBefore = '3';
    lateCommit.record.tickAfter = '3';
    lateCommit.record.cutoff = '0';
    const lateHistory = historyOf(late);
    lateHistory.put(asRecorded(forgeOn(late.state, lateCommit).commit));
    expect(replay(lateHistory, { resume: true }).state.rows('decision')).toHaveLength(1);
    const expired = verify(lateHistory, defaultRegistry());
    expectMismatch(expired, { commitNo: '4', what: 'reexecution', table: 'decision' });
    if (!expired.ok && expired.code === 'CORRUPT_HISTORY') expect(expired.mismatch.detail).toMatch(/EXPIRED/);
  });
});

describe('AC-11: rule versions', () => {
  /** r2v1 … switch to r2v2 at a quiescent point … more work … */
  function switched(): World {
    const w = new World();
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('B', 1)), stage(1, transfer('G', 1))));
    w.tick(2); // commits 2, 3 under v1
    expect(w.switchRules(RULES_R2V2_DIGEST).code).toBe('RULES_SWITCHED'); // commit 4
    w.mustAccept('pA', command('b', 'A', 20, stage(0, transfer('B', 2)))); // commit 5 under v2
    w.mustAccept('pA', cancel('c', 'b')); // same tick as b: b runs first and ends, the cancel finds it terminal
    w.tick(2);
    return w;
  }

  it('verifies with both bundles registered', () => {
    const w = switched();
    const result = verify(historyOf(w), testRegistry());
    expect(result).toMatchObject({ ok: true, verifiedCommits: String(w.commits.length), head: w.state.head() });
    expect(w.state.head().rules).toBe(RULES_R2V2_DIGEST);
    // old deltas keep the old digest, new ones carry the new one
    expect(w.commits.flatMap((c) => c.deltas.map((d) => d.rules))).toEqual([RULES_R2_DIGEST, RULES_R2_DIGEST, RULES_R2V2_DIGEST]);
    expect(replay(historyOf(w), { resume: true }).head).toEqual(w.state.head());
  });

  it('with the new bundle missing, verify stops at the switch and names it', () => {
    const w = switched();
    const result = verify(historyOf(w), new RuleRegistry([R2_RULES]));
    expect(result).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: RULES_R2V2_DIGEST, commitNo: '4', verifiedCommits: '4', basis: 'genesis' });
    // the part of the history before the switch still verifies with the old bundle alone
    expect(verify(historyOf(w), new RuleRegistry([R2_RULES]), { throughCommit: 3n })).toMatchObject({ ok: true, verifiedCommits: '4' });
  });

  it('with the old bundle missing, verify stops at the first commit that needs it and names it', () => {
    const w = switched();
    const result = verify(historyOf(w), new RuleRegistry([R2V2_RULES]));
    expect(result).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: RULES_R2_DIGEST, commitNo: '0', verifiedCommits: '0' });
    expect(verify(historyOf(w), new RuleRegistry())).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: RULES_R2_DIGEST, commitNo: '0' });
  });

  it('from a snapshot taken after the switch, only the new bundle is needed; before it, the old one is', () => {
    const w = switched();
    const afterSwitch = replay(historyOf(w), { atCommit: 4n }).state;
    const beforeSwitch = replay(historyOf(w), { atCommit: 2n }).state;
    const h = historyOf(w, [snapshotOf(afterSwitch), snapshotOf(beforeSwitch)]);
    expect(verify(h, new RuleRegistry([R2V2_RULES]), { fromSnapshot: 4n })).toMatchObject({ ok: true, basis: 'trusted-boundary', trustedBoundary: '4' });
    expect(verify(h, new RuleRegistry([R2V2_RULES]), { fromSnapshot: 2n })).toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      digest: RULES_R2_DIGEST,
      commitNo: '3', // the tick at commit 3 is the first commit after the boundary that runs under v1
      basis: 'trusted-boundary',
    });
    expect(verify(h, new RuleRegistry([R2_RULES]), { fromSnapshot: 4n })).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: RULES_R2V2_DIGEST, commitNo: '5' });
  });

  it('a switch back and forth verifies; a switch to the active bundle or with a malformed digest does not', () => {
    const w = new World();
    w.switchRules(RULES_R2V2_DIGEST);
    w.tick();
    w.switchRules(RULES_R2_DIGEST);
    w.mustAccept('pA', K2);
    w.tick();
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true, verifiedCommits: '6' });
    // a recorded "switch" to the bundle that is already active
    const legit = loose(w.commits[1]!);
    const noop = historyOf(w);
    legit.record.input = { rules: RULES_R2_DIGEST };
    legit.record.control = [];
    legit.record.rules = RULES_R2_DIGEST;
    legit.record.tickBefore = '2';
    legit.record.tickAfter = '2';
    legit.record.cutoff = '1';
    noop.put(asRecorded(forgeOn(w.state, legit).commit));
    expect(replay(noop, { resume: true }).commitNo).toBe('6');
    const result = verify(noop, testRegistry());
    expectMismatch(result, { commitNo: '6', what: 'reexecution', table: 'rules', key: 'rules' });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(result.mismatch.detail).toMatch(/NO_CHANGE/);
  });

  it('the seed and world id of the manifest are checked too', () => {
    const w = switched();
    expect(G1_SEED).toBe('0'.repeat(64));
    expect(verify(historyOf(w, [], 'another-world'), testRegistry()).ok).toBe(true); // no decision commit: world id is not consulted
  });
});

describe('profile §13.3: a history of generator g1 version 1 (profile v1) is UNSUPPORTED_VERSION, not CORRUPT_HISTORY', () => {
  // A profile v1 world as its archive would hold it: g1-params-v1 in the manifest, commit 0 naming g1 v1 / r1 v1,
  // hashed with commit-v1. This build implements none of it.
  const GEN_V1 = indepH('gen-v1', { id: 'g1', version: '1' });
  const RULES_V1 = indepH('rules-v1', { id: 'r1', version: '1' });
  const paramsV1 = {
    ...G1_PARAMS,
    schema: 'g1-params-v1',
    limits: { ...G1_PARAMS.limits, maxLiveOrdersWorld: '256', maxLiveOrdersPerPrincipal: '16', maxAdmissionsPerTick: '16' },
  } as Record<string, any>;
  delete paramsV1['limits']['maxAdmissionsPerPrincipalPerTick'];
  const v2 = new World();
  const record = { ...loose(v2.commits[0]!).record, input: { seed: G1_SEED, params: paramsV1, gen: GEN_V1, rules: RULES_V1 }, rules: RULES_V1 };
  const genesisV1 = { record, prevHash: '0'.repeat(64), hash: indepH('commit-v1', '0'.repeat(64), record), deltas: [] };
  const h = new MemoryHistory({ worldId: WORLD_ID, seed: G1_SEED, params: paramsV1 as never }, [genesisV1 as never]);

  it('verify names the generator digest at commit 0', () => {
    const result = verify(h, testRegistry());
    expect(result).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: GEN_V1, commitNo: '0', verifiedCommits: '0' });
  });

  it('replay throws UnsupportedVersionError instead of CorruptHistoryError', () => {
    let error: unknown;
    try {
      replay(h, { resume: true });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UnsupportedVersionError);
    expect(error).toMatchObject({ code: 'UNSUPPORTED_VERSION', digest: GEN_V1 });
  });

  it('a snapshot whose rules row names generator g1 version 1 is refused the same way', () => {
    const snap = JSON.parse(JSON.stringify(snapshotOf(v2.state))) as { control: { rules: [string, Record<string, string>][] } };
    snap.control.rules[0]![1]['gen'] = GEN_V1;
    const hs = new MemoryHistory({ worldId: WORLD_ID, seed: G1_SEED, params: paramsV1 as never }, [], [snap as never]);
    expect(verify(hs, testRegistry(), { fromSnapshot: 0n })).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: GEN_V1, commitNo: '0' });
    expect(() => replay(hs, { resume: true, fromSnapshot: 0n })).toThrow(UnsupportedVersionError);
  });

  it('a v2 history is not affected: its generator is g1 version 2', () => {
    expect(verify(historyOf(v2), defaultRegistry())).toMatchObject({ ok: true });
  });
});
