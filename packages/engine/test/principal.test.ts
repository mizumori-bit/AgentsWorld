// Principal-facing reads (phase2-gateway §3) on hand-made boundaries: whose body is whose, the
// poll walk over several bodies with a position per body, wake counts, and the refusals that all
// look alike.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { genesis, incarnate, makeWorldEnv } from '@mw/core';
import type { ExpRow, WorldState } from '@mw/core';
import { bodiesOf, bodyOf, experienceOf, perceptionOf, pollOf, selfOf } from '../src/index.ts';

const PARAMS = parseStrict(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url)));
const SEED = readFileSync(new URL('../../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const env = makeWorldEnv(SEED, PARAMS);
const G = genesis(env).state;

/** A principal with two bodies: m/1 (dead, born at 0, 3 items, the second "wake") and m/2 (living, born at 5, 2 items). */
function twoBodies(): WorldState {
  const a = incarnate(G, env, 'pm-x', 's/1');
  if (a.code !== 'INCARNATED') throw new Error(a.code);
  const d = a.state.edit();
  const item = (actorId: string, seq: number, attention: ExpRow['attention']): ExpRow => ({ kind: 'daily', ate: false, hunger: '1', fatigue: '0', taxPaid: '0', actorId, seq: String(seq), tick: String(seq), attention });
  d.put('exp', ['m/1', '2'], item('m/1', 2, 'wake'));
  d.put('exp', ['m/1', '3'], item('m/1', 3, 'low'));
  d.put('muse', 'm/1', { ...a.state.get('muse', 'm/1')!, expSeq: '3' });
  d.put('actor', 'm/1', { ...a.state.get('actor', 'm/1')!, status: 'inactive' });
  // a second body, born later
  d.put('actor', 'm/2', { ...a.state.get('actor', 'm/1')!, actorId: 'm/2' });
  d.put('body', 'm/2', { ...a.state.get('body', 'm/1')!, actorId: 'm/2', born: '5' });
  d.put('muse', 'm/2', { ...a.state.get('muse', 'm/1')!, actorId: 'm/2', expSeq: '2' });
  d.put('exp', ['m/2', '1'], item('m/2', 1, 'low'));
  d.put('exp', ['m/2', '2'], item('m/2', 2, 'wake'));
  return d.build();
}

describe('principal-facing reads', () => {
  it('the body of a principal: its muse row; nobody else\'s, and nothing for a stranger', () => {
    expect(bodyOf(G, 'pA')).toBe('n/0/0');
    expect(bodyOf(G, 'pB')).toBe('n/1/0');
    expect(bodyOf(G, 'nobody')).toBeNull();
    expect(selfOf(G, env, 'nobody')).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(perceptionOf(G, env, 'nobody')).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    const self = selfOf(G, env, 'pA');
    expect(self).toMatchObject({ code: 'OK', tick: '0', self: { actorId: 'n/0/0', routine: null, expSeq: '0', liveOrders: [] } });
    const s = twoBodies();
    expect(bodiesOf(s, 'pm-x')).toEqual([
      { actorId: 'm/1', expSeq: '3', active: false },
      { actorId: 'm/2', expSeq: '2', active: true },
    ]);
    expect(bodyOf(s, 'pm-x')).toBe('m/2');
  });

  it('poll walks the bodies oldest first, each from its own position, and counts the wake items left', () => {
    const s = twoBodies();
    const p1 = pollOf(s, { principalId: 'pm-x', positions: [], max: 2 });
    expect(p1).toMatchObject({ code: 'OK', more: true, wakeUnread: '1', positions: [['m/1', '2'], ['m/2', '0']] });
    expect(p1.code === 'OK' ? p1.items.map((i) => `${i.actorId}#${i.seq}`) : []).toEqual(['m/1#1', 'm/1#2']);
    const p2 = pollOf(s, { principalId: 'pm-x', positions: [['m/1', '2']], max: 10 });
    expect(p2.code === 'OK' ? p2.items.map((i) => `${i.actorId}#${i.seq}`) : []).toEqual(['m/1#3', 'm/2#1', 'm/2#2']);
    expect(p2).toMatchObject({ more: false, wakeUnread: '0', positions: [['m/1', '3'], ['m/2', '2']] });
    // an item written late to the older body is still found from the positions
    const d = s.edit();
    d.put('exp', ['m/1', '4'], { kind: 'routineStopped', reason: 'NO_BODY', runs: '1', actorId: 'm/1', seq: '4', tick: '9', attention: 'wake' });
    d.put('muse', 'm/1', { ...s.get('muse', 'm/1')!, expSeq: '4' });
    const late = pollOf(d.build(), { principalId: 'pm-x', positions: [['m/1', '3'], ['m/2', '2']], max: 10 });
    expect(late.code === 'OK' ? late.items.map((i) => `${i.actorId}#${i.seq}`) : []).toEqual(['m/1#4']);
  });

  it('refuses alike: another principal\'s body, a position beyond the log, a stranger', () => {
    const s = twoBodies();
    const NA = { code: 'NOT_AVAILABLE', retryable: false };
    expect(pollOf(s, { principalId: 'pA', positions: [['m/1', '0']], max: 5 })).toEqual(NA);
    expect(pollOf(s, { principalId: 'pm-x', positions: [['m/2', '9']], max: 5 })).toEqual(NA);
    expect(pollOf(s, { principalId: 'nobody', positions: [], max: 5 })).toEqual(NA);
    expect(experienceOf(s, { principalId: 'pA', actorId: 'm/2', from: '1', to: '2' })).toEqual(NA);
    expect(experienceOf(s, { principalId: 'pm-x', from: 'x', to: '2' })).toEqual(NA);
    // default: the living body; an earlier one by name
    expect(experienceOf(s, { principalId: 'pm-x', from: '1', to: '9' })).toMatchObject({ code: 'OK', actorId: 'm/2' });
    const old = experienceOf(s, { principalId: 'pm-x', actorId: 'm/1', from: '2', to: '3' });
    expect(old.code === 'OK' ? old.items.map((i) => i.seq) : []).toEqual(['2', '3']);
  });
});
