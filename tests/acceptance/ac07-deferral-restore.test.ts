// AC-07 across a stop: a job deferred by the tick budget keeps its place (original
// dueTick and enqueueSeq) through a writer restart and through archive → restore,
// runs first when the world continues, and consumed nothing while it waited.
//
// World: G1 with A = B = 10 and tickBudget 12. pA and pB each submit a 2-stage order
// at tick 0 (stage costs 7 and 2), then pA a cheap 1-stage order (cost 4):
//   tick 1: j/1/0 runs (12 → 5); j/2/0 (7) does not fit → deferred, and so is j/3/0 behind it
//   tick 2: j/2/0 (due 1, seq 2), j/3/0 (due 1, seq 3) run (12 → 1); j/1/1 (due 2, seq 4, cost 2) deferred
//   tick 3: j/1/1, j/2/1
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorldEngine, WorldView, initWorld } from '@mw/engine';
import { openReader, restoreArchive, writeArchive } from '@mw/store-sqlite';
import { G1_PARAMS, G1_SEED, abg, controlRun, mw, ok, pendingJobs, rowsOf, tempDir } from './helpers.ts';

const PARAMS = {
  ...G1_PARAMS,
  balances: { A: '10', B: '10', G: '0' },
  limits: { ...G1_PARAMS.limits, tickBudget: '12' },
};
const WORLD = 'w-ac07';

function twoStage(key: string, actor: string): string {
  return JSON.stringify({
    schema: 'command-v1',
    key,
    actor,
    expiresTick: '100',
    plan: [
      { after: '0', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
      { after: '1', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
    ],
  });
}
const A2 = twoStage('a', 'A');
const B2 = twoStage('b', 'B');
const A1 = JSON.stringify({
  schema: 'command-v1',
  key: 'c',
  actor: 'A',
  expiresTick: '100',
  plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] }],
});
const SUBMITS: readonly (readonly [string, string])[] = [
  ['pA', A2],
  ['pB', B2],
  ['pA', A1],
];
/** The uninterrupted history computed by @mw/core alone: 3 accepts, then 4 ticks. */
const control = controlRun([...SUBMITS.map(([p, body]) => ({ accept: [p, body] as const })), { tick: 4 }], PARAMS);

/** jobIds executed by each tick commit, in order. */
function executedByTick(dir: string): string[][] {
  const r = openReader(dir);
  try {
    return r
      .readCommits(0n, 999n)
      .filter((c) => c.record.kind === 'tick')
      .map((c) => c.record.executed.map((e) => e.jobId));
  } finally {
    r.close();
  }
}

function rows(dir: string, table: 'order' | 'job' | 'balance'): Record<string, any>[] {
  const r = openReader(dir);
  try {
    return r.withReadSnapshot((view) => view.loadState().rows(table)) as Record<string, any>[];
  } finally {
    r.close();
  }
}

/** Every stage of every order has at most one job (no duplicated child after a restart or restore). */
function expectOneJobPerStage(dir: string): void {
  const seen = new Set<string>();
  for (const j of rows(dir, 'job')) {
    if (j['kind'] !== 'stage') continue;
    const id = `${String(j['orderId'])}#${String(j['stage'])}`;
    expect(seen.has(id), `two jobs for ${id}`).toBe(false);
    seen.add(id);
  }
}

/** The state at tick 1, wherever it is read from: what was deferred is untouched and still in line. */
function expectDeferredAtTick1(dir: string): void {
  const orders = Object.fromEntries(rows(dir, 'order').map((o) => [o['orderId'], o]));
  expect(orders['o/1']).toMatchObject({ status: 'waiting', pc: '1', budgetUsed: '7', deltaSeqs: ['1'] });
  for (const id of ['o/2', 'o/3']) {
    // no spend, no pc, no root budget consumed while deferred
    expect(orders[id], id).toMatchObject({ status: 'pending', pc: '0', budgetUsed: '0', deltaSeqs: [], resultTick: null });
  }
  const pending = rows(dir, 'job')
    .filter((j) => j['status'] === 'pending')
    .map((j) => [j['jobId'], j['dueTick'], j['enqueueSeq']]);
  expect(pending).toEqual(
    expect.arrayContaining([
      ['j/2/0', '1', '2'],
      ['j/3/0', '1', '3'],
      ['j/1/1', '2', '4'],
    ]),
  );
  expect(pending.length).toBe(3);
  const balances = Object.fromEntries(rows(dir, 'balance').map((b) => [b['actorId'], b['qty']]));
  expect(balances).toMatchObject({ A: '9', B: '10', G: '1' });
  expectOneJobPerStage(dir);
}

/** The rest of the history after a stop at tick 1, identical to the uninterrupted one. */
function expectContinuation(dir: string): void {
  expect(executedByTick(dir)).toEqual([['j/1/0'], ['j/2/0', 'j/3/0'], ['j/1/1', 'j/2/1'], []]);
  const r = openReader(dir);
  try {
    expect(r.readCommits(0n, 999n).map((c) => c.hash)).toEqual(control.commits.map((c) => c.hash));
    expect(r.readHead()).toEqual(control.heads.at(-1));
  } finally {
    r.close();
  }
  const orders = Object.fromEntries(rows(dir, 'order').map((o) => [o['orderId'], o]));
  expect(orders['o/1']).toMatchObject({ status: 'completed', pc: '2', budgetUsed: '9', deltaSeqs: ['1', '4'], resultTick: '3' });
  // the deferred job ran first at tick 2: it got the next delta number, before j/3/0
  expect(orders['o/2']).toMatchObject({ status: 'completed', pc: '2', budgetUsed: '9', deltaSeqs: ['2', '5'], resultTick: '3' });
  expect(orders['o/3']).toMatchObject({ status: 'completed', pc: '1', budgetUsed: '4', deltaSeqs: ['3'], resultTick: '2' });
  expect(rows(dir, 'job').filter((j) => j['status'] === 'pending')).toEqual([]);
  expectOneJobPerStage(dir);
}

describe('AC-07: deferral survives a stop (engine + SQLite)', () => {
  function worldAtTick1(): string {
    const dir = tempDir();
    initWorld(dir, { seed: G1_SEED, params: PARAMS, worldId: WORLD, lineageId: 'l-ac07', fault: null });
    const engine = WorldEngine.open(dir, { fault: null });
    try {
      for (const [p, body] of SUBMITS) expect(engine.accept({ worldId: WORLD, principalId: p, rawBody: body })).toMatchObject({ code: 'ACCEPTED' });
      expect(engine.step(1)).toMatchObject({ code: 'TICKED', head: { tick: '1' } });
      const view = WorldView.open(dir);
      try {
        expect(view.receipt({ worldId: WORLD, principalId: 'pB', key: 'b' })).toMatchObject({
          receipt: { status: 'deferred', pc: '0', deltaCount: '0', resultTick: null },
        });
      } finally {
        view.close();
      }
    } finally {
      engine.close(); // the writer stops with the deferred jobs pending
    }
    expectDeferredAtTick1(dir);
    return dir;
  }

  function continueFrom(dir: string): void {
    const engine = WorldEngine.open(dir, { fault: null });
    try {
      expect(engine.step(3)).toMatchObject({ code: 'TICKED', ticks: '3', tickAfter: '4' });
    } finally {
      engine.close();
    }
    expectContinuation(dir);
  }

  it('the writer is closed and reopened in place', () => {
    continueFrom(worldAtTick1());
  });

  it('the stopped world is archived and restored into another directory', () => {
    const dir = worldAtTick1();
    const archive = join(tempDir(), 'archive');
    writeArchive(dir, archive);
    const restored = join(tempDir(), 'restored');
    restoreArchive(archive, restored);
    expectDeferredAtTick1(restored);
    continueFrom(restored);
    // the original continues the same way
    continueFrom(dir);
  });
});

describe('AC-07: deferral survives archive → restore (CLI)', () => {
  it('the restored world runs the deferred job first, with its original due/seq, exactly like the original', async () => {
    const work = tempDir();
    const W = join(work, 'world');
    const paramsFile = join(work, 'params.json');
    writeFileSync(paramsFile, JSON.stringify(PARAMS));
    await ok('init', '--dir', W, '--seed', G1_SEED, '--params', paramsFile, '--world-id', WORLD);
    for (const [i, [p, body]] of SUBMITS.entries()) {
      const f = join(work, `c${String(i)}.json`);
      writeFileSync(f, body);
      await ok('submit', '--dir', W, '--as', p, '--file', f);
    }
    await ok('step', '--dir', W, '--count', '1');
    expect(await ok('receipt', '--dir', W, '--as', 'pB', '--key', 'b')).toMatchObject({ receipt: { status: 'deferred', pc: '0', deltaCount: '0' } });

    const A = join(work, 'archive');
    await ok('archive', '--dir', W, '--out', A);
    const R = join(work, 'restored');
    await ok('restore', '--archive', A, '--into', R);
    const atRestore = await ok('inspect', '--dir', R);
    expect(pendingJobs(atRestore as never)).toEqual(pendingJobs((await ok('inspect', '--dir', W)) as never));
    expect(pendingJobs(atRestore as never)).toEqual(
      expect.arrayContaining([
        { jobId: 'j/2/0', dueTick: '1', enqueueSeq: '2' },
        { jobId: 'j/3/0', dueTick: '1', enqueueSeq: '3' },
      ]),
    );
    expect(rowsOf(atRestore as never, 'order').find((o) => o.orderId === 'o/2')).toMatchObject({ pc: '0', budgetUsed: '0', deltaSeqs: [] });

    for (const dir of [W, R]) {
      expect(await ok('step', '--dir', dir, '--count', '1')).toMatchObject({ tickAfter: '2' });
      expect(await ok('receipt', '--dir', dir, '--as', 'pB', '--key', 'b')).toMatchObject({ receipt: { status: 'waiting', pc: '1', deltaCount: '1' } });
      await ok('step', '--dir', dir, '--count', '2');
    }
    const [w, r] = [await ok('inspect', '--dir', W), await ok('inspect', '--dir', R)];
    expect(r['head']).toEqual(w['head']);
    expect(r['head']).toMatchObject({ logHead: control.heads.at(-1)!.logHead, tick: '4' });
    expect(abg(r as never)).toBe('7/8/5');
    expect(rowsOf(r as never, 'order').map((o) => [o.orderId, o.deltaSeqs])).toEqual([
      ['o/1', ['1', '4']],
      ['o/2', ['2', '5']],
      ['o/3', ['3']],
    ]);
    expect(await ok('verify', '--dir', R)).toMatchObject({ code: 'VERIFIED', storedState: 'matches' });
    const missing = await mw('receipt', '--dir', R, '--as', 'pA', '--key', 'b'); // pB's key is not pA's
    expect(missing.exit).toBe(2);
  });
});
