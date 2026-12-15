// Phase 2 M1 (phase2-rules-m1): split tick budgets (§3), the muse and exp tables
// (§4), incarnation (§5), SAY (§6), config-v1 (§7) and routines (§8), on small
// hand-checked worlds. Expected values are worked out from the rules in the
// comments next to them, never copied from a run.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ATTENTION,
  ROUTINE_ISSUER,
  RULES_R14V2_DIGEST,
  expRange,
  incarnate,
  internalReceiptOf,
  museOf,
  musesOwnedBy,
  stageCost,
  tick,
} from '../src/index.ts';
import type { CommitBundle, ExpRow, G2Params, IncarnateResult, MuseRow, WorldState } from '../src/index.ts';
import { DEFAULT_ATTENTION_JSON, G2World, G2_PARAMS, T_PARAMS, g2Command, g2Stage, g2With, work } from './g2-helpers.ts';
import type { AttentionJson, ConfigJson, G2OpJson, RoutineJson } from './g2-helpers.ts';
import { cancel, expectRootsConsistent, indepC1, snapshotOf, transfer as g2Transfer } from './helpers.ts';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const SAY_HI: G2OpJson = { kind: 'SAY', textB64: b64('hi') };

/** Every experience row of a body, in seq order. */
function expOf(state: WorldState, actorId: string): ExpRow[] {
  return state
    .rows('exp')
    .filter((r) => r.actorId === actorId)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

/**
 * The experience rows a commit added (all with before = null), by actorId, then seq (the order of
 * appending for each body; the commit's control list is in key order, which says nothing across bodies).
 */
function added(commit: CommitBundle): ExpRow[] {
  const rows = commit.record.control.filter((ch) => ch.table === 'exp').map((ch) => {
    expect(ch.before).toBeNull();
    return ch.after as ExpRow;
  });
  return rows.sort((a, b) => (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : Number(a.seq) - Number(b.seq)));
}

function doIncarnate(w: G2World, principal: string, settlement: string): IncarnateResult {
  const before = w.state;
  const snapshot = snapshotOf(before);
  const result = incarnate(before, w.env, principal, settlement);
  expect(snapshotOf(before)).toBe(snapshot); // purity
  if (result.code === 'INCARNATED') {
    w.state = result.state;
    w.commits.push(result.commit);
  }
  return result;
}

function config(key: string, actor: string, fields: { attention?: AttentionJson; routine?: RoutineJson | null }): ConfigJson {
  return { schema: 'config-v1', key, actor, ...fields };
}

/** A routine (phase2-rules-m3 §5.1); by default every tick and stopping only when every run failed (stopAfterFailures = maxRuns). */
function routine(
  plan: RoutineJson['plan'],
  maxRuns: number | string,
  untilTick: number | string,
  stopIfHungerAtLeast: number | string = 99,
  everyTicks: number | string = 1,
  stopAfterFailures: number | string = maxRuns,
): RoutineJson {
  return { plan, maxRuns: String(maxRuns), untilTick: String(untilTick), stopIfHungerAtLeast: String(stopIfHungerAtLeast), everyTicks: String(everyTicks), stopAfterFailures: String(stopAfterFailures) };
}

/** T_PARAMS (everybody external, all of s/k at its centre) with a background population for incarnations. */
const INC_PARAMS: G2Params = g2With({ population: { start: '2', grainPerMille: '0', workPerMille: '0', birthPerMille: '0' } }, T_PARAMS);

describe('split tick budgets (phase2-rules-m1 §3)', () => {
  // the G2 fixture: 22 internal NPCs think at tick 1 and their first jobs are due at 2, enqueued before
  // anything a principal sends after tick 1; a one-op stage costs 1 + 1 + (1 + 1) = 4 (profile v2 §6.3)
  const oneOp = (key: string, actor: string, to: string): object => g2Command(key, actor, 9, g2Stage(0, g2Transfer(to, 1, 'grain')));

  it('a mind pool cut off never defers a principal job behind it; its head job always fits an empty pool', () => {
    // mindBudget 8: plans are cut to cost(0) <= min(tickBudget, mindBudget) = 8 (phase2-rules-m1 §12), so 22 first mind
    // jobs cannot all run at T = 2; the pool is cut at the first that no longer fits, the principal job runs anyway
    const w = new G2World(g2With({ limits: { mindBudget: '8' } }, G2_PARAMS));
    w.tick(); // T = 1: the NPCs think
    const mindJobs = w.state.pendingJobs().filter((j) => (j.key as string).startsWith('m/'));
    expect(mindJobs.length).toBeGreaterThan(2);
    for (const j of mindJobs) expect(stageCost(w.state.get('order', (j.key as string).slice(0, -2))!.plan!, 0) <= 8n).toBe(true);
    w.mustAccept('pA', oneOp('k1', 'n/0/0', 's/0'));
    const [c] = w.tick(); // T = 2
    const ran = c!.record.executed.filter((e) => e.jobId.startsWith('m/')).map((e) => e.jobId);
    expect(c!.record.executed.filter((e) => !e.jobId.startsWith('m/')).map((e) => [e.jobId, e.outcome])).toEqual([['j/1/0', 'ok']]);
    expect(ran.length).toBeGreaterThan(0);
    expect(ran).toEqual(mindJobs.slice(0, ran.length).map((j) => j.key)); // a prefix of the due mind jobs
    const head = mindJobs[ran.length]!.key;
    expect(w.state.get('job', head)?.status).toBe('pending'); // deferred
    expect(w.state.get('order', 'o/1')?.status).toBe('completed');
    // the deferred head costs at most 8: the next tick runs it first, whatever else is due
    const [d] = w.tick();
    expect(d!.record.executed.find((e) => e.jobId.startsWith('m/'))?.jobId).toBe(head);
  });

  it('mind plans are cut to cost(0) <= min(tickBudget, mindBudget) (phase1-rules-m2 §6.7 as amended by phase2-rules-m1 §12)', () => {
    for (const limits of [{ mindBudget: '6' }, { tickBudget: '5', mindBudget: '128' }, { mindBudget: '3' }]) {
      const w = new G2World(g2With({ limits }, G2_PARAMS));
      const cap = [limits.mindBudget, (limits as { tickBudget?: string }).tickBudget ?? '128'].map(BigInt).reduce((a, b) => (a < b ? a : b));
      w.tick(30);
      const minds = w.state.rows('order').filter((o) => o.issuer[0] === 'sys/mind');
      for (const o of minds) expect(stageCost(o.plan!, 0) <= cap, `${o.orderId} under ${JSON.stringify(limits)}`).toBe(true);
      // a one-op stage costs 4: under mindBudget 3 nobody can act, everybody rests
      if (limits.mindBudget === '3') expect(minds).toEqual([]);
      else expect(minds.length).toBeGreaterThan(0);
    }
  });

  it('a principal pool cut off defers the rest of its pool (head of line) but not the mind jobs', () => {
    // tickBudget 5: j/1/0 (cost 4) runs, j/2/0 (cost 4 > 1 left) cuts the pool, c/3 (cost 1 <= 1 left) waits behind it
    const w = new G2World(g2With({ limits: { tickBudget: '5' } }, G2_PARAMS));
    w.tick();
    const mindJobs = w.state.pendingJobs().filter((j) => (j.key as string).startsWith('m/'));
    w.mustAccept('pA', oneOp('k1', 'n/0/0', 's/0'));
    w.mustAccept('pB', oneOp('k2', 'n/1/0', 's/1'));
    w.mustAccept('pA', cancel('c1', 'k1'));
    const [c] = w.tick();
    const executed = c!.record.executed.map((e) => e.jobId);
    expect(executed.filter((j) => !j.startsWith('m/'))).toEqual(['j/1/0']);
    expect(executed.filter((j) => j.startsWith('m/'))).toEqual(mindJobs.map((j) => j.key));
    expect(w.state.get('job', 'j/2/0')?.status).toBe('pending');
    expect(w.state.get('job', 'c/3')?.status).toBe('pending');
    const [next] = w.tick(); // T = 3: both run now (c/3 finds o/1 completed)
    expect(next!.record.executed.filter((e) => !e.jobId.startsWith('m/')).map((e) => [e.jobId, e.outcome])).toEqual([
      ['j/2/0', 'ok'],
      ['c/3', 'already_terminal'],
    ]);
  });
});

describe('incarnation (phase2-rules-m1 §5)', () => {
  it('makes one person of the background population into an external body, in one commit with one "S" delta', () => {
    const w = new G2World(INC_PARAMS);
    w.tick(2);
    const before = w.state;
    const result = doIncarnate(w, 'pM', 's/0');
    if (result.code !== 'INCARNATED') throw new Error(result.code);
    expect(result.actorId).toBe('m/1');
    const centre = before.get('settlement', 's/0')!;
    const c = result.commit;
    expect(c.record).toMatchObject({ kind: 'incarnate', tickBefore: '2', tickAfter: '2', cutoff: '0', input: { principalId: 'pM', settlementId: 's/0' } });
    const deltaSeq = (BigInt(before.get('counters', 'counters')!.deltaSeq) + 1n).toString();
    expect(c.record.executed).toEqual([{ jobId: 'sys/incarnate/1', outcome: 'ok', reason: null, deltaSeq }]);
    expect(c.deltas).toHaveLength(1);
    const d = c.deltas[0]!;
    expect(d).toMatchObject({ deltaSeq, tick: '2', execIndex: '0', class: 'S', cause: { jobId: 'sys/incarnate/1', orderId: null, stage: null }, ops: [], rng: [] });
    // the state rows: population −1 / incarnated +1, and the new person (table, then key order)
    expect(d.changes.map((ch) => [ch.table, ch.key])).toEqual([
      ['actor', 'm/1'],
      ['balance', ['m/1', 'coin']],
      ['balance', ['m/1', 'grain']],
      ['balance', ['m/1', 'ore']],
      ['balance', ['m/1', 'tools']],
      ['balance', ['m/1', 'wood']],
      ['body', 'm/1'],
      ['npc', 'm/1'],
      ['population', 's/0'],
      ['vital', 'm/1'],
    ]);
    const s = w.state;
    expect(s.get('population', 's/0')).toMatchObject({ count: '1', incarnated: '1' });
    expect(s.get('actor', 'm/1')).toEqual({ actorId: 'm/1', kind: 'person', status: 'active', capabilities: ['craft', 'move', 'trade', 'transfer', 'work'] });
    expect(s.get('body', 'm/1')).toEqual({ actorId: 'm/1', x: centre.x, y: centre.y, born: '2', end: (2n + BigInt(INC_PARAMS.muse.lifespanTicks)).toString(), readyTick: '0' });
    for (const r of ['coin', 'grain', 'ore', 'tools', 'wood']) expect(s.get('balance', ['m/1', r])?.qty).toBe('0');
    expect(s.get('vital', 'm/1')).toEqual({ actorId: 'm/1', fatigue: '0', hunger: '0', toolWear: '0' });
    expect(s.get('npc', 'm/1')).toMatchObject({ actorId: 'm/1', home: 's/0', controller: 'external' });
    // control rows: authority from t + 1, the principal's row, the muse row and the "born" item
    expect(s.get('authority', ['pM', 'm/1'])).toEqual({ principalId: 'pM', actorId: 'm/1', ops: ['cancel', 'command'], fromTick: '3', untilTick: null, revision: '0', grant: null });
    expect(s.get('principal', 'pM')).toEqual({ principalId: 'pM', seq: '0' });
    expect(museOf(s, 'm/1')).toEqual({ actorId: 'm/1', owner: 'pM', expSeq: '1', routine: null, attention: DEFAULT_ATTENTION_JSON });
    expect(DEFAULT_ATTENTION).toEqual(DEFAULT_ATTENTION_JSON);
    expect(expOf(s, 'm/1')).toEqual([{ kind: 'born', settlementId: 's/0', x: centre.x, y: centre.y, actorId: 'm/1', seq: '1', tick: '2', attention: 'notify' }]);
    expect(s.get('counters', 'counters')).toMatchObject({ incarnations: '1', deltaSeq });
    expect(c.record.control.map((ch) => ch.table)).toEqual(['authority', 'counters', 'exp', 'muse', 'principal']);
    expectRootsConsistent(s);
  });

  it('the body ends at min(t + lifespanTicks, 2^63 − 1) (§12)', () => {
    const MAX = 9223372036854775807n;
    const w = new G2World(g2With({ muse: { lifespanTicks: MAX.toString() } }, INC_PARAMS));
    doIncarnate(w, 'pM', 's/0'); // t = 0: 0 + MAX fits
    expect(w.state.get('body', 'm/1')!.end).toBe(MAX.toString());
    w.tick(3);
    doIncarnate(w, 'pN', 's/0'); // t = 3: 3 + MAX does not
    expect(w.state.get('body', 'm/2')).toMatchObject({ born: '3', end: MAX.toString() });
    w.tick(); // and the world goes on: the body is alive at T = 4 < end
    expect(w.order('pN', 'm/2', SAY_HI)).toBe('t1');
    w.tick();
    expect(expOf(w.state, 'm/2').at(-1)).toMatchObject({ kind: 'order', status: 'completed' });
  });

  it('checks in order: shape, settlement, one living body, population; a refusal records nothing', () => {
    const w = new G2World(INC_PARAMS);
    const codes = (p: string, s: string): string => doIncarnate(w, p, s).code;
    expect(codes('sys/me', 's/0')).toBe('INVALID_DECLARATION');
    expect(codes('', 's/0')).toBe('INVALID_DECLARATION');
    expect(codes('pM', 'no such')).toBe('INVALID_DECLARATION');
    expect(codes('pM', 's/9')).toBe('NOT_AVAILABLE');
    expect(codes('pA', 's/0')).toBe('ALREADY_INCARNATE'); // pA owns n/0/0 … n/0/7 from genesis
    expect(w.commits).toHaveLength(1);
    expect(codes('pM', 's/0')).toBe('INCARNATED');
    expect(codes('pM', 's/1')).toBe('ALREADY_INCARNATE');
    expect(codes('pN', 's/0')).toBe('INCARNATED');
    expect(codes('pO', 's/0')).toBe('NO_POPULATION'); // start 2, both taken
    expect(codes('pO', 's/1')).toBe('INCARNATED');
    expect(w.state.rows('muse').filter((m) => m.actorId.startsWith('m/')).map((m) => [m.actorId, m.owner])).toEqual([
      ['m/1', 'pM'],
      ['m/2', 'pN'],
      ['m/3', 'pO'],
    ]);
    // Σ count = Σ start + Σ births − Σ deaths − Σ incarnated
    const rows = w.state.rows('population');
    const sum = (f: 'count' | 'births' | 'deaths' | 'incarnated'): bigint => rows.reduce((a, r) => a + BigInt(r[f]), 0n);
    expect(sum('count')).toBe(3n * 2n + sum('births') - sum('deaths') - sum('incarnated'));
    expect(sum('incarnated')).toBe(3n);
    expect(musesOwnedBy(w.state, 'pN').map((m) => m.actorId)).toEqual(['m/2']);
  });

  it('orderKey is the key only for the owner\'s own commands: another principal\'s key never reaches the owner\'s log (§12)', () => {
    // n/0/0 named by pA and pB: pA owns it; both may command it
    const w = new G2World(g2With({ principals: { pB: ['n/0/0'], pA: ['n/0/0', 'n/0/1'] } }, T_PARAMS));
    expect(museOf(w.state, 'n/0/0')!.owner).toBe('pA');
    const mine = w.order('pA', 'n/0/0', SAY_HI);
    w.order('pB', 'n/0/0', SAY_HI);
    w.tick();
    expect(expOf(w.state, 'n/0/0').map((r) => (r as { orderKey: string | null }).orderKey)).toEqual([mine, null]);
    expect(JSON.stringify(w.state.rows('exp'))).not.toContain('"t2"'); // pB's key, nowhere in any log
  });

  it('the body takes commands of its principal from the next tick; its orders become experience items', () => {
    const w = new G2World(INC_PARAMS);
    doIncarnate(w, 'pM', 's/0');
    expect(w.accept('pA', g2Command('x', 'm/1', 9, g2Stage(0, SAY_HI))).code).toBe('NOT_AVAILABLE');
    const ok = w.order('pM', 'm/1', SAY_HI);
    const bad = w.order('pM', 'm/1', g2Transfer('s/0', 1, 'grain')); // holds no grain: INSUFFICIENT
    w.tick();
    expect(expOf(w.state, 'm/1').map(({ actorId: _a, ...rest }) => rest)).toEqual([
      { kind: 'born', settlementId: 's/0', x: w.state.get('settlement', 's/0')!.x, y: w.state.get('settlement', 's/0')!.y, seq: '1', tick: '0', attention: 'notify' },
      { kind: 'order', actor: 'm/1', orderKey: ok, routine: false, status: 'completed', reason: null, pc: '1', seq: '2', tick: '1', attention: 'notify' },
      { kind: 'order', actor: 'm/1', orderKey: bad, routine: false, status: 'failed', reason: 'INSUFFICIENT', pc: '0', seq: '3', tick: '1', attention: 'wake' },
    ]);
  });
});

describe('SAY (phase2-rules-m1 §6)', () => {
  it('is heard by the other active external bodies within hearRadius, in actorId order; the speaker does not hear itself', () => {
    const w = new G2World(); // T_PARAMS: s/0's eight people at its centre, hearRadius 3; s/1, s/2 farther than 3
    w.order('pA', 'n/0/3', SAY_HI);
    const [c] = w.tick();
    const centre = w.state.get('settlement', 's/0')!;
    // seven listeners, and the speaker's own "order" item
    expect(added(c!).map((r) => [r.actorId, r.kind])).toEqual([
      ...['n/0/0', 'n/0/1', 'n/0/2'].map((a) => [a, 'heard']),
      ['n/0/3', 'order'],
      ...['n/0/4', 'n/0/5', 'n/0/6', 'n/0/7'].map((a) => [a, 'heard']),
    ]);
    const heard = added(c!).filter((r) => r.kind === 'heard');
    for (const r of heard) expect(r).toEqual({ kind: 'heard', speaker: 'n/0/3', x: centre.x, y: centre.y, textB64: SAY_HI.textB64, actorId: r.actorId, seq: '1', tick: '1', attention: 'notify' });
    // a stage of its own: one delta with no state change
    expect(c!.deltas).toHaveLength(1);
    expect(c!.deltas[0]).toMatchObject({ ops: [SAY_HI], changes: [] });
    expect(c!.stateChanges).toEqual([]);
    for (const k of ['1', '2']) {
      const far = w.state.get('settlement', `s/${k}`)!;
      expect(Math.max(Math.abs(Number(far.x) - Number(centre.x)), Math.abs(Number(far.y) - Number(centre.y)))).toBeGreaterThan(3);
    }
  });

  it('positions as the working copy has them: a MOVE before the SAY in the same stage counts; radius 0 is the same cell', () => {
    const w = new G2World(g2With({ muse: { hearRadius: '0' } }, T_PARAMS));
    const centre = w.state.get('settlement', 's/0')!;
    const [cx, cy] = [Number(centre.x), Number(centre.y)];
    const next = [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]].find(([x, y]) => w.state.get('cell', `${String(x)},${String(y)}`)?.passable)!;
    const step: G2OpJson = { kind: 'MOVE', toX: String(next[0]), toY: String(next[1]) };
    w.order('pA', 'n/0/1', step);
    w.tick(); // n/0/1 stands one cell off the centre
    w.order('pA', 'n/0/0', SAY_HI); // heard at the centre: everybody of s/0 but n/0/0 and n/0/1
    w.order('pA', 'n/0/2', step, SAY_HI); // n/0/2 steps next to n/0/1 and speaks there: only n/0/1 hears
    const [c] = w.tick();
    const heard = added(c!).filter((r) => r.kind === 'heard');
    expect(heard.map((r) => [r.actorId, (r as { speaker: string }).speaker])).toEqual([
      ['n/0/1', 'n/0/2'],
      ...['n/0/2', 'n/0/3', 'n/0/4', 'n/0/5', 'n/0/6', 'n/0/7'].map((a) => [a, 'n/0/0']),
    ]);
    expect(heard[0]).toMatchObject({ x: String(next[0]), y: String(next[1]) });
    expect(heard[1]).toMatchObject({ x: centre.x, y: centre.y });
  });

  it('NPCs do not hear, and a stage that does not run (dry run of stage 0, a failing op) reaches nobody', () => {
    const fixture = new G2World(G2_PARAMS); // n/0/1 … n/0/7 are internal NPCs at the centre with n/0/0
    fixture.order('pA', 'n/0/0', SAY_HI);
    const [c] = fixture.tick();
    expect(c!.record.executed.find((e) => e.jobId === 'j/1/0')?.outcome).toBe('ok');
    expect(added(c!).map((r) => [r.actorId, r.kind])).toEqual([['n/0/0', 'order']]);
    const w = new G2World();
    // stage 0 says, stage 1 cannot transfer 99 grain: the dry run of stage 0 fails, nobody hears
    w.mustAccept('pA', g2Command('k1', 'n/0/0', 9, g2Stage(0, SAY_HI), g2Stage(1, g2Transfer('s/0', 99, 'grain'))));
    // one stage that says and then fails
    w.mustAccept('pA', g2Command('k2', 'n/0/1', 9, g2Stage(0, SAY_HI, g2Transfer('s/0', 99, 'grain'))));
    const [d] = w.tick();
    expect(d!.record.executed.map((e) => [e.jobId, e.outcome, e.reason])).toEqual([
      ['j/1/0', 'failed', 'INSUFFICIENT'],
      ['j/2/0', 'failed', 'INSUFFICIENT'],
    ]);
    expect(added(d!).map((r) => r.kind)).toEqual(['order', 'order']);
  });

  it('acceptance: canonical padded Base64 of 1 … maxSpeechBytes bytes of well-formed UTF-8 (NFC not required)', () => {
    const w = new G2World(g2With({ muse: { maxSpeechBytes: '6' } }, T_PARAMS));
    const code = (textB64: string, key: string): string => w.accept('pA', g2Command(key, 'n/0/0', 9, g2Stage(0, { kind: 'SAY', textB64 }))).code;
    const raw = (bytes: number[]): string => Buffer.from(bytes).toString('base64');
    expect(code(b64('hi'), 'a1')).toBe('ACCEPTED');
    expect(code(b64('é'), 'a2')).toBe('ACCEPTED'); // decomposed (not NFC): 3 bytes
    expect(code(b64('\u{1f642}'), 'a3')).toBe('ACCEPTED'); // 4 bytes
    expect(code(b64('こん'), 'a4')).toBe('ACCEPTED'); // 6 bytes = maxSpeechBytes
    expect(code(b64('こんa'), 'b1')).toBe('INVALID_DECLARATION'); // 7 bytes
    expect(code('', 'b2')).toBe('INVALID_DECLARATION'); // no byte
    expect(code('aGk', 'b3')).toBe('INVALID_DECLARATION'); // unpadded
    expect(code('aGl=', 'b4')).toBe('INVALID_DECLARATION'); // non-zero trailing bits
    expect(code('aG k=', 'b5')).toBe('INVALID_DECLARATION');
    expect(code('aGk=\n', 'b6')).toBe('INVALID_DECLARATION');
    expect(code(raw([0xc0, 0x80]), 'b7')).toBe('INVALID_DECLARATION'); // overlong
    expect(code(raw([0xed, 0xa0, 0x80]), 'b8')).toBe('INVALID_DECLARATION'); // surrogate
    expect(code(raw([0xf4, 0x90, 0x80, 0x80]), 'b9')).toBe('INVALID_DECLARATION'); // above U+10FFFF
    expect(code(raw([0xe3, 0x81]), 'c1')).toBe('INVALID_DECLARATION'); // truncated
    expect(w.accept('pA', '{"schema":"command-v1","key":"c2","actor":"n/0/0","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"SAY","textB64":"aGk=","to":"x"}]}]}').code).toBe('INVALID_DECLARATION');
    expect(w.state.size('inbox')).toBe(4);
  });
});

describe('config-v1 (phase2-rules-m1 §7)', () => {
  const ATT: AttentionJson = { contract: 'low', daily: 'wake', heard: 'low', hungerWake: '1', org: 'wake', orderDone: 'low', orderFailed: 'notify', research: 'low', routineStopped: 'notify' };

  it('applies attention and routine in the accepting commit; the receipt is "applied"; no order or job', () => {
    const w = new G2World();
    const counters = w.state.get('counters', 'counters')!;
    const r = routine([g2Stage(0, SAY_HI)], 2, 50, 2);
    const receipt = w.mustAccept('pA', config('g1', 'n/0/0', { attention: ATT, routine: r }));
    expect(receipt).toEqual({
      principalId: 'pA',
      key: 'g1',
      kind: 'config',
      payloadDigest: receipt.payloadDigest,
      principalSeq: '1',
      eligibleTick: '1',
      status: 'applied',
      reason: null,
      resultTick: null,
      pc: null,
      stageCount: null,
      deltaCount: null,
      targetKey: null,
      outcome: null,
    });
    expect(internalReceiptOf(w.state, 'pA', 'g1')).toMatchObject({ acceptSeq: '1', orderId: null, jobId: null, deltaSeqs: null });
    expect(museOf(w.state, 'n/0/0')).toEqual({ actorId: 'n/0/0', owner: 'pA', expSeq: '0', attention: ATT, routine: { ...r, runs: '0', failures: '0', lastRunTick: null, lastOrder: null } });
    const c = w.commits.at(-1)!;
    expect(c.record.control.map((ch) => ch.table)).toEqual(['counters', 'inbox', 'muse', 'principal']);
    expect(w.state.get('inbox', ['pA', 'g1'])).toMatchObject({ kind: 'config', acceptSeq: '1', eligibleTick: '1' });
    // acceptSeq and enqueueSeq are issued as for every acceptance (profile v2 §6.4 step 6)
    expect(w.state.get('counters', 'counters')).toMatchObject({ acceptSeq: '1', enqueueSeq: (BigInt(counters.enqueueSeq) + 1n).toString() });
    expect(w.state.size('order') + w.state.size('job')).toBe(0);
    // only attention: the routine is kept; routine null: stopped, no item
    w.mustAccept('pA', config('g2', 'n/0/0', { attention: DEFAULT_ATTENTION_JSON }));
    expect(museOf(w.state, 'n/0/0')!.routine).toEqual({ ...r, runs: '0', failures: '0', lastRunTick: null, lastOrder: null });
    w.mustAccept('pA', config('g3', 'n/0/0', { routine: null }));
    expect(museOf(w.state, 'n/0/0')).toMatchObject({ routine: null, attention: DEFAULT_ATTENTION_JSON, expSeq: '0' });
    // idempotency as for commands
    expect(w.accept('pA', config('g3', 'n/0/0', { routine: null })).code).toBe('DUPLICATE');
    expect(w.accept('pA', config('g3', 'n/0/0', { attention: ATT })).code).toBe('KEY_REUSED');
  });

  it('only the owner with command authority may configure a body (NOT_AVAILABLE otherwise)', () => {
    // n/0/0 named by pB and pA: pA owns it (first in byte order); pB may command it but not configure it
    const w = new G2World(g2With({ principals: { pB: ['n/0/0', 'n/1/0'], pA: ['n/0/0'] } }, T_PARAMS));
    expect(museOf(w.state, 'n/0/0')!.owner).toBe('pA');
    expect(w.accept('pB', config('g1', 'n/0/0', { attention: ATT })).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pB', config('g1', 'n/0/1', { attention: ATT })).code).toBe('NOT_AVAILABLE'); // an internal NPC: no muse row
    expect(w.accept('pB', config('g1', 'n/9/9', { attention: ATT })).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pB', config('g1', 'n/1/0', { attention: ATT })).code).toBe('ACCEPTED');
    expect(w.accept('pB', g2Command('k1', 'n/0/0', 9, g2Stage(0, SAY_HI))).code).toBe('ACCEPTED');
  });

  it('structure (step 1): attention complete and valid; routine plan like a command, 1 <= maxRuns <= maxRoutineRuns, untilTick > E, stopIfHungerAtLeast >= 1', () => {
    const w = new G2World(g2With({ muse: { maxRoutineRuns: '5' } }, T_PARAMS));
    w.tick(3); // E = 4
    const plan = [g2Stage(0, SAY_HI)];
    const code = (body: object): string => w.accept('pA', body).code;
    expect(code({ schema: 'config-v1', key: 'b0', actor: 'n/0/0' })).toBe('INVALID_DECLARATION');
    expect(code({ ...config('b1', 'n/0/0', { attention: ATT }), extra: '1' })).toBe('INVALID_DECLARATION');
    expect(code(config('b2', 'n/0/0', { attention: { ...ATT, daily: 'loud' } }))).toBe('INVALID_DECLARATION');
    expect(code(config('b3', 'n/0/0', { attention: { ...ATT, hungerWake: '0' } }))).toBe('INVALID_DECLARATION');
    const { routineStopped: _r, ...partial } = ATT;
    expect(code(config('b4', 'n/0/0', { attention: partial as AttentionJson }))).toBe('INVALID_DECLARATION');
    expect(code(config('b5', 'n/0/0', { routine: routine(plan, 0, 9) }))).toBe('INVALID_DECLARATION');
    expect(code(config('b6', 'n/0/0', { routine: routine(plan, 6, 9) }))).toBe('INVALID_DECLARATION');
    expect(code(config('b7', 'n/0/0', { routine: routine(plan, 5, 4) }))).toBe('INVALID_DECLARATION'); // untilTick = E
    expect(code(config('b8', 'n/0/0', { routine: routine(plan, 5, 9, 0) }))).toBe('INVALID_DECLARATION');
    expect(code(config('b9', 'n/0/0', { routine: routine([g2Stage(1, SAY_HI)], 5, 9) }))).toBe('INVALID_DECLARATION'); // after of stage 0
    expect(code(config('c1', 'n/0/0', { routine: routine([g2Stage(0, { kind: 'SAY', textB64: 'aGl=' })], 5, 9) }))).toBe('INVALID_DECLARATION');
    expect(code(config('c2', 'n/0/0', { routine: routine([], 5, 9) }))).toBe('INVALID_DECLARATION');
    expect(code(config('ok', 'n/0/0', { routine: routine(plan, 5, 5, 1) }))).toBe('ACCEPTED');
  });

  it('counts among the admissions per tick, never among the live orders', () => {
    const w = new G2World(g2With({ limits: { maxLiveOrdersPerPrincipal: '1', maxAdmissionsPerPrincipalPerTick: '3' } }, T_PARAMS));
    w.mustAccept('pA', g2Command('k1', 'n/0/0', 9, g2Stage(0, SAY_HI), g2Stage(3, SAY_HI)));
    expect(w.accept('pA', g2Command('k2', 'n/0/1', 9, g2Stage(0, SAY_HI))).code).toBe('BUSY'); // live-order limit
    expect(w.accept('pA', config('g1', 'n/0/0', { attention: ATT })).code).toBe('ACCEPTED');
    expect(w.accept('pA', config('g2', 'n/0/1', { attention: ATT })).code).toBe('ACCEPTED');
    expect(w.accept('pA', config('g3', 'n/0/2', { attention: ATT })).code).toBe('BUSY'); // 3 admissions at E = 1
  });

  it('attention levels: born notify; order done / failed; daily low, or wake from hungerWake; heard; updated settings apply to later items', () => {
    const w = new G2World(); // start grain 2: n/0/0 eats on days 1 and 2 (T = 4, 8), is hungry 1 on day 3 (T = 12)
    w.order('pA', 'n/0/0', SAY_HI);
    w.tick();
    expect(expOf(w.state, 'n/0/1').map((r) => [r.kind, r.attention])).toEqual([['heard', 'notify']]);
    w.tickTo(4);
    expect(expOf(w.state, 'n/0/0').map((r) => [r.kind, r.attention])).toEqual([
      ['order', 'notify'],
      ['daily', 'low'],
    ]);
    w.mustAccept('pA', config('g1', 'n/0/0', { attention: { ...DEFAULT_ATTENTION_JSON, daily: 'notify', hungerWake: '1', orderDone: 'wake' } }));
    w.order('pA', 'n/0/0', SAY_HI);
    w.tickTo(12);
    expect(expOf(w.state, 'n/0/0').slice(2).map((r) => [r.kind, r.attention, (r as { hunger?: string }).hunger ?? null])).toEqual([
      ['order', 'wake', null],
      ['daily', 'notify', '0'], // day 2: ate its last grain
      ['daily', 'wake', '1'], // day 3: hunger 1 >= hungerWake 1
    ]);
  });
});

describe('the daily item (phase2-rules-m1 §4.3)', () => {
  it('after the tax and before the population: ate, hunger and fatigue after the meals and rest, taxPaid; persons with a muse row only', () => {
    // tax 1 + coin × 500 div 1000 on 10 coin: 6; then on 4 coin: 3 (phase1-rules-m5 §3); the start coin of v7
    const w = new G2World(g2With({ tax: { head: '1', wealthPerMille: '500' }, start: { coin: '10' } }, G2_PARAMS));
    w.mustAccept('pA', g2Command('k1', 'n/0/0', 9, g2Stage(0, work('0,0'))));
    const daily = (state: WorldState): ExpRow[] => expOf(state, 'n/0/0').filter((r) => r.kind === 'daily');
    const T = Number(G2_PARAMS.calendar.ticksPerDay);
    const [first] = w.tickTo(T).slice(-1);
    // the daily job's items are the first experience items of the day-start tick, actorId order: n/0/0 then n/1/0
    expect(added(first!).map((r) => [r.actorId, r.kind])).toEqual([
      ['n/0/0', 'daily'],
      ['n/1/0', 'daily'],
    ]);
    expect(daily(w.state)).toEqual([
      { kind: 'daily', ate: true, hunger: '0', fatigue: '0', taxPaid: '6', actorId: 'n/0/0', seq: '2', tick: String(T), attention: 'low' },
    ]);
    w.tickTo(2 * T);
    expect(daily(w.state).at(-1)).toMatchObject({ ate: true, hunger: '0', taxPaid: '3', tick: String(2 * T) });
    expect(w.state.rows('exp').every((r) => r.actorId === 'n/0/0' || r.actorId === 'n/1/0')).toBe(true);
  });

  it('a person with a muse row that is not active (it does not eat either) gets no daily item (§12)', () => {
    const w = new G2World(); // T_PARAMS: every person external
    const edit = w.state.edit();
    edit.put('actor', 'n/0/1', { ...w.state.get('actor', 'n/0/1')!, status: 'retired' });
    w.state = edit.build();
    const [c] = w.tickTo(4).slice(-1); // T = 4 starts day 1
    const daily = added(c!).filter((r) => r.kind === 'daily').map((r) => r.actorId);
    expect(daily).toHaveLength(23);
    expect(daily).not.toContain('n/0/1');
    expect(w.state.get('balance', ['n/0/1', 'grain'])!.qty).toBe('2'); // did not eat
  });
});

describe('routines (phase2-rules-m1 §8)', () => {
  it('repeats while the body is idle, waits for its principal, stops at MAX_RUNS with a routineStopped item', () => {
    const w = new G2World();
    const r = routine([g2Stage(0, SAY_HI)], 3, 100);
    w.mustAccept('pA', config('g1', 'n/0/0', { routine: r }));
    const [t1] = w.tick(); // T = 1: no live order: r/1/n/0/0, job due 2, runs 1
    const order = w.state.get('order', 'r/1/n/0/0')!;
    expect(order).toEqual({
      orderId: 'r/1/n/0/0',
      issuer: [ROUTINE_ISSUER, 'n/0/0'],
      actorId: 'n/0/0',
      plan: r.plan,
      pc: '0',
      stageCount: '1',
      status: 'pending',
      reason: null,
      expiresTick: (1 + 1 + 0 + Number(T_PARAMS.calendar.ticksPerDay)).toString(), // T + 1 + Σafter + ticksPerDay
      budgetUsed: '0',
      resultTick: null,
      deltaSeqs: [],
    });
    expect(w.state.get('job', 'r/1/n/0/0/0')).toMatchObject({ kind: 'stage', orderId: 'r/1/n/0/0', stage: '0', issuer: [ROUTINE_ISSUER, 'n/0/0'], dueTick: '2', status: 'pending' });
    expect(t1!.record.executed).toEqual([]);
    expect(museOf(w.state, 'n/0/0')!.routine!.runs).toBe('1');
    // a principal's two-stage command arrives: the routine waits for it
    w.mustAccept('pA', g2Command('k1', 'n/0/0', 20, g2Stage(0, SAY_HI), g2Stage(3, SAY_HI)));
    w.tick(); // T = 2: r/1 completes, j/2/0 runs (o/2 waits for stage 1 at 5): no new routine order
    expect(w.state.get('order', 'r/2/n/0/0')).toBeUndefined();
    w.tickTo(5); // o/2 completes at 5; the routine phase of 5 creates r/5
    expect(w.state.get('order', 'r/3/n/0/0') ?? w.state.get('order', 'r/4/n/0/0')).toBeUndefined();
    expect(w.state.get('order', 'r/5/n/0/0')?.status).toBe('pending');
    w.tickTo(7); // r/5 completes at 6, r/6 created (runs 3), completes at 7; at 7: runs 3 >= 3: MAX_RUNS
    const items = expOf(w.state, 'n/0/0').filter((x) => x.kind !== 'daily' && x.kind !== 'heard');
    expect(items.map((x) => [x.kind, x.tick, (x as { orderKey?: string | null }).orderKey ?? null, (x as { reason?: string | null }).reason ?? null])).toEqual([
      ['order', '2', null, null],
      ['order', '5', 'k1', null],
      ['order', '6', null, null],
      ['order', '7', null, null],
      ['routineStopped', '7', null, 'MAX_RUNS'],
    ]);
    expect(items.at(-1)).toMatchObject({ runs: '3', attention: 'wake' });
    expect(items[0]).toMatchObject({ routine: true, status: 'completed', pc: '1', attention: 'notify' });
    expect(museOf(w.state, 'n/0/0')!.routine).toBeNull();
    w.tick(2);
    expect(w.state.rows('order').filter((o) => o.issuer[0] === ROUTINE_ISSUER)).toHaveLength(3);
    // a principal cannot cancel a routine order: it has no key of its own for it
    expect(w.accept('pA', cancel('c1', 'r/1/n/0/0')).code).toBe('NOT_AVAILABLE');
  });

  it('stops EXPIRED at untilTick and HUNGRY at stopIfHungerAtLeast, checked in that order', () => {
    const w = new G2World();
    w.mustAccept('pA', config('g1', 'n/0/0', { routine: routine([g2Stage(0, SAY_HI)], 1000, 3) }));
    // hungry from day 3 (T = 12): n/0/1's routine stops then
    w.mustAccept('pA', config('g2', 'n/0/1', { routine: routine([g2Stage(0, SAY_HI)], 1000, 1000, 1) }));
    w.tickTo(13);
    const stopped = (a: string): ExpRow[] => expOf(w.state, a).filter((x) => x.kind === 'routineStopped');
    expect(stopped('n/0/0')).toEqual([expect.objectContaining({ reason: 'EXPIRED', runs: '2', tick: '3' })]); // runs at 1, 2
    expect(stopped('n/0/1')).toEqual([expect.objectContaining({ reason: 'HUNGRY', tick: '12' })]);
    expect(w.state.get('vital', 'n/0/1')!.hunger).toBe('1');
  });

  it('stops NO_BODY when the body ends and NO_AUTHORITY when the owner may no longer command it at T + 1', () => {
    const w = new G2World(g2With({ muse: { lifespanTicks: '6' } }, INC_PARAMS));
    doIncarnate(w, 'pM', 's/0'); // m/1: born 0, end 6
    w.mustAccept('pM', config('g1', 'm/1', { routine: routine([g2Stage(0, SAY_HI)], 1000, 1000) }));
    w.mustAccept('pA', config('g2', 'n/0/0', { routine: routine([g2Stage(0, SAY_HI)], 1000, 1000) }));
    w.tickTo(2);
    // the owner's authority over n/0/0 ends at 4 (an edit of the authority row, for the test)
    const edit = w.state.edit();
    edit.put('authority', ['pA', 'n/0/0'], { ...w.state.get('authority', ['pA', 'n/0/0'])!, untilTick: '4' });
    w.state = edit.build();
    w.tickTo(7);
    const stop = (a: string): unknown[] => expOf(w.state, a).filter((x) => x.kind === 'routineStopped').map((x) => [x.tick, (x as { reason: string }).reason]);
    expect(stop('n/0/0')).toEqual([['3', 'NO_AUTHORITY']]); // T + 1 = 4 is not before untilTick 4
    expect(stop('m/1')).toEqual([['6', 'NO_BODY']]); // T >= body.end
  });

  it('a rules switch does not wait for routine orders: it cancels them (RULES_SWITCHED, an "order" item); the routine makes a new one under the new bundle', () => {
    const w = new G2World();
    const r = routine([g2Stage(0, SAY_HI), g2Stage(2, SAY_HI)], 1000, 1000);
    w.mustAccept('pA', config('g1', 'n/0/0', { routine: r }));
    w.tick(2); // T = 1: r/1 made; T = 2: its stage 0 runs, stage 1 due at 4
    expect(w.state.get('order', 'r/1/n/0/0')?.status).toBe('waiting');
    const seq = BigInt(museOf(w.state, 'n/0/0')!.expSeq);
    expect(w.switchRules(RULES_R14V2_DIGEST).code).toBe('RULES_SWITCHED'); // a live routine order does not block it
    const c = w.commits.at(-1)!;
    expect(w.state.get('order', 'r/1/n/0/0')).toMatchObject({ status: 'cancelled', reason: 'RULES_SWITCHED', resultTick: '2', pc: '1' });
    expect(w.state.get('job', 'r/1/n/0/0/1')).toMatchObject({ status: 'cancelled', outcome: null });
    expect(added(c)).toEqual([
      { kind: 'order', actor: 'n/0/0', orderKey: null, routine: true, status: 'cancelled', reason: 'RULES_SWITCHED', pc: '1', actorId: 'n/0/0', seq: (seq + 1n).toString(), tick: '2', attention: 'notify' }, // orderFailed is wake, but a routine's order only notifies (phase2-rules-m3 §6),
    ]);
    // the routine itself stays (runs 1); the routine phase of T = 3 makes the next order, under r14 version 2
    expect(museOf(w.state, 'n/0/0')!.routine).toEqual({ ...r, runs: '1', failures: '0', lastRunTick: '1', lastOrder: 'r/1/n/0/0' });
    const [t3] = w.tick();
    expect(t3!.record.rules).toBe(RULES_R14V2_DIGEST);
    expect(w.state.get('order', 'r/3/n/0/0')?.status).toBe('pending');
    expect(museOf(w.state, 'n/0/0')!.routine!.runs).toBe('2');
  });

  it('a routine order runs only while the owner may command the body at T', () => {
    const w = new G2World();
    w.mustAccept('pA', config('g1', 'n/0/0', { routine: routine([g2Stage(0, SAY_HI)], 1000, 1000) }));
    w.tick();
    expect(w.state.get('order', 'r/1/n/0/0')?.status).toBe('pending');
    const edit = w.state.edit();
    edit.put('authority', ['pA', 'n/0/0'], { ...w.state.get('authority', ['pA', 'n/0/0'])!, untilTick: '2' });
    w.state = edit.build();
    w.tick(); // T = 2: the owner's authority ended at 2: the stage job fails NOT_AVAILABLE
    expect(w.state.get('order', 'r/1/n/0/0')).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
  });
});

describe('the experience log', () => {
  it('read helpers: museOf, musesOwnedBy, expRange (inclusive, clipped to 1 … expSeq, in seq order)', () => {
    const w = new G2World();
    for (let i = 0; i < 11; i++) {
      w.order('pA', 'n/0/0', SAY_HI);
      w.tick();
    }
    // n/0/1 heard 11 times, and had days 1 and 2 (T = 4, 8): 13 items, "10" sorts before "9" by key
    expect(museOf(w.state, 'n/0/1')!.expSeq).toBe('13');
    expect(expRange(w.state, 'n/0/1', '1', '13').map((r) => r.seq)).toEqual(Array.from({ length: 13 }, (_, i) => String(i + 1)));
    expect(expRange(w.state, 'n/0/1', '9', '11').map((r) => r.seq)).toEqual(['9', '10', '11']);
    expect(expRange(w.state, 'n/0/1', 0n, 99n)).toHaveLength(13);
    expect(expRange(w.state, 'n/0/1', '5', '4')).toEqual([]);
    expect(expRange(w.state, 'n/0/1', '14', '20')).toEqual([]);
    expect(expRange(w.state, 'n/9/9', '1', '9')).toEqual([]);
    expect(() => expRange(w.state, 'n/0/1', '01', '2')).toThrow(RangeError);
    expect(museOf(w.state, 'n/0/9')).toBeUndefined();
    expect(musesOwnedBy(w.state, 'pB').map((m) => m.actorId)).toEqual(Array.from({ length: 8 }, (_, i) => `n/1/${String(i)}`));
    expect(musesOwnedBy(w.state, 'nobody')).toEqual([]);
  });

  it('NPC decisions do not depend on any body\'s experience, routine or attention settings (phase2-rules-m1 §11)', () => {
    const w = new G2World(G2_PARAMS); // n/0/0 and n/1/0 external, the rest internal
    w.tick(3);
    const edit = w.state.edit();
    const muse: MuseRow = w.state.get('muse', 'n/0/0')!;
    edit.put('muse', 'n/0/0', { ...muse, expSeq: '1', attention: { ...muse.attention, daily: 'wake', hungerWake: '9' } });
    edit.put('exp', ['n/0/0', '1'], { kind: 'heard', speaker: 'n/1/0', x: '0', y: '0', textB64: 'aGk=', actorId: 'n/0/0', seq: '1', tick: '3', attention: 'notify' });
    const variant = edit.build();
    let a = w.state;
    let b = variant;
    for (let i = 0; i < 40; i++) {
      a = tick(a, w.env).state;
      b = tick(b, w.env).state;
    }
    for (const table of ['mind', 'belief', 'order', 'job'] as const) expect(indepC1(b.dump().control[table]), table).toBe(indepC1(a.dump().control[table]));
    expect(b.stateRoot).toBe(a.stateRoot);
  });
});
