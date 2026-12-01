import { describe, expect, it } from 'vitest';
import { RULES_R2_DIGEST, publicReceiptOf as receiptOf, rootCost, stageCost } from '../src/index.ts';
import type { Stage } from '../src/index.ts';
import { K1, K1_TEXT, K2, World, expectRootsConsistent, indepH, indepRoots, indepRowHash } from './helpers.ts';

const K1_DIGEST = '5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9';

describe('spec §7 baseline history, in memory', () => {
  const w = new World();

  it('costs of k1 are cost(0)=7, cost(1)=2, rootCost=9 (profile §6.3)', () => {
    const plan = K1.plan as unknown as Stage[];
    expect(stageCost(plan, 0)).toBe(7n);
    expect(stageCost(plan, 1)).toBe(2n);
    expect(rootCost(plan)).toBe(9n);
    expect(stageCost(K2.plan as unknown as Stage[], 0)).toBe(4n);
  });

  it('genesis → acceptance: k1 then k2 at tick 0; nothing is spent yet', () => {
    const r1 = w.accept('pA', K1_TEXT);
    expect(r1.code).toBe('ACCEPTED');
    if (r1.code !== 'ACCEPTED') return;
    expect(r1.receipt).toMatchObject({
      principalId: 'pA',
      key: 'k1',
      kind: 'command',
      payloadDigest: K1_DIGEST,
      principalSeq: '1',
      eligibleTick: '1',
      status: 'accepted',
      pc: '0',
      stageCount: '2',
      deltaCount: '0',
      targetKey: null,
    });
    const r2 = w.accept('pA', K2);
    expect(r2.code).toBe('ACCEPTED');
    if (r2.code !== 'ACCEPTED') return;
    expect(r2.receipt).toMatchObject({ key: 'k2', principalSeq: '2', status: 'accepted' });
    expect(w.order('o/2').issuer).toEqual(['pA', 'k2']);

    expect(w.abg()).toBe('10/0/0');
    expect(w.state.head()).toMatchObject({ commitNo: '2', tick: '0', lastAccept: '2', lastDelta: '0', enqueueSeq: '2' });
    expect(w.state.stateRoot).toBe(w.genesisState.stateRoot); // acceptance never touches state rows
    expect(w.state.rows('order').map((o) => o.orderId)).toEqual(['o/1', 'o/2']);
    expect(w.pendingJobs()).toEqual(['j/1/0', 'j/2/0']);
    expectRootsConsistent(w.state);
  });

  it('the accept commit records exactly the created rows as change items; the body travels only in the inbox row (profile §6.4, §8.0, §8.2)', () => {
    const c = w.commits[1]!;
    const roots = indepRoots(w.genesisState.edit().build().dump());
    const payload = JSON.parse(K1_TEXT);
    const issuer = ['pA', 'k1'];
    const expectedControl = [
      {
        table: 'counters',
        key: 'counters',
        beforeHash: indepRowHash('counters', 'counters', { id: 'counters', acceptSeq: '0', enqueueSeq: '0', deltaSeq: '0' }),
        after: { id: 'counters', acceptSeq: '1', enqueueSeq: '1', deltaSeq: '0' },
      },
      {
        table: 'inbox',
        key: issuer,
        beforeHash: null,
        after: { principalId: 'pA', key: 'k1', kind: 'command', payloadDigest: K1_DIGEST, principalSeq: '1', acceptSeq: '1', eligibleTick: '1', body: payload },
      },
      {
        table: 'job',
        key: 'j/1/0',
        beforeHash: null,
        after: { jobId: 'j/1/0', kind: 'stage', orderId: 'o/1', stage: '0', issuer, dueTick: '1', enqueueSeq: '1', status: 'pending', outcome: null },
      },
      {
        table: 'order',
        key: 'o/1',
        beforeHash: null,
        after: {
          orderId: 'o/1',
          issuer,
          actorId: 'A',
          pc: '0',
          stageCount: '2',
          status: 'pending',
          reason: null,
          expiresTick: '9',
          budgetUsed: '0',
          resultTick: null,
          deltaSeqs: [],
        },
      },
      {
        table: 'principal',
        key: 'pA',
        beforeHash: indepRowHash('principal', 'pA', { principalId: 'pA', seq: '0' }),
        after: { principalId: 'pA', seq: '1' },
      },
    ];
    expect(c.record.control).toEqual(expectedControl);
    expect(c.record).toMatchObject({
      commitNo: '1',
      kind: 'accept',
      tickBefore: '0',
      tickAfter: '0',
      cutoff: '1',
      input: { principalId: 'pA', payloadDigest: K1_DIGEST },
      executed: [],
      deltas: [],
      stateRoot: roots.stateRoot,
      rules: RULES_R2_DIGEST,
    });
    expect(c.record.input).toEqual({ principalId: 'pA', payloadDigest: K1_DIGEST });
    expect(indepH('request-v1', expectedControl[1]?.after['body'])).toBe(K1_DIGEST);
    expect(Object.keys(c.record).sort()).toEqual(
      ['commitNo', 'kind', 'tickBefore', 'tickAfter', 'cutoff', 'input', 'executed', 'deltas', 'control', 'stateRoot', 'controlRoot', 'rules'].sort(),
    );
    expect(c.prevHash).toBe(w.commits[0]!.hash);
    expect(c.hash).toBe(indepH('commit-v2', c.prevHash, c.record));
    expect(c.controlChanges).toEqual(expectedControl);
    expect(c.stateChanges).toEqual([]);
    expect(w.commits[2]!.record.cutoff).toBe('2');
  });

  it('tick 1: k1 stage 0 succeeds (7/3/0, one delta); k2 is INSUFFICIENT with zero deltas', () => {
    const [c] = w.tick();
    expect(w.tickNo).toBe('1');
    expect(w.abg()).toBe('7/3/0');
    expect(c!.deltas).toHaveLength(1);
    expect(c!.record.executed).toEqual([
      { jobId: 'j/1/0', outcome: 'ok', reason: null, deltaSeq: '1' },
      { jobId: 'j/2/0', outcome: 'failed', reason: 'INSUFFICIENT', deltaSeq: null },
    ]);

    // k1: pc=1, waiting, one pending job due at tick 5
    expect(w.order('o/1')).toMatchObject({ pc: '1', status: 'waiting', reason: null, resultTick: null, budgetUsed: '7', deltaSeqs: ['1'] });
    expect(w.pendingJobs()).toEqual(['j/1/1']);
    expect(w.job('j/1/1')).toEqual({
      jobId: 'j/1/1',
      kind: 'stage',
      orderId: 'o/1',
      stage: '1',
      issuer: ['pA', 'k1'],
      dueTick: '5',
      enqueueSeq: '3',
      status: 'pending',
      outcome: null,
    });
    expect(w.job('j/1/0')).toMatchObject({ status: 'done', outcome: 'ok' });

    // k2: terminal, no delta
    expect(w.order('o/2')).toMatchObject({ pc: '0', status: 'failed', reason: 'INSUFFICIENT', resultTick: '1', budgetUsed: '4', deltaSeqs: [] });
    expect(w.job('j/2/0')).toMatchObject({ status: 'done', outcome: 'failed' });
    expect(receiptOf(w.state, 'pA', 'k2')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', resultTick: '1', deltaCount: '0' });
    expect(receiptOf(w.state, 'pA', 'k1')).toMatchObject({ status: 'waiting', pc: '1', deltaCount: '1' });

    expect(w.state.head()).toMatchObject({ commitNo: '3', tick: '1', lastAccept: '2', lastDelta: '1', enqueueSeq: '3' });
    expectRootsConsistent(w.state);
  });

  it('the tick-1 delta and commit records follow profile §8', () => {
    const c = w.commits[3]!;
    const delta = c.deltas[0]!;
    expect(delta).toEqual({
      deltaSeq: '1',
      tick: '1',
      execIndex: '0',
      class: 'V',
      cause: { jobId: 'j/1/0', orderId: 'o/1', stage: '0' },
      rules: RULES_R2_DIGEST,
      ops: [{ kind: 'TRANSFER', to: 'B', resource: 'grain', qty: '3' }],
      changes: [
        {
          table: 'balance',
          key: ['A', 'grain'],
          beforeHash: indepRowHash('balance', ['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '10' }),
          after: { actorId: 'A', resource: 'grain', qty: '7' },
        },
        {
          table: 'balance',
          key: ['B', 'grain'],
          beforeHash: indepRowHash('balance', ['B', 'grain'], { actorId: 'B', resource: 'grain', qty: '0' }),
          after: { actorId: 'B', resource: 'grain', qty: '3' },
        },
      ],
      rng: [],
    });
    expect(c.record).toMatchObject({ commitNo: '3', kind: 'tick', tickBefore: '0', tickAfter: '1', cutoff: '2', input: null });
    expect(c.record.deltas).toEqual([indepH('delta-v2', delta)]);
    expect(c.hash).toBe(indepH('commit-v2', w.commits[2]!.hash, c.record));
    expect(c.stateChanges).toEqual(delta.changes);
    // control changes: table byte order, then C1(key) byte order
    expect(c.record.control.map((ch) => [ch.table, ch.key])).toEqual([
      ['clock', 'clock'],
      ['counters', 'counters'],
      ['job', 'j/1/0'],
      ['job', 'j/1/1'],
      ['job', 'j/2/0'],
      ['order', 'o/1'],
      ['order', 'o/2'],
    ]);
    expect(c.record.control[1]).toEqual({
      table: 'counters',
      key: 'counters',
      beforeHash: indepRowHash('counters', 'counters', { id: 'counters', acceptSeq: '2', enqueueSeq: '2', deltaSeq: '0' }),
      after: { id: 'counters', acceptSeq: '2', enqueueSeq: '3', deltaSeq: '1' },
    });
    expect(c.record.stateRoot).toBe(w.state.stateRoot);
    expect(c.record.controlRoot).toBe(w.state.controlRoot);
  });

  it('ticks 2–4: empty commits — the clock moves, no delta, nothing else changes', () => {
    const stateRoot = w.state.stateRoot;
    const commits = w.tick(3);
    expect(commits.map((c) => c.record.tickAfter)).toEqual(['2', '3', '4']);
    for (const c of commits) {
      expect(c.record.kind).toBe('tick');
      expect(c.record.executed).toEqual([]);
      expect(c.record.deltas).toEqual([]);
      expect(c.deltas).toEqual([]);
      expect(c.stateChanges).toEqual([]);
      expect(c.record.control.map((ch) => ch.table)).toEqual(['clock']);
      expect(c.record.stateRoot).toBe(stateRoot);
      expect(c.record.cutoff).toBe('2');
    }
    expect(w.abg()).toBe('7/3/0');
    expect(w.state.head()).toMatchObject({ commitNo: '6', tick: '4', lastDelta: '1' });
    expect(w.order('o/1').status).toBe('waiting');
    expect(w.order('o/2')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT' });
    expect(receiptOf(w.state, 'pA', 'k1')?.status).toBe('waiting');
  });

  it('re-sending k1 returns the current receipt; another body under k1 is KEY_REUSED', () => {
    const before = w.state;
    const dup = w.accept('pA', K1);
    expect(dup.code).toBe('DUPLICATE');
    if (dup.code === 'DUPLICATE') expect(dup.receipt).toEqual(receiptOf(w.state, 'pA', 'k1'));
    expect(w.accept('pA', { ...K1, expiresTick: '10' }).code).toBe('KEY_REUSED');
    expect(w.state).toBe(before);
    expect(w.commits).toHaveLength(7);
  });

  it('tick 5: the scheduled stage moves 2 to G (5/3/2); k1 completes; no pending job; lastDelta 2', () => {
    const [c] = w.tick();
    expect(w.tickNo).toBe('5');
    expect(w.abg()).toBe('5/3/2');
    expect(c!.record.executed).toEqual([{ jobId: 'j/1/1', outcome: 'ok', reason: null, deltaSeq: '2' }]);
    expect(c!.deltas).toHaveLength(1);
    expect(c!.deltas[0]).toMatchObject({ deltaSeq: '2', tick: '5', execIndex: '0', cause: { jobId: 'j/1/1', orderId: 'o/1', stage: '1' } });
    expect(w.order('o/1')).toMatchObject({ pc: '2', status: 'completed', reason: null, resultTick: '5', budgetUsed: '9', deltaSeqs: ['1', '2'] });
    expect(w.pendingJobs()).toEqual([]);
    expect(w.state.rows('job').map((j) => `${j.jobId}:${j.status}`)).toEqual(['j/1/0:done', 'j/1/1:done', 'j/2/0:done']);
    expect(w.state.head()).toMatchObject({ commitNo: '7', tick: '5', lastDelta: '2', enqueueSeq: '3' });
    expect(receiptOf(w.state, 'pA', 'k1')).toMatchObject({ status: 'completed', resultTick: '5', pc: '2' });
    // G has no body and still receives
    expect(w.state.get('body', 'G')).toBeUndefined();
    expectRootsConsistent(w.state);
  });

  it('tick 6: no change', () => {
    const stateRoot = w.state.stateRoot;
    const [c] = w.tick();
    expect(w.abg()).toBe('5/3/2');
    expect(c!.record.executed).toEqual([]);
    expect(c!.record.deltas).toEqual([]);
    expect(c!.record.control.map((ch) => ch.table)).toEqual(['clock']);
    expect(w.state.stateRoot).toBe(stateRoot);
    expect(w.state.head()).toMatchObject({ commitNo: '8', tick: '6', lastAccept: '2', lastDelta: '2' });
  });

  it('the commit chain is contiguous from genesis', () => {
    w.commits.forEach((c, i) => {
      expect(c.record.commitNo).toBe(String(i));
      expect(c.prevHash).toBe(i === 0 ? '0'.repeat(64) : w.commits[i - 1]!.hash);
      expect(c.hash).toBe(indepH('commit-v2', c.prevHash, c.record));
    });
    expect(w.state.logHead).toBe(w.commits.at(-1)!.hash);
  });
});

describe('AC-04: both acceptance orders of k1 and k2', () => {
  const total = (w: World): bigint =>
    w.state.rows('balance').reduce((sum, row) => sum + BigInt(row.qty), 0n);
  const noNegative = (w: World): boolean => w.state.rows('balance').every((row) => /^(0|[1-9][0-9]*)$/.test(row.qty));

  it('k1 then k2: k1 wins; k2 fails; total stays 10 at every commit', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.mustAccept('pA', K2);
    for (let i = 0; i < 6; i++) {
      w.tick();
      expect(total(w)).toBe(10n);
      expect(noNegative(w)).toBe(true);
    }
    expect(w.abg()).toBe('5/3/2');
    expect(w.order('o/1').status).toBe('completed');
    expect(w.order('o/2')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT' });
  });

  it('k2 then k1: the 8 moves; the following 3 is insufficient', () => {
    const w = new World();
    expect(w.mustAccept('pA', K2).principalSeq).toBe('1');
    expect(w.mustAccept('pA', K1).principalSeq).toBe('2');
    expect(w.order('o/1').issuer).toEqual(['pA', 'k2']);
    expect(w.order('o/2').issuer).toEqual(['pA', 'k1']);
    const [c] = w.tick();
    expect(w.abg()).toBe('2/8/0');
    expect(c!.record.executed).toEqual([
      { jobId: 'j/1/0', outcome: 'ok', reason: null, deltaSeq: '1' },
      { jobId: 'j/2/0', outcome: 'failed', reason: 'INSUFFICIENT', deltaSeq: null },
    ]);
    expect(c!.deltas).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      w.tick();
      expect(total(w)).toBe(10n);
      expect(noNegative(w)).toBe(true);
    }
    expect(w.abg()).toBe('2/8/0');
    expect(w.order('o/1')).toMatchObject({ status: 'completed', pc: '1' }); // k2
    expect(w.order('o/2')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', pc: '0', deltaSeqs: [] }); // k1
    expect(w.pendingJobs()).toEqual([]);
    expect(w.state.head().lastDelta).toBe('1');
  });

  it('each acceptance order has a unique outcome: replaying the same order reproduces the same history', () => {
    const run = (first: object, second: object): string[] => {
      const w = new World();
      w.mustAccept('pA', first);
      w.mustAccept('pA', second);
      w.tick(6);
      return w.commits.map((c) => c.hash);
    };
    expect(run(K1, K2)).toEqual(run(K1, K2));
    expect(run(K2, K1)).toEqual(run(K2, K1));
    expect(run(K1, K2).at(-1)).not.toBe(run(K2, K1).at(-1));
  });

  it('every delta is a balanced double entry (no one-sided posting)', () => {
    for (const [first, second] of [
      [K1, K2],
      [K2, K1],
    ] as const) {
      const w = new World();
      w.mustAccept('pA', first);
      w.mustAccept('pA', second);
      w.tick(6);
      // the before-rows are not recorded: follow the balance rows from Genesis and check each beforeHash against them
      const rows = new Map(w.genesisState.entries('balance').map((e) => [JSON.stringify(e.key), e.row as { qty: string }]));
      for (const c of w.commits) {
        for (const d of c.deltas) {
          let net = 0n;
          for (const ch of d.changes) {
            expect(ch.table).toBe('balance');
            const before = rows.get(JSON.stringify(ch.key))!;
            expect(ch.beforeHash).toBe(indepRowHash('balance', ch.key, before));
            net += BigInt((ch.after as { qty: string }).qty) - BigInt(before.qty);
            rows.set(JSON.stringify(ch.key), ch.after as { qty: string });
          }
          expect(net).toBe(0n);
          expect(d.changes).toHaveLength(2);
        }
      }
    }
  });
});
