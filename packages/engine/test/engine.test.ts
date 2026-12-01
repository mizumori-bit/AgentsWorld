import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { RuleRegistry } from '@mw/core';
import { DB_FILE, StoreError, betterSqlite3Driver, openReader } from '@mw/store-sqlite';
import { faultyDriver } from '../../store-sqlite/test/faulty-driver.ts';
import { EngineError, FakeClock, WorldEngine, failureOf, initWorld, stepWorld, submitToWorld } from '../src/index.ts';
import {
  BASELINE_STEPS,
  G1_PARAMS,
  G1_SEED,
  K1_TEXT,
  K2_TEXT,
  WORLD,
  controlRun,
  initG1,
  onCleanup,
  openEngine,
  req,
  tempDir,
  transferCommand,
} from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const golden = JSON.parse(readFileSync(new URL('../../../fixtures/golden/s2-baseline.json', import.meta.url), 'utf8')) as {
  genesis: { stateRoot: string; controlRoot: string; logHead: string };
  steps: { code: string; commitNo: string; tick: string; stateRoot: string; controlRoot: string; logHead: string }[];
};

const NOT_AVAILABLE = { code: 'NOT_AVAILABLE', retryable: false };
const UNAVAILABLE = { code: 'UNAVAILABLE', retryable: true };
const WORLD_CLOSED = { code: 'WORLD_CLOSED', retryable: false };

function errorOf(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (e) {
    if (e instanceof EngineError) return e;
    throw e;
  }
  throw new Error('expected an EngineError');
}

describe('spec §7 baseline through the engine and SQLite, with a stop and reopen at tick 4', () => {
  it('has the same head at every commitNo as the in-memory core run and as the independent golden file', () => {
    const dir = initG1();
    const heads = [];
    let engine = WorldEngine.open(dir, { fault: null });
    heads.push(engine.head());
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '1', eligibleTick: '1' } });
    heads.push(engine.head());
    expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });
    heads.push(engine.head());
    for (let t = 1; t <= 4; t++) {
      expect(engine.tick()).toMatchObject({ code: 'TICKED', head: { tick: String(t) } });
      heads.push(engine.head());
    }
    engine.close(); // writer stops at tick 4

    engine = WorldEngine.open(dir, { fault: null });
    onCleanup(() => engine.close());
    expect(engine.head()).toEqual(heads[6]);
    // re-sends after the restart: the original receipt, and KEY_REUSED for a different body
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({
      code: 'DUPLICATE',
      receipt: { principalSeq: '1', status: 'waiting', pc: '1', deltaCount: '1' },
    });
    expect(engine.accept(req('pA', K1_TEXT.replace('"qty":"3"', '"qty":"4"')))).toEqual({ code: 'KEY_REUSED', retryable: false });
    expect(engine.head()).toEqual(heads[6]);
    expect(engine.step(2)).toMatchObject({ code: 'TICKED', ticks: '2', head: { tick: '6', lastDelta: '2' } });
    // step() made two commits; collect them from the store
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    const stored = reader.readCommits(0n, 99n);
    expect(stored.length).toBe(9);

    expect(heads).toEqual(control.heads.slice(0, 7));
    expect(engine.head()).toEqual(control.heads[8]);
    expect(stored.map((c) => c.hash)).toEqual(control.commits.map((c) => c.hash));
    // the independent reference implementation agrees at every step
    expect(heads[0]).toMatchObject({
      stateRoot: golden.genesis.stateRoot,
      controlRoot: golden.genesis.controlRoot,
      logHead: golden.genesis.logHead,
    });
    golden.steps.forEach((step, i) => {
      const { code: _code, ...expectedHead } = step;
      expect(control.heads[i + 1]).toMatchObject(expectedHead);
      expect(stored[i + 1]!.hash).toBe(step.logHead);
      expect(stored[i + 1]!.record).toMatchObject({ stateRoot: step.stateRoot, controlRoot: step.controlRoot });
    });
    const final = reader.loadState();
    expect(final.head()).toEqual(control.heads[8]);
    expect(['A', 'B', 'G'].map((a) => final.get('balance', [a, 'grain'])?.qty)).toEqual(['5', '3', '2']);
    expect(final.get('order', 'o/2')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', deltaSeqs: [] });
  });

  it('records one ops_tick row per tick, outside the hashed state', () => {
    const dir = initG1();
    const engine = WorldEngine.open(dir, { fault: null, clock: new FakeClock({ wall: 1_800_000_000_000 }) });
    engine.accept(req('pA', K1_TEXT));
    engine.accept(req('pA', K2_TEXT));
    engine.step(6);
    engine.close();
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    const ops = reader.readOpsTicks();
    expect(ops.map((o) => [o.tick, o.executed, o.deferred, o.queueLen, o.lagMs])).toEqual([
      [1n, 2n, 0n, 1n, null],
      [2n, 0n, 0n, 1n, null],
      [3n, 0n, 0n, 1n, null],
      [4n, 0n, 0n, 1n, null],
      [5n, 1n, 0n, 0n, null],
      [6n, 0n, 0n, 0n, null],
    ]);
    expect(ops.every((o) => o.wallMs === 1_800_000_000_000n)).toBe(true);
    expect(reader.readHead()).toEqual(control.heads[8]);
  });
});

describe('world attribution and request validation', () => {
  it('a request for another world is NOT_AVAILABLE and changes nothing', () => {
    const engine = openEngine(initG1());
    const before = engine.head();
    expect(engine.accept(req('pA', K1_TEXT, 'w-other'))).toEqual(NOT_AVAILABLE);
    expect(engine.tick({ worldId: 'w-other' })).toEqual(NOT_AVAILABLE);
    expect(engine.step(3, { worldId: 'w-other' })).toEqual({ ...NOT_AVAILABLE, ticks: '0', tickBefore: '0', tickAfter: '0' });
    expect(engine.status({ worldId: 'w-other' })).toEqual(NOT_AVAILABLE);
    expect(engine.accept({ principalId: 'pA', rawBody: K1_TEXT } as never)).toEqual(NOT_AVAILABLE);
    expect(engine.head()).toEqual(before);
    expect(engine.tick({ worldId: WORLD })).toMatchObject({ code: 'TICKED' });
    expect(engine.status({ worldId: WORLD })).toMatchObject({ code: 'OK', worldId: WORLD, running: false });
  });

  it('every way of having no authority looks the same from outside', () => {
    const engine = openEngine(initG1());
    const answers = [
      engine.accept(req('pB', K1_TEXT)), // not pB's actor
      engine.accept(req('pNobody', K1_TEXT)), // unknown principal
      engine.accept(req('not an id', K1_TEXT)),
      engine.accept(req('pA', K1_TEXT.replace('"actor":"A"', '"actor":"Z"'))), // unknown actor
      engine.accept(req('pA', '{"schema":"cancel-v2","key":"c1","targetKey":"nope"}')), // no such command of pA
      engine.accept(req('pA', K1_TEXT, 'w-other')), // another world
      engine.accept({ worldId: WORLD, principalId: 7, rawBody: K1_TEXT } as never),
    ];
    for (const a of answers) expect(a).toEqual(NOT_AVAILABLE);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(engine.head().commitNo).toBe('0');
  });

  it('maps the pre-acceptance rejections of core, with no seq issued and no commit', () => {
    const engine = openEngine(initG1({ params: { ...G1_PARAMS, limits: { ...G1_PARAMS.limits, maxAdmissionsPerPrincipalPerTick: '1' } } }));
    expect(engine.accept(req('pA', '{"schema":"command-v1"}'))).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
    expect(engine.accept(req('pA', K1_TEXT.replace('"qty":"3"', '"qty":3')))).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(engine.accept(req('pA', new Uint8Array([0x7b, 0xff, 0x7d])))).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(engine.accept({ worldId: WORLD, principalId: 'pA', rawBody: 42 } as never)).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(engine.head().commitNo).toBe('0');
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'ACCEPTED' });
    expect(engine.accept(req('pA', K2_TEXT))).toEqual({ code: 'BUSY', retryable: true, retryAfterTick: '1' });
    expect(engine.head()).toMatchObject({ commitNo: '1', lastAccept: '1' });
    // the limit is pA's own (profile v2 §6.4): pB is admitted in the same tick, and its receipt starts its own sequence
    expect(engine.accept(req('pB', transferCommand('kb', 'B', 'A', 1, 9)))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '1', eligibleTick: '1' } });
    expect(engine.accept(req('pA', K2_TEXT))).toEqual({ code: 'BUSY', retryable: true, retryAfterTick: '1' });
    engine.tick();
    expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2', eligibleTick: '2' } });
    expect(engine.head()).toMatchObject({ lastAccept: '3' }); // the world-wide counter moved three times; pA's receipt says 2
  });

  it('bytes and text of the same command are the same command', () => {
    const engine = openEngine(initG1());
    const bytes = new TextEncoder().encode(K1_TEXT);
    expect(engine.accept(req('pA', bytes))).toMatchObject({ code: 'ACCEPTED' });
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1' } });
    // a view into a larger buffer is taken as exactly its own bytes
    const padded = new Uint8Array(bytes.length + 8).fill(0x20);
    padded.set(bytes, 4);
    expect(engine.accept(req('pA', padded.subarray(4, 4 + bytes.length)))).toMatchObject({ code: 'DUPLICATE' });
  });
});

describe('AC-05: lost responses and re-sends', () => {
  it('one acceptSeq, one delta for the part that succeeded, none for the rejected one — also after a restart', () => {
    const dir = initG1();
    let engine = WorldEngine.open(dir, { fault: null });
    const reopen = (): void => {
      engine.close();
      engine = WorldEngine.open(dir, { fault: null });
    };
    onCleanup(() => engine.close());
    const deltas = (): bigint => {
      const r = openReader(dir);
      try {
        return r.integrity().deltaCount;
      } finally {
        r.close();
      }
    };

    // the accept commit succeeds, the response is dropped; the client sends the same bytes again
    void engine.accept(req('pA', K1_TEXT));
    const again = engine.accept(req('pA', K1_TEXT));
    expect(again).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1', status: 'accepted', deltaCount: '0' } });
    void engine.accept(req('pA', K2_TEXT));
    expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '2' } });
    expect(engine.head()).toMatchObject({ commitNo: '2', lastAccept: '2', enqueueSeq: '2', lastDelta: '0' });
    // a request that was rejected before acceptance is re-evaluated and rejected again; no seq, no commit
    for (let i = 0; i < 2; i++) expect(engine.accept(req('pB', K1_TEXT))).toEqual(NOT_AVAILABLE);
    // same key, different body
    const other = K1_TEXT.replace('"qty":"3"', '"qty":"1"');
    expect(engine.accept(req('pA', other))).toEqual({ code: 'KEY_REUSED', retryable: false });
    // the same key under another principal is another key (this one will fail at tick 1: B never holds 50)
    expect(engine.accept(req('pB', transferCommand('k1', 'B', 'A', 50, 9)))).toMatchObject({ code: 'ACCEPTED', receipt: { principalId: 'pB', principalSeq: '1' } });
    expect(engine.head()).toMatchObject({ commitNo: '3', lastAccept: '3' });

    reopen();
    expect(engine.accept(req('pA', K1_TEXT))).toEqual(again);
    expect(engine.accept(req('pA', other))).toEqual({ code: 'KEY_REUSED', retryable: false });

    // the tick commit succeeds, its response is dropped; clients re-send their commands
    void engine.tick();
    const k1 = engine.accept(req('pA', K1_TEXT));
    const k2 = engine.accept(req('pA', K2_TEXT));
    expect(k1).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1', status: 'waiting', pc: '1', deltaCount: '1' } });
    expect(k2).toMatchObject({
      code: 'DUPLICATE',
      receipt: { principalSeq: '2', status: 'failed', reason: 'INSUFFICIENT', resultTick: '1', deltaCount: '0' },
    });
    expect(engine.head()).toMatchObject({ commitNo: '4', tick: '1', lastAccept: '3', lastDelta: '1' });
    expect(deltas()).toBe(1n);

    reopen();
    expect(engine.accept(req('pA', K1_TEXT))).toEqual(k1);
    expect(engine.accept(req('pA', K2_TEXT))).toEqual(k2); // the same terminal result, never retried
    expect(engine.accept(req('pA', other))).toEqual({ code: 'KEY_REUSED', retryable: false });
    expect(engine.head()).toMatchObject({ commitNo: '4', lastAccept: '3', lastDelta: '1' });

    engine.step(5);
    reopen();
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({
      code: 'DUPLICATE',
      receipt: { principalSeq: '1', status: 'completed', pc: '2', deltaCount: '2', resultTick: '5' },
    });
    expect(engine.accept(req('pA', K2_TEXT))).toEqual(k2);
    expect(engine.head()).toMatchObject({ commitNo: '9', tick: '6', lastAccept: '3', lastDelta: '2' });
    expect(deltas()).toBe(2n);
    const state = openReader(dir);
    onCleanup(() => state.close());
    const final = state.loadState();
    // A: 10 - 3 - 2 = 5, B: 3, G: 2 — k2 and pB's oversized transfer changed nothing
    expect(['A', 'B', 'G'].map((a) => final.get('balance', [a, 'grain'])?.qty)).toEqual(['5', '3', '2']);
  });
});

describe('season gate and the wall clock', () => {
  const END = '2027-03-01T00:00:00Z';
  const END_MS = Date.UTC(2027, 2, 1);

  it('wall time passing alone never advances the tick', () => {
    const clock = new FakeClock({ wall: END_MS - 10_000_000 });
    const dir = initG1();
    const engine = openEngine(dir, { clock });
    clock.advanceWall(9_000_000);
    clock.advance(3_600_000); // an hour on both clocks, with nobody asking for a tick
    expect(engine.head().tick).toBe('0');
    expect(engine.status()).toMatchObject({ code: 'OK', closed: false, head: { tick: '0', commitNo: '0' } });
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.readHead().tick).toBe('0');
  });

  it('once season.endsAt is reached, accept and tick answer WORLD_CLOSED and nothing changes', () => {
    const clock = new FakeClock({ wall: END_MS - 5000 });
    const dir = initG1({ season: { endsAt: END } });
    const engine = openEngine(dir, { clock });
    expect(engine.manifest.season).toEqual({ basis: 'utc', startsAt: null, endsAt: END });
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'ACCEPTED' });
    expect(engine.tick()).toMatchObject({ code: 'TICKED' });
    clock.advanceWall(4999);
    expect(engine.tick()).toMatchObject({ code: 'TICKED', head: { tick: '2' } }); // one millisecond before the end
    const before = engine.head();

    clock.advanceWall(1); // exactly endsAt: closed (the bound is inclusive on the closed side)
    expect(engine.status()).toMatchObject({ code: 'OK', closed: true });
    expect(engine.accept(req('pA', K2_TEXT))).toEqual(WORLD_CLOSED);
    // a re-send of an already accepted (principal, key, body) still gets its receipt (spec §13.4) ...
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({
      code: 'DUPLICATE',
      receipt: { key: 'k1', principalSeq: '1', status: 'waiting', pc: '1', deltaCount: '1' },
    });
    // ... but nothing new gets in: a changed body, a malformed body, another principal's first use of the key
    expect(engine.accept(req('pA', K1_TEXT.replace('"qty":"3"', '"qty":"4"')))).toEqual(WORLD_CLOSED);
    expect(engine.accept(req('pA', '{not json'))).toEqual(WORLD_CLOSED);
    expect(engine.accept(req('pB', K1_TEXT))).toEqual(WORLD_CLOSED);
    expect(engine.accept({ worldId: WORLD, principalId: 7, rawBody: K1_TEXT } as never)).toEqual(WORLD_CLOSED);
    expect(engine.switchRules('0'.repeat(64))).toEqual(WORLD_CLOSED);
    expect(engine.adoptDecision('{}')).toEqual(WORLD_CLOSED);
    expect(engine.tick()).toEqual(WORLD_CLOSED);
    expect(engine.step(5)).toEqual({ ...WORLD_CLOSED, ticks: '0', tickBefore: '2', tickAfter: '2' });
    expect(engine.accept(req('pA', K2_TEXT, 'w-other'))).toEqual(NOT_AVAILABLE); // world attribution is checked first
    clock.advanceWall(86_400_000);
    expect(engine.tick()).toEqual(WORLD_CLOSED);
    expect(engine.head()).toEqual(before);
    engine.close();
    // closed after a restart too (the gate is in the manifest, not in process memory)
    const reopened = openEngine(dir, { clock });
    expect(reopened.tick()).toEqual(WORLD_CLOSED);
    expect(reopened.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1' } });
    expect(reopened.accept(req('pA', K2_TEXT))).toEqual(WORLD_CLOSED);
    expect(reopened.head()).toEqual(before);
    // ... and it is the wall clock that decides, not the monotonic one
    const early = new FakeClock({ now: 9e12, wall: END_MS - 1 });
    reopened.close();
    expect(openEngine(dir, { clock: early }).tick()).toMatchObject({ code: 'TICKED', head: { tick: '3' } });
  });

  it('refuses a malformed season at creation', () => {
    const e = errorOf(() => initG1({ season: { endsAt: '2027-03-01' } }));
    expect(e).toMatchObject({ code: 'INVALID_DECLARATION', reason: 'INVALID_MANIFEST', retryable: false });
  });
});

describe('AC-09: a commit that fails or cannot be confirmed', () => {
  it('disk full / I/O error: UNAVAILABLE, the state is not swapped, the next call recovers', () => {
    let fail: 'none' | 'full' | 'ioerr' | 'busy' | 'blind' = 'none';
    const dir = initG1();
    const engine = openEngine(dir, {
      driver: faultyDriver({
        onCommit: () => (fail === 'full' ? 'before' : null),
        onRun: (sql) => fail === 'ioerr' && sql.startsWith('INSERT INTO delta'),
        // 'busy': the write transaction cannot start; 'blind': not even the head can be read
        onBegin: (mode) => fail === 'blind' || (fail === 'busy' && mode === 'immediate'),
      }),
    });
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    const consistent = (n: number): void => {
      expect(engine.head()).toEqual(control.heads[n]);
      const stored = reader.loadState();
      expect(stored.head()).toEqual(control.heads[n]);
      expect(canonicalize(stored.dump())).toBe(canonicalize(control.states[n]!.dump()));
      expect(reader.integrity()).toMatchObject({ commitCount: BigInt(n + 1), orphanDeltas: 0n, sqlite: 'ok' });
    };

    // the accept commit hits a full disk
    fail = 'full';
    expect(engine.accept(req('pA', K1_TEXT))).toEqual(UNAVAILABLE);
    expect(engine.lastError).toMatchObject({ code: 'COMMIT_FAILED' });
    consistent(0);
    expect(engine.accept(req('pA', K1_TEXT))).toEqual(UNAVAILABLE); // still full: still not swapped
    consistent(0);
    fail = 'none';
    // the same request now goes through as a first acceptance (it never landed), exactly once
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '1' } });
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1' } });
    expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });
    consistent(2);

    // the tick commit fails in the middle (after the balance rows, at the delta) and then on BEGIN
    for (const f of ['ioerr', 'busy', 'full'] as const) {
      fail = f;
      expect(engine.tick()).toEqual(UNAVAILABLE);
      expect(engine.step(3)).toEqual({ ...UNAVAILABLE, ticks: '0', tickBefore: '0', tickAfter: '0' });
      consistent(2); // no half-applied balances, no orphan delta, tick still 0
    }
    expect(engine.status()).toMatchObject({ code: 'OK', commitFailures: 8 });
    // while the database cannot even be read, the engine cannot resynchronise: it keeps answering UNAVAILABLE
    // (the first attempt fails at BEGIN; after it, not even the head can be re-read, so nothing more is attempted)
    fail = 'blind';
    expect(engine.tick()).toEqual(UNAVAILABLE);
    expect(engine.accept(req('pA', K2_TEXT))).toEqual(UNAVAILABLE);
    expect(engine.tick()).toEqual(UNAVAILABLE);
    expect(engine.status()).toMatchObject({ code: 'OK', commitFailures: 9, head: { commitNo: '2' } });
    fail = 'none';
    expect(engine.tick()).toMatchObject({ code: 'TICKED', head: { tick: '1', lastDelta: '1' } });
    consistent(3);
    expect(engine.step(5)).toMatchObject({ code: 'TICKED', ticks: '5' });
    consistent(8);
  });

  it('COMMIT succeeded but the answer was lost: UNAVAILABLE, then the engine re-reads the head and adopts the commit', () => {
    let lose = false;
    const dir = initG1();
    const engine = openEngine(dir, { driver: faultyDriver({ onCommit: () => (lose ? 'after' : null) }) });
    lose = true;
    expect(engine.accept(req('pA', K1_TEXT))).toEqual(UNAVAILABLE);
    expect(engine.head()).toEqual(control.heads[0]); // memory was not swapped on an unconfirmed commit
    lose = false;
    // the client re-sends: the engine resynchronises with the database first, so this is a duplicate, not a second acceptance
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1' } });
    expect(engine.head()).toEqual(control.heads[1]);
    expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });

    lose = true;
    expect(engine.tick()).toEqual(UNAVAILABLE);
    expect(engine.head()).toEqual(control.heads[2]);
    lose = false;
    // asking for "the" tick again after the lost answer runs the NEXT tick: the lost one is already history
    expect(engine.tick()).toMatchObject({ code: 'TICKED', head: { tick: '2' } });
    expect(engine.head()).toEqual(control.heads[4]);
    engine.step(4);
    expect(engine.head()).toEqual(control.heads[8]);
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    expect(reader.readCommits(0n, 99n).map((c) => c.hash)).toEqual(control.commits.map((c) => c.hash));
  });

  it('step: a tick that landed but was not confirmed is counted, and status re-reads the head (no stale tick)', () => {
    let armed = true;
    const dir = initG1();
    const engine = openEngine(dir, {
      // tick 2 (commit 2) is durable, but its COMMIT is never confirmed to the engine
      fault: (point, commitNo) => {
        if (armed && point === 'after-commit' && commitNo === 2n) {
          armed = false;
          throw new Error('injected: the answer of COMMIT was lost');
        }
      },
    });
    const r = engine.step(3);
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    expect(reader.readHead()).toMatchObject({ tick: '2', commitNo: '2' });
    // the answer says where the world really stands: two ticks were committed by this call
    expect(r).toEqual({ ...UNAVAILABLE, ticks: '2', tickBefore: '0', tickAfter: '2' });
    expect(engine.head()).toEqual(reader.readHead());
    expect(engine.status()).toMatchObject({ code: 'OK', head: { tick: '2', commitNo: '2' } });
    // and the next step continues from there, without repeating tick 2
    expect(engine.step(1)).toMatchObject({ code: 'TICKED', ticks: '1', tickBefore: '2', tickAfter: '3' });
  });

  it('status after an unconfirmed commit outside step reports the durable head, not the old one', () => {
    let lose = false;
    const dir = initG1();
    const engine = openEngine(dir, { driver: faultyDriver({ onCommit: () => (lose ? 'after' : null) }) });
    lose = true;
    expect(engine.tick()).toEqual(UNAVAILABLE);
    lose = false;
    expect(engine.status()).toMatchObject({ code: 'OK', head: { tick: '1', commitNo: '1' } });
    // ... and a step that follows such a tick does not count it as its own
    lose = true;
    expect(engine.tick()).toEqual(UNAVAILABLE);
    lose = false;
    expect(engine.step(2)).toMatchObject({ code: 'TICKED', ticks: '2', tickBefore: '2', tickAfter: '4' });
  });

  it('a stored row that no longer matches memory stops the writer with CORRUPT_HISTORY (no repair, no retry)', () => {
    const dir = initG1();
    const engine = openEngine(dir);
    engine.accept(req('pA', K1_TEXT));
    const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly: false, mustExist: true, busyTimeoutMs: 1000 });
    conn.prepare('UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?').run('{"actorId":"A","qty":"99","resource":"grain"}', 'balance', '["A","grain"]');
    conn.close();
    const fatal = { code: 'CORRUPT_HISTORY', retryable: false };
    expect(engine.tick()).toEqual(fatal);
    expect(engine.tick()).toEqual(fatal);
    expect(engine.accept(req('pA', K2_TEXT))).toEqual(fatal);
    engine.close();
    const e = errorOf(() => WorldEngine.open(dir, { fault: null }));
    expect(e).toMatchObject({ code: 'CORRUPT_HISTORY', retryable: false });
    // the failed open released the lock, and the damage is still there for inspection
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.readHead()).toEqual(control.heads[1]);
    expect(r.withReadSnapshot((v) => v.get('balance', ['A', 'grain']))).toMatchObject({ qty: '99' });
  });
});

describe('opening and creating worlds', () => {
  it('reports why a world cannot be opened with the public codes', () => {
    const empty = tempDir();
    expect(errorOf(() => WorldEngine.open(empty))).toMatchObject({ code: 'NOT_AVAILABLE', reason: 'NO_WORLD', retryable: false });

    const dir = initG1();
    expect(errorOf(() => initWorld(dir, { seed: G1_SEED, params: G1_PARAMS, fault: null }))).toMatchObject({
      code: 'INVALID_DECLARATION',
      reason: 'WORLD_EXISTS',
    });
    expect(errorOf(() => initWorld(tempDir(), { seed: G1_SEED, params: { ...G1_PARAMS, width: '1' }, fault: null }))).toMatchObject({
      code: 'INVALID_DECLARATION',
      reason: 'INVALID_PARAMS',
    });

    const engine = openEngine(dir);
    // writer-lock contention is BUSY (profile §9): retryable, nothing was attempted
    expect(errorOf(() => WorldEngine.open(dir, { fault: null }))).toMatchObject({
      code: 'BUSY',
      reason: 'WRITER_LOCKED',
      retryable: true,
    });
    engine.close();

    // a registry without the world's rule bundle
    expect(errorOf(() => WorldEngine.open(dir, { fault: null, registry: new RuleRegistry([]) }))).toMatchObject({
      code: 'UNSUPPORTED_VERSION',
      retryable: false,
    });
    openEngine(dir); // every failed open released the lock
  });

  it('initWorld draws fresh world and lineage ids unless told otherwise', () => {
    const a = initWorld(tempDir(), { seed: G1_SEED, params: G1_PARAMS, fault: null });
    const b = initWorld(tempDir(), { seed: G1_SEED, params: G1_PARAMS, fault: null });
    expect(a.manifest.worldId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.manifest.worldId).not.toBe(b.manifest.worldId);
    expect(a.manifest.lineageId).not.toBe(b.manifest.lineageId);
    // world identity is outside the hash domain: same seed and params, same genesis
    expect(a.manifest.genesisHash).toBe(b.manifest.genesisHash);
    expect(a.head).toEqual(control.heads[0]);
    expect(a.manifest).toMatchObject({ schema: 'world-manifest-v1', generation: '1', kind: 'development', parent: null, canon: 'c1', rng: 'r1' });
  });

  it('one-shot helpers take the writer lock themselves when nobody runs the world', async () => {
    const dir = initG1();
    expect(await submitToWorld(dir, req('pA', K1_TEXT), { fault: null })).toMatchObject({ code: 'ACCEPTED' });
    expect(await submitToWorld(dir, req('pA', K1_TEXT), { fault: null })).toMatchObject({ code: 'DUPLICATE' });
    expect(await stepWorld(dir, 2, { fault: null })).toMatchObject({ code: 'TICKED', ticks: '2', tickBefore: '0', tickAfter: '2', head: { tick: '2' } });
    expect(await stepWorld(dir, 1, { fault: null, worldId: 'w-other' })).toEqual({ ...NOT_AVAILABLE, ticks: '0', tickBefore: '2', tickAfter: '2' });
    await expect(submitToWorld(tempDir(), req('pA', K1_TEXT), { fault: null })).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    openEngine(dir); // the helpers released the lock
  });

  it('while another writer (not a running world) holds the lock, one-shot submit and step are BUSY and change nothing', async () => {
    const dir = initG1();
    const holder = openEngine(dir); // e.g. a one-shot command in progress: the lock is held, no request port is open
    const busy = { code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED' };
    expect(await submitToWorld(dir, req('pA', K1_TEXT), { fault: null, timeoutMs: 2000 })).toEqual(busy);
    expect(await stepWorld(dir, 1, { fault: null })).toEqual({ ...busy, ticks: '0', tickBefore: '0', tickAfter: '0' });
    expect(holder.head().commitNo).toBe('0');
    holder.close();
    expect(await submitToWorld(dir, req('pA', K1_TEXT), { fault: null })).toMatchObject({ code: 'ACCEPTED' });
  });
});

describe('failureOf: thrown failures and their public codes (profile §9)', () => {
  const errno = (code: string, message: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: ${message}`), { code });

  it('writer-lock contention is BUSY, retryable (exit 3)', () => {
    expect(failureOf(new StoreError('WRITER_LOCKED', 'another writer holds it'))).toEqual({ code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED' });
  });

  it('a target that cannot be used is a request error, not retryable (exit 2)', () => {
    // the store's codes for a restore / init target (named by string: they are new in the store)
    for (const code of ['TARGET_NOT_EMPTY', 'TARGET_NOT_DIRECTORY', 'STALE_SIDE_FILES']) {
      expect(failureOf(new StoreError(code as never, 'refused')), code).toEqual({ code: 'INVALID_DECLARATION', retryable: false, reason: code });
    }
    // the raw file-system forms the same situations take where the store does not classify them
    expect(failureOf(errno('EEXIST', "file already exists, mkdir 'x'"))).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
    expect(failureOf(errno('ENOTDIR', "not a directory, mkdir 'x/y'"))).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
    expect(failureOf(errno('ENOTEMPTY', "directory not empty, rmdir 'x'"))).toEqual({ code: 'INVALID_DECLARATION', retryable: false, reason: 'TARGET_NOT_EMPTY' });
  });

  it('an I/O failure that may pass stays UNAVAILABLE, retryable (exit 3)', () => {
    expect(failureOf(errno('EBUSY', 'resource busy or locked'))).toEqual({ code: 'UNAVAILABLE', retryable: true, reason: 'IO' });
    expect(failureOf(new StoreError('COMMIT_FAILED', 'disk full'))).toEqual({ code: 'UNAVAILABLE', retryable: true, reason: 'COMMIT_FAILED' });
  });
});
