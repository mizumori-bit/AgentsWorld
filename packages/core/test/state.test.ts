import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { BUCKET_HEX, CONTROL_TABLES, DOMAIN_TABLES, STATE_TABLES, WorldState, ZERO_HASH } from '../src/index.ts';
import type { Row, TableName } from '../src/index.ts';
import { expectIndexesMatchRows, expectRootsConsistent, indepC1, indepH, indepRoots } from './helpers.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

describe('WorldState: hash tree (profile §5)', () => {
  it('has the fixed table sets in both domains, in byte order', () => {
    expect([...STATE_TABLES]).toEqual(['actor', 'balance', 'body', 'cell']);
    expect([...CONTROL_TABLES]).toEqual(['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'principal', 'rules']);
    expect([...DOMAIN_TABLES.state]).toEqual([...STATE_TABLES].sort());
    expect([...DOMAIN_TABLES.control]).toEqual([...CONTROL_TABLES].sort());
    expect(BUCKET_HEX).toHaveLength(256);
    expect(BUCKET_HEX[0]).toBe('00');
    expect(BUCKET_HEX[255]).toBe('ff');
    expect([...BUCKET_HEX]).toEqual([...BUCKET_HEX].sort());
  });

  it('empty state: empty tables are part of the tree', () => {
    const s = WorldState.empty();
    const emptyBuckets = (table: string): string[] => BUCKET_HEX.map((b) => indepH('bucket-v1', table, b, []));
    const tableHash = (table: string): string => indepH('table-v1', table, emptyBuckets(table));
    expect(s.tableHash('decision')).toBe(tableHash('decision'));
    expect(s.stateRoot).toBe(
      indepH(
        'root-v1',
        'state',
        ['actor', 'balance', 'body', 'cell'].map((t) => [t, tableHash(t)]),
      ),
    );
    expect(s.controlRoot).toBe(
      indepH(
        'root-v1',
        'control',
        ['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'principal', 'rules'].map((t) => [t, tableHash(t)]),
      ),
    );
    expect(s.logHead).toBe(ZERO_HASH);
    expectRootsConsistent(s);
  });

  it('a single row: bucket, table and root follow the profile formulas', () => {
    const row = { x: '2', y: '1', passable: false };
    const s = WorldState.fromRows([{ table: 'cell', key: '2,1', row }]);
    const bucket = indepH('bucket', 'cell', '2,1').slice(0, 2);
    const rowHash = indepH('row', 'cell', '2,1', row);
    const bucketHashes = BUCKET_HEX.map((b) => indepH('bucket-v1', 'cell', b, b === bucket ? [['2,1', rowHash]] : []));
    expect(s.tableHash('cell')).toBe(indepH('table-v1', 'cell', bucketHashes));
    // the control domain is untouched
    expect(s.controlRoot).toBe(WorldState.empty().controlRoot);
    expect(s.stateRoot).not.toBe(WorldState.empty().stateRoot);
    expectRootsConsistent(s);
  });

  it('array keys are hashed and ordered by C1(key)', () => {
    const rows = [
      { table: 'balance' as const, key: ['B', 'grain'], row: { actorId: 'B', resource: 'grain', qty: '1' } },
      { table: 'balance' as const, key: ['A', 'grain'], row: { actorId: 'A', resource: 'grain', qty: '2' } },
      { table: 'balance' as const, key: ['A', 'gold'], row: { actorId: 'A', resource: 'gold', qty: '3' } },
    ];
    const s = WorldState.fromRows(rows);
    expect(s.entries('balance').map((e) => e.key)).toEqual([
      ['A', 'gold'],
      ['A', 'grain'],
      ['B', 'grain'],
    ]);
    expect(s.get('balance', ['A', 'grain'])?.qty).toBe('2');
    expect(s.get('balance', ['A', 'iron'])).toBeUndefined();
    expectRootsConsistent(s);
  });

  it('is independent of insertion order', () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({
      table: 'decision' as const,
      key: `r/${String(i)}`,
      row: { requestId: `r/${String(i)}`, v: String(i * 7) },
    }));
    const a = WorldState.fromRows(rows);
    const b = WorldState.fromRows([...rows].reverse());
    expect(b.controlRoot).toBe(a.controlRoot);
    expect(indepC1(b.dump())).toBe(indepC1(a.dump()));
    expectRootsConsistent(a);
    // 300 rows over 256 buckets: at least one bucket holds several rows, so in-bucket ordering is exercised
    const perBucket = new Map<string, number>();
    for (const r of rows) {
      const bucket = indepH('bucket', 'decision', r.key).slice(0, 2);
      perBucket.set(bucket, (perBucket.get(bucket) ?? 0) + 1);
    }
    expect(Math.max(...perBucket.values())).toBeGreaterThan(1);
  });

  it('rejects duplicate keys, numbers in rows, and unknown tables', () => {
    const row = { requestId: 'a' };
    expect(() =>
      WorldState.fromRows([
        { table: 'decision', key: 'a', row },
        { table: 'decision', key: 'a', row },
      ]),
    ).toThrow(/duplicate key/);
    expect(() => WorldState.fromRows([{ table: 'decision', key: 'a', row: { n: 1 } as unknown as Row }])).toThrow();
    expect(() => WorldState.fromRows([{ table: 'nope' as TableName, key: 'a', row }])).toThrow(/unknown table/);
    expect(() => WorldState.empty().get('nope' as TableName, 'a')).toThrow(/unknown table/);
  });
});

describe('StateDraft: copy-on-write editing', () => {
  const base = WorldState.fromRows([
    { table: 'decision', key: 'a', row: { requestId: 'a', v: '1' } },
    { table: 'decision', key: 'b', row: { requestId: 'b', v: '2' } },
    { table: 'cell', key: '0,0', row: { x: '0', y: '0', passable: true } },
  ]);

  it('never modifies the state it was started from', () => {
    const before = indepC1(base.dump());
    const roots = [base.stateRoot, base.controlRoot];
    const d = base.edit();
    d.put('decision', 'a', { requestId: 'a', v: '9' });
    d.delete('decision', 'b');
    d.put('decision', 'c', { requestId: 'c', v: '3' });
    d.put('cell', '0,0', { x: '0', y: '0', passable: false });
    expect(d.get('decision', 'a')).toEqual({ requestId: 'a', v: '9' });
    expect(base.get('decision', 'a')).toEqual({ requestId: 'a', v: '1' });
    const next = d.build();
    expect(indepC1(base.dump())).toBe(before);
    expect([base.stateRoot, base.controlRoot]).toEqual(roots);
    expect(next.rows('decision')).toEqual([
      { requestId: 'a', v: '9' },
      { requestId: 'c', v: '3' },
    ]);
    expect(next.size('decision')).toBe(2);
    expect(base.size('decision')).toBe(2);
    expectRootsConsistent(next);
    expectRootsConsistent(base);
    expect(() => d.put('decision', 'z', { requestId: 'z' })).toThrow(/already built/);
  });

  it('reports net changes as change items: first before, final after, unchanged rows omitted, ordered by table then C1(key)', () => {
    const d = base.edit();
    d.put('decision', 'c', { requestId: 'c', v: '1' });
    d.put('decision', 'c', { requestId: 'c', v: '2' });
    d.put('decision', 'b', { requestId: 'b', v: '7' });
    d.put('decision', 'b', { requestId: 'b', v: '2' }); // back to the original
    d.put('decision', 'a', { requestId: 'a', v: '1' }); // no-op
    d.put('decision', 'tmp', { requestId: 'tmp' });
    d.delete('decision', 'tmp'); // created and removed
    d.delete('decision', 'a');
    d.put('counters', 'counters', { id: 'counters', acceptSeq: '1', enqueueSeq: '1', deltaSeq: '0' });
    expect(d.changes('control')).toEqual([
      {
        table: 'counters',
        key: 'counters',
        before: null,
        after: { id: 'counters', acceptSeq: '1', enqueueSeq: '1', deltaSeq: '0' },
      },
      { table: 'decision', key: 'a', before: { requestId: 'a', v: '1' }, after: null },
      { table: 'decision', key: 'c', before: null, after: { requestId: 'c', v: '2' } },
    ]);
    // a changed (not created) row: the row as it was before the draft, not an intermediate value
    const e = base.edit();
    e.put('decision', 'b', { requestId: 'b', v: '7' });
    e.put('decision', 'b', { requestId: 'b', v: '8' });
    expect(e.changes('control')).toEqual([
      { table: 'decision', key: 'b', before: { requestId: 'b', v: '2' }, after: { requestId: 'b', v: '8' } },
    ]);
    expect(base.rowHashOf('decision', 'b')).toBe(indepH('row', 'decision', 'b', { requestId: 'b', v: '2' }));
    expect(e.rowHashOf('decision', 'b')).toBe(indepH('row', 'decision', 'b', { requestId: 'b', v: '8' }));
    expect(base.rowHashOf('decision', 'zz')).toBeUndefined();
    expect(d.changes('state')).toEqual([]);
    const next = d.build();
    expect(next.stateRoot).toBe(base.stateRoot);
    expectRootsConsistent(next);
  });

  it('an edit that nets to nothing reproduces the same roots', () => {
    const d = base.edit();
    d.put('decision', 'a', { requestId: 'a', v: 'changed' });
    d.put('decision', 'a', { v: '1', requestId: 'a' }); // same row, different field order
    d.put('decision', 'x', { requestId: 'x' });
    d.delete('decision', 'x');
    const next = d.build();
    expect(next.controlRoot).toBe(base.controlRoot);
    expect(next.stateRoot).toBe(base.stateRoot);
    expectRootsConsistent(next);
  });

  it('stored rows are deeply frozen', () => {
    const row = base.get('decision', 'a') as { v: string };
    expect(Object.isFrozen(row)).toBe(true);
    expect(() => {
      row.v = 'mutated';
    }).toThrow(TypeError);
    expect(base.get('decision', 'a')).toEqual({ requestId: 'a', v: '1' });
  });

  it('property: incremental roots equal a from-scratch recomputation after arbitrary edits', () => {
    const tables: TableName[] = ['decision', 'job', 'cell', 'balance'];
    const editArb = fc.record({
      table: fc.constantFrom(...tables),
      key: fc.oneof(
        fc.integer({ min: 0, max: 40 }).map((n) => `k/${String(n)}`),
        fc.tuple(fc.constantFrom('A', 'B', 'G'), fc.constantFrom('grain', 'gold')).map((t) => [...t]),
      ),
      value: fc.option(fc.integer({ min: 0, max: 5 }).map(String), { nil: null }),
    });
    fc.assert(
      fc.property(fc.array(fc.array(editArb, { maxLength: 12 }), { minLength: 1, maxLength: 6 }), (batches) => {
        let state = WorldState.empty();
        // the model: plain maps, hashed from scratch by the independent implementation
        const model = new Map<string, Map<string, { key: unknown; row: Row }>>();
        for (const batch of batches) {
          const draft = state.edit();
          for (const e of batch) {
            const rows = model.get(e.table) ?? new Map<string, { key: unknown; row: Row }>();
            model.set(e.table, rows);
            if (e.value === null) {
              draft.delete(e.table, e.key);
              rows.delete(indepC1(e.key));
            } else {
              const row = { v: e.value };
              draft.put(e.table, e.key, row);
              rows.set(indepC1(e.key), { key: e.key, row });
            }
          }
          const previous = state;
          const previousRoots = [previous.stateRoot, previous.controlRoot];
          state = draft.build();
          expect([previous.stateRoot, previous.controlRoot]).toEqual(previousRoots);
          expect(previous.recomputeRoots()).toEqual({ stateRoot: previousRoots[0], controlRoot: previousRoots[1] });
          expectRootsConsistent(state);
          const modelDump = (names: readonly string[]): { [t: string]: [unknown, Row][] } =>
            Object.fromEntries(
              names.map((t) => [t, [...(model.get(t)?.values() ?? [])].map((r): [unknown, Row] => [r.key, r.row])]),
            );
          expect(indepRoots({ state: modelDump(STATE_TABLES), control: modelDump(CONTROL_TABLES) } as never)).toEqual({
            stateRoot: state.stateRoot,
            controlRoot: state.controlRoot,
          });
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe('WorldState: derived indexes (outside the hash domain)', () => {
  const job = (id: string, status: string, dueTick: string, enqueueSeq: string): { table: 'job'; key: string; row: Row } => ({
    table: 'job',
    key: id,
    row: { jobId: id, kind: 'stage', orderId: 'o/1', stage: '0', issuer: ['pA', 'k'], dueTick, enqueueSeq, status, outcome: null },
  });
  const order = (id: string, status: string, principal: string): { table: 'order'; key: string; row: Row } => ({
    table: 'order',
    key: id,
    row: { orderId: id, issuer: [principal, `k-${id}`], actorId: 'A', status },
  });
  const inbox = (principal: string, key: string, eligibleTick: string): { table: 'inbox'; key: string[]; row: Row } => ({
    table: 'inbox',
    key: [principal, key],
    row: { principalId: principal, key, eligibleTick },
  });
  const keysOf = (list: readonly { key: unknown }[]): unknown[] => list.map((p) => p.key);
  const rowOf = (state: WorldState, table: TableName, key: string): Row => state.get(table, key) as Row;

  const rows = [
    job('j/3/0', 'pending', '2', '3'),
    job('j/1/0', 'pending', '1', '7'),
    job('j/2/0', 'pending', '1', '2'),
    job('j/0/0', 'done', '1', '1'),
    job('c/9', 'cancelled', '0', '9'),
    job('j/b', 'pending', '10', '5'),
    job('j/a', 'pending', '10', '5'), // same (dueTick, enqueueSeq): C1(key) byte order decides
    order('o/1', 'pending', 'pA'),
    order('o/2', 'waiting', 'pA'),
    order('o/3', 'completed', 'pA'),
    order('o/4', 'waiting', 'pB'),
    order('o/5', 'cancelled', 'pB'),
    inbox('pA', 'a', '1'),
    inbox('pA', 'b', '3'),
    inbox('pB', 'c', '3'),
    inbox('pB', 'd', '2'),
  ];
  const s = WorldState.fromRows(rows);

  it('pending jobs in tick order, with the due prefix', () => {
    expect(s.pendingJobs().map((p) => [p.key, p.dueTick, p.enqueueSeq])).toEqual([
      ['j/2/0', 1n, 2n],
      ['j/1/0', 1n, 7n],
      ['j/3/0', 2n, 3n],
      ['j/a', 10n, 5n],
      ['j/b', 10n, 5n],
    ]);
    expect(keysOf(s.duePendingJobs(0n))).toEqual([]);
    expect(keysOf(s.duePendingJobs(1n))).toEqual(['j/2/0', 'j/1/0']);
    expect(keysOf(s.duePendingJobs(9n))).toEqual(['j/2/0', 'j/1/0', 'j/3/0']);
    expect(keysOf(s.duePendingJobs(10n))).toHaveLength(5);
    expect(Object.isFrozen(s.pendingJobs())).toBe(true);
    expectRootsConsistent(s);
  });

  it('live orders world-wide and per issuer principal', () => {
    expect(s.liveOrderCount()).toBe(3);
    expect(s.liveOrderCountOf('pA')).toBe(2);
    expect(s.liveOrderCountOf('pB')).toBe(1);
    expect(s.liveOrderCountOf('pC')).toBe(0);
  });

  it('inbox rows per principal and eligibleTick: a principal\'s newest tick from the index, older ticks and odd values by counting', () => {
    expect(s.inboxCountOf('pA', '3')).toBe(1);
    expect(s.inboxCountOf('pB', '3')).toBe(1);
    expect(s.inboxCountOf('pA', '4')).toBe(0);
    expect(s.inboxCountOf('pB', '2')).toBe(1); // older than pB's newest: counted
    expect(s.inboxCountOf('pA', '2')).toBe(0);
    expect(s.inboxCountOf('pA', '1')).toBe(1);
    expect(s.inboxCountOf('pB', '1')).toBe(0);
    expect(s.inboxCountOf('pA', '0')).toBe(0);
    expect(s.inboxCountOf('pC', '3')).toBe(0); // other principals' rows never count
    expect(s.inboxCountOf('pA', '03')).toBe(0);
    expect(WorldState.empty().inboxCountOf('pA', '1')).toBe(0);
  });

  it('pending cancel jobs per issuer principal and per target order', () => {
    const cancelJob = (id: string, status: string, principal: string, target = 'o/1'): { table: 'job'; key: string; row: Row } => ({
      table: 'job',
      key: id,
      row: { jobId: id, kind: 'cancel', orderId: target, stage: null, issuer: [principal, `k-${id}`], dueTick: '1', enqueueSeq: '1', status, outcome: null },
    });
    const c = WorldState.fromRows([
      order('o/1', 'pending', 'pA'),
      order('o/2', 'waiting', 'pB'),
      order('o/3', 'completed', 'pA'),
      cancelJob('c/1', 'pending', 'pA'),
      cancelJob('c/2', 'pending', 'pA', 'o/9'), // the target need not exist for the count
      cancelJob('c/3', 'done', 'pA'),
      cancelJob('c/4', 'pending', 'pB', 'o/2'),
      // a malformed issuer belongs to no principal, but the job still targets its order
      { table: 'job', key: 'c/5', row: { ...cancelJob('c/5', 'pending', 'pA').row, issuer: 'pA' } },
      job('j/6/0', 'pending', '1', '6'), // a stage job is not a cancel
    ]);
    type Counts = {
      pendingCancelCountOf(p: string): number;
      liveUnitCountOf(p: string): number;
      liveOrderCountOf(p: string): number;
      pendingCancelCountFor(o: string): number;
    };
    const counts = (st: Counts): unknown => ({
      principals: ['pA', 'pB', 'pC'].map((p) => [st.liveOrderCountOf(p), st.pendingCancelCountOf(p), st.liveUnitCountOf(p)]),
      orders: ['o/1', 'o/2', 'o/3', 'o/7', 'o/9'].map((o) => st.pendingCancelCountFor(o)),
    });
    const before = { principals: [[1, 2, 3], [1, 1, 2], [0, 0, 0]], orders: [2, 1, 0, 0, 1] };
    expect(counts(c)).toEqual(before);
    // overdue (deferred) pending cancels per issuer: dueTick <= the tick asked for
    const overdue = (st: { overdueCancelCountOf(p: string, t: bigint): number }, t: bigint): number[] => ['pA', 'pB', 'pC'].map((p) => st.overdueCancelCountOf(p, t));
    expect([overdue(c, 0n), overdue(c, 1n), overdue(c, 9n)]).toEqual([
      [0, 0, 0],
      [2, 1, 0],
      [2, 1, 0],
    ]);
    expectRootsConsistent(c);
    const d = c.edit();
    d.put('job', 'c/1', { ...rowOf(c, 'job', 'c/1'), status: 'done', outcome: 'cancelled' } as never);
    d.put('job', 'c/3', { ...rowOf(c, 'job', 'c/3'), status: 'pending', outcome: null } as never);
    d.delete('job', 'c/4');
    d.put('job', 'c/7', cancelJob('c/7', 'pending', 'pC', 'o/7').row as never);
    d.put('job', 'c/2', { ...rowOf(c, 'job', 'c/2'), orderId: 'o/2', dueTick: '5' } as never); // retargeted and due later, still pending
    d.put('order', 'o/2', order('o/2', 'cancelled', 'pB').row as never);
    const after = { principals: [[1, 2, 3], [0, 0, 0], [0, 1, 1]], orders: [2, 1, 0, 1, 0] };
    expect(counts(d)).toEqual(after);
    expect([overdue(d, 1n), overdue(d, 5n)]).toEqual([
      [1, 0, 1],
      [2, 0, 1],
    ]);
    expect(overdue(c, 1n)).toEqual([2, 1, 0]); // the base is untouched
    const next = d.build();
    expect(counts(next)).toEqual(after);
    expectRootsConsistent(next);
    expect(counts(c)).toEqual(before); // the base is untouched
  });

  it('edits keep the indexes in step; the base state keeps its own (copy-on-write)', () => {
    const d = s.edit();
    d.put('job', 'j/2/0', { ...rowOf(s, 'job', 'j/2/0'), status: 'done' } as never);
    d.put('job', 'j/4/0', job('j/4/0', 'pending', '0', '11').row as never);
    d.put('job', 'j/1/0', { ...rowOf(s, 'job', 'j/1/0'), dueTick: '5' } as never); // moved, still pending
    d.delete('job', 'j/a');
    d.put('order', 'o/1', order('o/1', 'failed', 'pA').row as never);
    d.put('order', 'o/4', order('o/4', 'waiting', 'pC').row as never); // same status, other principal
    d.put('order', 'o/6', order('o/6', 'pending', 'pC').row as never);
    d.put('inbox', ['pC', 'e'], inbox('pC', 'e', '3').row as never);
    d.put('inbox', ['pA', 'f'], inbox('pA', 'f', '3').row as never);
    // the draft answers for the rows as edited so far; its pendingJobs() is a copy
    const snapshot = d.pendingJobs();
    expect(keysOf(snapshot)).toEqual(['j/4/0', 'j/3/0', 'j/1/0', 'j/b']);
    expect(d.liveOrderCount()).toBe(3);
    expect(d.liveOrderCountOf('pC')).toBe(2);
    expect(d.liveOrderCountOf('pB')).toBe(0);
    expect([d.inboxCountOf('pA', '3'), d.inboxCountOf('pB', '3'), d.inboxCountOf('pC', '3')]).toEqual([2, 1, 1]);
    d.put('job', 'j/b', { ...rowOf(s, 'job', 'j/b'), status: 'cancelled' } as never);
    expect(keysOf(snapshot)).toEqual(['j/4/0', 'j/3/0', 'j/1/0', 'j/b']);
    const next = d.build();
    expect(keysOf(next.pendingJobs())).toEqual(['j/4/0', 'j/3/0', 'j/1/0']);
    expect([next.liveOrderCount(), next.liveOrderCountOf('pA'), next.liveOrderCountOf('pB'), next.liveOrderCountOf('pC')]).toEqual([3, 1, 0, 2]);
    expect([next.inboxCountOf('pA', '3'), next.inboxCountOf('pB', '3'), next.inboxCountOf('pC', '3')]).toEqual([2, 1, 1]);
    expectRootsConsistent(next);
    // the base is untouched
    expect(keysOf(s.pendingJobs())).toEqual(['j/2/0', 'j/1/0', 'j/3/0', 'j/a', 'j/b']);
    expect([s.liveOrderCount(), s.liveOrderCountOf('pA'), s.liveOrderCountOf('pB'), s.liveOrderCountOf('pC')]).toEqual([3, 2, 1, 0]);
    expect([s.inboxCountOf('pA', '3'), s.inboxCountOf('pB', '3'), s.inboxCountOf('pC', '3')]).toEqual([1, 1, 0]);
    expectRootsConsistent(s);
  });

  it('removing every row of a principal\'s newest eligibleTick falls back to its next one; other principals are unaffected', () => {
    const d = s.edit();
    d.put('inbox', ['pB', 'e'], inbox('pB', 'e', '3').row as never);
    d.delete('inbox', ['pB', 'c']);
    expect(d.inboxCountOf('pB', '3')).toBe(1);
    d.delete('inbox', ['pB', 'e']);
    expect(d.inboxCountOf('pB', '3')).toBe(0);
    expect(d.inboxCountOf('pB', '2')).toBe(1);
    expect(d.inboxCountOf('pA', '3')).toBe(1);
    d.delete('inbox', ['pA', 'b']);
    expect(d.inboxCountOf('pA', '3')).toBe(0);
    expect(d.inboxCountOf('pA', '1')).toBe(1);
    d.put('inbox', ['pB', 'c'], inbox('pB', 'c', 'not-a-tick').row as never);
    // a row whose principalId field names another principal counts for that principal
    d.put('inbox', ['pA', 'g'], inbox('pC', 'g', '2').row as never);
    const next = d.build();
    expect(next.inboxCountOf('pB', '2')).toBe(1);
    expect(next.inboxCountOf('pB', '3')).toBe(0);
    expect(next.inboxCountOf('pB', 'not-a-tick')).toBe(1);
    expect(next.inboxCountOf('pA', 'not-a-tick')).toBe(0);
    expect(next.inboxCountOf('pC', '2')).toBe(1);
    expect(next.inboxCountOf('pA', '2')).toBe(0);
    expectRootsConsistent(next);
  });

  it('a pending job whose dueTick or enqueueSeq is not an IntString makes the ordered view throw', () => {
    for (const [dueTick, enqueueSeq] of [
      ['01', '1'],
      ['1', ''],
      ['-1', '1'],
      ['9223372036854775808', '1'],
    ] as const) {
      const bad = WorldState.fromRows([...rows, job('j/x', 'pending', dueTick, enqueueSeq)]);
      expect(() => bad.pendingJobs()).toThrow(/not an IntString/);
      expect(() => bad.duePendingJobs(5n)).toThrow(/not an IntString/);
      bad.assertIndexesConsistent();
      // repairing the row heals the view
      const d = bad.edit();
      d.put('job', 'j/x', job('j/x', 'done', dueTick, enqueueSeq).row as never);
      expect(keysOf(d.build().pendingJobs())).toEqual(keysOf(s.pendingJobs()));
    }
    // a job that is not pending never enters the index, malformed or not
    expect(keysOf(WorldState.fromRows([...rows, job('j/y', 'done', 'x', 'y')]).pendingJobs())).toEqual(keysOf(s.pendingJobs()));
  });

  it('order rows with a malformed issuer count world-wide only', () => {
    const odd = WorldState.fromRows([{ table: 'order', key: 'o/9', row: { orderId: 'o/9', issuer: 'pA', status: 'pending' } }]);
    expect(odd.liveOrderCount()).toBe(1);
    expect(odd.liveOrderCountOf('pA')).toBe(0);
    expect(odd.liveOrderCountOf('p')).toBe(0);
    expectRootsConsistent(odd);
  });

  it('property: after arbitrary edits of job / order / inbox rows the indexes equal a scan of the rows, also after fromRows', () => {
    const statusArb = fc.constantFrom('pending', 'pending', 'waiting', 'done', 'cancelled', 'completed', 'failed');
    const intArb = fc.oneof(
      { weight: 10, arbitrary: fc.integer({ min: 0, max: 6 }).map(String) },
      { weight: 1, arbitrary: fc.constantFrom('01', 'x', '') },
    );
    const editArb = fc.oneof(
      fc.record({
        table: fc.constant('job' as const),
        id: fc.integer({ min: 0, max: 12 }),
        status: statusArb,
        due: intArb,
        seq: intArb,
        kind: fc.constantFrom('stage', 'cancel', 'cancel'),
        principal: fc.constantFrom('pA', 'pB', 'pC'),
        target: fc.constantFrom('o/1', 'o/2', 'o/3'),
        del: fc.boolean(),
      }),
      fc.record({ table: fc.constant('order' as const), id: fc.integer({ min: 0, max: 8 }), status: statusArb, principal: fc.constantFrom('pA', 'pB', 'pC'), del: fc.boolean() }),
      fc.record({ table: fc.constant('inbox' as const), id: fc.integer({ min: 0, max: 12 }), tick: intArb, principal: fc.constantFrom('pA', 'pA', 'pB', 'pC'), del: fc.boolean() }),
    );
    const observe = (st: WorldState): string =>
      JSON.stringify({
        pending: safePending(st),
        live: [st.liveOrderCount(), st.liveOrderCountOf('pA'), st.liveOrderCountOf('pC')],
        units: ['pA', 'pB', 'pC'].map((p) => [st.pendingCancelCountOf(p), st.liveUnitCountOf(p)]),
        perOrder: ['o/1', 'o/2', 'o/3'].map((o) => st.pendingCancelCountFor(o)),
        overdue: ['pA', 'pB', 'pC'].flatMap((p) => [0n, 3n, 6n].map((t) => st.overdueCancelCountOf(p, t))),
        inbox: ['pA', 'pB', 'pC'].flatMap((p) => ['5', '6', 'x'].map((t) => st.inboxCountOf(p, t))),
      });
    fc.assert(
      fc.property(fc.array(fc.array(editArb, { maxLength: 15 }), { minLength: 1, maxLength: 6 }), (batches) => {
        let state = WorldState.empty();
        for (const batch of batches) {
          const previous = state;
          const before = observe(previous);
          const draft = state.edit();
          for (const e of batch) {
            if (e.table === 'job') {
              const id = `j/${String(e.id)}`;
              if (e.del) draft.delete('job', id);
              else draft.put('job', id, { ...job(id, e.status, e.due, e.seq).row, kind: e.kind, stage: e.kind === 'cancel' ? null : '0', orderId: e.target, issuer: [e.principal, 'k'] } as never);
            } else if (e.table === 'order') {
              const id = `o/${String(e.id)}`;
              if (e.del) draft.delete('order', id);
              else draft.put('order', id, order(id, e.status, e.principal).row as never);
            } else {
              const key = ['pA', `k${String(e.id)}`];
              if (e.del) draft.delete('inbox', key);
              else draft.put('inbox', key, inbox(e.principal, `k${String(e.id)}`, e.tick).row as never); // the row's principalId may differ from key[0]
            }
          }
          state = draft.build();
          expectIndexesMatchRows(state, ['pC']);
          // the previous state still answers exactly as before
          previous.assertIndexesConsistent();
          expect(observe(previous)).toBe(before);
          // a state rebuilt from the rows alone has the same indexes and roots
          const restored = WorldState.fromRows(
            Object.entries(state.dump().control).flatMap(([table, list]) => list.map(([key, row]) => ({ table: table as TableName, key, row }))),
          );
          expectIndexesMatchRows(restored, ['pC']);
          expect(restored.controlRoot).toBe(state.controlRoot);
          expect(observe(restored)).toBe(observe(state));
        }
      }),
      { numRuns: 200 },
    );
  });
});

/** pendingJobs() as plain data, or the error message when the view refuses malformed rows. */
function safePending(s: WorldState): unknown {
  try {
    return s.pendingJobs().map((p) => [p.key, p.dueTick.toString(), p.enqueueSeq.toString()]);
  } catch (e) {
    return (e as Error).message;
  }
}
