// The output and exit-value contract of `mw` (spec §7): one JSON document per command;
// 0 done, 2 invalid request or access refusal, 3 temporarily unavailable, 4 verification failure.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize, parseStrict } from '@mw/canon';
import { GEN_G1_DIGEST } from '@mw/core';
import { WorldEngine } from '@mw/engine';
import { betterSqlite3Driver } from '@mw/store-sqlite';
import type { WorldManifest } from '@mw/store-sqlite';
import { G1_PARAMS, G1_SEED, V1_GEN_DIGEST, V1_RULES_DIGEST, commandFiles, k1, k2, mw, ok, reseal, tempDir, transferCommand, v1ManifestOf } from './helpers.ts';

async function expectExit(exit: number, code: string, ...args: string[]): Promise<Record<string, any>> {
  const r = await mw(...args);
  expect({ exit: r.exit, code: r.out['code'] }, `mw ${args.join(' ')} → ${r.stdout}`).toEqual({ exit, code });
  return r.out;
}

describe('mw: request errors (exit 2)', () => {
  it('unknown command, unknown flag, missing or malformed arguments', async () => {
    const dir = join(tempDir(), 'w');
    await ok('init', '--fixture', 'G1', '--dir', dir);
    const cases: string[][] = [
      [],
      ['frobnicate'],
      ['step', '--dir', dir, '--cnt', '2'], // unknown flag
      ['step', '--dir', dir, '--count', '2', 'extra'], // positional argument
      ['step', '--count', '2'], // --dir missing
      ['step', '--dir', dir, '--count', '-1'],
      ['step', '--dir', dir, '--count', '1.5'],
      ['submit', '--dir', dir, '--as', 'pA'], // --file missing
      ['submit', '--dir', dir, '--as', 'pA', '--file', join(dir, 'no-such-file.json')],
      ['receipt', '--dir', dir, '--as', 'pA'],
      ['observe', '--dir', dir],
      ['inspect', '--dir', dir, '--at-commit', 'x'],
      ['replay', '--dir', dir, '--at-tick', '1', '--at-commit', '1'],
      ['replay', '--at-tick', '1'],
      ['replay', '--dir', dir, '--archive', dir, '--at-tick', '1'],
      ['replay', '--dir', dir, '--at-commit', '99'], // outside the recorded range
      ['verify', '--dir', dir, '--through-commit', '99'],
      ['run', '--dir', dir, '--interval-ms', '0'],
      ['init', '--dir', join(tempDir(), 'x')], // neither a fixture nor seed+params
      ['init', '--fixture', 'G9', '--dir', join(tempDir(), 'x')],
      ['init', '--fixture', 'G1', '--dir', join(tempDir(), 'x'), '--seed', 'xyz'],
      ['init', '--fixture', 'G1', '--dir', join(tempDir(), 'x'), '--world-id', 'has space'],
      // a single-value flag given twice is ambiguous: refused, never "the last one wins"
      ['step', '--dir', dir, '--count', '1', '--count', '0'],
      ['submit', '--dir', dir, '--as', 'pA', '--as', 'pB', '--file', commandFiles()('k1', k1())],
      ['observe', '--dir', dir, '--as', 'pA', '--as', 'pA'],
      ['step', '--dir', dir, '--dir', dir],
      // a step of zero ticks is not a request
      ['step', '--dir', dir, '--count', '0'],
    ];
    const results = await Promise.all(cases.map((c) => mw(...c)));
    results.forEach((r, i) => {
      expect({ exit: r.exit, code: r.out['code'], retryable: r.out['retryable'] }, `mw ${cases[i]!.join(' ')} → ${r.stdout}`).toEqual({
        exit: 2,
        code: 'INVALID_DECLARATION',
        retryable: false,
      });
      expect(typeof r.out['detail']).toBe('string');
    });
    expect((await ok('inspect', '--dir', dir))['head']).toMatchObject({ commitNo: '0' }); // none of them did anything
    expect(await ok('help')).toMatchObject({ commands: expect.arrayContaining(['init', 'step', 'submit', 'receipt', 'observe', 'inspect', 'snapshot', 'archive', 'restore', 'replay', 'verify', 'metrics', 'run']) });
  });

  it('init refuses an existing world; a directory without a world is not created by any command', async () => {
    const dir = join(tempDir(), 'w');
    const first = await ok('init', '--fixture', 'G1', '--dir', dir, '--world-id', 'w-keep');
    const again = await expectExit(2, 'INVALID_DECLARATION', 'init', '--fixture', 'G1', '--dir', dir, '--world-id', 'w-new');
    expect(again).toMatchObject({ reason: 'WORLD_EXISTS', retryable: false });
    expect((await ok('inspect', '--dir', dir))['manifest'].worldId).toBe(first['worldId']);

    const empty = tempDir();
    const file = commandFiles();
    for (const args of [
      ['step', '--dir', empty, '--count', '1'],
      ['submit', '--dir', empty, '--as', 'pA', '--file', file('k1', k1())],
      ['observe', '--dir', empty, '--as', 'pA'],
      ['inspect', '--dir', empty],
      ['metrics', '--dir', empty],
      ['verify', '--dir', empty],
      ['snapshot', '--dir', empty, '--out', join(empty, 's.json')],
      ['run', '--dir', empty],
    ]) {
      expect(await expectExit(2, 'NOT_AVAILABLE', ...args), args.join(' ')).toMatchObject({ reason: 'NO_WORLD' });
    }
    expect(readdirSync(empty)).toEqual([]);
  });

  it('submit: a file that is not a command is rejected before acceptance; the bytes of the file are what is judged', async () => {
    const dir = join(tempDir(), 'w');
    await ok('init', '--fixture', 'G1', '--dir', dir);
    const file = commandFiles();
    const rejected: [string, string | Uint8Array][] = [
      ['not-json', 'hello world'],
      ['empty', ''],
      ['number', k1().replace('"expiresTick":"9"', '"expiresTick":9')],
      ['duplicate-key', k1().replace('{"schema"', '{"key":"k1","schema"')],
      ['bom', new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(k1())])],
      ['invalid-utf8', new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d])],
      ['unknown-schema', '{"schema":"decision-adoption-v1"}'],
      ['yaml', 'schema: command-v1\nkey: k1\n'],
    ];
    for (const [name, body] of rejected) {
      const out = await expectExit(2, 'INVALID_DECLARATION', 'submit', '--dir', dir, '--as', 'pA', '--file', file(name, body));
      expect(out['retryable'], name).toBe(false);
    }
    expect((await ok('inspect', '--dir', dir))['head']).toMatchObject({ commitNo: '0', lastAccept: '0' });
    // insignificant whitespace and key order in the file do not make a different command
    const spaced = file('spaced', `\n  ${k1().replace('{"schema":"command-v1","key":"k1",', '{ "key": "k1",\t"schema": "command-v1",')}\n`);
    const a = await ok('submit', '--dir', dir, '--as', 'pA', '--file', spaced);
    expect(a).toMatchObject({ code: 'ACCEPTED', receipt: { payloadDigest: '5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9' } });
    expect(await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('plain', k1()))).toMatchObject({ code: 'DUPLICATE' });
    await expectExit(2, 'KEY_REUSED', 'submit', '--dir', dir, '--as', 'pA', '--file', file('other', k1().replace('"qty":"3"', '"qty":"5"')));
    await expectExit(2, 'NOT_AVAILABLE', 'submit', '--dir', dir, '--as', 'pB', '--file', file('foreign', k2()));
  });
});

describe('mw: targets that cannot be used are request errors (exit 2, not retryable)', () => {
  it('init into a path that is a file', async () => {
    const parent = tempDir();
    const file = join(parent, 'plain-file');
    writeFileSync(file, 'not a directory');
    for (const dir of [file, join(file, 'below')]) {
      const r = await mw('init', '--fixture', 'G1', '--dir', dir);
      expect({ exit: r.exit, code: r.out['code'], retryable: r.out['retryable'] }, r.stdout).toEqual({ exit: 2, code: 'INVALID_DECLARATION', retryable: false });
    }
    expect(readFileSync(file, 'utf8')).toBe('not a directory');
  });

  it('init next to the side files of a world whose database is gone', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'world.db-wal'), 'left behind');
    const r = await mw('init', '--fixture', 'G1', '--dir', dir);
    expect({ exit: r.exit, code: r.out['code'], retryable: r.out['retryable'], reason: r.out['reason'] }, r.stdout).toEqual({
      exit: 2,
      code: 'INVALID_DECLARATION',
      retryable: false,
      reason: 'STALE_SIDE_FILES',
    });
    // nothing was made of the leftovers: no world, and the WAL is still there for the operator to look at
    expect(readdirSync(dir)).not.toContain('world.db');
    expect(readFileSync(join(dir, 'world.db-wal'), 'utf8')).toBe('left behind');
  });

  it('restore into a file; several restores racing for one target: one wins, every other one is exit 2', async () => {
    const W = join(tempDir(), 'w');
    await ok('init', '--fixture', 'G1', '--dir', W);
    const A = join(tempDir(), 'archive');
    await ok('archive', '--dir', W, '--out', A);
    const file = join(tempDir(), 'plain-file');
    writeFileSync(file, 'x');
    const onFile = await mw('restore', '--archive', A, '--into', file);
    expect({ exit: onFile.exit, code: onFile.out['code'], retryable: onFile.out['retryable'] }).toEqual({ exit: 2, code: 'INVALID_DECLARATION', retryable: false });

    const into = join(tempDir(), 'restored');
    const results = await Promise.all(Array.from({ length: 5 }, () => mw('restore', '--archive', A, '--into', into)));
    expect(results.filter((r) => r.exit === 0).length).toBe(1);
    for (const r of results.filter((x) => x.exit !== 0)) {
      expect({ exit: r.exit, code: r.out['code'], retryable: r.out['retryable'] }, r.stdout).toEqual({ exit: 2, code: 'INVALID_DECLARATION', retryable: false });
    }
    expect(await ok('verify', '--dir', into)).toMatchObject({ code: 'VERIFIED' });
  });
});

describe('mw: writer-lock contention is BUSY (exit 3, retryable)', () => {
  it('submit and step while another writer holds the lock without a request port; nothing changes', async () => {
    const dir = join(tempDir(), 'w');
    await ok('init', '--fixture', 'G1', '--dir', dir);
    const file = commandFiles();
    const holder = WorldEngine.open(dir, { fault: null }); // e.g. a one-shot command in progress
    try {
      for (const args of [
        ['submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1())],
        ['step', '--dir', dir, '--count', '1'],
      ]) {
        const r = await mw(...args);
        expect({ exit: r.exit, out: r.out }, r.stdout).toMatchObject({ exit: 3, out: { code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED' } });
        expect(r.out['retryAfterTick']).toBeUndefined();
      }
    } finally {
      holder.close();
    }
    expect((await ok('inspect', '--dir', dir))['head']).toMatchObject({ commitNo: '0' });
    expect(await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()))).toMatchObject({ code: 'ACCEPTED' });
  });
});

describe('mw: completed requests (exit 0), temporary refusals (exit 3), verification failures (exit 4)', () => {
  it('a receipt of a failed order is exit 0; BUSY is exit 3 with a retry tick', async () => {
    const dir = join(tempDir(), 'w');
    const file = commandFiles();
    const params = file('params', JSON.stringify({ ...G1_PARAMS, limits: { ...G1_PARAMS.limits, maxAdmissionsPerPrincipalPerTick: '1' } }));
    const created = await ok('init', '--dir', dir, '--seed', G1_SEED, '--params', params);
    expect(created['genesis'].paramsDigest).toMatch(/^[0-9a-f]{64}$/);
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2()));
    const busy = await mw('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    expect({ exit: busy.exit, out: busy.out }).toEqual({ exit: 3, out: { code: 'BUSY', retryable: true, retryAfterTick: '1' } });
    await ok('step', '--dir', dir, '--count', '1');
    // k2 asked for 8 of A's 10: it succeeded here (nothing ran before it); a later 8 fails, and asking about it is still exit 0
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('again', transferCommand('again', 'A', 'B', 8, 9)));
    await ok('step', '--dir', dir, '--count', '1');
    const r = await mw('receipt', '--dir', dir, '--as', 'pA', '--key', 'again');
    expect(r.exit).toBe(0);
    expect(r.out).toMatchObject({ code: 'OK', retryable: false, receipt: { status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' } });
    expect((await ok('observe', '--dir', dir, '--as', 'pA'))['actors'][0].balances).toEqual([{ resource: 'grain', qty: '2' }]);
  });

  it('verify on a world whose stored row was changed behind the log: exit 4, with the local key', async () => {
    const dir = join(tempDir(), 'w');
    const file = commandFiles();
    await ok('init', '--fixture', 'G1', '--dir', dir);
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    await ok('step', '--dir', dir, '--count', '2');
    expect(await ok('verify', '--dir', dir)).toMatchObject({ code: 'VERIFIED', storedState: 'matches' });

    const conn = betterSqlite3Driver.open(join(dir, 'world.db'), { readOnly: false, mustExist: true, busyTimeoutMs: 1000 });
    conn.prepare('UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?').run('{"actorId":"B","qty":"300","resource":"grain"}', 'balance', '["B","grain"]');
    conn.close();
    const v = await mw('verify', '--dir', dir);
    expect(v.exit).toBe(4);
    expect(v.out).toMatchObject({
      code: 'CORRUPT_HISTORY',
      retryable: false,
      ok: false,
      mismatch: { commitNo: '3', table: 'balance', key: ['B', 'grain'] },
    });
    // every command that needs the state refuses the world the same way; nothing repairs it
    for (const args of [
      ['step', '--dir', dir, '--count', '1'],
      ['submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2())],
      ['snapshot', '--dir', dir, '--out', join(tempDir(), 's.json')],
      ['archive', '--dir', dir, '--out', join(tempDir(), 'a')],
    ]) {
      const out = await expectExit(4, 'CORRUPT_HISTORY', ...args);
      // a principal is told the code, not the operator's diagnostics (the commit number, the row, the text)
      if (args[0] === 'submit') expect(out).toEqual({ code: 'CORRUPT_HISTORY', retryable: false, reason: 'CORRUPT_HISTORY' });
      else expect(out['detail'], args[0]).toContain('commit 3');
    }
    expect((await mw('verify', '--dir', dir)).exit).toBe(4);
    // the history itself is intact and can still be replayed to the last good state
    expect(await ok('replay', '--dir', dir)).toMatchObject({ commitNo: '3', head: { tick: '2' } });
  });

  it('verify on a history whose record was rewritten: exit 4, first differing commit named', async () => {
    const dir = join(tempDir(), 'w');
    const file = commandFiles();
    await ok('init', '--fixture', 'G1', '--dir', dir);
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    await ok('step', '--dir', dir, '--count', '1');
    const conn = betterSqlite3Driver.open(join(dir, 'world.db'), { readOnly: false, mustExist: true, busyTimeoutMs: 1000 });
    const row = conn.prepare('SELECT record FROM delta WHERE delta_seq = 1').get();
    conn.prepare('UPDATE delta SET record = ? WHERE delta_seq = 1').run(String(row?.['record']).replace('"qty":"3"', '"qty":"4"'));
    conn.close();
    const v = await mw('verify', '--dir', dir);
    expect(v.exit).toBe(4);
    expect(v.out).toMatchObject({ code: 'CORRUPT_HISTORY', ok: false, mismatch: { commitNo: '2' } });
    const r = await mw('replay', '--dir', dir);
    expect({ exit: r.exit, code: r.out['code'], commitNo: r.out['commitNo'] }).toEqual({ exit: 4, code: 'CORRUPT_HISTORY', commitNo: '2' });
  });
});

describe('mw: a world or archive of implementation profile v1 is UNSUPPORTED_VERSION (exit 4), never corruption, never a crash', () => {
  it('every command refuses the world, and every command that reads an archive refuses the archive', async () => {
    const dir = join(tempDir(), 'w');
    const file = commandFiles();
    await ok('init', '--fixture', 'G1', '--dir', dir, '--world-id', 'w-old');
    await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    await ok('step', '--dir', dir, '--count', '1');
    const archive = join(tempDir(), 'archive');
    await ok('archive', '--dir', dir, '--out', archive);
    const snapshot = join(tempDir(), 's.json');
    await ok('snapshot', '--dir', dir, '--out', snapshot);
    // what a v1 world recorded in its manifest: generator g1 version 1, g1-params-v1, rule bundle r1
    const conn = betterSqlite3Driver.open(join(dir, 'world.db'), { readOnly: false, mustExist: true, busyTimeoutMs: 1000 });
    const manifest = JSON.parse(String(conn.prepare('SELECT v FROM meta WHERE k = ?').get('manifest')?.['v'])) as WorldManifest;
    conn.prepare('UPDATE meta SET v = ? WHERE k = ?').run(canonicalize(v1ManifestOf(manifest)), 'manifest');
    conn.close();
    reseal(archive, (m) => {
      m['world'] = v1ManifestOf(m['world']);
      m['rulesDependencies'] = [V1_RULES_DIGEST];
    });
    writeFileSync(snapshot, readFileSync(snapshot, 'utf8').replace(`"gen":"${GEN_G1_DIGEST}"`, `"gen":"${V1_GEN_DIGEST}"`));

    const v2 = join(tempDir(), 'v2');
    await ok('init', '--fixture', 'G1', '--dir', v2);
    const cases: string[][] = [
      ['step', '--dir', dir, '--count', '1'],
      ['submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2())],
      ['receipt', '--dir', dir, '--as', 'pA', '--key', 'k1'],
      ['observe', '--dir', dir, '--as', 'pA'],
      ['inspect', '--dir', dir],
      ['inspect', '--dir', dir, '--at-commit', '1'],
      ['metrics', '--dir', dir],
      ['snapshot', '--dir', dir, '--out', join(tempDir(), 's2.json')],
      ['archive', '--dir', dir, '--out', join(tempDir(), 'a2')],
      ['replay', '--dir', dir],
      ['verify', '--dir', dir],
      ['run', '--dir', dir, '--interval-ms', '1000'],
      ['restore', '--archive', archive, '--into', join(tempDir(), 'restored')],
      ['replay', '--archive', archive],
      ['verify', '--archive', archive],
      ['replay', '--dir', v2, '--from-snapshot', snapshot], // a v1 restore point offered to a v2 world
    ];
    for (const args of cases) {
      const out = await expectExit(4, 'UNSUPPORTED_VERSION', ...args);
      expect(out['retryable'], args.join(' ')).toBe(false);
    }
    // principal-facing commands name the reason and nothing else
    expect(await expectExit(4, 'UNSUPPORTED_VERSION', 'observe', '--dir', dir, '--as', 'pA')).toEqual({
      code: 'UNSUPPORTED_VERSION',
      retryable: false,
      reason: 'UNSUPPORTED_WORLD',
    });
  });
});

describe('mw: the executable', () => {
  it('`npm run mw -- <args>` reaches the same CLI', () => {
    const r = spawnSync('npm', ['run', '--silent', 'mw', '--', 'help'], {
      cwd: new URL('../../', import.meta.url),
      encoding: 'utf8',
      shell: true,
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ code: 'OK', retryable: false });
  });

  it('prints UTF-8 JSON without numbers for world values (ticks, sequences and quantities are decimal strings)', async () => {
    const dir = join(tempDir(), 'w');
    const file = commandFiles();
    await ok('init', '--fixture', 'G1', '--dir', dir);
    const outputs = [
      await mw('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1())),
      await mw('step', '--dir', dir, '--count', '1'),
      await mw('observe', '--dir', dir, '--as', 'pA'),
      await mw('receipt', '--dir', dir, '--as', 'pA', '--key', 'k1'),
      await mw('inspect', '--dir', dir),
      await mw('replay', '--dir', dir, '--at-tick', '1'),
      await mw('verify', '--dir', dir),
    ];
    for (const o of outputs) {
      expect(o.exit).toBe(0);
      expect(() => parseStrict(o.stdout), o.stdout).not.toThrow(); // the strict parser refuses any JSON number token
    }
    expect(() => parseStrict('{"tick":1}')).toThrow();
  });
});
