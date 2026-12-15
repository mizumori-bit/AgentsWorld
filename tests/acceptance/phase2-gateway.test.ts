// Phase 2 M2: the Muse gateway over MCP, driven through `mw` exactly as an operator and a Muse
// would (phase2-gateway §1–§5): `mw muse invite`, `mw serve` (writer or attached), the SDK client.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS, eventually, mw, mwSpawn, ok, tempDir } from './helpers.ts';
import { answerOf, expectPrincipalFacing, moveCommand, museClient, passableNeighbour, rawCall } from './phase2-helpers.ts';

const slow = { timeout: SLOW_TEST_TIMEOUT_MS };

async function g2World(): Promise<string> {
  const dir = join(tempDir('mw-p2-'), 'world');
  await ok('init', '--fixture', 'G2', '--dir', dir);
  return dir;
}

async function serveChild(...args: string[]): Promise<{ url: string; doc: Record<string, any>; child: ReturnType<typeof mwSpawn> }> {
  const child = mwSpawn('serve', ...args);
  const line = await child.waitForLine((l) => l.startsWith('{'), 60_000);
  const doc = JSON.parse(line) as Record<string, any>;
  expect(doc, child.stderr()).toMatchObject({ code: 'OK', serving: true });
  return { url: doc['url'] as string, doc, child };
}

describe('mw serve: a Muse lives through its body (G2: pA steers n/0/0)', slow, () => {
  it('invite → register (once) → get_self / observe / rules → act, re-sent without acting twice; answers are principal-facing', async () => {
    const dir = await g2World();
    const invited = await ok('muse', 'invite', '--dir', dir, '--principal', 'pA', '--label', 'test muse');
    expect(invited).toMatchObject({ code: 'OK', muse: expect.any(String), registrationCode: expect.stringMatching(/^mwc_/), principal: 'pA' });
    expect((await mw('muse', 'invite', '--dir', dir, '--principal', 'nobody')).exit).toBe(2);

    const { url, doc } = await serveChild('--dir', dir, '--interval-ms', '50');
    expect(doc).toMatchObject({ mode: 'writer', intervalMs: 50, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) });

    const anon = await museClient(url);
    const tools = (await anon.client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      'accept_contract',
      'act',
      'cancel',
      'decline_org',
      'forget',
      'found_org',
      'fulfil',
      'get_contract',
      'get_definition',
      'get_experience',
      'get_invention',
      'get_org',
      'get_proposal',
      'get_research',
      'get_self',
      'invent',
      'join_org',
      'leave_org',
      'list_contracts',
      'list_orgs',
      'observe',
      'offer_contract',
      'poll',
      'propose',
      'register',
      'revoke_grant',
      'rules',
      'say',
      'set_attention',
      'set_routine',
      'vote',
      'withdraw_contract',
    ]);
    expect(await anon.call('get_self')).toEqual({ code: 'UNAUTHORIZED', retryable: false });
    const reg = await anon.call('register', { code: invited['registrationCode'] });
    expect(reg).toMatchObject({ code: 'OK', token: expect.stringMatching(/^mwt_/) });
    expect(await anon.call('register', { code: invited['registrationCode'] })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });

    const muse = await museClient(url, reg['token']);
    const self = await muse.call('get_self');
    expect(self).toMatchObject({ code: 'OK', retryable: false, self: { actorId: 'n/0/0', home: 's/0', liveOrders: [] } });
    expect(Object.keys(self['self'].balances)).toEqual(['coin', 'grain', 'ore', 'tools', 'wood']);
    const seen = await muse.call('observe');
    expect(seen).toMatchObject({ code: 'OK', view: { actorId: 'n/0/0', position: self['self'].position } });
    // the sight window, compact: rows of terrain letters and passability around the body (the map only on request)
    const cells = seen['view'].cells as { x: string; y: string; width: string; height: string; terrain: string[]; passable: string[] };
    const R = 6; // G2 sightRadius
    expect(Number(cells.width)).toBeLessThanOrEqual(2 * R + 1);
    expect(cells.terrain).toHaveLength(Number(cells.height));
    expect(cells.terrain.every((row) => /^[wpfhm]+$/.test(row) && row.length === Number(cells.width))).toBe(true);
    expect(cells.passable.every((row) => /^[01]+$/.test(row) && row.length === Number(cells.width))).toBe(true);
    const me = self['self'].position as { x: string; y: string };
    expect(Number(me.x) - Number(cells.x)).toBeLessThanOrEqual(R);
    expect(Number(me.y) - Number(cells.y)).toBeLessThanOrEqual(R);
    expect(seen['view'].map).toBeUndefined();
    expect((await muse.call('observe', { map: true }))['view'].map).toMatchObject({ width: '48', height: '32' });
    expect((await muse.call('rules', { topic: 'commands' }))['text']).toContain('command-v1');
    // this gateway runs the world: the overview gives the real-time pace (144 ticks of 50 ms: 7.2 seconds a day)
    expect((await muse.call('rules'))['text']).toContain('one tick about every 50 ms; a day is about 7.2 seconds');

    // act: one step to a passable neighbour; the same body again is a DUPLICATE with the same receipt
    const { x, y } = self['self'].position as { x: string; y: string };
    const to = passableNeighbour(seen['view'], x, y);
    const body = moveCommand('step-1', 'n/0/0', to.x, to.y, String(Number(seen['tick']) + 500));
    const first = await muse.call('act', { command: body });
    expect(first).toMatchObject({ code: 'ACCEPTED', receipt: { key: 'step-1', principalSeq: '1' } });
    const again = await muse.call('act', { command: body });
    expect(again).toMatchObject({ code: 'DUPLICATE', receipt: { key: 'step-1', principalSeq: '1' } });
    const moved = await eventually(async () => {
      const r = await muse.call('get_self');
      if (r['self'].liveOrders.length !== 0) throw new Error('still live');
      return r;
    }, 30_000);
    expect(moved['self'].position).toEqual(to);
    // a different body under the used key: KEY_REUSED; the world also serves the CLI meanwhile (request port)
    expect((await muse.call('act', { command: moveCommand('step-1', 'n/0/0', x, y, '999999') }))['code']).toBe('KEY_REUSED');
    expect((await mw('observe', '--dir', dir, '--as', 'pA')).out).toMatchObject({ code: 'OK', actors: [{ actorId: 'n/0/0', position: to }] });

    // nothing a principal is told carries a Head field or an internal id
    for (const name of ['get_self', 'observe']) expectPrincipalFacing((await rawCall(url, reg['token'], 90, name)).body);
    expectPrincipalFacing((await rawCall(url, reg['token'], 91, 'act', { command: body })).body);
  });

  it('a lost answer: the act is re-sent and the world has it once; a new connection with the same token just works', async () => {
    const dir = await g2World();
    const { registrationCode } = await ok('muse', 'invite', '--dir', dir, '--principal', 'pA');
    const { url } = await serveChild('--dir', dir, '--interval-ms', '50');
    const token = (await (await museClient(url)).call('register', { code: registrationCode }))['token'] as string;
    const self = await (await museClient(url, token)).call('get_self');
    const body = moveCommand('lost-1', 'n/0/0', self['self'].position.x, self['self'].position.y, '999999'); // a zero-length move: fails, but is accepted
    // the request goes out, the answer is never read (the connection is dropped)
    const abort = new AbortController();
    const lost = rawCall(url, token, 1, 'act', { command: body }, abort.signal);
    setTimeout(() => {
      abort.abort();
    }, 5);
    await lost.catch(() => undefined);
    // a fresh connection (stateless: nothing to resume) re-sends the same body
    const again = await (await museClient(url, token)).call('act', { command: body });
    expect(['ACCEPTED', 'DUPLICATE']).toContain(again['code']);
    expect(again['receipt']).toMatchObject({ key: 'lost-1', principalSeq: '1' });
    expect((await (await museClient(url, token)).call('act', { command: body }))['code']).toBe('DUPLICATE');
    // exactly one acceptance: the next key is the principal's second
    const next = await (await museClient(url, token)).call('act', { command: body.replace('lost-1', 'lost-2') });
    expect(next).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });
  });

  it('exactly one writer: beside a running world (mw run) the gateway attaches to its request port; a second serve attaches to the first', async () => {
    const dir = await g2World();
    const { registrationCode } = await ok('muse', 'invite', '--dir', dir, '--principal', 'pA');
    expect((await mw('serve', '--dir', dir, '--mode', 'attach')).out).toMatchObject({ code: 'BUSY', retryable: true }); // nothing to attach to
    const run = mwSpawn('run', '--dir', dir, '--interval-ms', '50');
    await run.waitForLine((l) => l.startsWith('{'), 60_000);
    const { url, doc } = await serveChild('--dir', dir);
    expect(doc).toMatchObject({ mode: 'attached', intervalMs: null });
    const token = (await (await museClient(url)).call('register', { code: registrationCode }))['token'] as string;
    const muse = await museClient(url, token);
    const self = await muse.call('get_self');
    expect(self).toMatchObject({ code: 'OK', self: { actorId: 'n/0/0' } });
    // attached: the real-time pace is not this gateway's to tell
    expect((await muse.call('rules', { topic: 'overview' }))['text']).toContain('how long a tick takes here is not known to this gateway');
    const seen = await muse.call('observe');
    const to = passableNeighbour(seen['view'], self['self'].position.x, self['self'].position.y);
    expect(await muse.call('act', { command: moveCommand('via-port', 'n/0/0', to.x, to.y, '999999') })).toMatchObject({ code: 'ACCEPTED' });
    await eventually(async () => {
      const r = await muse.call('get_self');
      if (r['self'].position.x !== to.x || r['self'].position.y !== to.y) throw new Error('not yet');
    }, 30_000);
    // experience through the port too: the order's end, then get_experience of the same seq
    const polled = await muse.call('poll', { max: 50 });
    expect(polled).toMatchObject({ code: 'OK', pollAfterMs: expect.any(String) });
    const done = (polled['items'] as any[]).find((i) => i.kind === 'order' && i.orderKey === 'via-port');
    expect(done).toMatchObject({ status: 'completed', routine: false, actorId: 'n/0/0' });
    expect((await muse.call('get_experience', { from: done.seq, to: done.seq }))['items']).toEqual([done]);
    // and an operator's incarnation goes through the port of the running world
    const fresh = await ok('muse', 'invite', '--dir', dir);
    expect(await ok('muse', 'incarnate', '--dir', dir, '--muse', fresh['muse'], '--settlement', 's/0')).toMatchObject({ code: 'INCARNATED' });
    // the gateway's own table is shared: a second gateway (auto mode) also attaches, with the same token valid
    const second = await serveChild('--dir', dir);
    expect(second.doc['mode']).toBe('attached');
    expect((await (await museClient(second.url, token)).call('get_self'))['code']).toBe('OK');
    expect((await (await museClient(second.url, token)).call('poll', { cursor: polled['cursor'] }))['code']).toBe('OK'); // a cursor works at any gateway of the world
    // the world is still served by `mw run` alone
    expect((await mw('step', '--dir', dir)).out).toMatchObject({ code: 'BUSY', reason: 'WRITER_LOCKED' });
  });

  it('rate limits through HTTP: BUSY with retryAfterMs at the limit; another token is unaffected', async () => {
    const dir = await g2World();
    const a = await ok('muse', 'invite', '--dir', dir, '--principal', 'pA');
    const b = await ok('muse', 'invite', '--dir', dir, '--principal', 'pB');
    const { url } = await serveChild('--dir', dir, '--interval-ms', '1000', '--read-limit', '3', '--write-limit', '1');
    const anon = await museClient(url);
    const ta = (await anon.call('register', { code: a['registrationCode'] }))['token'] as string;
    const tb = (await anon.call('register', { code: b['registrationCode'] }))['token'] as string;
    const A = await museClient(url, ta);
    const B = await museClient(url, tb);
    const codes: string[] = [];
    for (let i = 0; i < 4; i++) codes.push((await A.call('rules'))['code']);
    // three reads per minute: the fourth is refused (unless the minute just turned, which restarts the count)
    const refused = codes.indexOf('BUSY');
    expect(refused === 3 || (refused === -1 && codes.every((c) => c === 'OK'))).toBe(true);
    if (refused === 3) {
      const busy = await A.call('get_self');
      expect(busy).toMatchObject({ code: 'BUSY', retryable: true, reason: 'RATE_LIMITED' });
      expect(Number(busy['retryAfterMs'])).toBeGreaterThan(0);
      expect(Number(busy['retryAfterMs'])).toBeLessThanOrEqual(60_000);
    }
    expect((await B.call('get_self'))['code']).toBe('OK');
    // writes are counted apart: one per minute
    const w1 = await A.call('cancel', { cancel: '{"schema":"cancel-v2","key":"c1","targetKey":"none"}' });
    expect(w1['code']).not.toBe('BUSY');
    const w2 = await A.call('cancel', { cancel: '{"schema":"cancel-v2","key":"c2","targetKey":"none"}' });
    if (w2['code'] === 'BUSY') expect(w2['reason']).toBe('RATE_LIMITED');
  });

  it('authentication: no token, a forged token, a used code; a Muse without a principal is NOT_INCARNATE', async () => {
    const dir = await g2World();
    const bare = await ok('muse', 'invite', '--dir', dir);
    expect(bare['principal']).toBeNull();
    const { url } = await serveChild('--dir', dir, '--interval-ms', '1000');
    const anon = await museClient(url);
    const token = (await anon.call('register', { code: bare['registrationCode'] }))['token'] as string;
    expect(await anon.call('register', { code: bare['registrationCode'] })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await anon.call('observe')).toEqual({ code: 'UNAUTHORIZED', retryable: false });
    expect(await (await museClient(url, `${token}x`)).call('observe')).toEqual({ code: 'UNAUTHORIZED', retryable: false });
    const unbound = await museClient(url, token);
    for (const name of ['get_self', 'observe']) expect(await unbound.call(name)).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    expect(await unbound.call('act', { command: '{}' })).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    expect((await unbound.call('rules'))['code']).toBe('OK');
    // the HTTP layer refuses a foreign Host (DNS rebinding) and other paths
    const port = new URL(url).port;
    expect((await fetch(`http://127.0.0.1:${port}/other`, { method: 'POST' })).status).toBe(404);
    expect(answerOf((await rawCall(url, null, 1, 'observe')).body)).toEqual({ code: 'UNAUTHORIZED', retryable: false });
  });
});
