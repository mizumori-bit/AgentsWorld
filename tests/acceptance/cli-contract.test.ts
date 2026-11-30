// The output and exit-value contract of `mw` (spec §7): one JSON document per command;
// 0 done, 2 invalid request or access refusal, 3 temporarily unavailable, 4 verification failure.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { betterSqlite3Driver } from '@mw/store-sqlite';
import { G1_PARAMS, G1_SEED, commandFiles, k1, k2, mw, ok, tempDir, transferCommand } from './helpers.ts';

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

describe('mw: completed requests (exit 0), temporary refusals (exit 3), verification failures (exit 4)', () => {
  it('a receipt of a failed order is exit 0; BUSY is exit 3 with a retry tick', async () => {
    const dir = join(tempDir(), 'w');
    const file = commandFiles();
    const params = file('params', JSON.stringify({ ...G1_PARAMS, limits: { ...G1_PARAMS.limits, maxAdmissionsPerTick: '1' } }));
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
      await expectExit(4, 'CORRUPT_HISTORY', ...args);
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
