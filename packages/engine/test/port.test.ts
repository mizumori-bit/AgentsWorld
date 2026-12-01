import { connect } from 'node:net';
import { basename, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { H, parseStrict } from '@mw/canon';
import {
  FakeClock,
  callPort,
  portPath,
  statusViaPort,
  stepWorld,
  submitToWorld,
  submitViaPort,
} from '../src/index.ts';
import type { WorldEngine } from '../src/index.ts';
import { G1_PARAMS, K1_TEXT, K2_TEXT, WORLD, initG1, openEngine, openView, req, tempDir } from './helpers.ts';

const UNAVAILABLE = { code: 'UNAVAILABLE', retryable: true };
const BUSY_LOCKED = { code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED' };
const NOT_AVAILABLE = { code: 'NOT_AVAILABLE', retryable: false };
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const COMBINING_ACUTE = String.fromCharCode(0x301);
const BOM = String.fromCharCode(0xfeff);

/** A running world whose pulses are under test control, with the real request port open. */
async function runningWorld(): Promise<{ dir: string; engine: WorldEngine; clock: FakeClock }> {
  const clock = new FakeClock();
  const dir = initG1();
  const engine = openEngine(dir, { clock });
  await engine.run({ intervalMs: 1000 });
  return { dir, engine, clock };
}

/** One raw line in, one raw line out. */
function rawExchange(dir: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(portPath(dir));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(line));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.includes('\n')) {
        socket.destroy();
        resolve(buffer);
      }
    });
    socket.on('error', reject);
  });
}

describe('port address', () => {
  it('is the same for every spelling of the directory and different for different worlds', () => {
    const dir = tempDir();
    const other = tempDir();
    const address = portPath(dir);
    expect(portPath(`${dir}${process.platform === 'win32' ? '\\' : '/'}`)).toBe(address);
    expect(portPath(join(dir, '..', basename(dir)))).toBe(address);
    expect(portPath(relative(process.cwd(), dir) || '.')).toBe(address);
    expect(portPath(other)).not.toBe(address);
    if (process.platform === 'win32') {
      expect(address).toMatch(/^\\\\\.\\pipe\\mw-[0-9a-f]{16}$/);
      expect(portPath(dir.toUpperCase())).toBe(address);
      expect(portPath(dir.toLowerCase())).toBe(address);
    } else {
      expect(address.endsWith('/mw.sock')).toBe(true);
    }
  });
});

describe('request port of a running world (architecture §4.2)', () => {
  it('submit and status through the port; a second writer is impossible, so one-shot commands are forwarded', async () => {
    const { dir, engine, clock } = await runningWorld();
    const accepted = await submitViaPort(dir, req('pA', utf8(K1_TEXT)));
    expect(accepted).toMatchObject({ code: 'ACCEPTED', retryable: false, receipt: { key: 'k1', principalSeq: '1', eligibleTick: '1' } });
    expect(await submitViaPort(dir, req('pA', utf8(K1_TEXT)))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1' } });
    expect(await submitViaPort(dir, req('pA', utf8(K1_TEXT.replace('"qty":"3"', '"qty":"9"'))))).toEqual({ code: 'KEY_REUSED', retryable: false });
    expect(await submitViaPort(dir, req('pB', utf8(K1_TEXT)))).toEqual(NOT_AVAILABLE);
    expect(await submitViaPort(dir, req('pA', utf8(K2_TEXT), 'w-other'))).toEqual(NOT_AVAILABLE);

    // the CLI path: this process cannot become the writer, so the request goes to the port
    expect(await submitToWorld(dir, req('pA', utf8(K2_TEXT)), { fault: null })).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });
    // step is never forwarded: the writer lock is taken, BUSY while the world runs
    expect(await stepWorld(dir, 1, { fault: null })).toEqual({ ...BUSY_LOCKED, ticks: '0', tickBefore: '0', tickAfter: '0' });
    expect(engine.head()).toMatchObject({ tick: '0', lastAccept: '2' });

    // the submitted commands execute on the next pulse
    clock.advance(1000);
    const view = openView(dir);
    expect(view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k1' })).toMatchObject({ receipt: { status: 'waiting', pc: '1', deltaCount: '1' } });
    expect(view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k2' })).toMatchObject({ receipt: { status: 'failed', reason: 'INSUFFICIENT' } });

    const status = await statusViaPort(dir, WORLD);
    expect(status).toMatchObject({
      code: 'OK',
      worldId: WORLD,
      running: true,
      intervalMs: 1000,
      closed: false,
      accepts: 2,
      head: engine.head(),
      runner: { ticks: 1, halted: false },
      unicode: { recorded: process.versions.unicode, runtime: process.versions.unicode },
      sqlite: { driver: 'better-sqlite3' },
    });
    expect(await statusViaPort(dir, 'w-other')).toEqual(NOT_AVAILABLE);

    await engine.stop();
    // no port, no forwarding: the lock is still held by the (stopped) engine in this process
    expect(await submitViaPort(dir, req('pA', utf8(K1_TEXT)), { timeoutMs: 2000 })).toEqual(UNAVAILABLE);
    expect(await statusViaPort(dir, WORLD, { timeoutMs: 2000 })).toEqual(UNAVAILABLE);
    // the one-shot path knows why: somebody holds the writer lock and nothing was sent
    expect(await submitToWorld(dir, req('pA', utf8(K1_TEXT)), { fault: null, timeoutMs: 2000 })).toEqual(BUSY_LOCKED);
    engine.close();
    expect(await submitToWorld(dir, req('pA', utf8(K1_TEXT)), { fault: null })).toMatchObject({ code: 'DUPLICATE' });
  });

  it('AC-05: the same key sent at the same time by two callers is accepted once', async () => {
    const { dir, engine } = await runningWorld();
    const answers = await Promise.all([
      submitViaPort(dir, req('pA', utf8(K1_TEXT))),
      submitViaPort(dir, req('pA', utf8(K1_TEXT))),
      submitViaPort(dir, req('pA', K1_TEXT)), // a third caller holding text instead of bytes
      submitToWorld(dir, req('pA', utf8(K1_TEXT)), { fault: null }),
    ]);
    expect(answers.map((a) => a.code).sort()).toEqual(['ACCEPTED', 'DUPLICATE', 'DUPLICATE', 'DUPLICATE']);
    expect(new Set(answers.map((a) => ('receipt' in a ? a.receipt.principalSeq : '?')))).toEqual(new Set(['1']));
    expect(engine.head()).toMatchObject({ commitNo: '1', lastAccept: '1', enqueueSeq: '1' });
  });

  it('a client that vanishes before the answer does not undo or duplicate its command', async () => {
    const { dir, engine } = await runningWorld();
    const body = Buffer.from(K1_TEXT, 'utf8').toString('base64');
    await new Promise<void>((resolve, reject) => {
      const socket = connect(portPath(dir));
      socket.on('error', reject);
      socket.on('connect', () => {
        socket.write(`${JSON.stringify({ id: 'x', op: 'submit', worldId: WORLD, principalId: 'pA', bodyB64: body })}\n`, () => {
          socket.destroy(); // gone before reading the response
          resolve();
        });
      });
    });
    await engine.whenIdle();
    // whether or not the request made it before the hang-up, re-sending yields exactly one acceptance
    const again = await submitViaPort(dir, req('pA', utf8(K1_TEXT)));
    expect(['ACCEPTED', 'DUPLICATE']).toContain(again.code);
    expect(again).toMatchObject({ receipt: { principalSeq: '1' } });
    expect(engine.head()).toMatchObject({ commitNo: '1', lastAccept: '1' });
  });
});

describe('raw command bytes cross the port unchanged', () => {
  it('core sees through the port exactly what it sees directly', async () => {
    const { dir } = await runningWorld();
    // the control: an identical world, fed directly
    const direct = openEngine(initG1());

    const spaced = `\n {"key" : "k1", "plan":[{"ops":[{"qty":"3","to":"B","kind":"TRANSFER","resource":"grain"}],"after":"0"},\t{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}],\r\n"schema":"command-v1","expiresTick":"9","actor":"A"}  `;
    const nfd = K2_TEXT.replace('"key":"k2"', `"key":"ke${COMBINING_ACUTE}"`); // e + combining acute: not NFC, must not be "fixed" in transit
    const escaped = K2_TEXT.replace('"key":"k2"', '"key":"k\\u0032"'); // an escape that decodes to "k2": a different byte string, the same command
    const cases: { name: string; body: Uint8Array | string }[] = [
      { name: 'whitespace and key order', body: utf8(spaced) },
      { name: 'escaped key', body: utf8(escaped) },
      { name: 'same command, plain bytes (duplicate of the escaped one)', body: utf8(K2_TEXT) },
      { name: 'invalid UTF-8', body: new Uint8Array([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x7d]) },
      { name: 'overlong / truncated sequence', body: new Uint8Array([0xe3, 0x81]) },
      { name: 'byte order mark', body: new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(K1_TEXT)]) },
      { name: 'not NFC', body: utf8(nfd) },
      { name: 'NUL byte', body: new Uint8Array([...utf8(K1_TEXT), 0x00]) },
      { name: 'number token', body: utf8(K1_TEXT.replace('"expiresTick":"9"', '"expiresTick":9')) },
      { name: 'duplicate key', body: utf8(K1_TEXT.replace('{"schema"', '{"key":"k1","schema"')) },
      { name: 'empty', body: new Uint8Array(0) },
      { name: 'exactly maxCommandBytes of padding + 1', body: utf8(K1_TEXT + ' '.repeat(Number(G1_PARAMS.limits.maxCommandBytes) - K1_TEXT.length + 1)) },
      { name: 'text with a lone surrogate', body: `{"schema":"cancel-v2","key":"\ud800","targetKey":"k1"}` },
      { name: 'text with a BOM', body: `${BOM}${K1_TEXT}` },
      { name: 'text, non-ASCII', body: `{"schema":"cancel-v2","key":"é漢","targetKey":"k1"}` },
    ];
    for (const c of cases) {
      const viaPort = await submitViaPort(dir, req('pA', c.body));
      const expected = direct.accept(req('pA', c.body));
      expect(viaPort, c.name).toEqual(expected);
    }
    // the reordered, re-spaced body is the §7 command: same digest as the canonical text
    const receipt = openView(dir).receipt({ worldId: WORLD, principalId: 'pA', key: 'k1' });
    expect(receipt).toMatchObject({ receipt: { payloadDigest: H('request-v1', parseStrict(K1_TEXT)) } });
    expect(receipt).toMatchObject({ receipt: { payloadDigest: '5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9' } });
    // and the two worlds went through the same history
    expect((await statusViaPort(dir, WORLD)) as object).toMatchObject({ head: direct.head() });
    expect(direct.head()).toMatchObject({ lastAccept: '2' });
  });
});

describe('malformed traffic', () => {
  it('is answered with INVALID_DECLARATION and never reaches the world', async () => {
    const { dir, engine } = await runningWorld();
    const bad = { code: 'INVALID_DECLARATION', retryable: false, detail: 'malformed port request' };
    const b64 = Buffer.from(K1_TEXT, 'utf8').toString('base64');
    const submit = { op: 'submit', worldId: WORLD, principalId: 'pA' };
    for (const message of [
      { op: 'shutdown', worldId: WORLD },
      { op: 'step', worldId: WORLD, count: '5' },
      { op: 'status' },
      { ...submit },
      { ...submit, bodyB64: `${b64.slice(0, -2)}*=` },
      { ...submit, bodyB64: b64.slice(0, -1) }, // not a multiple of four
      { ...submit, bodyB64: b64, bodyText: K1_TEXT },
      { ...submit, bodyB64: 7 },
      { ...submit, principalId: null, bodyB64: b64 },
      { op: 'submit', worldId: 5, principalId: 'pA', bodyB64: b64 },
    ]) {
      expect(await callPort(dir, message), JSON.stringify(message)).toEqual(bad);
    }
    expect(JSON.parse(await rawExchange(dir, 'this is not json\n'))).toEqual({ id: null, result: bad });
    expect(JSON.parse(await rawExchange(dir, '[1,2,3]\n'))).toEqual({ id: null, result: bad });
    expect(JSON.parse(await rawExchange(dir, '{"id":"q","op":"status","worldId":"w-other"}\n'))).toEqual({ id: 'q', result: NOT_AVAILABLE });
    expect(engine.head().commitNo).toBe('0');
    // the port still works
    expect(await submitViaPort(dir, req('pA', utf8(K1_TEXT)))).toMatchObject({ code: 'ACCEPTED' });
  });

  it('nobody listening: UNAVAILABLE, promptly', async () => {
    const dir = initG1();
    const started = Date.now();
    expect(await submitViaPort(dir, req('pA', utf8(K1_TEXT)))).toEqual(UNAVAILABLE);
    expect(await statusViaPort(dir, WORLD)).toEqual(UNAVAILABLE);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
