// AC-14: what a principal can see does not depend on what it is not allowed to see.
//
// Two worlds are built in which pA's own history is identical while everything
// pA must not see differs: other parties' funding, unseen terrain (another
// seed), the world and lineage ids, an extra principal, and an order of
// another principal. Every answer given to pA is compared BYTE FOR BYTE between
// the two worlds; nothing is removed or normalized before comparing.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorldView } from '@mw/engine';
import { WorldReader, openReader } from '@mw/store-sqlite';
import { G1_PARAMS, k1, k2, mw, ok, onCleanup, rowsOf, tempDir, transferCommand } from './helpers.ts';

const shared = mkdtempSync(join(tmpdir(), 'mw-ac14-'));
const X1 = join(shared, 'x1');
const X2 = join(shared, 'x2');
const files = join(shared, 'files');
let file: (name: string, body: string) => string;

// what only world X2 has
const SEED_2 = '7'.repeat(64);
const PARAMS_2 = {
  ...G1_PARAMS,
  width: '4',
  height: '3', // more, and different, terrain that pA never observes
  balances: { A: '10', B: '500', G: '77' },
  principals: { pA: ['A'], pB: ['B'], pZ: ['G'] },
};
const KB = transferCommand('kb', 'B', 'G', 40, 9); // pB's own business in X2, after pA's commands

beforeAll(async () => {
  mkdirSync(files, { recursive: true });
  file = (name, body) => {
    const path = join(files, `${name}.json`);
    writeFileSync(path, body);
    return path;
  };
  await ok('init', '--fixture', 'G1', '--dir', X1, '--world-id', 'w-one', '--lineage-id', 'l-one');
  await ok('init', '--dir', X2, '--seed', SEED_2, '--params', file('params2', JSON.stringify(PARAMS_2)), '--world-id', 'w-two', '--lineage-id', 'l-two');
  for (const dir of [X1, X2]) {
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2()));
  }
  // only in X2: another principal acts (after pA, so that pA's own sequence numbers are the same in both worlds)
  expect(await ok('submit', '--dir', X2, '--as', 'pB', '--file', file('kb', KB))).toMatchObject({ receipt: { orderId: 'o/3' } });
  for (const dir of [X1, X2]) await ok('step', '--dir', dir, '--count', '6');
}, 120_000);

afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

/** The same command against both worlds: stdout bytes and exit values. */
async function both(...args: string[]): Promise<{ one: { stdout: string; exit: number }; two: { stdout: string; exit: number } }> {
  const withDir = (dir: string): string[] => {
    const [command, ...rest] = args;
    return [command!, '--dir', dir, ...rest];
  };
  const [one, two] = await Promise.all([mw(...withDir(X1)), mw(...withDir(X2))]);
  return { one: { stdout: one.stdout, exit: one.exit }, two: { stdout: two.stdout, exit: two.exit } };
}

describe('AC-14: two worlds that differ only in what pA may not see', () => {
  it('the worlds really are different underneath', async () => {
    const [d1, d2] = await Promise.all([ok('inspect', '--dir', X1), ok('inspect', '--dir', X2)]);
    expect(d1['head'].stateRoot).not.toBe(d2['head'].stateRoot);
    expect(d1['head'].controlRoot).not.toBe(d2['head'].controlRoot);
    expect(d1['manifest'].worldId).not.toBe(d2['manifest'].worldId);
    expect(rowsOf(d1 as never, 'cell').length).toBe(6);
    expect(rowsOf(d2 as never, 'cell').length).toBe(12);
    expect(rowsOf(d1 as never, 'order').length).toBe(2);
    expect(rowsOf(d2 as never, 'order').length).toBe(3); // pB's order exists only in X2
    expect(rowsOf(d2 as never, 'balance').map((b) => b.qty)).toEqual(['5', '463', '119']); // A, B, G in X2
  });

  it('observe, receipts and every refusal are byte-identical for pA', async () => {
    const queries: string[][] = [
      ['observe', '--as', 'pA'],
      ['observe', '--as', 'pA', '--actor', 'A'],
      ['receipt', '--as', 'pA', '--key', 'k1'],
      ['receipt', '--as', 'pA', '--key', 'k2'],
      // refusals
      ['observe', '--as', 'pA', '--actor', 'B'], // someone else's actor
      ['observe', '--as', 'pA', '--actor', 'G'], // funded differently, and owned by pZ only in X2
      ['observe', '--as', 'pA', '--actor', 'Z'], // no such actor anywhere
      ['observe', '--as', 'pNobody'], // unknown principal
      ['receipt', '--as', 'pA', '--key', 'kb'], // pB's key: exists in X2 only
      ['receipt', '--as', 'pA', '--key', 'never-sent'],
      ['receipt', '--as', 'pNobody', '--key', 'k1'],
      ['observe', '--as', 'pA', '--world', 'w-elsewhere'],
      ['receipt', '--as', 'pA', '--key', 'k1', '--world', 'w-elsewhere'],
    ];
    for (const q of queries) {
      const r = await both(...q);
      expect(r.two, q.join(' ')).toEqual(r.one);
    }
    // the answers are the expected ones, not just equal ones
    const seen = await both('observe', '--as', 'pA');
    expect(seen.one.exit).toBe(0);
    expect(JSON.parse(seen.one.stdout)).toMatchObject({
      code: 'OK',
      tick: '6',
      actors: [{ actorId: 'A', balances: [{ resource: 'grain', qty: '5' }] }],
      receipts: [
        { key: 'k1', status: 'completed', deltaCount: '2' },
        { key: 'k2', status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' },
      ],
    });
    for (const q of queries.slice(4)) {
      const r = await both(...q);
      expect(r.one, q.join(' ')).toEqual({ stdout: '{"code":"NOT_AVAILABLE","retryable":false}\n', exit: 2 });
    }
    // nothing of the other parties leaks into what pA is shown
    for (const text of [seen.one.stdout, seen.two.stdout]) {
      for (const secret of ['500', '463', '119', '77', 'pB', 'pZ', 'kb', 'w-one', 'w-two', 'l-one', 'l-two', SEED_2, 'stateRoot', 'controlRoot', 'logHead', 'rules', 'deltaSeqs']) {
        expect(text, secret).not.toContain(secret);
      }
    }
  });

  it('refused submissions are byte-identical too, and leave no trace', async () => {
    const before = await Promise.all([ok('inspect', '--dir', X1), ok('inspect', '--dir', X2)]);
    const attempts: [string, string][] = [
      ['cancel-foreign-order', '{"schema":"cancel-v1","key":"c1","orderId":"o/3"}'], // pB's order in X2, nobody's in X1
      ['cancel-unknown-order', '{"schema":"cancel-v1","key":"c2","orderId":"o/99"}'],
      ['command-foreign-actor', transferCommand('f1', 'B', 'A', 1, 99)], // B has 463 in X2 and 3 in X1; pA may not use B in either
      ['command-foreign-org', transferCommand('f2', 'G', 'A', 1, 99)],
      ['command-unknown-actor', transferCommand('f3', 'Z', 'A', 1, 99)],
    ];
    for (const [name, body] of attempts) {
      const r = await both('submit', '--as', 'pA', '--file', file(name, body));
      expect(r.two, name).toEqual(r.one);
      expect(r.one, name).toEqual({ stdout: '{"code":"NOT_AVAILABLE","retryable":false}\n', exit: 2 });
    }
    // an unknown principal gets the same answer as pA got for a foreign target
    const stranger = await both('submit', '--as', 'pNobody', '--file', file('s1', transferCommand('s1', 'A', 'B', 1, 99)));
    expect(stranger.two).toEqual(stranger.one);
    expect(stranger.one.stdout).toBe('{"code":"NOT_AVAILABLE","retryable":false}\n');
    const after = await Promise.all([ok('inspect', '--dir', X1), ok('inspect', '--dir', X2)]);
    expect(after.map((d) => d['head'])).toEqual(before.map((d) => d['head']));
  });

  it('FINDING (known limitation, architecture §7): other principals acting BEFORE pA shift pA\'s acceptSeq and orderId', async () => {
    // Phase 0 keeps the world-wide acceptSeq and "o/<acceptSeq>" in public receipts (ruling). They are the one
    // place where another party's activity shows through. This test pins the leak down to exactly those fields.
    const base = tempDir();
    const quiet = join(base, 'quiet');
    const noisy = join(base, 'noisy');
    await Promise.all([ok('init', '--fixture', 'G1', '--dir', quiet), ok('init', '--fixture', 'G1', '--dir', noisy)]);
    await ok('submit', '--dir', noisy, '--as', 'pB', '--file', file('early', transferCommand('early', 'B', 'G', 1, 9))); // pB first, only here
    for (const dir of [quiet, noisy]) await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    const [a, b] = await Promise.all([
      ok('receipt', '--dir', quiet, '--as', 'pA', '--key', 'k1'),
      ok('receipt', '--dir', noisy, '--as', 'pA', '--key', 'k1'),
    ]);
    const differing = Object.keys(a['receipt']).filter((f) => JSON.stringify(a['receipt'][f]) !== JSON.stringify(b['receipt'][f]));
    expect(differing.sort()).toEqual(['acceptSeq', 'orderId']);
    expect([a['receipt'].acceptSeq, b['receipt'].acceptSeq]).toEqual(['1', '2']);
  });
});

describe('AC-14: the read side has no way to write', () => {
  it('the projection and reader APIs expose no mutating entry, and the reader connection refuses writes', async () => {
    const methods = (proto: object): string[] => Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor').sort();
    expect(methods(WorldView.prototype)).toEqual(['close', 'head', 'inspect', 'manifest', 'observe', 'reader', 'receipt']);
    expect(methods(WorldReader.prototype)).toEqual([
      'assertOpen',
      'backup',
      'close',
      'dump',
      'integrity',
      'isOpen',
      'loadState',
      'readCommits',
      'readHead',
      'readManifest',
      'readMeta',
      'readOpsTicks',
      'withReadSnapshot',
    ]);
    for (const forbidden of ['commit', 'accept', 'submit', 'tick', 'step', 'appendOpsTick', 'flushOps', 'checkpoint', 'adoptDecision', 'switchRules']) {
      expect(forbidden in WorldView.prototype, forbidden).toBe(false);
      expect(forbidden in WorldReader.prototype, forbidden).toBe(false);
    }
    // even with raw SQL in hand, a reader's connection is read-only
    const reader = openReader(X1);
    onCleanup(() => reader.close());
    const head = reader.readHead();
    expect(() => reader.withReadSnapshot((v) => v.stmt('UPDATE head SET tick = tick + 1').run())).toThrow(/readonly|read-only|query_only/i);
    expect(() => reader.withReadSnapshot((v) => v.stmt('DELETE FROM "row"').run())).toThrow(/readonly|read-only|query_only/i);
    expect(reader.readHead()).toEqual(head);
    // the read-only commands leave the world byte-for-byte where it was
    const before = await ok('inspect', '--dir', X1);
    await ok('observe', '--dir', X1, '--as', 'pA');
    await ok('metrics', '--dir', X1);
    await ok('verify', '--dir', X1);
    expect(await ok('inspect', '--dir', X1)).toEqual(before);
  });
});
