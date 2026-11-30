import { InvariantError } from './errors.ts';
import type { RowReader } from './state.ts';
import type { Receipt, ReceiptStatus } from './types.ts';

/**
 * Receipt projection (profile §8.3): derived from the inbox row and the order
 * row (command) or the cancel job row (cancel). Nothing here is stored.
 *
 * `deferred` is shown when the unit's pending job has dueTick <= current tick,
 * i.e. it was eligible in an already committed tick and was held back.
 * Returns undefined when (principalId, key) has no inbox row.
 */
export function receiptOf(reader: RowReader, principalId: string, key: string): Receipt | undefined {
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
    acceptSeq: inbox.acceptSeq,
    eligibleTick: inbox.eligibleTick,
  };

  if (inbox.kind === 'command') {
    const order = reader.get('order', `o/${inbox.acceptSeq}`);
    if (order === undefined) throw new InvariantError(`inbox row without order o/${inbox.acceptSeq}`);
    let status: ReceiptStatus;
    if (order.status === 'pending' || order.status === 'waiting') {
      const job = reader.get('job', `j/${inbox.acceptSeq}/${order.pc}`);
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
      orderId: order.orderId,
      pc: order.pc,
      stageCount: order.stageCount,
      deltaSeqs: order.deltaSeqs,
      outcome: null,
    };
  }

  const job = reader.get('job', `c/${inbox.acceptSeq}`);
  if (job === undefined) throw new InvariantError(`inbox row without cancel job c/${inbox.acceptSeq}`);
  let status: ReceiptStatus;
  if (job.status === 'pending') status = BigInt(job.dueTick) <= now ? 'deferred' : 'accepted';
  else status = 'completed';
  return {
    ...base,
    status,
    reason: null,
    resultTick: null,
    orderId: job.orderId,
    pc: null,
    stageCount: null,
    deltaSeqs: null,
    outcome: job.outcome,
  };
}
