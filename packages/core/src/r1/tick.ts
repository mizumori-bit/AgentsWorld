import { toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { limitsOf } from '../params.ts';
import { assertEnvMatches, clockOf, countersOf, rulesRowOf, sealCommit } from '../records.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type {
  DeltaRecord,
  Env,
  ExecutedEntry,
  JobRow,
  OrderRow,
  RowChange,
  Stage,
  TickResult,
} from '../types.ts';
import { authorityAllows } from './authority.ts';
import { WorkingCopy, applyOp } from './ops.ts';
import { CANCEL_COST, stageCost } from './schema.ts';

function planOf(reader: RowReader, order: OrderRow): { plan: readonly Stage[]; acceptSeq: string } {
  const inbox = reader.get('inbox', order.issuer);
  if (inbox === undefined || inbox.body.schema !== 'command-v1') {
    throw new InvariantError(`order ${order.orderId} has no command in the inbox`);
  }
  return { plan: inbox.body.plan, acceptSeq: inbox.acceptSeq };
}

function stageIndex(plan: readonly Stage[], pc: bigint): number {
  for (let i = 0; i < plan.length; i++) if (BigInt(i) === pc) return i;
  throw new InvariantError('order pc is outside its plan');
}

/** Step 3 of a stage job: the actor is active and, for a person, embodied and alive at T. */
function actorEligible(reader: RowReader, actorId: string, T: bigint): boolean {
  const actor = reader.get('actor', actorId);
  if (actor === undefined || actor.status !== 'active') return false;
  if (actor.kind === 'person') {
    const body = reader.get('body', actorId);
    if (body === undefined || !(T < BigInt(body.end))) return false;
  }
  return true;
}

type StageOutcome =
  | { readonly outcome: 'ok'; readonly changes: RowChange[]; readonly work: WorkingCopy }
  | { readonly outcome: 'failed' | 'expired'; readonly reason: string };

function evaluateStage(draft: StateDraft, order: OrderRow, plan: readonly Stage[], s: number, T: bigint): StageOutcome {
  // 1. expiry (exclusive)
  if (T >= BigInt(order.expiresTick)) return { outcome: 'expired', reason: 'EXPIRED' };
  // 2. machine authority of the issuer at T
  if (!authorityAllows(draft, order.issuer[0], order.actorId, 'command', T)) {
    return { outcome: 'failed', reason: 'NOT_AVAILABLE' };
  }
  // 3. actor eligibility
  if (!actorEligible(draft, order.actorId, T)) return { outcome: 'failed', reason: 'NOT_AVAILABLE' };
  // 4. first stage: simulate every op of every stage in declared order on a copy of the current state
  if (s === 0) {
    const sim = new WorkingCopy(draft);
    for (const stage of plan) {
      for (const op of stage.ops) {
        const failure = applyOp(sim, order.actorId, op);
        if (failure !== null) return { outcome: 'failed', reason: failure };
      }
    }
  }
  // 5. execute this stage's ops on a fresh copy of the current state
  const stage = plan[s];
  if (stage === undefined) throw new InvariantError('order pc is outside its plan');
  const work = new WorkingCopy(draft);
  for (const op of stage.ops) {
    const failure = applyOp(work, order.actorId, op);
    if (failure !== null) return { outcome: 'failed', reason: failure };
  }
  return { outcome: 'ok', changes: work.diff(), work };
}

/**
 * Tick procedure of rule bundle r1 (profile §7). Always produces one
 * `kind:"tick"` commit, even when nothing was due.
 */
export function tickR1(state: WorldState, env: Env): TickResult {
  assertEnvMatches(state, env);
  const limits = limitsOf(env.params);
  const draft = state.edit();

  const clock = clockOf(draft);
  const counters = countersOf(draft);
  const rulesDigest = rulesRowOf(draft).rules;
  const tickBefore = BigInt(clock.tick);
  const T = tickBefore + 1n;
  const tStr = toIntString(T);
  const cutoff = counters.acceptSeq;
  let enqueueSeq = BigInt(counters.enqueueSeq);
  let deltaSeq = BigInt(counters.deltaSeq);
  let remaining = limits.tickBudget;

  const due = draft
    .rows('job')
    .filter((j) => j.status === 'pending' && BigInt(j.dueTick) <= T)
    .map((j) => ({ jobId: j.jobId, dueTick: BigInt(j.dueTick), enqueueSeq: BigInt(j.enqueueSeq) }))
    .sort((a, b) => {
      if (a.dueTick !== b.dueTick) return a.dueTick < b.dueTick ? -1 : 1;
      if (a.enqueueSeq !== b.enqueueSeq) return a.enqueueSeq < b.enqueueSeq ? -1 : 1;
      return 0;
    });

  const executed: ExecutedEntry[] = [];
  const deltas: DeltaRecord[] = [];

  for (const candidate of due) {
    const job = draft.get('job', candidate.jobId);
    // A stage job cancelled by an earlier cancel job of this same tick is no longer pending: not a unit.
    if (job === undefined || job.status !== 'pending') continue;
    const order = draft.get('order', job.orderId);
    if (order === undefined) throw new InvariantError(`job ${job.jobId} refers to a missing order`);

    if (job.kind === 'cancel') {
      // 0. budget
      if (remaining < CANCEL_COST) break;
      remaining -= CANCEL_COST;
      let outcome: JobRow['outcome'];
      if (!authorityAllows(draft, job.issuer[0], order.actorId, 'cancel', T)) {
        outcome = 'not_available';
      } else if (order.status === 'pending' || order.status === 'waiting') {
        draft.put('order', order.orderId, { ...order, status: 'cancelled', reason: 'CANCELLED', resultTick: tStr });
        for (const other of draft.rows('job')) {
          if (other.kind === 'stage' && other.orderId === order.orderId && other.status === 'pending') {
            draft.put('job', other.jobId, { ...other, status: 'cancelled' });
          }
        }
        outcome = 'cancelled';
      } else {
        outcome = 'already_terminal';
      }
      draft.put('job', job.jobId, { ...job, status: 'done', outcome });
      executed.push({ jobId: job.jobId, outcome, reason: null, deltaSeq: null });
      continue;
    }

    // stage job
    if (order.status !== 'pending' && order.status !== 'waiting') {
      throw new InvariantError(`pending stage job ${job.jobId} of a terminal order`);
    }
    const { plan, acceptSeq } = planOf(draft, order);
    const pc = BigInt(order.pc);
    const s = stageIndex(plan, pc);
    if (job.stage !== order.pc) throw new InvariantError(`job ${job.jobId} does not match the order pc`);
    const cost = stageCost(plan, s);
    // 0. budget: stop here; this job and all later ones stay untouched (deferred)
    if (remaining < cost) break;
    remaining -= cost;
    const budgetUsed = toIntString(BigInt(order.budgetUsed) + cost);

    const result = evaluateStage(draft, order, plan, s, T);
    if (result.outcome !== 'ok') {
      draft.put('order', order.orderId, {
        ...order,
        budgetUsed,
        status: result.outcome,
        reason: result.reason,
        resultTick: tStr,
      });
      draft.put('job', job.jobId, { ...job, status: 'done', outcome: result.outcome });
      executed.push({ jobId: job.jobId, outcome: result.outcome, reason: result.reason, deltaSeq: null });
      continue;
    }

    // 6. success: one delta, advance pc, schedule the next stage or complete
    deltaSeq += 1n;
    const deltaSeqStr = toIntString(deltaSeq);
    const stage = plan[s];
    if (stage === undefined) throw new InvariantError('order pc is outside its plan');
    result.work.applyTo(draft);
    deltas.push({
      deltaSeq: deltaSeqStr,
      tick: tStr,
      execIndex: toIntString(BigInt(executed.length)),
      class: 'V',
      cause: { jobId: job.jobId, orderId: order.orderId, stage: order.pc },
      rules: rulesDigest,
      ops: stage.ops,
      changes: result.changes,
      rng: [],
    });
    const nextPc = pc + 1n;
    const nextStage = plan[s + 1];
    const advanced = {
      ...order,
      budgetUsed,
      pc: toIntString(nextPc),
      deltaSeqs: [...order.deltaSeqs, deltaSeqStr],
    };
    if (nextStage !== undefined) {
      enqueueSeq += 1n;
      const nextJobId = `j/${acceptSeq}/${nextPc.toString()}`;
      draft.put('job', nextJobId, {
        jobId: nextJobId,
        kind: 'stage',
        orderId: order.orderId,
        stage: toIntString(nextPc),
        issuer: order.issuer,
        dueTick: toIntString(T + BigInt(nextStage.after)),
        enqueueSeq: toIntString(enqueueSeq),
        status: 'pending',
        outcome: null,
      });
      draft.put('order', order.orderId, { ...advanced, status: 'waiting' });
    } else {
      draft.put('order', order.orderId, { ...advanced, status: 'completed', resultTick: tStr });
    }
    draft.put('job', job.jobId, { ...job, status: 'done', outcome: 'ok' });
    executed.push({ jobId: job.jobId, outcome: 'ok', reason: null, deltaSeq: deltaSeqStr });
  }

  draft.put('clock', 'clock', { ...clock, tick: tStr });
  draft.put('counters', 'counters', {
    ...counters,
    enqueueSeq: toIntString(enqueueSeq),
    deltaSeq: toIntString(deltaSeq),
  });

  return sealCommit(state, draft, {
    kind: 'tick',
    tickBefore: toIntString(tickBefore),
    tickAfter: tStr,
    cutoff,
    input: null,
    executed,
    deltas,
  });
}
