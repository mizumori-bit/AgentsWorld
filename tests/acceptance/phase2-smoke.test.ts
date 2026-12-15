// End-to-end smoke test of Phase 2 M2 (phase2-gateway §5): a scripted MCP client — no LLM —
// registers, is incarnated by the operator, observes, sets its attention and a routine, goes
// silent for several world-days while the world runs on its own, then polls. It must receive the
// routine's order items and the daily items in seq order, without a gap or a repeat; re-polling
// from any earlier cursor gives the same items again; cursors of others are refused.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { statusViaPort } from '@mw/engine';
import { SLOW_TEST_TIMEOUT_MS, eventually, mw, mwSpawn, ok, tempDir } from './helpers.ts';
import { answerOf, expectPrincipalFacing, museClient, rawCall } from './phase2-helpers.ts';
import type { Answer } from './phase2-helpers.ts';

const DAY = 144;
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

async function serving(dir: string): Promise<string> {
  const child = mwSpawn('serve', '--dir', dir, '--interval-ms', '20');
  const doc = JSON.parse(await child.waitForLine((l) => l.startsWith('{'), 60_000)) as Record<string, any>;
  expect(doc, child.stderr()).toMatchObject({ code: 'OK', mode: 'writer' });
  return doc['url'] as string;
}

async function tickOf(dir: string, worldId: string): Promise<number> {
  const s = await statusViaPort(dir, worldId);
  if (s.code !== 'OK') throw new Error('no status');
  return Number(s.head.tick);
}

/** Every item from `cursor` on, page by page; the pages and their cursors. */
async function drain(call: (name: string, args?: object) => Promise<Answer>, cursor: string | undefined, max: number): Promise<{ items: any[]; cursors: string[]; pages: Answer[] }> {
  const items: any[] = [];
  const cursors: string[] = [];
  const pages: Answer[] = [];
  let c = cursor;
  for (;;) {
    const page = await call('poll', { ...(c === undefined ? {} : { cursor: c }), max });
    expect(page['code']).toBe('OK');
    pages.push(page);
    items.push(...page['items']);
    c = page['cursor'] as string;
    cursors.push(c);
    if (page['more'] !== true) return { items, cursors, pages };
  }
}

describe('Phase 2 smoke test: a scripted Muse away for days', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('register → incarnate → observe → attention + routine → silence for 3 world-days → poll: every item, in order, once', async () => {
    const log: string[] = [];
    const dir = join(tempDir('mw-smoke-'), 'world');
    const init = await ok('init', '--fixture', 'G2', '--dir', dir);
    const worldId = init['worldId'] as string;
    const one = await ok('muse', 'invite', '--dir', dir, '--label', 'scripted muse');
    const two = await ok('muse', 'invite', '--dir', dir, '--label', 'a neighbour');
    const url = await serving(dir);

    const anon = await museClient(url);
    const token = (await anon.call('register', { code: one['registrationCode'] }))['token'] as string;
    const token2 = (await anon.call('register', { code: two['registrationCode'] }))['token'] as string;
    const muse = await museClient(url, token);
    const neighbour = await museClient(url, token2);
    expect(await muse.call('get_self')).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    expect(await muse.call('poll')).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    log.push('registered two Muses; before incarnation: NOT_INCARNATE');

    // the operator incarnates both in s/2 (the world is running: through its request port)
    const inc = await ok('muse', 'incarnate', '--dir', dir, '--muse', one['muse'], '--settlement', 's/2');
    expect(inc).toMatchObject({ code: 'INCARNATED', muse: one['muse'], principal: expect.stringMatching(/^pm-[0-9a-f]{16}$/) });
    await ok('muse', 'incarnate', '--dir', dir, '--muse', two['muse'], '--settlement', 's/2');
    const twice = await mw('muse', 'incarnate', '--dir', dir, '--muse', one['muse'], '--settlement', 's/1');
    expect(twice).toMatchObject({ exit: 2, out: { code: 'ALREADY_INCARNATE' } });
    const self = await eventually(async () => {
      const r = await muse.call('get_self');
      if (r['code'] !== 'OK') throw new Error(r['code']);
      return r;
    }, 30_000);
    expect(self['self']).toMatchObject({ home: 's/2', routine: null, liveOrders: [], balances: { coin: '0', grain: '0', ore: '0', tools: '0', wood: '0' } });
    expect(JSON.stringify(self)).not.toContain(inc['principal']); // the principal ID is the gateway's business
    const seen = await muse.call('observe');
    expect(seen['view'].centres.length).toBeGreaterThan(0);
    log.push(`incarnated: body ${String(self['self'].actorId)} at ${String(self['self'].position.x)},${String(self['self'].position.y)} (s/2), tick ${String(self['tick'])}`);

    // attention: wake when hungry from 2; a routine: speak, wait 47 ticks, speak again — until three days from now
    const attention = { daily: 'low', heard: 'notify', hungerWake: '2', orderDone: 'low', orderFailed: 'wake', routineStopped: 'wake', contract: 'wake', org: 'notify', research: 'notify' };
    const att = await muse.call('set_attention', { key: 'att-1', attention });
    expect(att).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'config', status: 'applied' } });
    const attentionFrom = Number(att['receipt'].eligibleTick); // applied with the acceptance: items written from then on use it
    const T0 = Number((await muse.call('get_self'))['tick']);
    const routine = {
      plan: [
        { after: '0', ops: [{ kind: 'SAY', textB64: b64('the well is dry') }] },
        { after: '47', ops: [{ kind: 'SAY', textB64: b64('still dry') }] },
      ],
      maxRuns: '1000',
      untilTick: String(T0 + 3 * DAY),
      stopIfHungerAtLeast: '9',
      everyTicks: '24',
      stopAfterFailures: '3',
    };
    const set = await muse.call('set_routine', { key: 'routine-1', routine });
    expect(set).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'config', status: 'applied' } });
    expect((await muse.call('set_routine', { key: 'routine-1', routine }))['code']).toBe('DUPLICATE'); // a re-send
    // get_self shows the routine as kept (runs, failures, lastRunTick), never the id of its order row
    const withRoutine = (await muse.call('get_self'))['self'].routine;
    expect(withRoutine).toMatchObject({ everyTicks: '24', stopAfterFailures: '3', failures: '0' });
    expect(withRoutine).not.toHaveProperty('lastOrder');
    expect(await muse.call('say', { key: 'hello-1', text: 'hello, neighbour — こんにちは' })).toMatchObject({ code: 'ACCEPTED' });
    expect(await muse.call('say', { key: 'hello-1', text: 'hello, neighbour — こんにちは' })).toMatchObject({ code: 'DUPLICATE' });
    const first = await muse.call('poll', { max: 10 });
    expect(first).toMatchObject({ code: 'OK' });
    expect(first['items'][0]).toMatchObject({ kind: 'born', seq: '1', settlementId: 's/2' });
    log.push(`set attention and a routine (2 SAY stages, 48 ticks a run, until tick ${String(T0 + 3 * DAY)}); said hello; first poll: ${String(first['items'].length)} items from born`);

    // silence: three world-days pass without a word from the Muse
    await eventually(async () => {
      if ((await tickOf(dir, worldId)) < T0 + 3 * DAY + 10) throw new Error('not yet');
    }, 120_000, 200);
    log.push(`silent until tick ${String(await tickOf(dir, worldId))} (${String(3)} world-days)`);

    // back: everything since the first poll, page by page
    const back = await drain(muse.call, first['cursor'] as string, 7);
    const all = [...first['items'], ...back.items];
    const seqs = all.map((i) => Number(i.seq));
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, k) => k + 1)); // 1 … n: no gap, no repeat
    expect(new Set(all.map((i) => i.actorId))).toEqual(new Set([self['self'].actorId]));
    const kinds: Record<string, number> = {};
    for (const i of all) kinds[i.kind] = (kinds[i.kind] ?? 0) + 1;
    const routineOrders = all.filter((i) => i.kind === 'order' && i.routine === true);
    const daily = all.filter((i) => i.kind === 'daily');
    expect(routineOrders.length).toBeGreaterThanOrEqual(8);
    expect(routineOrders.every((i) => i.status === 'completed' && i.orderKey === null)).toBe(true);
    expect(routineOrders.every((i) => i.attention !== 'wake')).toBe(true); // a routine's run is at most notify (phase2-rules-m3 §6)
    expect(all.some((i) => i.kind === 'order' && i.routine === false && i.orderKey === 'hello-1' && i.status === 'completed')).toBe(true);
    expect(daily.length).toBeGreaterThanOrEqual(3);
    expect(daily.every((d, k) => k === 0 || Number(d.tick) - Number(daily[k - 1].tick) === DAY)).toBe(true);
    const later = daily.filter((d) => Number(d.tick) >= attentionFrom);
    expect(later.length).toBeGreaterThanOrEqual(3);
    expect(later.map((d) => d.attention)).toEqual(later.map((d) => (Number(d.hunger) >= 2 ? 'wake' : 'low')));
    // the routine stopped once, at its untilTick — under r9 only once the run under way had ended (phase2-rules-m3 §5.2)
    const stops = all.filter((i) => i.kind === 'routineStopped');
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ reason: 'EXPIRED', attention: 'wake' });
    expect(Number(stops[0].tick)).toBeGreaterThanOrEqual(Number(routine.untilTick));
    expect(Number(stops[0].tick)).toBeLessThanOrEqual(Number(routine.untilTick) + 48);
    expect(routineOrders.filter((i) => Number(i.tick) > Number(routine.untilTick) + 48)).toEqual([]);
    expect(back.pages.at(-1)).toMatchObject({ more: false, wakeUnread: '0' });
    expect(back.pages[0]!['wakeUnread']).not.toBe('0');
    log.push(`poll after the silence: ${String(back.pages.length)} pages of ≤7, items ${String((first['items'] as unknown[]).length + 1)}…${String(seqs.length)}, by kind ${JSON.stringify(kinds)}; wakeUnread at first page ${String(back.pages[0]!['wakeUnread'])}`);

    // the neighbour heard the hello (and the routine's words) where it stood
    const heard = (await drain(neighbour.call, undefined, 200)).items.filter((i) => i.kind === 'heard');
    expect(heard.length).toBeGreaterThanOrEqual(1);
    expect(heard.map((h) => Buffer.from(h.textB64, 'base64').toString('utf8'))).toContain('hello, neighbour — こんにちは');
    log.push(`the neighbour heard ${String(heard.length)} utterances`);

    // reconnecting: any earlier cursor gives exactly the same items again; the last one gives nothing new
    const again = await drain(muse.call, back.cursors[1], 7);
    expect(again.items).toEqual(back.items.slice((back.pages[0]!['items'] as unknown[]).length + (back.pages[1]!['items'] as unknown[]).length));
    const done = await muse.call('poll', { cursor: back.cursors.at(-1) });
    expect(done).toMatchObject({ code: 'OK', items: [], more: false });
    // without a cursor the gateway starts after the last cursor the Muse sent back (the world runs on: only newer items)
    const after = await muse.call('poll');
    expect(after['code']).toBe('OK');
    expect((after['items'] as { seq: string }[]).every((i) => Number(i.seq) > seqs.length)).toBe(true);
    // get_experience by seq: the same rows
    expect((await muse.call('get_experience', { from: '1', to: '5' }))['items']).toEqual(all.slice(0, 5));
    log.push('re-poll from the second cursor: same items; from the last: nothing; get_experience 1…5 matches');

    // cursor misuse: someone else's, a tampered one, garbage — all the same NOT_AVAILABLE
    const theirs = (await neighbour.call('poll'))['cursor'] as string;
    expect(await muse.call('poll', { cursor: theirs })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    const mine = back.cursors[0]!;
    const flipped = `${mine.slice(0, -3)}${mine.at(-3) === 'A' ? 'B' : 'A'}${mine.slice(-2)}`;
    for (const bad of [flipped, 'mwc1.AAAA', 'not a cursor']) expect(await muse.call('poll', { cursor: bad })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await muse.call('get_experience', { from: '1', to: '3', actor: heard[0].speaker === self['self'].actorId ? 'm/2' : 'm/2' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expectPrincipalFacing((await rawCall(url, token, 7, 'poll', { cursor: back.cursors[0] })).body);
    expect(answerOf((await rawCall(url, token, 8, 'poll', { max: '0' })).body)['code']).toBe('INVALID_DECLARATION');
    log.push('cursor of another Muse, tampered cursor, garbage, another body: NOT_AVAILABLE');

    console.log(`[phase2 smoke]\n  ${log.join('\n  ')}`);
  });
});
