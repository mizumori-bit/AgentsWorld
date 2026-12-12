import { toIntString } from '@mw/canon';
import { InvariantError } from './errors.ts';
import type { RowReader } from './state.ts';
import type { InternalReceipt, PublicReceipt, ReceiptStatus } from './types.ts';

/**
 * Both receipts are derived from the inbox row and the order row (command) or
 * the cancel job row (cancel); a config (phase2-rules-m1 §7) is "applied" from
 * its acceptance on. Nothing here is stored.
 *
 * `deferred` is shown when the unit's pending job has dueTick <= current tick,
 * i.e. it was eligible in an already committed tick and was held back.
 */
function project(reader: RowReader, principalId: string, key: string): InternalReceipt | undefined {
  const inbox = reader.get('inbox', [principalId, key]);
  if (inbox === undefined) return undefined;
  const clock = reader.get('clock', 'clock');
  if (clock === undefined) throw new InvariantError('missing clock row');
  const now = BigInt(clock.tick);
  const base = {
    principalId: inbox.principalId,
    key: inbox.key,
    kind: inbox.kind,
    payloadDigest: inbox.payloadDigest,
    principalSeq: inbox.principalSeq,
    // a command's first stage job may be due later than E (r11, phase2-rules-m3 §3.3, §10): the receipt shows it
    eligibleTick: inbox.kind === 'command' ? (reader.get('job', `j/${inbox.acceptSeq}/0`)?.dueTick ?? inbox.eligibleTick) : inbox.eligibleTick,
  };

  if (inbox.kind === 'command') {
    const order = reader.get('order', `o/${inbox.acceptSeq}`);
    if (order === undefined) throw new InvariantError('a command inbox row has no order');
    const jobId = `j/${inbox.acceptSeq}/${order.pc}`;
    let status: ReceiptStatus;
    if (order.status === 'pending' || order.status === 'waiting') {
      const job = reader.get('job', jobId);
      const held = job !== undefined && job.status === 'pending' && BigInt(job.dueTick) <= now;
      status = held ? 'deferred' : order.status === 'pending' ? 'accepted' : 'waiting';
    } else {
      status = order.status;
    }
    return {
      ...base,
      status,
      reason: order.reason,
      resultTick: order.resultTick,
      pc: order.pc,
      stageCount: order.stageCount,
      deltaCount: toIntString(BigInt(order.deltaSeqs.length)),
      targetKey: null,
      outcome: null,
      acceptSeq: inbox.acceptSeq,
      orderId: order.orderId,
      jobId,
      deltaSeqs: order.deltaSeqs,
    };
  }

  if (inbox.kind !== 'cancel') {
    // phase2-rules-m1 §7, phase3-rules-m1 §4.1 step 5: a config or a contract envelope is applied at acceptance;
    // there is no order or job
    return {
      ...base,
      status: 'applied',
      reason: null,
      resultTick: null,
      pc: null,
      stageCount: null,
      deltaCount: null,
      targetKey: null,
      outcome: null,
      acceptSeq: inbox.acceptSeq,
      orderId: null,
      jobId: null,
      deltaSeqs: null,
    };
  }

  if (inbox.body.schema !== 'cancel-v2') throw new InvariantError('a cancel inbox row does not hold a cancel-v2 body');
  const jobId = `c/${inbox.acceptSeq}`;
  const job = reader.get('job', jobId);
  if (job === undefined) throw new InvariantError('a cancel inbox row has no cancel job');
  let status: ReceiptStatus;
  if (job.status === 'pending') status = BigInt(job.dueTick) <= now ? 'deferred' : 'accepted';
  else status = 'completed';
  return {
    ...base,
    status,
    reason: null,
    resultTick: null,
    pc: null,
    stageCount: null,
    deltaCount: null,
    targetKey: inbox.body.targetKey,
    outcome: job.outcome,
    acceptSeq: inbox.acceptSeq,
    orderId: job.orderId,
    jobId,
    deltaSeqs: null,
  };
}

/**
 * Public receipt (profile §8.3) of the unit `key` of `principalId`, or
 * undefined when that principal has no such unit. It is what the requesting
 * principal may see: no acceptSeq, orderId, jobId, enqueueSeq or deltaSeq,
 * only its own per-principal `principalSeq`. Status: the order's status for a
 * command (`pending` shown as `accepted`); `accepted` / `completed` for a cancel;
 * `applied` for a config (every other field but the common ones null);
 * `deferred` while the unit's pending job is overdue.
 */
export function publicReceiptOf(reader: RowReader, principalId: string, key: string): PublicReceipt | undefined {
  const r = project(reader, principalId, key);
  if (r === undefined) return undefined;
  return {
    principalId: r.principalId,
    key: r.key,
    kind: r.kind,
    payloadDigest: r.payloadDigest,
    principalSeq: r.principalSeq,
    eligibleTick: r.eligibleTick,
    status: r.status,
    reason: r.reason,
    resultTick: r.resultTick,
    pc: r.pc,
    stageCount: r.stageCount,
    deltaCount: r.deltaCount,
    targetKey: r.targetKey,
    outcome: r.outcome,
  };
}

/**
 * Developer-only receipt for `inspect`: the public receipt plus acceptSeq,
 * orderId, jobId and deltaSeqs. Never return it to a principal (profile §8.3, §9).
 */
export function internalReceiptOf(reader: RowReader, principalId: string, key: string): InternalReceipt | undefined {
  return project(reader, principalId, key);
}
