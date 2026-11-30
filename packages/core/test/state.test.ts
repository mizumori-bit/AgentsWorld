import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BUCKET_HEX, CONTROL_TABLES, DOMAIN_TABLES, STATE_TABLES, WorldState, ZERO_HASH } from '../src/index.ts';
import type { Row, TableName } from '../src/index.ts';
import { expectRootsConsistent, indepC1, indepH, indepRoots } from './helpers.ts';

describe('WorldState: hash tree (profile §5)', () => {
  it('has the fixed table sets in both domains, in byte order', () => {
    expect([...STATE_TABLES]).toEqual(['actor', 'balance', 'body', 'cell']);
    expect([...CONTROL_TABLES]).toEqual(['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'rules']);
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
        ['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'rules'].map((t) => [t, tableHash(t)]),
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

  it('reports net changes: first before, final after, unchanged rows omitted, ordered by table then C1(key)', () => {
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
