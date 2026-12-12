// Replay and Verify of histories with minds (phase1-rules-m2 §5–§7): the think
// phase's control changes and mind orders replay like any other rows, and
// Verify re-runs the think phase, so a mind order the Controller would not
// have produced — or one for an NPC it does not drive — is caught.
import { describe, expect, it, vi } from 'vitest';
import { UnsupportedVersionError, makeWorldEnv, testRegistry } from '../../core/src/index.ts';
import type { CommitBundle, WorldState } from '../../core/src/index.ts';
import { G2World, G2_PARAMS, G2_SEED } from '../../core/test/g2-helpers.ts';
import { indepC1, indepH } from '../../core/test/helpers.ts';
import { MemoryHistory, replay, snapshotOf, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

/** The G2 fixture (22 internal NPCs) for `ticks` ticks, with the state after every commit. */
function g2Minds(ticks: number): { w: G2World; states: WorldState[] } {
  const w = new G2World(G2_PARAMS, G2_SEED);
  const states: WorldState[] = [w.state];
  for (let i = 0; i < ticks; i++) {
    w.tick();
    states.push(w.state);
  }
  return { w, states };
}

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what: string; table?: string; key?: unknown }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

/** Commits whose control diff creates a mind order, with the order's after-image. */
function mindOrderCommits(commits: readonly CommitBundle[]): { index: number; orderId: string; actorId: string }[] {
  const out: { index: number; orderId: string; actorId: string }[] = [];
  commits.forEach((c, index) => {
    for (const ch of c.record.control) {
      if (ch.table === 'order' && ch.before === null && (ch.after as { issuer: string[] }).issuer[0] === 'sys/mind') {
        out.push({ index, orderId: ch.key as string, actorId: (ch.after as { actorId: string }).actorId });
      }
    }
  });
  return out;
}

describe('verify and replay a history in which NPCs think', () => {
  const { w, states } = g2Minds(150);
  const created = mindOrderCommits(w.commits);

  it('the history has mind orders created by the think phase, carried in record.control only', () => {
    expect(created.length).toBeGreaterThan(10);
    const c = w.commits[created[0]!.index]!;
    expect(c.record.control.map((ch) => ch.table)).toEqual(expect.arrayContaining(['counters', 'job', 'mind', 'order']));
    for (const d of c.deltas) for (const ch of d.changes) expect(['job', 'mind', 'order']).not.toContain(ch.table);
    expect(w.state.rows('order').every((o) => o.issuer[0] === 'sys/mind')).toBe(true);
  });

  it('verify re-runs every tick, think phase included; replay reaches every state', () => {
    const h = historyOf(w, [snapshotOf(states[75]!)]);
    expect(verify(h, testRegistry())).toMatchObject({ ok: true, verifiedCommits: '151' });
    expect(verify(h, testRegistry(), { fromSnapshot: 75n })).toMatchObject({ ok: true, basis: 'trusted-boundary' });
    for (const k of [0, 1, 37, 100, 150]) {
      const r = replay(h, { atCommit: BigInt(k) });
      expect(r.head).toEqual(states[k]!.head());
    }
    expect(indepC1(replay(h, { resume: true, fromSnapshot: 75n }).state.dump())).toBe(indepC1(w.state.dump()));
  });
});

describe('an M1 history (generator g2 version 1, r3) is UNSUPPORTED_VERSION, not CORRUPT_HISTORY (phase1-rules-m2 §1)', () => {
  it('verify and replay name the g2 version 1 generator digest', () => {
    const genV1 = indepH('gen-v1', { id: 'g2', version: '1' });
    const r3 = indepH('rules-v1', { id: 'r3', version: '1' });
    const w = new G2World(G2_PARAMS, G2_SEED);
    const record = { ...loose(w.commits[0]!).record, input: { seed: G2_SEED, params: { ...G2_PARAMS, schema: 'g2-params-v1' }, gen: genV1, rules: r3 }, rules: r3 };
    const h = new MemoryHistory({ worldId: 'w', seed: G2_SEED, params: G2_PARAMS }, [{ record, prevHash: '0'.repeat(64), hash: indepH('commit-v2', '0'.repeat(64), record), deltas: [] } as never]);
    expect(verify(h, testRegistry())).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: genV1, commitNo: '0' });
    expect(() => replay(h, { resume: true })).toThrow(UnsupportedVersionError);
  });
});

describe('a rules switch among busy NPCs (phase1-rules-m2 §11) is re-executed by verify', () => {
  const w = new G2World(G2_PARAMS, G2_SEED);
  w.tick(10); // nine NPCs are busy with mind orders at T = 10 on G2 v4
  const v2 = indepH('rules-v1', { id: 'r11', version: '2' });
  const switched = w.switchRules(v2);
  w.tick(20);
  const switchIndex = w.commits.findIndex((c) => c.record.kind === 'rules');

  it('the switch cancels the live mind orders in its own commit, and the whole history verifies and replays', () => {
    expect(switched.code).toBe('RULES_SWITCHED');
    const control = w.commits[switchIndex]!.record.control;
    expect(control.filter((ch) => ch.table === 'order').length).toBeGreaterThan(3);
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true, verifiedCommits: String(w.commits.length) });
    expect(replay(historyOf(w), { resume: true }).head).toEqual(w.state.head());
  });

  it('a switch commit that leaves the mind orders running is refused by verify (replay accepts it)', () => {
    const c = loose(w.commits[switchIndex]!);
    c.record.control = c.record.control.filter((ch) => ch.table === 'rules');
    const base = replay(historyOf(w), { atCommit: BigInt(switchIndex - 1) }).state;
    const forged = forgeOn(base, c);
    const h = historyOf({ commits: w.commits.slice(0, switchIndex), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.liveOrderCount()).toBeGreaterThan(3);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(switchIndex), what: 'control' });
  });
});

describe('mind-order forgeries', () => {
  const { w, states } = g2Minds(60);
  const created = mindOrderCommits(w.commits);
  const first = created[0]!;
  const forgeAt = (index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> => {
    const c = loose(w.commits[index]!);
    change(c);
    const forged = forgeOn(states[index - 1]!, c);
    return historyOf({ commits: w.commits.slice(0, index), env: makeWorldEnv(G2_SEED, G2_PARAMS) }).put(asRecorded(forged.commit));
  };
  const orderChange = (c: LooseCommit, orderId: string): LooseChange => c.record.control.find((ch) => ch.table === 'order' && ch.key === orderId)!;

  it('a mind order the Controller would not have produced (another plan): replay accepts it, verify re-thinks and refuses it', () => {
    const h = forgeAt(first.index, (c) => {
      const order = orderChange(c, first.orderId).after as { plan: { after: string; ops: Record<string, string>[] }[] };
      const last = order.plan.at(-1)!;
      // send the NPC somewhere else: the last op now names a different place
      last.ops[0] = last.ops[0]!['kind'] === 'MOVE' ? { kind: 'MOVE', toX: '0', toY: '0' } : { kind: 'WORK', site: '0,0' };
    });
    expect(replay(h, { resume: true }).commitNo).toBe(String(first.index));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(first.index), what: 'control', table: 'order', key: first.orderId });
  });

  it('a mind order for an NPC that chose to rest: verify refuses it', () => {
    // find a tick in which an NPC rested (its mind row moved by restTicks, no order of its own)
    const rests: { index: number; actorId: string }[] = [];
    w.commits.forEach((c, index) => {
      if (index === 0) return;
      for (const ch of c.record.control) {
        if (ch.table !== 'mind') continue;
        const actorId = ch.key as string;
        if (!c.record.control.some((o) => o.table === 'order' && o.before === null && (o.after as { actorId: string }).actorId === actorId)) rests.push({ index, actorId });
      }
    });
    const found = rests[0];
    if (found === undefined) throw new Error('nobody rested');
    const { index, actorId } = found;
    const T = w.commits[index]!.record.tickAfter;
    const orderId = `m/${T}/${actorId}`;
    const issuer = ['sys/mind', actorId];
    const h = forgeAt(index, (c) => {
      c.record.control.push(
        { table: 'job', key: `${orderId}/0`, before: null, after: { jobId: `${orderId}/0`, kind: 'stage', orderId, stage: '0', issuer, dueTick: String(BigInt(T) + 1n), enqueueSeq: '999', status: 'pending', outcome: null } },
        { table: 'order', key: orderId, before: null, after: { orderId, issuer, actorId, plan: [{ after: '0', ops: [{ kind: 'CRAFT', recipe: 'tools' }] }], pc: '0', stageCount: '1', status: 'pending', reason: null, expiresTick: '999', budgetUsed: '0', resultTick: null, deltaSeqs: [] } },
      );
    });
    expect(replay(h, { resume: true }).state.get('order', orderId)).toBeDefined();
    const result = verify(h, testRegistry());
    expectMismatch(result, { commitNo: String(index), what: 'control' });
    if (!result.ok && result.code === 'CORRUPT_HISTORY') expect(['job', 'order']).toContain(result.mismatch.table);
  });

  it('a mind order created for an external NPC (n/0/0 is driven by pA): replay accepts it, verify refuses it', () => {
    const index = first.index;
    const T = w.commits[index]!.record.tickAfter;
    const orderId = `m/${T}/n/0/0`;
    const issuer = ['sys/mind', 'n/0/0'];
    const h = forgeAt(index, (c) => {
      c.record.control.push(
        { table: 'job', key: `${orderId}/0`, before: null, after: { jobId: `${orderId}/0`, kind: 'stage', orderId, stage: '0', issuer, dueTick: String(BigInt(T) + 1n), enqueueSeq: '999', status: 'pending', outcome: null } },
        { table: 'order', key: orderId, before: null, after: { orderId, issuer, actorId: 'n/0/0', plan: [{ after: '0', ops: [{ kind: 'WORK', site: '0,0' }] }], pc: '0', stageCount: '1', status: 'pending', reason: null, expiresTick: '999', budgetUsed: '0', resultTick: null, deltaSeqs: [] } },
      );
    });
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.get('npc', 'n/0/0')?.controller).toBe('external');
    expect(replayed.get('order', orderId)?.issuer).toEqual(issuer);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', key: `${orderId}/0` });
  });

  it('a think phase left out (the mind order, its job and the mind row removed): verify refuses it', () => {
    const h = forgeAt(first.index, (c) => {
      c.record.control = c.record.control.filter(
        (ch) => !(ch.table === 'order' && ch.key === first.orderId) && !(ch.table === 'job' && ch.key === `${first.orderId}/0`) && !(ch.table === 'mind' && ch.key === first.actorId),
      );
    });
    expect(replay(h, { resume: true }).state.get('order', first.orderId)).toBeUndefined();
    expectMismatch(verify(h, testRegistry()), { commitNo: String(first.index), what: 'control' });
  });
});
