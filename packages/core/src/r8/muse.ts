import { isIntString, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { authorityAllows } from '../r2/authority.ts';
import { spanOf } from '../r2/schema.ts';
import type { RowReader, StateDraft } from '../state.ts';
import type { Attention, AttentionLevel, ExpItem, ExpRow, G2Env, JobRow, MuseRow, OrderRow, RoutineState } from '../types.ts';

// The bodies of external Muses (phase2-rules-m1 §4, §8): their control rows, the
// experience log and the routine phase.

/** The issuer principal of every routine order (phase2-rules-m1 §8). */
export const ROUTINE_ISSUER = 'sys/routine';

/** The attention settings a new muse row starts with (phase2-rules-m1 §4.1). */
export const DEFAULT_ATTENTION: Attention = Object.freeze({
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

/** The attention level of an item under a body's settings (phase2-rules-m1 §4.2). */
export function attentionFor(attention: Attention, item: ExpItem): AttentionLevel {
  switch (item.kind) {
    case 'born':
      return 'notify';
    case 'order':
      return item.status === 'completed' ? attention.orderDone : attention.orderFailed;
    case 'daily':
      return BigInt(item.hunger) >= BigInt(attention.hungerWake) ? 'wake' : attention.daily;
    case 'heard':
      return attention.heard;
    case 'routineStopped':
      return attention.routineStopped;
  }
}

/**
 * append(a, item) (phase2-rules-m1 §4.2): muse[a].expSeq += 1 and the item, with
 * actorId, seq, tick and its attention level, becomes exp[a, seq]. An actor
 * without a muse row gets nothing (NPCs keep no experience log).
 */
export function appendExp(draft: StateDraft, actorId: string, item: ExpItem, tick: string): void {
  const muse = draft.get('muse', actorId);
  if (muse === undefined) return;
  const seq = toIntString(BigInt(muse.expSeq) + 1n);
  draft.put('muse', actorId, { ...muse, expSeq: seq });
  const row: ExpRow = { ...item, actorId, seq, tick, attention: attentionFor(muse.attention, item) };
  draft.put('exp', [actorId, seq], row);
}

/**
 * The "order" item of an order of a body owned by `owner` that has just ended (phase2-rules-m1 §4.2, §12):
 * `orderKey` is issuer[1] only when issuer[0] is the owner (another principal's key never reaches the
 * owner's log); a routine order's is null.
 */
export function orderExpItem(order: OrderRow, owner: string): ExpItem {
  const routine = isRoutineOrder(order);
  return { kind: 'order', orderKey: order.issuer[0] === owner ? order.issuer[1] : null, routine, status: order.status, reason: order.reason, pc: order.pc };
}

/** The order of a body ended at tick T: its "order" item (phase2-rules-m1 §4.3); nothing for an actor without a muse row. */
export function orderEndedExp(draft: StateDraft, order: OrderRow, T: bigint): void {
  const muse = draft.get('muse', order.actorId);
  if (muse === undefined) return;
  appendExp(draft, order.actorId, orderExpItem(order, muse.owner), toIntString(T));
}

/**
 * Step 2 of a routine order's stage job (phase2-rules-m1 §8): the body still
 * has a muse row and its owner has command authority over it at T.
 */
export function routineAuthorized(reader: RowReader, order: OrderRow, T: bigint): boolean {
  const muse = reader.get('muse', order.actorId);
  return muse !== undefined && authorityAllows(reader, muse.owner, order.actorId, 'command', T);
}

/** Why a routine stops at T (phase2-rules-m1 §8 step 1, first reason that applies), or null. */
function stopReason(reader: RowReader, muse: MuseRow, routine: RoutineState, T: bigint): string | null {
  const a = muse.actorId;
  if (BigInt(routine.runs) >= BigInt(routine.maxRuns)) return 'MAX_RUNS';
  if (T >= BigInt(routine.untilTick)) return 'EXPIRED';
  const vital = reader.get('vital', a);
  if (vital === undefined) throw new InvariantError(`the body ${a} has no vital row`);
  if (BigInt(vital.hunger) >= BigInt(routine.stopIfHungerAtLeast)) return 'HUNGRY';
  const actor = reader.get('actor', a);
  const body = reader.get('body', a);
  if (actor === undefined || actor.status !== 'active' || body === undefined || T >= BigInt(body.end)) return 'NO_BODY';
  if (!authorityAllows(reader, muse.owner, a, 'command', T + 1n)) return 'NO_AUTHORITY';
  return null;
}

/**
 * The routine phase of tick T (phase2-rules-m1 §8), after the jobs and before
 * the think phase: every muse row with a routine, in actorId byte order. A
 * routine that must stop is set to null and the body gets a "routineStopped"
 * item; a body with any live order (whoever issued it) waits; otherwise a
 * routine order "r/T/actorId" with the routine's plan, its first job due at
 * T + 1 (enqueueSeq issued here), and runs + 1. Control rows only.
 */
export function routinePhase(draft: StateDraft, env: G2Env, T: bigint, nextEnqueueSeq: () => string): void {
  const n = g2Numbers(env.params);
  const tStr = toIntString(T);
  for (const muse of draft.rows('muse')) {
    const routine = muse.routine;
    if (routine === null) continue;
    const a = muse.actorId;
    const stop = stopReason(draft, muse, routine, T);
    if (stop !== null) {
      draft.put('muse', a, { ...muse, routine: null });
      appendExp(draft, a, { kind: 'routineStopped', reason: stop, runs: routine.runs }, tStr);
      continue;
    }
    if (draft.liveOrderCountOfActor(a) > 0) continue;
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
      dueTick: toIntString(T + 1n),
      enqueueSeq: nextEnqueueSeq(),
      status: 'pending',
      outcome: null,
    };
    draft.put('order', orderId, order);
    draft.put('job', job.jobId, job);
    draft.put('muse', a, { ...muse, routine: { ...routine, runs: toIntString(BigInt(routine.runs) + 1n) } });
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
