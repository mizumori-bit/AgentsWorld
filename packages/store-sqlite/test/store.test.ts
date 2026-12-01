import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { CorruptHistoryError, WorldState, applyCommit, defaultRegistry, genesis, makeEnv, publicReceiptOf } from '@mw/core';
import { verify } from '@mw/verify';
import {
  DB_FILE,
  MIN_SQLITE_VERSION,
  SqliteHistory,
  StoreError,
  assertSqliteVersion,
  betterSqlite3Driver,
  compareVersions,
  createWorld,
  openReader,
  openWriter,
  storedRowHash,
} from '../src/index.ts';
import type { SqlConnection, WorldWriter } from '../src/index.ts';
import { BASELINE_STEPS, K1_TEXT, K2_TEXT, V1_GEN_DIGEST, controlRun, createG1, manifestFor, onCleanup, tempDir, v1ManifestOf } from './helpers.ts';
import type { Control } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);

function writerOf(dir: string): WorldWriter {
  const w = openWriter(dir, { fault: null });
  onCleanup(() => w.close());
  return w;
}

/** A second, raw connection for peeking at (or tampering with) the physical database. */
function raw(dir: string, readOnly = true): SqlConnection {
  const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly, mustExist: true, busyTimeoutMs: 1000 });
  onCleanup(() => conn.close());
  return conn;
}

function commitAll(w: WorldWriter, c: Control, from = 1, to = c.commits.length - 1): void {
  for (let n = from; n <= to; n++) w.commit(c.commits[n]!);
}

describe('createWorld / open', () => {
  it('creates the world and refuses to create it again', () => {
    const dir = createG1(control);
    expect(readdirSync(dir).sort()).toEqual([DB_FILE, 'writer.lock']);
    const g = control.commits[0]!;
    const again = (): void => createWorld(dir, manifestFor(g, control.env), g, control.states[0]!, { fault: null });
    expect(again).toThrow(StoreError);
    expect(again).toThrow(expect.objectContaining({ code: 'WORLD_EXISTS' }));

    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.readHead()).toEqual(control.heads[0]);
    expect(r.readManifest()).toEqual(manifestFor(g, control.env));
    expect(r.readMeta('unicode')).toBe(process.versions.unicode);
    expect(r.readMeta('schema')).toBe('mw-store-v1');
  });

  it('a world made under profile v1 is refused as UNSUPPORTED_WORLD (UNSUPPORTED_VERSION), never read as corrupt', () => {
    const dir = createG1(control);
    const conn = raw(dir, false);
    const v1 = canonicalize(v1ManifestOf(manifestFor(control.commits[0]!, control.env)));
    expect(conn.prepare('UPDATE meta SET v = ? WHERE k = ?').run(v1, 'manifest').changes).toBe(1n);
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(() => r.readManifest()).toThrow(expect.objectContaining({ name: 'StoreError', code: 'UNSUPPORTED_WORLD', message: expect.stringContaining('g1-params-v1') }));
    // only the generator differs: still a foreign world
    const genOnly = canonicalize({ ...manifestFor(control.commits[0]!, control.env), gen: V1_GEN_DIGEST });
    conn.prepare('UPDATE meta SET v = ? WHERE k = ?').run(genOnly, 'manifest');
    expect(() => r.readManifest()).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_WORLD' }));
    // a manifest that is merely malformed is still corruption
    conn.prepare('UPDATE meta SET v = ? WHERE k = ?').run('{"schema":"world-manifest-v1"}', 'manifest');
    expect(() => r.readManifest()).toThrow(CorruptHistoryError);
  });

  it('never creates a database implicitly: opening an empty directory is NO_WORLD', () => {
    const dir = tempDir();
    expect(() => openWriter(dir, { fault: null })).toThrow(expect.objectContaining({ code: 'NO_WORLD' }));
    expect(() => openReader(dir)).toThrow(expect.objectContaining({ code: 'NO_WORLD' }));
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a file that is not a world database', () => {
    const dir = tempDir();
    const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly: false, mustExist: false, busyTimeoutMs: 0 });
    conn.exec('CREATE TABLE unrelated(x)');
    conn.close();
    expect(() => openWriter(dir, { fault: null })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_STORE' }));
    // the failed open released the writer lock
    expect(() => openWriter(dir, { fault: null })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_STORE' }));
  });

  it('rejects a genesis that does not match the manifest or the state', () => {
    const g = control.commits[0]!;
    const state = control.states[0]!;
    const env = control.env;
    const code = (fn: () => void): string => {
      try {
        fn();
      } catch (e) {
        return (e as StoreError).code;
      }
      return 'no error';
    };
    expect(code(() => createWorld(tempDir(), manifestFor(g, env, { genesisHash: '0'.repeat(64) }), g, state))).toBe('INVALID_GENESIS');
    expect(code(() => createWorld(tempDir(), manifestFor(g, env, { seed: '1'.repeat(64) }), g, state))).toBe('INVALID_GENESIS');
    expect(code(() => createWorld(tempDir(), manifestFor(g, env), control.commits[1]!, control.states[1]!))).toBe('INVALID_GENESIS');
    expect(code(() => createWorld(tempDir(), manifestFor(g, env), g, control.states[1]!))).toBe('INVALID_GENESIS');
    expect(code(() => createWorld(tempDir(), { ...manifestFor(g, env), extra: 1 } as never, g, state))).toBe('INVALID_MANIFEST');
    const dir = tempDir();
    expect(code(() => createWorld(dir, manifestFor(g, env, { worldId: 'bad id' }), g, state))).toBe('INVALID_MANIFEST');
    expect(readdirSync(dir)).toEqual([]); // nothing was left behind
  });

  it('an interrupted creation leaves no world, and the next creation succeeds', () => {
    const dir = tempDir();
    const g = control.commits[0]!;
    const boom = (): void =>
      createWorld(dir, manifestFor(g, control.env), g, control.states[0]!, {
        fault: (point) => {
          if (point === 'after-head') throw new Error('injected');
        },
      });
    expect(boom).toThrow('injected');
    expect(existsSync(join(dir, DB_FILE))).toBe(false);
    expect(() => openReader(dir)).toThrow(expect.objectContaining({ code: 'NO_WORLD' }));
    // a stale half-built file from a killed creation is discarded too
    writeFileSync(join(dir, `${DB_FILE}.init`), 'garbage');
    createG1(control, {}, dir);
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.loadState().head()).toEqual(control.heads[0]);
  });
});

describe('createWorld refuses a place where a new world could inherit an old one', () => {
  const g = control.commits[0]!;
  const create = (dir: string): void => createWorld(dir, manifestFor(g, control.env), g, control.states[0]!, { fault: null });
  const codeOf = (fn: () => void): string => {
    try {
      fn();
    } catch (e) {
      return e instanceof StoreError ? e.code : `not a StoreError: ${String(e)}`;
    }
    return 'no error';
  };

  for (const side of ['-wal', '-shm', '-journal']) {
    it(`world.db absent but world.db${side} present: STALE_SIDE_FILES, and nothing is touched`, () => {
      const dir = tempDir();
      writeFileSync(join(dir, `${DB_FILE}${side}`), 'left over');
      expect(codeOf(() => create(dir))).toBe('STALE_SIDE_FILES');
      expect(readdirSync(dir)).toEqual([`${DB_FILE}${side}`]);
      expect(readFileSync(join(dir, `${DB_FILE}${side}`), 'utf8')).toBe('left over');
    });
  }

  it('the reviewer case: world.db deleted, its WAL kept: init refuses instead of making a world the old WAL would rewrite', () => {
    const dir = createG1(control);
    const w = openWriter(dir, { fault: null });
    commitAll(w, control, 1, 4);
    const wal = readFileSync(join(dir, `${DB_FILE}-wal`)); // frames of commits 1..4, not yet checkpointed
    expect(wal.length).toBeGreaterThan(0);
    w.close();
    rmSync(join(dir, DB_FILE));
    writeFileSync(join(dir, `${DB_FILE}-wal`), wal);
    expect(codeOf(() => create(dir))).toBe('STALE_SIDE_FILES');
    expect(existsSync(join(dir, DB_FILE))).toBe(false);
  });

  it('a world directory path that is a file (or lies below one) is TARGET_NOT_DIRECTORY', () => {
    const parent = tempDir();
    const file = join(parent, 'a-file');
    writeFileSync(file, 'x');
    expect(codeOf(() => create(file))).toBe('TARGET_NOT_DIRECTORY');
    expect(codeOf(() => create(join(file, 'below')))).toBe('TARGET_NOT_DIRECTORY');
    expect(readFileSync(file, 'utf8')).toBe('x');
  });
});

describe('redundant columns are checked against the hashed records', () => {
  // commit_log.kind/tick_before/tick_after and delta.tick/digest repeat fields of the records they sit next to
  const cases: { name: string; sql: string; commitNo: string; column: 'commit' | 'delta' }[] = [
    { name: 'commit_log.tick_after', sql: 'UPDATE commit_log SET tick_after = 999 WHERE commit_no = 4', commitNo: '4', column: 'commit' },
    { name: 'commit_log.tick_before', sql: 'UPDATE commit_log SET tick_before = 999 WHERE commit_no = 4', commitNo: '4', column: 'commit' },
    { name: 'commit_log.kind', sql: "UPDATE commit_log SET kind = 'accept' WHERE commit_no = 5", commitNo: '5', column: 'commit' },
    { name: 'delta.digest', sql: "UPDATE delta SET digest = 'bogus' WHERE delta_seq = 1", commitNo: '3', column: 'delta' },
    { name: 'delta.tick', sql: 'UPDATE delta SET tick = 999 WHERE delta_seq = 1', commitNo: '3', column: 'delta' },
  ];
  const tampered = (sql: string | null): string => {
    const dir = createG1(control);
    const w = openWriter(dir, { fault: null });
    commitAll(w, control);
    w.close();
    if (sql === null) return dir;
    const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly: false, mustExist: true, busyTimeoutMs: 0 });
    expect(conn.prepare(sql).run().changes).toBe(1n);
    conn.close();
    return dir;
  };

  it('an untouched world has none', () => {
    const r = openReader(tampered(null));
    onCleanup(() => r.close());
    expect(r.integrity()).toMatchObject({ commitColumnMismatches: 0n, deltaColumnMismatches: 0n });
    expect(r.readCommits(0n, 99n)).toHaveLength(9);
  });

  for (const c of cases) {
    it(`${c.name}: integrity() counts it, reading or verifying that commit is CORRUPT_HISTORY`, () => {
      const dir = tampered(c.sql);
      const r = openReader(dir);
      onCleanup(() => r.close());
      expect(r.integrity()).toMatchObject(
        c.column === 'commit' ? { commitColumnMismatches: 1n, deltaColumnMismatches: 0n } : { commitColumnMismatches: 0n, deltaColumnMismatches: 1n },
      );
      expect(() => r.readCommits(BigInt(c.commitNo), BigInt(c.commitNo))).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', commitNo: c.commitNo }));
      const verifyIt = (): unknown => r.withReadSnapshot((view) => verify(new SqliteHistory(view), defaultRegistry()));
      expect(verifyIt).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', commitNo: c.commitNo }));
    });
  }

  it('the last commit (and its deltas) is checked whenever a world is loaded', () => {
    for (const [to, sql] of [
      [8, 'UPDATE commit_log SET tick_after = 7 WHERE commit_no = 8'],
      [7, "UPDATE delta SET digest = 'bogus' WHERE delta_seq = 2"],
    ] as const) {
      const dir = createG1(control);
      const w = openWriter(dir, { fault: null });
      commitAll(w, control, 1, to);
      w.close();
      const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly: false, mustExist: true, busyTimeoutMs: 0 });
      expect(conn.prepare(sql).run().changes).toBe(1n);
      conn.close();
      const r = openReader(dir);
      onCleanup(() => r.close());
      expect(() => r.loadState(), sql).toThrow(CorruptHistoryError);
    }
  });
});

describe('physical schema and connection setup (architecture §4.1)', () => {
  it('has exactly the tables and columns of the design (+ the documented deviations)', () => {
    const conn = raw(createG1(control));
    const columns = (table: string): string[] =>
      conn
        .prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)
        .all()
        .map((r) => String(r['name']));
    const tables = conn
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r['name']);
    expect(tables).toEqual(['commit_log', 'delta', 'head', 'meta', 'ops_tick', 'row']);
    expect(columns('meta')).toEqual(['k', 'v']);
    expect(columns('head')).toEqual([
      'id',
      'commit_no',
      'tick',
      'last_accept',
      'last_delta',
      'enqueue_seq',
      'rules',
      'state_root',
      'control_root',
      'log_head',
    ]);
    expect(columns('row')).toEqual(['domain', 'tbl', 'k', 'v']);
    expect(columns('commit_log')).toEqual(['commit_no', 'kind', 'tick_before', 'tick_after', 'hash', 'prev_hash', 'record']);
    expect(columns('delta')).toEqual(['delta_seq', 'commit_no', 'tick', 'digest', 'record']);
    expect(columns('ops_tick')).toEqual(['tick', 'wall_ms', 'duration_us', 'executed', 'deferred', 'queue_len', 'lag_ms']);
    const rowSql = String(conn.prepare("SELECT sql FROM sqlite_schema WHERE name = 'row'").get()?.['sql']);
    expect(rowSql).toContain('WITHOUT ROWID');
    expect(() => conn.exec('INSERT INTO head(id, commit_no, tick, last_accept, last_delta, enqueue_seq, rules, state_root, control_root, log_head) VALUES (2,0,0,0,0,0,"a","b","c","d")')).toThrow();
  });

  it('writer connection: WAL, synchronous=FULL, foreign keys on; integers are read as BigInt', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    const pragma = (name: string): unknown => {
      // the store's own connection is private; observe its effects through a connection configured the same way
      const row = w.withReadSnapshot((v) => v.stmt(`PRAGMA ${name}`).get());
      return row === undefined ? undefined : Object.values(row)[0];
    };
    expect(pragma('journal_mode')).toBe('wal');
    expect(pragma('synchronous')).toBe(2n); // FULL
    expect(pragma('foreign_keys')).toBe(1n);
    const head = w.withReadSnapshot((v) => v.stmt('SELECT commit_no, tick FROM head').get());
    expect(head).toEqual({ commit_no: 0n, tick: 0n });
    // the journal mode is a property of the file: any later connection sees WAL
    expect(raw(dir).prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  });

  it('foreign keys are enforced at COMMIT (delta before commit_log inside the transaction, never without it)', () => {
    const dir = createG1(control);
    const conn = raw(dir, false);
    conn.exec('PRAGMA foreign_keys = ON');
    conn.begin('immediate');
    conn.prepare('INSERT INTO delta(delta_seq, commit_no, tick, digest, record) VALUES (?, ?, ?, ?, ?)').run(1n, 99n, 1n, 'd', '{}');
    expect(() => conn.commit()).toThrow(/FOREIGN KEY/i);
    conn.rollback();
  });

  it(`startup guard: SQLite must be >= ${MIN_SQLITE_VERSION}`, () => {
    expect(compareVersions('3.51.3', '3.51.3')).toBe(0);
    expect(compareVersions('3.47.2', '3.51.3')).toBeLessThan(0);
    expect(compareVersions('3.51.10', '3.51.3')).toBeGreaterThan(0);
    expect(compareVersions('3.54.1', '3.51.3')).toBeGreaterThan(0);
    expect(compareVersions('4.0', '3.51.3')).toBeGreaterThan(0);
    const fake = (version: unknown): SqlConnection =>
      ({ prepare: () => ({ get: () => ({ v: version }) }) }) as unknown as SqlConnection;
    expect(() => assertSqliteVersion(fake('3.47.2'))).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SQLITE' }));
    expect(() => assertSqliteVersion(fake('3.51.2'))).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SQLITE' }));
    expect(() => assertSqliteVersion(fake('garbage'))).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SQLITE' }));
    expect(assertSqliteVersion(fake('3.51.3'))).toBe('3.51.3');
    // the bundled library passes, and a driver that reports an old library is refused before anything is read
    const w = writerOf(createG1(control));
    expect(compareVersions(w.sqliteVersion, MIN_SQLITE_VERSION)).toBeGreaterThanOrEqual(0);
    const dir = createG1(control);
    const oldDriver = {
      ...betterSqlite3Driver,
      open: (path: string, options: Parameters<typeof betterSqlite3Driver.open>[1]) => {
        const conn = betterSqlite3Driver.open(path, options);
        if (!path.endsWith(DB_FILE)) return conn;
        return new Proxy(conn, {
          get(target, prop) {
            if (prop === 'prepare') {
              return (sql: string) =>
                sql.includes('sqlite_version()') ? { get: () => ({ v: '3.47.2' }) } : target.prepare(sql);
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    expect(() => openWriter(dir, { driver: oldDriver, fault: null })).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_SQLITE' }),
    );
    expect(() => openReader(dir, { driver: oldDriver })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SQLITE' }));
    writerOf(dir); // the refused open did not keep the lock
  });
});

describe('commit and load', () => {
  it('stores the §7 baseline; after every commit the loaded state equals the core state', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    const r = openReader(dir);
    onCleanup(() => r.close());
    for (let n = 1; n < control.commits.length; n++) {
      w.commit(control.commits[n]!);
      expect(w.readHead()).toEqual(control.heads[n]);
      const loaded = r.loadState();
      expect(loaded.head()).toEqual(control.heads[n]);
      expect(loaded.recomputeRoots()).toEqual({
        stateRoot: control.heads[n]!.stateRoot,
        controlRoot: control.heads[n]!.controlRoot,
      });
      expect(canonicalize(loaded.dump())).toBe(canonicalize(control.states[n]!.dump()));
      const dump = r.dump();
      expect(dump.head).toEqual(control.heads[n]);
      expect(canonicalize({ state: dump.state, control: dump.control })).toBe(canonicalize(control.states[n]!.dump()));
    }
    expect(r.integrity()).toEqual({
      sqlite: 'ok',
      foreignKeyViolations: 0n,
      commitCount: 9n,
      maxCommitNo: 8n,
      deltaCount: 2n,
      maxDeltaSeq: 2n,
      orphanDeltas: 0n,
      commitColumnMismatches: 0n,
      deltaColumnMismatches: 0n,
    });
  });

  it('survives close and reopen (WAL checkpointed away or not)', () => {
    const dir = createG1(control);
    const w1 = openWriter(dir, { fault: null });
    commitAll(w1, control, 1, 4);
    w1.close();
    const w2 = writerOf(dir);
    expect(w2.loadState().head()).toEqual(control.heads[4]);
    commitAll(w2, control, 5);
    expect(w2.loadState().head()).toEqual(control.heads[8]);
  });

  it('readCommits returns the hashed history: replaying it from genesis reproduces every head', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control);
    const stored = w.readCommits(0n, 8n);
    expect(stored.map((c) => c.hash)).toEqual(control.commits.map((c) => c.hash));
    expect(stored.map((c) => c.prevHash)).toEqual(control.commits.map((c) => c.prevHash));
    expect(stored.map((c) => canonicalize(c.record))).toEqual(control.commits.map((c) => canonicalize(c.record)));
    expect(stored.map((c) => canonicalize(c.deltas))).toEqual(control.commits.map((c) => canonicalize(c.deltas)));
    // derived row lists equal what core produced (genesis excepted: its rows are regenerated, not logged)
    for (let n = 1; n < stored.length; n++) {
      expect(canonicalize(stored[n]!.stateChanges)).toBe(canonicalize(control.commits[n]!.stateChanges));
      expect(canonicalize(stored[n]!.controlChanges)).toBe(canonicalize(control.commits[n]!.controlChanges));
    }
    expect(stored[0]!.stateChanges).toEqual([]);
    let state = control.states[0]!;
    for (let n = 1; n < stored.length; n++) {
      state = applyCommit(state, stored[n]!);
      expect(state.head()).toEqual(control.heads[n]);
    }
    expect(w.readCommits(3n, 5n).map((c) => c.record.commitNo)).toEqual(['3', '4', '5']);
    expect(w.readCommits(9n, 20n)).toEqual([]);
    expect(w.readCommits(5n, 3n)).toEqual([]);
    expect(w.withReadSnapshot((v) => [...v.iterateCommits(0n, 8n)].map((c) => c.hash))).toEqual(control.commits.map((c) => c.hash));
    expect(w.withReadSnapshot((v) => v.readCommit(8n)?.hash)).toBe(control.heads[8]!.logHead);
  });

  it('stored commits can be committed into another store (the restore path): same heads, same rows', () => {
    const source = writerOf(createG1(control));
    commitAll(source, control);
    const archived = source.withReadSnapshot((v) => ({ manifest: v.readManifest(), commits: [...v.iterateCommits(0n, 8n)] }));
    // genesis is regenerated by core from the manifest inputs and must hash to the archived commit 0
    const regenerated = genesis(makeEnv(archived.manifest.seed, archived.manifest.params));
    expect(regenerated.commit.hash).toBe(archived.commits[0]!.hash);
    const dir = tempDir();
    createWorld(dir, archived.manifest, regenerated.commit, regenerated.state, { fault: null });
    const target = writerOf(dir);
    for (const bundle of archived.commits.slice(1)) target.commit(bundle);
    expect(target.loadState().head()).toEqual(control.heads[8]);
    expect(canonicalize(target.dump())).toBe(canonicalize(source.dump()));
    expect(target.readCommits(0n, 8n).map((c) => canonicalize([c.hash, c.prevHash, c.record, c.deltas]))).toEqual(
      archived.commits.map((c) => canonicalize([c.hash, c.prevHash, c.record, c.deltas])),
    );
  });

  it('a ReadView is a core RowReader: receipts and prefix scans without loading the world', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control);
    const r = openReader(dir);
    onCleanup(() => r.close());
    const final = control.states[8]!;
    r.withReadSnapshot((v) => {
      expect(publicReceiptOf(v, 'pA', 'k1')).toEqual(publicReceiptOf(final, 'pA', 'k1'));
      expect(publicReceiptOf(v, 'pA', 'k2')).toEqual(publicReceiptOf(final, 'pA', 'k2'));
      expect(publicReceiptOf(v, 'pA', 'nope')).toBeUndefined();
      expect(v.get('balance', ['A', 'grain'])).toEqual({ actorId: 'A', resource: 'grain', qty: '5' });
      expect(v.get('balance', ['Z', 'grain'])).toBeUndefined();
      expect(v.rowsWithKeyPrefix('inbox', 'pA').map((e) => e.key)).toEqual([
        ['pA', 'k1'],
        ['pA', 'k2'],
      ]);
      expect(v.rowsWithKeyPrefix('inbox', 'p')).toEqual([]); // a prefix of an id is not that id
      expect(v.rowsWithKeyPrefix('inbox', 'pB')).toEqual([]);
      expect(v.rowsWithKeyPrefix('balance', 'G').map((e) => e.row.qty)).toEqual(['2']);
    });
  });

  it('refuses a commit that does not follow the stored head (STALE_HEAD), writing nothing', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    expect(() => w.commit(control.commits[2]!)).toThrow(expect.objectContaining({ code: 'STALE_HEAD' }));
    w.commit(control.commits[1]!);
    expect(() => w.commit(control.commits[1]!)).toThrow(expect.objectContaining({ code: 'STALE_HEAD' }));
    expect(w.loadState().head()).toEqual(control.heads[1]);
    // a sibling history: the right commit number, but a different predecessor
    const other = controlRun([{ accept: ['pA', K2_TEXT] }, { accept: ['pA', K1_TEXT] }]);
    expect(other.commits[2]!.record.commitNo).toBe('2');
    expect(() => w.commit(other.commits[2]!)).toThrow(expect.objectContaining({ code: 'STALE_HEAD' }));
    expect(w.integrity().commitCount).toBe(2n);
  });

  it('refuses a bundle whose hash or delta digests do not match its record', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    const c1 = control.commits[1]!;
    expect(() => w.commit({ ...c1, hash: '0'.repeat(64) })).toThrow(/hash/);
    commitAll(w, control, 1, 2);
    const c3 = control.commits[3]!;
    const forged = { ...c3, deltas: [{ ...c3.deltas[0]!, tick: '7' }] };
    expect(() => w.commit(forged)).toThrow(/digest/);
    expect(w.readHead()).toEqual(control.heads[2]);
  });

  it('change items carry beforeHash (rowHash of the stored row), never the before-row (profile v2 §8.0)', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control, 1, 2);
    const tickCommit = control.commits[3]!;
    for (const c of [...tickCommit.stateChanges, ...tickCommit.controlChanges, ...tickCommit.record.control, ...tickCommit.deltas.flatMap((d) => d.changes)]) {
      expect(Object.keys(c).sort()).toEqual(['after', 'beforeHash', 'key', 'table']);
    }
    // every non-null beforeHash is the hash of the row as stored before the commit, computed from its stored texts
    const conn = raw(dir);
    for (const c of [...tickCommit.stateChanges, ...tickCommit.controlChanges]) {
      const stored = conn.prepare('SELECT v FROM "row" WHERE tbl = ? AND k = ?').get(c.table, canonicalize(c.key));
      if (c.beforeHash === null) expect(stored).toBeUndefined();
      else expect(storedRowHash(c.table, canonicalize(c.key), String(stored?.['v']))).toBe(c.beforeHash);
    }
    w.commit(tickCommit);
    expect(w.loadState().head()).toEqual(control.heads[3]);
  });

  it('the net state changes read back from the log equal the bundle core produced', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control);
    for (let n = 1n; n <= 8n; n++) {
      const stored = w.readCommits(n, n)[0]!;
      expect(canonicalize(stored.stateChanges)).toBe(canonicalize(control.commits[Number(n)]!.stateChanges));
      expect(canonicalize(stored.controlChanges)).toBe(canonicalize(control.commits[Number(n)]!.controlChanges));
    }
  });

  it('a row that must be absent (beforeHash null) but exists stops the commit as CORRUPT_HISTORY', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    const accept = control.commits[1]!; // creates inbox/order/job rows with beforeHash null
    const created = accept.controlChanges.find((c) => c.beforeHash === null && c.table === 'order');
    expect(created).toBeDefined();
    const conn = raw(dir, false);
    conn.prepare('INSERT INTO "row"(domain, tbl, k, v) VALUES (?, ?, ?, ?)').run('control', 'order', canonicalize(created!.key), '{"planted":"row"}');
    expect(() => w.commit(accept)).toThrow(CorruptHistoryError);
    expect(() => w.commit(accept)).toThrow(expect.objectContaining({ table: 'order', commitNo: '1' }));
    expect(w.readHead()).toEqual(control.heads[0]);
  });

  it('a stored row with the same value in non-canonical bytes does not hash to beforeHash: CORRUPT_HISTORY', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control, 1, 2);
    const conn = raw(dir, false);
    // same JSON value, different bytes: the rowHash is defined on C1, so this is not the row the commit stands on
    conn.prepare('UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?').run('{"id":"clock", "tick":"0"}', 'clock', '"clock"');
    expect(() => w.commit(control.commits[3]!)).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', table: 'clock' }));
    expect(w.readHead()).toEqual(control.heads[2]);
  });

  it('a stored row whose rowHash is not the beforeHash stops the commit as CORRUPT_HISTORY; nothing is repaired', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control, 1, 2);
    const conn = raw(dir, false);
    const tampered = '{"actorId":"A","qty":"1000","resource":"grain"}';
    conn.prepare('UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?').run(tampered, 'balance', '["A","grain"]');
    expect(() => w.commit(control.commits[3]!)).toThrow(CorruptHistoryError);
    expect(w.readHead()).toEqual(control.heads[2]); // tick 1 did not land
    expect(w.integrity().deltaCount).toBe(0n);
    expect(conn.prepare('SELECT v FROM "row" WHERE tbl = ? AND k = ?').get('balance', '["A","grain"]')).toEqual({ v: tampered });
  });
});

describe('loadState verifies, never repairs (CORRUPT_HISTORY)', () => {
  const cases: { name: string; sql: string; params: (string | bigint)[] }[] = [
    {
      name: 'a changed row value',
      sql: 'UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?',
      params: ['{"actorId":"B","qty":"4","resource":"grain"}', 'balance', '["B","grain"]'],
    },
    { name: 'a deleted row', sql: 'DELETE FROM "row" WHERE tbl = ? AND k = ?', params: ['cell', '"2,0"'] },
    {
      name: 'an added row',
      sql: 'INSERT INTO "row"(domain, tbl, k, v) VALUES (?, ?, ?, ?)',
      params: ['state', 'balance', '["G","gold"]', '{"actorId":"G","qty":"9","resource":"gold"}'],
    },
    {
      name: 'a row filed under the wrong domain',
      sql: 'UPDATE "row" SET domain = ? WHERE tbl = ? AND k = ?',
      params: ['control', 'body', '"A"'],
    },
    {
      name: 'a non-canonical stored row (same value, different bytes)',
      sql: 'UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?',
      params: ['{"id":"clock", "tick":"6"}', 'clock', '"clock"'],
    },
    {
      name: 'a row with a JSON number',
      sql: 'UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?',
      params: ['{"id":"clock","tick":6}', 'clock', '"clock"'],
    },
    { name: 'a changed head root', sql: 'UPDATE head SET state_root = ?', params: ['f'.repeat(64)] },
    { name: 'a changed head tick', sql: 'UPDATE head SET tick = ?', params: [7n] },
    { name: 'a changed head counter', sql: 'UPDATE head SET last_delta = ?', params: [3n] },
    { name: 'a head that points past the log', sql: 'UPDATE head SET commit_no = ?', params: [9n] },
    { name: 'a changed log head', sql: 'UPDATE head SET log_head = ?', params: ['e'.repeat(64)] },
    { name: 'a truncated commit log', sql: 'DELETE FROM commit_log WHERE commit_no = ?', params: [8n] },
    { name: 'a missing delta', sql: 'DELETE FROM delta WHERE delta_seq = ?', params: [2n] },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const dir = createG1(control);
      const w = openWriter(dir, { fault: null });
      commitAll(w, control);
      w.close();
      const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly: false, mustExist: true, busyTimeoutMs: 0 });
      conn.exec('PRAGMA foreign_keys = OFF');
      expect(conn.prepare(c.sql).run(...c.params).changes).toBe(1n);
      const before = conn.prepare('SELECT count(*) AS n FROM "row"').get();
      conn.close();

      const r = openReader(dir);
      onCleanup(() => r.close());
      expect(() => r.loadState()).toThrow(CorruptHistoryError);
      expect(() => r.loadState()).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY' }));
      // still broken on a second look: nothing was "fixed" behind our back
      expect(r.withReadSnapshot((v) => v.stmt('SELECT count(*) AS n FROM "row"').get())).toEqual(before);
      const again = writerOf(dir);
      expect(() => again.loadState()).toThrow(CorruptHistoryError);
    });
  }

  it('an untouched world loads', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control);
    expect(w.loadState()).toBeInstanceOf(WorldState);
  });
});

describe('AC-04: readers see one committed boundary', () => {
  it('a read snapshot that is open across writer commits keeps reading its own boundary', () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control, 1, 2);
    const readers = Array.from({ length: 5 }, () => {
      const r = openReader(dir);
      onCleanup(() => r.close());
      return r;
    });
    // each reader opens its snapshot at a different commit, then the writer moves on underneath it
    let next = 3;
    const check = (i: number): void => {
      const r = readers[i]!;
      r.withReadSnapshot((v) => {
        const head = v.readHead();
        const pinned = Number(head.commitNo);
        const rows = v.iterateRows();
        const first = rows.next(); // the cursor is open: half-read
        if (next < control.commits.length) w.commit(control.commits[next++]!);
        const collected = first.done === true ? [] : [first.value, ...rows];
        expect(collected.length).toBeGreaterThan(10);
        // everything read inside the snapshot belongs to the pinned boundary, although the writer committed meanwhile
        expect(v.readHead()).toEqual(control.heads[pinned]);
        const state = v.loadState();
        expect(state.head()).toEqual(control.heads[pinned]);
        expect(state.recomputeRoots()).toEqual({ stateRoot: head.stateRoot, controlRoot: head.controlRoot });
        expect(v.readCommits(0n, 99n).length).toBe(pinned + 1);
      });
      // outside the snapshot the reader sees the new boundary
      expect(Number(r.readHead().commitNo)).toBe(next - 1);
    };
    for (let round = 0; round < 3; round++) for (let i = 0; i < readers.length; i++) check(i);
    expect(next).toBe(control.commits.length);
    for (const r of readers) expect(r.loadState().head()).toEqual(control.heads[8]);
  });
});

describe('ops_tick (outside the hash domain)', () => {
  it('queued rows ride in the next commit transaction, or are flushed explicitly / on close', () => {
    const dir = createG1(control);
    const w = openWriter(dir, { fault: null });
    const row = (tick: bigint, lagMs: bigint | null = null) => ({
      tick,
      wallMs: 1_800_000_000_000n + tick,
      durationUs: 1234n,
      executed: 1n,
      deferred: 0n,
      queueLen: 2n,
      lagMs,
    });
    const before = w.readHead();
    w.appendOpsTick(row(1n, 7n));
    expect(w.readOpsTicks()).toEqual([]);
    w.commit(control.commits[1]!);
    expect(w.readOpsTicks()).toEqual([row(1n, 7n)]);
    w.appendOpsTick(row(2n));
    w.flushOps();
    expect(w.readOpsTicks(2n)).toEqual([row(2n)]);
    w.appendOpsTick(row(3n));
    w.close();
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.readOpsTicks().map((o) => o.tick)).toEqual([1n, 2n, 3n]);
    expect(r.readOpsTicks(2n, 2n)).toEqual([row(2n)]);
    // metrics never touch the hashed state
    expect(r.readHead()).toEqual(control.heads[1]);
    expect(before).toEqual(control.heads[0]);
  });
});

describe('backup (SQLite online backup API)', () => {
  it('produces a consistent, openable copy and refuses to overwrite', async () => {
    const dir = createG1(control);
    const w = writerOf(dir);
    commitAll(w, control, 1, 4);
    const copyDir = tempDir();
    await w.backup(join(copyDir, DB_FILE));
    commitAll(w, control, 5);
    const copy = openReader(copyDir);
    onCleanup(() => copy.close());
    expect(copy.loadState().head()).toEqual(control.heads[4]);
    await expect(w.backup(join(copyDir, DB_FILE))).rejects.toMatchObject({ code: 'WORLD_EXISTS' });
  });
});
