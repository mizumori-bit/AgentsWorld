// `mw muse call poll --cursor-file F` (phase2-trial-2 §3): the CLI keeps the reading position in F.
// F's cursor is sent when F exists; the cursor of an OK answer replaces F only after the answer was
// printed; on any failure F stays as it was. A process killed after the gateway answered but before
// F was written leaves F as it was, and the next call reads the same page again.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { WorldEngine, initWorld } from '@mw/engine';
import { EngineLink, GatewayStore, MuseGateway, serveGateway } from '@mw/mcp';
import { SLOW_TEST_TIMEOUT_MS, mw, onCleanup, tempDir } from './helpers.ts';
import { answerOf, rawCall } from './phase2-helpers.ts';

const SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url)));
const MW_BIN = fileURLToPath(new URL('../../apps/mw/bin/mw.mjs', import.meta.url));
const NOBODY = 'http://127.0.0.1:9/mcp';
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

type Setup = { url: string; dir: string; tokenFile: string; pollArgs: (max: number) => string };

/** A world with 20 routine utterances of pA's body to read, its gateway, and pA's token in a file. */
async function world(): Promise<Setup> {
  const dir = tempDir('mw-cursor-file-');
  const worldDir = join(dir, 'world');
  initWorld(worldDir, { seed: SEED, params: PARAMS });
  const engine = WorldEngine.open(worldDir, { fault: null });
  const store = GatewayStore.open(worldDir, engine.worldId);
  const gw = new MuseGateway({ link: new EngineLink(engine), store, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
  const server = await serveGateway(gw);
  onCleanup(async () => {
    await server.close();
    gw.close();
    store.close();
    engine.close();
  });
  const { code } = store.invite({ nowMs: 0, principalId: 'pA' });
  const token = answerOf((await rawCall(server.url, null, 1, 'register', { code })).body)['token'] as string;
  const routine = { plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: b64('tick') }] }], maxRuns: '20', untilTick: '10000', stopIfHungerAtLeast: '50', everyTicks: '1', stopAfterFailures: '3' };
  expect(answerOf((await rawCall(server.url, token, 2, 'set_routine', { key: 'r1', routine })).body)['code']).toBe('ACCEPTED');
  engine.step(40);
  const tokenFile = join(dir, 'muse.token');
  writeFileSync(tokenFile, `${token}\n`);
  const pollArgs = (max: number): string => {
    const file = join(dir, `poll-${String(max)}.json`);
    writeFileSync(file, JSON.stringify({ max: String(max) }));
    return file;
  };
  return { url: server.url, dir, tokenFile, pollArgs };
}

const seqs = (a: Record<string, unknown>): number[] => (a['items'] as { seq: string }[]).map((i) => Number(i.seq));
const contents = (file: string): string => readFileSync(file, 'utf8');

describe('mw muse call poll --cursor-file', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('F carries the reading on from call to call; refusals and failures leave it as it was', async () => {
    const { url, dir, tokenFile, pollArgs } = await world();
    const F = join(dir, 'muse.cursor');
    const poll = (file: string, args = pollArgs(5), at = url) => mw('muse', 'call', '--url', at, '--token-file', tokenFile, 'poll', '--args-file', args, '--cursor-file', file);

    // no F yet: no cursor is sent; the answer's cursor becomes F (a new owner-only file)
    const first = await poll(F);
    expect(first.exit).toBe(0);
    expect(seqs(first.out)).toEqual([1, 2, 3, 4, 5]);
    expect(contents(F)).toBe(`${String(first.out['cursor'])}\n`);
    if (process.platform !== 'win32') expect(statSync(F).mode & 0o777).toBe(0o600);

    // each call goes on where the last one ended: nothing lost, nothing twice
    const received = [...seqs(first.out)];
    for (let page = first.out; page['more'] === true; ) {
      const r = await poll(F);
      expect(r.exit).toBe(0);
      page = r.out;
      received.push(...seqs(page));
      expect(contents(F)).toBe(`${String(page['cursor'])}\n`);
    }
    expect(received).toEqual(Array.from({ length: received.length }, (_, k) => k + 1));
    expect(received.length).toBeGreaterThanOrEqual(21); // 20 routine orders and the stop
    const end = contents(F);
    expect((await poll(F)).out).toMatchObject({ code: 'OK', items: [], more: false });
    expect(contents(F)).toBe(end);
    // only the replacement is left beside F: no temporary files
    expect(readdirSync(dir).filter((n) => n.includes('muse.cursor'))).toEqual(['muse.cursor']);

    // the gateway cannot be reached: exit 3, F as it was
    expect(await poll(F, pollArgs(5), NOBODY)).toMatchObject({ exit: 3, out: { code: 'UNAVAILABLE' } });
    expect(contents(F)).toBe(end);
    // a cursor the gateway refuses: refused, the file as it was
    const bad = join(dir, 'bad.cursor');
    writeFileSync(bad, 'mwc1.not-a-cursor\n');
    const refused = await poll(bad);
    expect(refused.exit).toBe(2);
    expect(contents(bad)).toBe('mwc1.not-a-cursor\n');

    // usage: poll only; not with a cursor in the arguments; the directory must exist; not empty
    const self = await mw('muse', 'call', '--url', url, '--token-file', tokenFile, 'get_self', '--cursor-file', F);
    expect(self).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION', detail: expect.stringContaining('poll only') } });
    const both = join(dir, 'both.json');
    writeFileSync(both, '{"cursor":"mwc1.x"}');
    expect(await poll(F, both)).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION', detail: expect.stringContaining('not both') } });
    expect(await poll(join(dir, 'missing', 'muse.cursor'))).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION', detail: expect.stringContaining('does not exist') } });
    const empty = join(dir, 'empty.cursor');
    writeFileSync(empty, '');
    expect(await poll(empty)).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION', detail: expect.stringContaining('empty') } });
    expect(contents(F)).toBe(end);
  });

  it('killed after the gateway answered, before F was written: F as it was, the next call reads the same page', async () => {
    const { url, dir, tokenFile, pollArgs } = await world();
    const F = join(dir, 'muse.cursor');
    const args = pollArgs(2);
    const first = await mw('muse', 'call', '--url', url, '--token-file', tokenFile, 'poll', '--args-file', args, '--cursor-file', F);
    expect(seqs(first.out)).toEqual([1, 2]);
    const before = contents(F);

    // a relay that passes the poll on to the gateway, takes the gateway's whole answer, and holds it
    let answered: (body: string) => void = () => undefined;
    const held = new Promise<string>((resolve) => {
      answered = resolve;
    });
    const relay = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'content-length' && k !== 'connection') headers[k] = v;
        void fetch(url, { method: 'POST', headers, body: Buffer.concat(chunks) }).then(async (r) => {
          answered(await r.text()); // the gateway has answered; the caller never gets it
          onCleanup(() => {
            res.destroy();
          });
        });
      });
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    onCleanup(() => new Promise<void>((resolve) => relay.close(() => resolve())));
    const address = relay.address();
    if (address === null || typeof address === 'string') throw new Error('no relay address');
    const relayUrl = `http://127.0.0.1:${String(address.port)}/mcp`;

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env['INIT_CWD'];
    const child = spawn(process.execPath, [MW_BIN, 'muse', 'call', '--url', relayUrl, '--token-file', tokenFile, 'poll', '--args-file', args, '--cursor-file', F], { env, windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    const lost = answerOf(await held);
    child.kill('SIGKILL');
    await exited;
    expect(stdout).toBe('');
    expect(seqs(lost)).toEqual([3, 4]);
    expect(contents(F)).toBe(before);

    // the next call sends F's cursor again: the same page, the same cursor; then F moves on
    const again = await mw('muse', 'call', '--url', url, '--token-file', tokenFile, 'poll', '--args-file', args, '--cursor-file', F);
    expect(again.exit).toBe(0);
    expect(again.out['items']).toEqual(lost['items']);
    expect(again.out['cursor']).toBe(lost['cursor']);
    expect(contents(F)).toBe(`${String(lost['cursor'])}\n`);
    expect(existsSync(F)).toBe(true);
  });
});
