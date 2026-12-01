// The request port under load and abuse (architecture §11, spec §5.6 "受付は有界"):
// one request per connection at a time, a bounded number of connections, over-long
// lines answered instead of dropped, and a flood that cannot starve anybody else.
//
// The full-size reproduction of the review finding (400 000 lines at once) is slow;
// it runs only with MW_SLOW_TESTS=1.
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { FakeClock, MAX_LINE, callPort, portPath, statusViaPort, submitToWorld, submitViaPort } from '../src/index.ts';
import type { StatusResponse } from '../src/index.ts';
import { K1_TEXT, WORLD, WORLD_CHILD, initG1, onCleanup, openEngine, req, spawnTs } from './helpers.ts';
import type { Child } from './helpers.ts';

const SLOW = process.env['MW_SLOW_TESTS'] === '1';
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const K1_LONG = K1_TEXT.replace('"expiresTick":"9"', '"expiresTick":"100000"');
const OVERSIZED = { code: 'INVALID_DECLARATION', retryable: false, detail: 'raw body exceeds maxCommandBytes' };

type Answer = { id: string | null; result: Record<string, unknown> };

/** A raw port client: writes whatever it is given and collects the answer lines. */
async function rawClient(dir: string): Promise<{ socket: Socket; answers: Answer[]; waitFor: (n: number, timeoutMs?: number) => Promise<Answer[]> }> {
  const socket = connect(portPath(dir));
  onCleanup(() => {
    socket.destroy();
  });
  const answers: Answer[] = [];
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
      answers.push(JSON.parse(buffer.slice(0, nl)) as Answer);
      buffer = buffer.slice(nl + 1);
    }
  });
  socket.on('error', () => {
    // asserted through the answers
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const waitFor = async (n: number, timeoutMs = 5000): Promise<Answer[]> => {
    const deadline = Date.now() + timeoutMs;
    while (answers.length < n) {
      if (Date.now() > deadline) throw new Error(`only ${String(answers.length)} of ${String(n)} answers; closed=${String(socket.destroyed)}`);
      await sleep(5);
    }
    return answers.slice(0, n);
  };
  return { socket, answers, waitFor };
}

async function within<T>(timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (Date.now() > deadline) throw e;
      await sleep(20);
    }
  }
}

async function runningWorld(options: { maxConnections?: number } = {}): Promise<{ dir: string; engine: ReturnType<typeof openEngine> }> {
  const dir = initG1();
  const engine = openEngine(dir, { clock: new FakeClock() });
  await engine.run({ intervalMs: 1000, ...options });
  return { dir, engine };
}

function submitLine(id: string, principalId: string, body: string): string {
  return JSON.stringify({ id, op: 'submit', worldId: WORLD, principalId, bodyB64: Buffer.from(body, 'utf8').toString('base64') });
}

describe('one request per connection at a time', () => {
  it('lines sent at once are answered in order, and the accept queue never holds more than one of them', async () => {
    const { dir, engine } = await runningWorld();
    const client = await rawClient(dir);
    const n = 20;
    let maxQueue = 0;
    let sampling = true;
    const sample = (): void => {
      const s = engine.status();
      if (s.code === 'OK') maxQueue = Math.max(maxQueue, s.queueLength);
      if (sampling) setImmediate(sample);
    };
    sample();
    client.socket.write(
      Array.from({ length: n }, (_, i) => `${submitLine(String(i), 'pNobody', `{"schema":"cancel-v2","key":"c${String(i)}","targetKey":"k1"}`)}\n`).join(''),
    );
    const answers = await client.waitFor(n);
    sampling = false;
    expect(answers.map((a) => a.id)).toEqual(Array.from({ length: n }, (_, i) => String(i)));
    expect(answers.every((a) => a.result['code'] === 'NOT_AVAILABLE')).toBe(true);
    expect(maxQueue).toBeLessThanOrEqual(1);
  });
});

describe('connections beyond the cap', () => {
  it('are refused with a JSON BUSY, and served again once a connection closed', async () => {
    const { dir } = await runningWorld({ maxConnections: 2 });
    const held = [await rawClient(dir), await rawClient(dir)];
    for (const [i, c] of held.entries()) {
      c.socket.write(`${JSON.stringify({ id: `h${String(i)}`, op: 'status', worldId: WORLD })}\n`);
      expect((await c.waitFor(1))[0]).toMatchObject({ id: `h${String(i)}`, result: { code: 'OK' } });
    }
    const busy = { code: 'BUSY', retryable: true, reason: 'TOO_MANY_CONNECTIONS' };
    expect(await callPort(dir, { op: 'status', worldId: WORLD })).toEqual(busy);
    expect(await submitViaPort(dir, req('pA', utf8(K1_TEXT)))).toEqual(busy);
    held[0]!.socket.destroy();
    expect(await within(5000, async () => {
      const r = await callPort(dir, { op: 'status', worldId: WORLD });
      if ((r as { code: string }).code !== 'OK') throw new Error(JSON.stringify(r));
      return r;
    })).toMatchObject({ code: 'OK', worldId: WORLD });
  });
});

describe('over-long input', () => {
  it('an over-long request line is answered with a refusal; the connection stays usable', async () => {
    const { dir, engine } = await runningWorld();
    const client = await rawClient(dir);
    client.socket.write(`${'x'.repeat(MAX_LINE + 100)}\n${JSON.stringify({ id: 'after', op: 'status', worldId: WORLD })}\n`);
    const [first, second] = await client.waitFor(2);
    expect(first).toEqual({ id: null, result: { code: 'INVALID_DECLARATION', retryable: false, detail: 'request line too long' } });
    expect(second).toMatchObject({ id: 'after', result: { code: 'OK', head: engine.head() } });
  });

  it('an oversized command is INVALID_DECLARATION through the port as well, never UNAVAILABLE', async () => {
    const { dir, engine } = await runningWorld();
    const control = openEngine(initG1()); // the same world, not running: the answer to match
    const big = utf8(`{"schema":"command-v1","key":"big","pad":"${'x'.repeat(900_000)}"}`);
    expect(control.accept(req('pA', big))).toEqual(OVERSIZED);
    // the one-shot path checks the world's maxCommandBytes before sending anything
    expect(await submitToWorld(dir, req('pA', big), { fault: null })).toEqual(OVERSIZED);
    // text is measured as UTF-8 bytes, like core does: 4097 × 2 bytes > 8192
    expect(await submitToWorld(dir, req('pA', 'é'.repeat(4097)), { fault: null })).toEqual(control.accept(req('pA', 'é'.repeat(4097))));
    // a client that sends it anyway gets an answer line, not a dropped connection
    expect(await submitViaPort(dir, req('pA', big))).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
    // one byte over the limit, well within a line: the world's own answer
    const justOver = utf8(K1_TEXT + ' '.repeat(8192 - K1_TEXT.length + 1));
    expect(await submitViaPort(dir, req('pA', justOver))).toEqual(OVERSIZED);
    expect(engine.head().commitNo).toBe('0');
    // and the port still serves
    expect(await submitToWorld(dir, req('pA', utf8(K1_TEXT)), { fault: null })).toMatchObject({ code: 'ACCEPTED' });
  });
});

// ---------------------------------------------------------------------------
// floods against a world running in another process on the real clock
// ---------------------------------------------------------------------------

/** Resident set size of the world process, in bytes. */
async function rssOf(child: Child): Promise<number> {
  const count = (): number => child.lines.filter((l) => l.startsWith('rss ')).length;
  const before = count();
  child.send('rss');
  const deadline = Date.now() + 10_000;
  while (count() === before) {
    if (Date.now() > deadline) throw new Error('the world process did not report its memory');
    await sleep(10);
  }
  return Number(child.lines.filter((l) => l.startsWith('rss ')).at(-1)!.slice(4));
}

const FLOOD_LINE = `${submitLine('x', 'pNobody', '{"schema":"cancel-v2","key":"zz","targetKey":"k424242"}')}\n`;

/** One connection that writes submit lines and never reads an answer. `lines` = Infinity: keep the pipe full until stopped. */
async function flood(dir: string, lines: number): Promise<() => void> {
  const socket = connect(portPath(dir));
  socket.on('error', () => {
    // the world may cut a client that never reads; that is allowed
  });
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  const chunk = FLOOD_LINE.repeat(1000);
  let stopped = false;
  if (Number.isFinite(lines)) {
    for (let sent = 0; sent < lines; sent += 1000) socket.write(chunk); // all at once, like the review's reproduction
  } else {
    const pump = (): void => {
      if (stopped || socket.destroyed) return;
      while (socket.writableLength < 4 * 2 ** 20) socket.write(chunk);
      setTimeout(pump, 5);
    };
    pump();
  }
  return () => {
    stopped = true;
    socket.destroy();
  };
}

async function floodScenario(lines: number, floodMs: number): Promise<void> {
  const intervalMs = 100;
  const dir = initG1();
  const child = spawnTs(WORLD_CHILD, ['run', dir, String(intervalMs)]);
  await child.waitForLine((l) => l === 'ready');
  const rssBefore = await rssOf(child);
  const before = (await statusViaPort(dir, WORLD)) as Extract<StatusResponse, { code: 'OK' }>;
  const startedAt = Date.now();
  const stop = await flood(dir, lines);
  onCleanup(stop);
  await sleep(floodMs);

  // a legitimate client on another connection, while the flood goes on
  const t = Date.now();
  const legit = await submitViaPort(dir, req('pA', utf8(K1_LONG)), { timeoutMs: 10_000 });
  const latencyMs = Date.now() - t;
  const status = await statusViaPort(dir, WORLD, { timeoutMs: 10_000 });
  const elapsedMs = Date.now() - startedAt;
  const rssAfter = await rssOf(child);
  stop();

  expect(legit).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '1' } });
  // "a tick or two": generous for a loaded test machine, far below what an unbounded queue gives
  expect(latencyMs).toBeLessThan(10 * intervalMs);
  expect(status.code).toBe('OK');
  if (status.code !== 'OK' || status.runner === null || before.runner === null) return;
  expect(status.queueLength).toBeLessThanOrEqual(64);
  // the tick loop stayed on cadence: no pulse was served very late, and ticks kept coming
  expect(status.runner.maxLagMs).toBeLessThan(10 * intervalMs);
  expect(status.runner.ticks - before.runner.ticks).toBeGreaterThanOrEqual(Math.floor(elapsedMs / intervalMs / 2));
  // the world did not buffer the flood
  expect(rssAfter - rssBefore).toBeLessThan(100 * 2 ** 20);
}

describe('a flood on one connection', () => {
  it('does not delay another connection, the tick cadence or the memory of the world', async () => {
    await floodScenario(Infinity, 2000);
  });

  it.skipIf(!SLOW)('400 000 lines written at once (the review reproduction; MW_SLOW_TESTS=1)', async () => {
    await floodScenario(400_000, 9000);
  }, 120_000);
});
