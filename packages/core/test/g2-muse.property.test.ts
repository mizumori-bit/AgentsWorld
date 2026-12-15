// phase2-rules-m1 §11 as properties, at every commit of random g2 histories that
// incarnate Muses, speak, configure attention and routines and tick (see
// g2-history.ts). Everything is checked against an independent model written
// here from the rules:
//  - the experience log: per body exp[a, 1 … expSeq] with nothing else, rows only
//    ever added, none for an actor without a muse row, and, per tick, exactly the
//    items of §4.3 in the order they happen (daily items; then, in execution
//    order, "heard" from the SAY ops of the deltas — so no item from a dry run or
//    a failed stage — and "order" for every order that ended; then routineStopped);
//  - split budgets (§3): per pool, what ran costs no more than the pool's budget,
//    what ran is a prefix of the pool's due jobs, and the first deferred job did
//    not fit — so the mind pool never defers a principal job and vice versa;
//  - routines (§8): stop reasons in their order, a routine order only for a body
//    without a live order (it is then its only live order), runs counted;
//  - incarnation (§5) and config-v1 (§7) commits change exactly what they say.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { g2Numbers, isDayStart, stageCost } from '../src/index.ts';
import type { CommitBundle, ExpRow, G2Params, MuseRow, OrderRow, Stage, WorldEnv, WorldState } from '../src/index.ts';
import { driveG2, g2ScenarioArb } from './g2-history.ts';
import type { G2Step } from './g2-history.ts';
import { indepC1 } from './helpers.ts';
import { fcParams } from './history.ts';

vi.setConfig({ testTimeout: 600_000 });


/** The actorIds of the muse rows a principal owns, in byte order (the model's own reading of the rows). */
function museIdsOwnedBy(state: WorldState, principalId: string): string[] {
  return state
    .rows('muse')
    .filter((m) => m.owner === principalId)
    .map((m) => m.actorId)
    .sort();
}
const LEVELS = ['low', 'notify', 'wake'];
const FIELDS: { readonly [kind: string]: readonly string[] } = {
  born: ['settlementId', 'x', 'y'],
  order: ['actor', 'orderKey', 'routine', 'status', 'reason', 'pc'],
  daily: ['ate', 'hunger', 'fatigue', 'taxPaid'],
  heard: ['speaker', 'x', 'y', 'textB64'],
  routineStopped: ['reason', 'runs'],
};

type Item = { readonly [field: string]: unknown };
type Attention = MuseRow['attention'];

/** The attention level of phase2-rules-m1 §4.2, worked out here. */
function levelOf(attention: Attention, item: Item): string {
  switch (item['kind']) {
    case 'born':
      return 'notify';
    case 'order': {
      const level = item['status'] === 'completed' ? attention.orderDone : attention.orderFailed;
      return item['routine'] === true && level === 'wake' ? 'notify' : level; // phase2-rules-m3 §6
    }
    case 'daily':
      return BigInt(item['hunger'] as string) >= BigInt(attention.hungerWake) ? 'wake' : attention.daily;
    case 'heard':
      return attention.heard;
    default:
      return attention.routineStopped;
  }
}

/** profile v2 §6.4 step 3 / §7 step 2, worked out here. */
function allows(state: WorldState, principal: string, actor: string, op: string, at: bigint): boolean {
  const a = state.get('authority', [principal, actor]);
  return a !== undefined && a.ops.includes(op) && BigInt(a.fromTick) <= at && (a.untilTick === null || at < BigInt(a.untilTick));
}

/** The invariants of the muse and exp tables after every commit. */
function checkMuseState(state: WorldState): void {
  const now = BigInt(state.head().tick);
  const muses = new Map(state.rows('muse').map((m) => [m.actorId, m]));
  for (const npc of state.rows('npc')) {
    const person = state.get('actor', npc.actorId)?.kind === 'person';
    expect(muses.has(npc.actorId), `muse row of ${npc.actorId}`).toBe(person && npc.controller === 'external');
  }
  const seqs = new Map<string, bigint[]>();
  for (const e of state.entries('exp')) {
    const row = e.row;
    expect(e.key).toEqual([row.actorId, row.seq]);
    expect(muses.has(row.actorId), `experience of ${row.actorId}, which has no muse row`).toBe(true);
    expect(Object.keys(row).sort()).toEqual(['actorId', 'attention', 'kind', 'seq', 'tick', ...(FIELDS[row.kind] ?? ['?'])].sort());
    expect(LEVELS).toContain(row.attention);
    expect(BigInt(row.tick) <= now).toBe(true);
    seqs.set(row.actorId, [...(seqs.get(row.actorId) ?? []), BigInt(row.seq)]);
  }
  for (const m of muses.values()) {
    const have = (seqs.get(m.actorId) ?? []).sort((a, b) => (a < b ? -1 : 1));
    expect(have, `exp[${m.actorId}, 1 … ${m.expSeq}]`).toEqual(Array.from({ length: Number(m.expSeq) }, (_, i) => BigInt(i + 1)));
    expect(LEVELS).toContain(m.attention.daily);
    expect(BigInt(m.attention.hungerWake) >= 1n).toBe(true);
    if (m.routine !== null) expect(BigInt(m.routine.runs) <= BigInt(m.routine.maxRuns), `runs of ${m.actorId}`).toBe(true);
  }
}

/** What a commit appended: per actor, its new rows in seq order; and the rows are only ever added. */
function appended(step: G2Step): Map<string, ExpRow[]> {
  const out = new Map<string, ExpRow[]>();
  if (step.commit === null) return out;
  for (const ch of step.commit.record.control) {
    if (ch.table !== 'exp') continue;
    expect(ch.before, 'an experience row changed or vanished').toBeNull();
    expect(ch.after).not.toBeNull();
    const row = ch.after as ExpRow;
    out.set(row.actorId, [...(out.get(row.actorId) ?? []), row]);
  }
  for (const [actorId, rows] of out) {
    rows.sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
    const was = BigInt(step.before.get('muse', actorId)?.expSeq ?? '0');
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => (was + BigInt(i) + 1n).toString()));
    expect(step.after.get('muse', actorId)?.expSeq).toBe((was + BigInt(rows.length)).toString());
  }
  for (const m of step.after.rows('muse')) {
    if (!out.has(m.actorId)) expect(m.expSeq, `expSeq of ${m.actorId} moved without an item`).toBe(step.before.get('muse', m.actorId)?.expSeq ?? '0');
  }
  return out;
}

/** The plan of an order: on its row (mind, routine) or in its command's inbox row. */
function planOf(state: WorldState, order: OrderRow): readonly Stage[] {
  if (order.plan !== undefined) return order.plan;
  const inbox = state.get('inbox', order.issuer);
  if (inbox === undefined || inbox.body.schema !== 'command-v1') throw new Error(`no plan for ${order.orderId}`);
  return inbox.body.plan;
}

/** §3: per pool, the jobs that ran fit its budget, form a prefix of its due jobs, and the first one deferred did not fit. */
function checkPools(step: Extract<G2Step, { kind: 'tick' }>, params: G2Params, seen: Set<string>): void {
  const T = BigInt(step.commit.record.tickAfter);
  const budget = { principal: BigInt(params.limits.tickBudget), mind: BigInt(params.limits.mindBudget) };
  const used = { principal: 0n, mind: 0n };
  const deferred: { principal: bigint | null; mind: bigint | null } = { principal: null, mind: null };
  for (const ref of step.before.duePendingJobs(T)) {
    const job = step.after.get('job', ref.key)!;
    const pool = job.issuer[0] === 'sys/mind' ? 'mind' : 'principal';
    if (job.status === 'cancelled') continue; // cancelled by an earlier cancel job of the tick: not a unit
    const order = step.after.get('order', job.orderId)!;
    const cost = job.kind === 'cancel' ? 1n : stageCost(planOf(step.after, order), Number(job.stage));
    if (job.status === 'pending') {
      expect(job.dueTick).toBe(ref.dueTick.toString());
      if (deferred[pool] === null) {
        deferred[pool] = cost;
        expect(used[pool] + cost > budget[pool], `${job.jobId} was deferred though the ${pool} pool had room`).toBe(true);
        seen.add(`deferred:${pool}`);
      }
      continue;
    }
    expect(job.status).toBe('done');
    expect(deferred[pool], `${job.jobId} ran after its ${pool} pool was cut off`).toBeNull();
    used[pool] += cost;
  }
  expect(used.principal <= budget.principal && used.mind <= budget.mind).toBe(true);
  if (deferred.mind !== null && used.principal > 0n) seen.add('principal-ran-past-mind-cut');
}

/** The events of §4.3 in a tick, per body, in the order they happen (worked out from the records and the rules). */
function expectedItems(step: Extract<G2Step, { kind: 'tick' }>, params: G2Params, seen: Set<string>): Map<string, Item[]> {
  const n = g2Numbers(params);
  const { before, after, commit } = step;
  const T = BigInt(commit.record.tickAfter);
  const out = new Map<string, Item[]>();
  const push = (a: string, item: Item): void => {
    if (before.get('muse', a) === undefined) return; // no muse row, no experience
    out.set(a, [...(out.get(a) ?? []), item]);
  };
  const muses = before.rows('muse');
  // 1. daily items (after the tax, before the population), persons with a muse row in actorId order
  if (isDayStart(n, T)) {
    for (const m of muses) {
      const a = m.actorId;
      const actor = before.get('actor', a)!;
      if (actor.kind !== 'person') continue;
      const vital = before.get('vital', a)!;
      const grain = BigInt(before.get('balance', [a, 'grain'])?.qty ?? '0');
      const coin = BigInt(before.get('balance', [a, 'coin'])?.qty ?? '0');
      const active = actor.status === 'active';
      const ate = active && grain >= 1n;
      let hunger = BigInt(vital.hunger);
      let fatigue = BigInt(vital.fatigue);
      let taxPaid = 0n;
      if (active) {
        hunger = ate ? 0n : hunger + 1n < n.hungerMax ? hunger + 1n : n.hungerMax;
        fatigue = fatigue - n.fatigueRecovery > 0n ? fatigue - n.fatigueRecovery : 0n;
        const due = n.tax + (coin * n.wealthPerMille) / 1000n;
        taxPaid = due < coin ? due : coin;
      }
      push(a, { kind: 'daily', ate, hunger: hunger.toString(), fatigue: fatigue.toString(), taxPaid: taxPaid.toString() });
    }
  }
  // 2. the jobs, in execution order: SAY ops of each successful stage reach the bodies in range as they stand
  // then; an order that ends is an "order" item
  const positions = new Map(before.rows('body').map((b) => [b.actorId, [BigInt(b.x), BigInt(b.y)] as [bigint, bigint]]));
  const deltas = new Map(commit.deltas.map((d) => [d.deltaSeq, d]));
  const ended = (order: OrderRow): void => {
    const routine = order.issuer[0] === 'sys/routine';
    // §12: the key only of the owner's own orders
    const owner = before.get('muse', order.actorId)?.owner;
    push(order.actorId, { kind: 'order', actor: order.actorId, orderKey: order.issuer[0] === owner ? order.issuer[1] : null, routine, status: order.status, reason: order.reason, pc: order.pc });
    if (owner !== undefined && order.issuer[0] !== owner && !routine) seen.add('order-of-another-principal');
    // phase3-rules-m1b §5.2: the issuer's own bodies hear of an order it gave a body it does not own (pD of these
    // histories owns no body, so this stays empty here; r14-contract.test.ts and the goldens cover it)
    if (owner !== undefined && order.issuer[0] !== owner && !order.issuer[0].startsWith('sys/')) {
      for (const b of museIdsOwnedBy(before, order.issuer[0])) {
        push(b, { kind: 'order', actor: order.actorId, orderKey: order.issuer[1], routine: false, status: order.status, reason: order.reason, pc: order.pc });
      }
    }
  };
  const moveBodies = (d: CommitBundle['deltas'][number]): void => {
    for (const ch of d.changes) {
      if (ch.table !== 'body' || ch.after === null) continue;
      const b = ch.after as { actorId: string; x: string; y: string };
      positions.set(b.actorId, [BigInt(b.x), BigInt(b.y)]);
    }
  };
  for (const e of commit.record.executed) {
    if (e.jobId.startsWith('sys/')) {
      moveBodies(deltas.get(e.deltaSeq!)!);
      continue;
    }
    const job = after.get('job', e.jobId)!;
    const order = after.get('order', job.orderId)!;
    if (job.kind === 'cancel') {
      if (e.outcome === 'cancelled') ended(order);
      continue;
    }
    if (e.outcome !== 'ok') {
      ended(order);
      continue;
    }
    const d = deltas.get(e.deltaSeq!)!;
    const speaker = order.actorId;
    let at = positions.get(speaker)!;
    for (const op of d.ops) {
      if (op.kind === 'MOVE') at = [BigInt(op.toX), BigInt(op.toY)];
      if (op.kind !== 'SAY') continue;
      seen.add('say-ran');
      for (const m of muses) {
        const other = m.actorId;
        if (other === speaker || before.get('actor', other)?.status !== 'active') continue;
        const p = positions.get(other);
        if (p === undefined) continue;
        const dx = p[0] > at[0] ? p[0] - at[0] : at[0] - p[0];
        const dy = p[1] > at[1] ? p[1] - at[1] : at[1] - p[1];
        if ((dx > dy ? dx : dy) > n.hearRadius) {
          seen.add('out-of-earshot');
          continue;
        }
        push(other, { kind: 'heard', speaker, x: at[0].toString(), y: at[1].toString(), textB64: op.textB64 });
        seen.add('heard');
      }
    }
    moveBodies(d);
    if (order.status === 'completed' && order.deltaSeqs.at(-1) === e.deltaSeq) ended(order);
  }
  // 3. the routine phase (phase2-rules-m3 §5.2): wait for any live order; count the last run's outcome; stop
  // reasons in their order; everyTicks; then a routine order whose first job waits for the body's pace
  for (const m of muses) {
    const r = m.routine;
    const a = m.actorId;
    const routineOrder = after.get('order', `r/${T.toString()}/${a}`);
    const created = routineOrder !== undefined && step.before.get('order', routineOrder.orderId) === undefined;
    if (r === null) {
      expect(created, `${a} got a routine order without a routine`).toBe(false);
      expect(after.get('muse', a)!.routine).toBeNull();
      continue;
    }
    const isLive = (o: OrderRow): boolean => o.actorId === a && (o.status === 'pending' || o.status === 'waiting');
    const liveAfterJobs = after.rows('order').filter((o) => isLive(o) && !(created && o.orderId === routineOrder.orderId));
    if (liveAfterJobs.length > 0) {
      expect(created, `${a} got a routine order while it had a live order`).toBe(false);
      expect(after.get('muse', a)!.routine, `${a}'s routine changed while its body was busy`).toEqual(r);
      seen.add('routine-waits');
      continue;
    }
    let counted = r;
    if (r.lastOrder !== null) {
      const last = after.get('order', r.lastOrder)!;
      expect(['completed', 'failed', 'expired', 'cancelled']).toContain(last.status);
      const failures = last.status === 'completed' ? 0n : BigInt(r.failures) + 1n;
      if (failures > 0n) seen.add('routine-failure-counted');
      if (last.status === 'completed' && r.failures !== '0') seen.add('routine-failures-reset');
      counted = { ...r, failures: failures.toString(), lastOrder: null };
    }
    const actor = after.get('actor', a);
    const body = after.get('body', a);
    let stop: string | null = null;
    if (actor?.status !== 'active' || body === undefined || T >= BigInt(body.end)) stop = 'NO_BODY';
    else if (!allows(after, m.owner, a, 'command', T + 1n)) stop = 'NO_AUTHORITY';
    else if (BigInt(counted.failures) >= BigInt(counted.stopAfterFailures)) stop = 'FAILING';
    else if (BigInt(counted.runs) >= BigInt(counted.maxRuns)) stop = 'MAX_RUNS';
    else if (T >= BigInt(counted.untilTick)) stop = 'EXPIRED';
    else if (BigInt(after.get('vital', a)!.hunger) >= BigInt(counted.stopIfHungerAtLeast)) stop = 'HUNGRY';
    if (stop !== null) {
      expect(after.get('muse', a)!.routine, `${a}'s routine stops ${stop}`).toBeNull();
      expect(created).toBe(false);
      push(a, { kind: 'routineStopped', reason: stop, runs: counted.runs });
      seen.add(`routine-stop:${stop}`);
      continue;
    }
    if (counted.lastRunTick !== null && T < BigInt(counted.lastRunTick) + BigInt(counted.everyTicks)) {
      expect(created, `${a}'s routine ran again within everyTicks`).toBe(false);
      expect(after.get('muse', a)!.routine).toEqual(counted);
      seen.add('routine-every-waits');
      continue;
    }
    // made only for a body without a live order: it is now the body's only one
    expect(created, `${a}'s routine made no order though the body was idle`).toBe(true);
    if (!created) continue;
    expect(after.rows('order').filter(isLive).map((o) => o.orderId)).toEqual([routineOrder.orderId]);
    expect(after.get('muse', a)!.routine).toEqual({ ...counted, runs: (BigInt(counted.runs) + 1n).toString(), lastRunTick: T.toString(), lastOrder: routineOrder.orderId });
    const span = r.plan.reduce((sum, st) => sum + BigInt(st.after), 0n);
    expect(routineOrder).toEqual({
      orderId: routineOrder.orderId,
      issuer: ['sys/routine', a],
      actorId: a,
      plan: r.plan,
      pc: '0',
      stageCount: String(r.plan.length),
      status: 'pending',
      reason: null,
      expiresTick: (T + 1n + span + n.ticksPerDay).toString(),
      budgetUsed: '0',
      resultTick: null,
      deltaSeqs: [],
    });
    // phase2-rules-m3 §3.3: the first job waits for the body
    const ready = BigInt(after.get('body', a)?.readyTick ?? '0');
    const due = ready > T + 1n ? ready : T + 1n;
    if (due > T + 1n) seen.add('routine-first-job-shifted');
    expect(after.get('job', `${routineOrder.orderId}/0`)).toMatchObject({ dueTick: due.toString(), status: 'pending', issuer: ['sys/routine', a] });
    seen.add('routine-order');
  }
  return out;
}

function checkTickItems(step: Extract<G2Step, { kind: 'tick' }>, env: WorldEnv, seen: Set<string>): void {
  const params = env.params as G2Params;
  const got = appended(step);
  const want = expectedItems(step, params, seen);
  const T = step.commit.record.tickAfter;
  const actors = new Set([...got.keys(), ...want.keys()]);
  for (const a of actors) {
    const attention = step.before.get('muse', a)!.attention;
    const expected: Item[] = (want.get(a) ?? []).map((item) => ({ ...item, attention: levelOf(attention, item) }));
    const actual = (got.get(a) ?? []).map(({ actorId, seq: _s, tick, ...item }) => {
      expect([actorId, tick]).toEqual([a, T]);
      return item;
    });
    expect(indepC1(actual), `the experience of ${a} at ${T}`).toBe(indepC1(expected));
    for (const item of expected) if (item['attention'] === 'wake') seen.add(`wake:${String(item['kind'])}`);
  }
  checkPools(step, params, seen);
}

/**
 * A rules switch (phase1-rules-m2 §11, phase2-rules-m1 §12): every live mind and routine order ends cancelled
 * RULES_SWITCHED with its pending jobs; a body's cancelled order is an "order" item (null key: issued by the
 * system); the routine itself stays.
 */
function checkSwitch(step: Extract<G2Step, { kind: 'rules' }>, got: Map<string, ExpRow[]>, seen: Set<string>): void {
  if (step.commit === null) {
    expect([...got.keys()]).toEqual([]);
    return;
  }
  const tick = step.before.head().tick;
  const want = new Map<string, Item[]>();
  for (const o of step.before.rows('order')) {
    const live = o.status === 'pending' || o.status === 'waiting';
    const system = o.issuer[0] === 'sys/mind' || o.issuer[0] === 'sys/routine';
    const now = step.after.get('order', o.orderId)!;
    if (!live || !system) {
      expect(now).toEqual(o);
      continue;
    }
    expect(now).toEqual({ ...o, status: 'cancelled', reason: 'RULES_SWITCHED', resultTick: tick });
    for (const ref of step.before.pendingJobs()) {
      const job = step.before.get('job', ref.key)!;
      if (job.orderId === o.orderId) expect(step.after.get('job', ref.key)).toEqual({ ...job, status: 'cancelled' });
    }
    if (o.issuer[0] === 'sys/routine') seen.add('switch-cancels-routine');
    if (step.before.get('muse', o.actorId) === undefined) continue;
    want.set(o.actorId, [...(want.get(o.actorId) ?? []), { kind: 'order', actor: o.actorId, orderKey: null, routine: o.issuer[0] === 'sys/routine', status: 'cancelled', reason: 'RULES_SWITCHED', pc: o.pc }]);
    const owner = step.before.get('muse', o.actorId)!.owner;
    if (o.issuer[0] !== owner && !o.issuer[0].startsWith('sys/')) {
      for (const b of museIdsOwnedBy(step.before, o.issuer[0])) {
        want.set(b, [...(want.get(b) ?? []), { kind: 'order', actor: o.actorId, orderKey: o.issuer[1], routine: false, status: 'cancelled', reason: 'RULES_SWITCHED', pc: o.pc }]);
      }
    }
  }
  expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
  for (const [a, items] of want) {
    const attention = step.before.get('muse', a)!.attention;
    const expected = items.map((item) => ({ ...item, attention: levelOf(attention, item) }));
    const actual = got.get(a)!.map(({ actorId: _a, seq: _s, tick: t, ...item }) => {
      expect(t).toBe(tick);
      return item;
    });
    expect(indepC1(actual)).toBe(indepC1(expected));
  }
  for (const m of step.after.rows('muse')) expect(m.routine, `${m.actorId}'s routine survives the switch`).toEqual(step.before.get('muse', m.actorId)!.routine);
}

/** An incarnation (§5): one person less in the settlement, one more body; nothing else of the state moves. */
function checkIncarnation(step: Extract<G2Step, { kind: 'incarnate' }>, params: G2Params): void {
  const before = step.before;
  const after = step.after;
  if (step.commit === null) {
    // ALREADY_INCARNATE exactly when the principal owns a muse row whose actor is active
    const has = before.rows('muse').some((m) => m.owner === step.principal && before.get('actor', m.actorId)?.status === 'active');
    if (step.code === 'ALREADY_INCARNATE') expect(has).toBe(true);
    if (step.code === 'NO_POPULATION') expect(before.get('population', step.settlement)?.count).toBe('0');
    if (step.code === 'NOT_AVAILABLE') expect(before.get('settlement', step.settlement)).toBeUndefined();
    return;
  }
  const k = BigInt(before.get('counters', 'counters')!.incarnations!) + 1n;
  const a = `m/${k.toString()}`;
  const t = before.head().tick;
  expect(before.rows('muse').some((m) => m.owner === step.principal && before.get('actor', m.actorId)?.status === 'active')).toBe(false);
  const p0 = before.get('population', step.settlement)!;
  expect(after.get('population', step.settlement)).toEqual({ ...p0, count: (BigInt(p0.count) - 1n).toString(), incarnated: (BigInt(p0.incarnated) + 1n).toString() });
  const centre = before.get('settlement', step.settlement)!;
  const end = BigInt(t) + BigInt(params.muse.lifespanTicks);
  const MAX = 9223372036854775807n; // phase2-rules-m1 §12: end = min(t + lifespanTicks, 2^63 − 1)
  expect(after.get('body', a)).toEqual({ actorId: a, x: centre.x, y: centre.y, born: t, end: (end < MAX ? end : MAX).toString(), readyTick: '0' });
  expect(after.get('muse', a)).toMatchObject({ owner: step.principal, expSeq: '1', routine: null });
  expect(after.get('exp', [a, '1'])).toEqual({ kind: 'born', settlementId: step.settlement, x: centre.x, y: centre.y, actorId: a, seq: '1', tick: t, attention: 'notify' });
  expect(after.get('authority', [step.principal, a])).toMatchObject({ fromTick: (BigInt(t) + 1n).toString(), untilTick: null });
  // the state changes are exactly the new person and its settlement's population
  expect(step.commit.stateChanges.map((ch) => `${ch.table} ${indepC1(ch.key)}`).sort()).toEqual(
    ['actor', 'body', 'npc', 'vital'].map((tb) => `${tb} ${indepC1(a)}`).concat(['coin', 'grain', 'ore', 'tools', 'wood'].map((r) => `balance ${indepC1([a, r])}`), [`population ${indepC1(step.settlement)}`]).sort(),
  );
  for (const ch of step.commit.stateChanges) if (ch.table === 'balance') expect((ch.after as { qty: string }).qty).toBe('0');
  for (const l of after.rows('ledger')) expect(l).toEqual(before.get('ledger', l.resource));
}

/** A config (§7): the muse row takes its settings in the accepting commit; no order or job is made. */
function checkConfig(step: Extract<G2Step, { kind: 'accept' }>): void {
  if (step.commit === null) return;
  const created = step.commit.record.control.find((ch) => ch.table === 'inbox' && ch.before === null)!;
  const inbox = created.after as { kind: string; body: { actor: string; attention?: Attention; routine?: unknown } };
  if (inbox.kind !== 'config') {
    expect(step.commit.record.control.some((ch) => ch.table === 'muse' || ch.table === 'exp')).toBe(false);
    return;
  }
  const tables = step.commit.record.control.map((ch) => ch.table);
  expect(tables.filter((t) => t !== 'muse')).toEqual(['counters', 'inbox', 'principal']); // no order, no job
  expect(tables.filter((t) => t === 'muse').length <= 1).toBe(true);
  const body = inbox.body;
  const was = step.before.get('muse', body.actor)!;
  expect(was.owner).toBe(created.key[0]);
  let now: MuseRow = was;
  if (body.attention !== undefined) now = { ...now, attention: body.attention };
  if (body.routine !== undefined) {
    now = { ...now, routine: body.routine === null ? null : ({ ...(body.routine), runs: '0', failures: '0', lastRunTick: null, lastOrder: null } as NonNullable<MuseRow['routine']>) };
  }
  expect(indepC1(step.after.get('muse', body.actor))).toBe(indepC1(now));
}

describe('phase2-rules-m1 §11: muses, experience, speech, routines and split budgets in random g2 histories', () => {
  it('property: the experience log and the routines follow the model at every commit; per-pool budgets; incarnation and config commits', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        driveG2(scenario, (step, env) => {
          if (step.kind === 'tick') checkTickItems(step, env, seen);
          else {
            const got = appended(step);
            if (step.kind === 'incarnate') {
              checkIncarnation(step, scenario.params);
              if (step.commit !== null) expect([...got.keys()]).toHaveLength(1);
            } else {
              if (step.kind === 'rules') checkSwitch(step, got, seen);
              else expect([...got.keys()], `a ${step.kind} commit wrote experience`).toEqual([]);
              if (step.kind === 'accept') checkConfig(step);
            }
            seen.add(`${step.kind}:${step.code}`);
          }
          checkMuseState(step.after);
        });
      }),
      fcParams(60),
    );
  }, 600_000);

  it('the generator reaches the interesting outcomes (guards against a vacuous property)', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        driveG2(scenario, (step, env) => {
          if (step.kind === 'tick') checkTickItems(step, env, seen);
          else {
            seen.add(`${step.kind}:${step.code}`);
            if (step.kind === 'rules') checkSwitch(step, appended(step), seen);
            if (step.kind === 'accept' && step.commit !== null) {
              const inbox = step.commit.record.control.find((ch) => ch.table === 'inbox' && ch.before === null)!.after as { kind: string };
              seen.add(`accepted:${inbox.kind}`);
            }
          }
        });
      }),
      // a fixed sample that reaches every outcome below (incarnated bodies whose routine outlives them are rare)
      { numRuns: 80, seed: 12 },
    );
    for (const outcome of [
      'incarnate:INCARNATED',
      'incarnate:ALREADY_INCARNATE',
      'incarnate:NOT_AVAILABLE',
      'incarnate:INVALID_DECLARATION',
      'accepted:config',
      'accepted:command',
      'accept:INVALID_DECLARATION',
      'say-ran',
      'heard',
      'out-of-earshot',
      'routine-order',
      'routine-waits',
      'routine-stop:MAX_RUNS',
      'routine-stop:EXPIRED',
      'routine-stop:HUNGRY',
      'routine-stop:NO_BODY',
      'routine-stop:FAILING',
      'routine-failure-counted',
      'routine-every-waits',
      'deferred:mind',
      'deferred:principal',
      'principal-ran-past-mind-cut',
      'wake:order',
      'wake:daily',
      'switch-cancels-routine',
      'order-of-another-principal',
    ]) {
      expect(seen, `generator never produced ${outcome}; saw ${[...seen].sort().join(' ')}`).toContain(outcome);
    }
  }, 600_000);
});
