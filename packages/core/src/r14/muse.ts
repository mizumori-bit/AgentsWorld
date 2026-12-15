import { isIntString, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { authorityAllows } from '../r2/authority.ts';
import { spanOf } from '../r2/schema.ts';
import type { RowReader, StateDraft } from '../state.ts';
import type { Attention, AttentionLevel, ExpItem, ExpRow, G2Env, JobRow, MuseRow, OrderRow, RoutineState } from '../types.ts';

// The bodies of external Muses (phase2-rules-m1 §4, §8): their control rows, the
// experience log and the routine phase.

/**
 * The due tick of a new order's first stage job (phase2-rules-m3 §3.3): max(d, body.readyTick), the body as
 * the state has it now; d when there is no body.
 */
export function firstDueTick(reader: RowReader, actorId: string, d: bigint): bigint {
  const ready = BigInt(reader.get('body', actorId)?.readyTick ?? '0');
  return ready > d ? ready : d;
}

/** The issuer principal of every routine order (phase2-rules-m1 §8). */
export const ROUTINE_ISSUER = 'sys/routine';

/**
 * The attention settings a new muse row starts with (phase2-rules-m1 §4.1; contract: phase3-rules-m1 §7; org:
 * phase3-rules-m2 §7; research: phase3-rules-m3 §4.4, §9).
 */
export const DEFAULT_ATTENTION: Attention = Object.freeze({
  contract: 'notify',
  org: 'notify',
  research: 'notify',
  daily: 'low',
  heard: 'notify',
  hungerWake: '3',
  orderDone: 'notify',
  orderFailed: 'wake',
  routineStopped: 'wake',
});

/** A fresh muse row: expSeq 0, no routine, the default attention (phase2-rules-m1 §4.1, §5). */
export function newMuseRow(actorId: string, owner: string): MuseRow {
  return { actorId, owner, expSeq: '0', routine: null, attention: { ...DEFAULT_ATTENTION } };
}

/** True for a routine order: issuer ["sys/routine", actorId] (phase2-rules-m1 §8). */
export function isRoutineOrder(order: OrderRow): boolean {
  return order.issuer[0] === ROUTINE_ISSUER;
}

/** The attention level of an item under a body's settings (phase2-rules-m1 §4.2, phase2-rules-m3 §6). */
export function attentionFor(attention: Attention, item: ExpItem): AttentionLevel {
  switch (item.kind) {
    case 'born':
      return 'notify';
    case 'order': {
      const level = item.status === 'completed' ? attention.orderDone : attention.orderFailed;
      // phase2-rules-m3 §6: a routine's order never wakes the Muse (only its routineStopped does)
      return item.routine && level === 'wake' ? 'notify' : level;
    }
    case 'daily':
      return BigInt(item.hunger) >= BigInt(attention.hungerWake) ? 'wake' : attention.daily;
    case 'heard':
      return attention.heard;
    case 'routineStopped':
      return attention.routineStopped;
    case 'contract':
      // phase3-rules-m1b §6: an offer is raised one level (low → notify, notify → wake, wake → wake)
      if (item.event === 'offered') return raised(attention.contract);
      return attention.contract;
    case 'org':
      // phase3-rules-m2 §7: an invitation is raised one level (a proposal awaiting the body's own vote is
      // raised by its writer, which knows whose vote is still needed)
      return item.event === 'invited' ? raised(attention.org) : attention.org;
    case 'research':
      // phase3-rules-m3 §9: the decision of a review is raised one level
      return item.event === 'accepted' || item.event === 'rejected' ? raised(attention.research) : attention.research;
  }
}

/** One attention level higher (low → notify, notify → wake, wake → wake). */
export function raised(level: AttentionLevel): AttentionLevel {
  return level === 'low' ? 'notify' : 'wake';
}

/**
 * append(a, item) (phase2-rules-m1 §4.2): muse[a].expSeq += 1 and the item, with
 * actorId, seq, tick and its attention level, becomes exp[a, seq]. An actor
 * without a muse row gets nothing (NPCs keep no experience log).
 */
export function appendExp(draft: StateDraft, actorId: string, item: ExpItem, tick: string, raise = false): void {
  const muse = draft.get('muse', actorId);
  if (muse === undefined) return;
  const seq = toIntString(BigInt(muse.expSeq) + 1n);
  draft.put('muse', actorId, { ...muse, expSeq: seq });
  const level = attentionFor(muse.attention, item);
  const row: ExpRow = { ...item, actorId, seq, tick, attention: raise ? raised(level) : level };
  draft.put('exp', [actorId, seq], row);
}

/**
 * The "order" item of an order of a body owned by `owner` that has just ended (phase2-rules-m1 §4.2, §12):
 * `orderKey` is issuer[1] only when issuer[0] is the owner (another principal's key never reaches the
 * owner's log); a routine order's is null.
 */
export function orderExpItem(order: OrderRow, owner: string): ExpItem {
  const routine = isRoutineOrder(order);
  return {
    kind: 'order',
    actor: order.actorId,
    orderKey: order.issuer[0] === owner ? order.issuer[1] : null,
    routine,
    status: order.status,
    reason: order.reason,
    pc: order.pc,
  };
}

/**
 * The order of a body ended at tick T: its "order" item (phase2-rules-m1 §4.3, with "actor", phase3-rules-m1b
 * §5); nothing for an actor without a muse row. An order a principal q issued for a body it does not own (a
 * delegation) also gives every body q owns, in actorId order, an item with q's own key (phase3-rules-m1b §5.2).
 */
export function orderEndedExp(draft: StateDraft, order: OrderRow, T: bigint): void {
  const muse = draft.get('muse', order.actorId);
  if (muse === undefined) return;
  const tick = toIntString(T);
  appendExp(draft, order.actorId, orderExpItem(order, muse.owner), tick);
  const q = order.issuer[0];
  if (q.startsWith('sys/') || q === muse.owner) return;
  const item: ExpItem = { kind: 'order', actor: order.actorId, orderKey: order.issuer[1], routine: false, status: order.status, reason: order.reason, pc: order.pc };
  for (const b of draft.museIdsOf(q)) appendExp(draft, b, item, tick);
}

/**
 * Step 2 of a routine order's stage job (phase2-rules-m1 §8): the body still
 * has a muse row and its owner has command authority over it at T.
 */
export function routineAuthorized(reader: RowReader, order: OrderRow, T: bigint): boolean {
  const muse = reader.get('muse', order.actorId);
  return muse !== undefined && authorityAllows(reader, muse.owner, order.actorId, 'command', T);
}

/**
 * Why a routine stops at T (phase2-rules-m3 §5.2 step 3, the first reason that applies, in this order:
 * NO_BODY, NO_AUTHORITY, FAILING, MAX_RUNS, EXPIRED, HUNGRY), or null.
 */
function stopReason(reader: RowReader, muse: MuseRow, routine: RoutineState, T: bigint): string | null {
  const a = muse.actorId;
  const actor = reader.get('actor', a);
  const body = reader.get('body', a);
  if (actor === undefined || actor.status !== 'active' || body === undefined || T >= BigInt(body.end)) return 'NO_BODY';
  if (!authorityAllows(reader, muse.owner, a, 'command', T + 1n)) return 'NO_AUTHORITY';
  if (BigInt(routine.failures) >= BigInt(routine.stopAfterFailures)) return 'FAILING';
  if (BigInt(routine.runs) >= BigInt(routine.maxRuns)) return 'MAX_RUNS';
  if (T >= BigInt(routine.untilTick)) return 'EXPIRED';
  const vital = reader.get('vital', a);
  if (vital === undefined) throw new InvariantError(`the body ${a} has no vital row`);
  if (BigInt(vital.hunger) >= BigInt(routine.stopIfHungerAtLeast)) return 'HUNGRY';
  return null;
}

/**
 * The routine phase of tick T (phase2-rules-m3 §5.2, replacing phase2-rules-m1 §8), after the jobs and
 * before the think phase: every muse row with a routine, in actorId byte order.
 *  1. A body with any live order (whoever issued it) waits: nothing changes.
 *  2. The outcome of the routine's last order (now ended) is counted: completed resets `failures` to 0,
 *     anything else adds 1; `lastOrder` becomes null.
 *  3. A routine that must stop is set to null and the body gets a "routineStopped" item.
 *  4. Within everyTicks of the last run's order nothing more happens (step 2's counting stays).
 *  5. Otherwise a routine order "r/T/actorId" with the routine's plan, its first job due at
 *     max(T + 1, readyTick) (enqueueSeq issued here); runs + 1, lastRunTick = T, lastOrder = the order.
 * Control rows only.
 */
export function routinePhase(draft: StateDraft, env: G2Env, T: bigint, nextEnqueueSeq: () => string): void {
  const n = g2Numbers(env.params);
  const tStr = toIntString(T);
  for (const muse of draft.rows('muse')) {
    if (muse.routine === null) continue;
    const a = muse.actorId;
    // 1. wait for every live order of the body
    if (draft.liveOrderCountOfActor(a) > 0) continue;
    // 2. count the outcome of the last run
    let routine: RoutineState = muse.routine;
    if (routine.lastOrder !== null) {
      const last = draft.get('order', routine.lastOrder);
      if (last === undefined) throw new InvariantError(`the routine of ${a} names a missing order ${routine.lastOrder}`);
      routine = { ...routine, failures: last.status === 'completed' ? '0' : toIntString(BigInt(routine.failures) + 1n), lastOrder: null };
    }
    // 3. stop
    const stop = stopReason(draft, muse, routine, T);
    if (stop !== null) {
      draft.put('muse', a, { ...muse, routine: null });
      appendExp(draft, a, { kind: 'routineStopped', reason: stop, runs: routine.runs }, tStr);
      continue;
    }
    // 4. not yet again
    // as mathematical integers (§10): T − lastRunTick < everyTicks
    if (routine.lastRunTick !== null && T - BigInt(routine.lastRunTick) < BigInt(routine.everyTicks)) {
      if (routine !== muse.routine) draft.put('muse', a, { ...muse, routine });
      continue;
    }
    // 5. the next run
    const orderId = `r/${tStr}/${a}`;
    const issuer = [ROUTINE_ISSUER, a] as const;
    const order: OrderRow = {
      orderId,
      issuer,
      actorId: a,
      plan: routine.plan,
      pc: '0',
      stageCount: toIntString(BigInt(routine.plan.length)),
      status: 'pending',
      reason: null,
      expiresTick: toIntString(T + 1n + spanOf(routine.plan) + n.ticksPerDay),
      budgetUsed: '0',
      resultTick: null,
      deltaSeqs: [],
    };
    const job: JobRow = {
      jobId: `${orderId}/0`,
      kind: 'stage',
      orderId,
      stage: '0',
      issuer,
      dueTick: toIntString(firstDueTick(draft, a, T + 1n)),
      enqueueSeq: nextEnqueueSeq(),
      status: 'pending',
      outcome: null,
    };
    draft.put('order', orderId, order);
    draft.put('job', job.jobId, job);
    draft.put('muse', a, { ...muse, routine: { ...routine, runs: toIntString(BigInt(routine.runs) + 1n), lastRunTick: tStr, lastOrder: orderId } });
  }
}

// ---------------------------------------------------------------------------
// Read helpers (for the gateway; no rule depends on them)
// ---------------------------------------------------------------------------

/** The muse row of a body (phase2-rules-m1 §4.1), or undefined for an actor that is not an external body. */
export function museOf(reader: RowReader, actorId: string): MuseRow | undefined {
  return reader.get('muse', actorId);
}

/** Every muse row whose owner is `principalId`, in actorId byte order. */
export function musesOwnedBy(reader: { rows(table: 'muse'): readonly MuseRow[] }, principalId: string): MuseRow[] {
  return reader.rows('muse').filter((m) => m.owner === principalId);
}

/**
 * The experience items exp[actorId, from … to] of a body, in seq order, the
 * range clipped to 1 … expSeq (phase2-rules-m1 §4.2). `from` and `to` are
 * IntStrings (or bigints); an empty or inverted range, or an actor without a
 * muse row, gives []. Each row is read by its key: the cost is the size of
 * the range, not of the log.
 */
export function expRange(reader: RowReader, actorId: string, from: string | bigint, to: string | bigint): ExpRow[] {
  const muse = reader.get('muse', actorId);
  if (muse === undefined) return [];
  if ((typeof from === 'string' && !isIntString(from)) || (typeof to === 'string' && !isIntString(to))) {
    throw new RangeError('expRange: from and to must be IntStrings');
  }
  let lo = typeof from === 'bigint' ? from : BigInt(from);
  let hi = typeof to === 'bigint' ? to : BigInt(to);
  const last = BigInt(muse.expSeq);
  if (lo < 1n) lo = 1n;
  if (hi > last) hi = last;
  const out: ExpRow[] = [];
  for (let s = lo; s <= hi; s += 1n) {
    const row = reader.get('exp', [actorId, toIntString(s)]);
    if (row === undefined) throw new InvariantError(`experience ${actorId} #${s.toString()} is missing`);
    out.push(row);
  }
  return out;
}
