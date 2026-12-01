import { toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { limitsOf } from '../params.ts';
import { assertEnvMatches, clockOf, countersOf, rulesRowOf, sealCommit } from '../records.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type {
  DeltaRecord,
  ExecutedEntry,
  JobRow,
  OrderRow,
  RowChange,
  Stage,
  TickResult,
  WorldEnv,
} from '../types.ts';
import { authorityAllows } from './authority.ts';
import { WorkingCopy, applyOp } from './ops.ts';
import type { OpApplier } from './ops.ts';
import { CANCEL_COST, stageCost } from './schema.ts';

/** The plan of an order and how its stage jobs are named. */
export type OrderPlan = { readonly plan: readonly Stage[]; readonly jobIdOf: (stage: bigint) => string };

/** profile v2: the plan is the body of the command's inbox row; stage jobs are "j/"+acceptSeq+"/"+stage. */
export function inboxPlanOf(reader: RowReader, order: OrderRow): OrderPlan {
  const inbox = reader.get('inbox', order.issuer);
  if (inbox === undefined || inbox.body.schema !== 'command-v1') {
    throw new InvariantError(`order ${order.orderId} has no command in the inbox`);
  }
  const acceptSeq = inbox.acceptSeq;
  return { plan: inbox.body.plan, jobIdOf: (stage) => `j/${acceptSeq}/${stage.toString()}` };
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

function evaluateStage(
  dialect: TickDialect,
  draft: StateDraft,
  order: OrderRow,
  plan: readonly Stage[],
  s: number,
  T: bigint,
  applyOp: OpApplier,
): StageOutcome {
  // 1. expiry (exclusive)
  if (T >= BigInt(order.expiresTick)) return { outcome: 'expired', reason: 'EXPIRED' };
  // 2. machine authority at T (profile v2: the issuer's authority row; mind orders: the NPC's controller)
  if (!dialect.stageAuthorized(draft, order, T)) return { outcome: 'failed', reason: 'NOT_AVAILABLE' };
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
 * A job the rules themselves run in a tick, before every order job
 * (phase1-rules-m1 §7). It produces exactly one delta, even an empty one; its
 * `executed` entry is `{jobId, "ok", null, deltaSeq}` and its delta's cause has
 * a null orderId and stage. It is not charged against the tick budget.
 */
export type SystemJob = {
  readonly jobId: string;
  /**
   * Run the job on a working copy over the state at the start of the tick;
   * `reader` is that state (for enumerating rows, which a working copy cannot).
   */
  readonly run: (view: WorkingCopy, reader: StateDraft) => void;
  /**
   * Control rows the job writes after its delta is applied (phase1-rules-m4 §4 step 6:
   * the rumour's board rows): they read the state as the delta left it and land in the
   * commit's `control`, not in the delta.
   */
  readonly control?: (draft: StateDraft) => void;
};

/** What distinguishes one bundle's tick from another's; everything else is profile v2 §7. */
export type TickDialect = {
  /** The op semantics in force during tick T (`reader`: the state being ticked). */
  readonly opsAt: (env: WorldEnv, T: bigint, reader: StateDraft) => OpApplier;
  /** The system jobs of tick T, in order (none for r2). */
  readonly systemJobsAt: (env: WorldEnv, T: bigint) => readonly SystemJob[];
  /** Where an order's plan is and how its stage jobs are named. */
  readonly planOf: (reader: RowReader, order: OrderRow) => OrderPlan;
  /** Step 2 of a stage job: may the order still drive its actor at T? */
  readonly stageAuthorized: (reader: RowReader, order: OrderRow, T: bigint) => boolean;
  /**
   * A phase after every job (budget cut-off included) and before the commit
   * (r4–r7: thinking, phase1-rules-m2 §6). It may change control rows only;
   * `nextEnqueueSeq` issues the next enqueue sequence number.
   */
  readonly afterJobs?: (draft: StateDraft, env: WorldEnv, T: bigint, nextEnqueueSeq: () => string) => void;
};

/** profile v2 §7 step 2: the issuer's command authority over the actor, valid at T. */
export function authorityStageCheck(reader: RowReader, order: OrderRow, T: bigint): boolean {
  return authorityAllows(reader, order.issuer[0], order.actorId, 'command', T);
}

const R2_DIALECT: TickDialect = {
  opsAt: () => applyOp,
  systemJobsAt: () => [],
  planOf: inboxPlanOf,
  stageAuthorized: authorityStageCheck,
};

/**
 * Tick procedure of rule bundle r2 (profile §7). Always produces one
 * `kind:"tick"` commit, even when nothing was due.
 */
export function tickR2(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R2_DIALECT, state, env);
}

/** One tick of r2 on an open draft, without sealing a commit (simulation). */
export function advanceR2(draft: StateDraft, env: WorldEnv): void {
  runTick(R2_DIALECT, draft, env);
}

type TickRun = {
  readonly tickBefore: bigint;
  readonly T: bigint;
  readonly cutoff: string;
  readonly executed: ExecutedEntry[];
  readonly deltas: DeltaRecord[];
};

/**
 * The tick procedure of profile v2 §7 on a draft, under a bundle's dialect: its
 * system jobs first (each one delta, outside the tick budget), then the due
 * order jobs in (dueTick, enqueueSeq) order with the bundle's op semantics,
 * then the bundle's after-jobs phase, then the clock and counters.
 */
function runTick(dialect: TickDialect, draft: StateDraft, env: WorldEnv): TickRun {
  const limits = limitsOf(env.params);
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
  const applyOpAtT = dialect.opsAt(env, T, draft);

  // Pending jobs with dueTick <= T in (dueTick, enqueueSeq) order, fixed at the start of the tick.
  // Taken from the pending-job index: terminal jobs are never enumerated.
  const due = draft.duePendingJobs(T);

  const executed: ExecutedEntry[] = [];
  const deltas: DeltaRecord[] = [];

  // System jobs (the g2 bundles: the daily job at the start of a day) run before every order job, outside the budget.
  for (const job of dialect.systemJobsAt(env, T)) {
    const view = new WorkingCopy(draft);
    job.run(view, draft);
    const changes = view.diff();
    view.applyTo(draft);
    job.control?.(draft);
    deltaSeq += 1n;
    const deltaSeqStr = toIntString(deltaSeq);
    deltas.push({
      deltaSeq: deltaSeqStr,
      tick: tStr,
      execIndex: toIntString(BigInt(executed.length)),
      class: 'V',
      cause: { jobId: job.jobId, orderId: null, stage: null },
      rules: rulesDigest,
      ops: [],
      changes,
      rng: [],
    });
    executed.push({ jobId: job.jobId, outcome: 'ok', reason: null, deltaSeq: deltaSeqStr });
  }

  for (const candidate of due) {
    const job = draft.get('job', candidate.key);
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
        // the order's pending stage jobs, as of now (including any created earlier in this tick)
        for (const ref of draft.pendingJobs()) {
          const other = draft.get('job', ref.key);
          if (other !== undefined && other.kind === 'stage' && other.orderId === order.orderId && other.status === 'pending') {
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
    const { plan, jobIdOf } = dialect.planOf(draft, order);
    const pc = BigInt(order.pc);
    const s = stageIndex(plan, pc);
    if (job.stage !== order.pc) throw new InvariantError(`job ${job.jobId} does not match the order pc`);
    const cost = stageCost(plan, s);
    // 0. budget: stop here; this job and all later ones stay untouched (deferred)
    if (remaining < cost) break;
    remaining -= cost;
    const budgetUsed = toIntString(BigInt(order.budgetUsed) + cost);

    const result = evaluateStage(dialect, draft, order, plan, s, T, applyOpAtT);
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
      const nextJobId = jobIdOf(nextPc);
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

  // after every job (the g2 bundles: the think phase); control rows only, no delta, no executed entry
  if (dialect.afterJobs !== undefined) {
    dialect.afterJobs(draft, env, T, () => {
      enqueueSeq += 1n;
      return toIntString(enqueueSeq);
    });
  }

  draft.put('clock', 'clock', { ...clock, tick: tStr });
  draft.put('counters', 'counters', {
    ...countersOf(draft),
    enqueueSeq: toIntString(enqueueSeq),
    deltaSeq: toIntString(deltaSeq),
  });
  return { tickBefore, T, cutoff, executed, deltas };
}

/**
 * The tick procedure of profile v2 §7 under a bundle's dialect, sealed into
 * one `kind:"tick"` commit.
 */
export function tickWith(dialect: TickDialect, state: WorldState, env: WorldEnv): TickResult {
  assertEnvMatches(state, env);
  const draft = state.edit();
  const run = runTick(dialect, draft, env);
  return sealCommit(state, draft, {
    kind: 'tick',
    tickBefore: toIntString(run.tickBefore),
    tickAfter: toIntString(run.T),
    cutoff: run.cutoff,
    input: null,
    executed: run.executed,
    deltas: run.deltas,
  });
}

/** One tick under a bundle's dialect on an open draft, without sealing a commit (simulation). */
export function advanceWith(dialect: TickDialect, draft: StateDraft, env: WorldEnv): void {
  runTick(dialect, draft, env);
}
