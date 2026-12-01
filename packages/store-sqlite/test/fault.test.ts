import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { FAULT_POINTS, StoreError, faultHookFromEnv, openReader, openWriter, parseFaultSpec } from '../src/index.ts';
import type { FaultPoint } from '../src/index.ts';
import { faultyDriver } from './faulty-driver.ts';
import { BASELINE_STEPS, controlRun, createG1, eventually, onCleanup, spawnTs } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const COMMIT_CHILD = new URL('./children/commit-child.ts', import.meta.url);

describe('MW_FAULT specification', () => {
  it('parses <point> and <point>@<commitNo>', () => {
    expect(parseFaultSpec(undefined)).toBeUndefined();
    expect(parseFaultSpec('')).toBeUndefined();
    expect(parseFaultSpec('after-head@3')).toEqual({ point: 'after-head', commitNo: 3n });
    expect(parseFaultSpec('before-commit')).toEqual({ point: 'before-commit', commitNo: null });
    for (const p of FAULT_POINTS) expect(parseFaultSpec(`${p}@0`)).toEqual({ point: p, commitNo: 0n });
  });

  it('refuses anything else instead of silently running without the fault', () => {
    for (const bad of ['after-heads@3', 'after-head@', 'after-head@03', 'after-head@-1', '@3', 'after-head@3 ']) {
      expect(() => parseFaultSpec(bad)).toThrow(expect.objectContaining({ code: 'BAD_FAULT_SPEC' }));
    }
    expect(() => faultHookFromEnv({ MW_FAULT: 'nonsense' })).toThrow(StoreError);
    expect(faultHookFromEnv({})).toBeUndefined();
  });
});

describe('a failure inside the commit transaction (thrown by a hook or by the driver)', () => {
  const beforeCommit: FaultPoint[] = ['after-rows', 'after-deltas', 'after-commit-log', 'after-head', 'before-commit'];

  for (const point of beforeCommit) {
    it(`${point}: COMMIT_FAILED, nothing of the commit is visible, the same commit then succeeds`, () => {
      let armed = true;
      const seen: string[] = [];
      const dir = createG1(control);
      const w = openWriter(dir, {
        fault: (p, n) => {
          seen.push(`${p}@${n}`);
          if (armed && p === point && n === 3n) throw new Error('injected');
        },
      });
      onCleanup(() => w.close());
      w.commit(control.commits[1]!);
      w.commit(control.commits[2]!);
      expect(() => w.commit(control.commits[3]!)).toThrow(expect.objectContaining({ code: 'COMMIT_FAILED' }));
      const r = openReader(dir);
      onCleanup(() => r.close());
      expect(r.loadState().head()).toEqual(control.heads[2]);
      expect(r.integrity()).toMatchObject({ commitCount: 3n, deltaCount: 0n, orphanDeltas: 0n, sqlite: 'ok' });
      expect(w.recover()).toEqual(control.heads[2]);
      armed = false;
      w.commit(control.commits[3]!);
      expect(r.loadState().head()).toEqual(control.heads[3]);
      expect(seen.filter((s) => s.endsWith('@1'))).toEqual(FAULT_POINTS.map((p) => `${p}@1`)); // every point, in order
    });
  }

  it('after-commit: the error is reported, but the commit is durable — only the head can tell', () => {
    let armed = true;
    const dir = createG1(control);
    const w = openWriter(dir, {
      fault: (p) => {
        if (armed && p === 'after-commit') throw new Error('injected');
      },
    });
    onCleanup(() => w.close());
    expect(() => w.commit(control.commits[1]!)).toThrow(expect.objectContaining({ code: 'COMMIT_FAILED' }));
    expect(w.recover()).toEqual(control.heads[1]);
    armed = false;
    expect(() => w.commit(control.commits[1]!)).toThrow(expect.objectContaining({ code: 'STALE_HEAD' }));
    w.commit(control.commits[2]!);
    expect(w.loadState().head()).toEqual(control.heads[2]);
  });

  it('disk full at COMMIT, I/O error on a row write, busy on BEGIN: all COMMIT_FAILED and fully rolled back', () => {
    let mode: 'ok' | 'full' | 'ioerr' | 'busy' = 'ok';
    const dir = createG1(control);
    const w = openWriter(dir, {
      fault: null,
      driver: faultyDriver({
        onCommit: () => (mode === 'full' ? 'before' : null),
        onRun: (sql) => mode === 'ioerr' && sql.startsWith('INSERT INTO commit_log'),
        onBegin: () => mode === 'busy',
      }),
    });
    onCleanup(() => w.close());
    w.commit(control.commits[1]!);
    w.commit(control.commits[2]!);
    for (const m of ['full', 'ioerr', 'busy'] as const) {
      mode = m;
      expect(() => w.commit(control.commits[3]!)).toThrow(expect.objectContaining({ code: 'COMMIT_FAILED' }));
      mode = 'ok';
      expect(w.recover()).toEqual(control.heads[2]);
      expect(canonicalize(w.loadState().dump())).toBe(canonicalize(control.states[2]!.dump()));
      expect(w.integrity()).toMatchObject({ commitCount: 3n, deltaCount: 0n, orphanDeltas: 0n });
    }
    w.commit(control.commits[3]!);
    expect(w.loadState().head()).toEqual(control.heads[3]);
  });
});

describe('AC-09 at the storage layer: the process is killed inside commit 3 (tick 1: rows + delta + log + head)', () => {
  for (const point of FAULT_POINTS) {
    it(`${point}@3`, async () => {
      const dir = createG1(control);
      const child = spawnTs(COMMIT_CHILD, [dir], { MW_FAULT: `${point}@3` });
      const exit = await child.exited();
      expect(child.stderr()).toContain(`MW_FAULT ${point}@3`);
      expect(exit.code === 0).toBe(false);
      // commits 1 and 2 were acknowledged; commit 3 never was (the kill precedes the return to the caller)
      expect(child.lines).toEqual(['start 1', 'ack 1', 'ack 2']);

      const landed = point === 'after-commit' ? 3 : 2;
      const r = await eventually(() => openReader(dir));
      onCleanup(() => r.close());
      const state = r.loadState(); // roots recomputed from the rows and compared with the head
      expect(state.head()).toEqual(control.heads[landed]);
      expect(canonicalize(state.dump())).toBe(canonicalize(control.states[landed]!.dump()));
      expect(r.integrity()).toEqual({
        sqlite: 'ok',
        foreignKeyViolations: 0n,
        commitCount: BigInt(landed + 1),
        maxCommitNo: BigInt(landed),
        deltaCount: landed === 3 ? 1n : 0n,
        maxDeltaSeq: landed === 3 ? 1n : null,
        orphanDeltas: 0n,
        commitColumnMismatches: 0n,
        deltaColumnMismatches: 0n,
      });
      expect(r.readCommits(0n, 99n).map((c) => c.hash)).toEqual(control.commits.slice(0, landed + 1).map((c) => c.hash));
      r.close();

      // the killed writer left no lock behind; the interrupted commit can be (re)run and the history completes
      const again = spawnTs(COMMIT_CHILD, [dir]);
      expect((await again.exited()).code).toBe(0);
      expect(again.lines[0]).toBe(`start ${landed + 1}`);
      expect(again.lines.at(-1)).toBe('done');
      const final = openReader(dir);
      onCleanup(() => final.close());
      expect(final.loadState().head()).toEqual(control.heads[8]);
      expect(final.integrity()).toMatchObject({ commitCount: 9n, deltaCount: 2n, orphanDeltas: 0n });
    });
  }

  it('durability: a commit that was acknowledged survives an immediate kill from outside', async () => {
    const dir = createG1(control);
    const child = spawnTs(COMMIT_CHILD, [dir, 'pause']);
    await child.waitForLine((l) => l === 'ack 1');
    await child.kill();
    const r = await eventually(() => openReader(dir));
    onCleanup(() => r.close());
    expect(r.loadState().head()).toEqual(control.heads[1]);
    expect(r.readCommits(1n, 1n)[0]?.hash).toBe(control.commits[1]!.hash);
  });
});
