import { CanonError, H, isId, parseStrict, rawByteLengthExceeds, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { isSystemPrincipal } from '../params-common.ts';
import { limitsOf } from '../params.ts';
import { publicReceiptOf } from '../receipt.ts';
import { assertEnvMatches, clockOf, countersOf, sealCommit } from '../records.ts';
import type { StateDraft, WorldState } from '../state.ts';
import type { AcceptResult, InboxKind, InboxRow, JobRow, MuseRow, OrderRow, Payload, PrincipalRow, WorldEnv, CommandV1 } from '../types.ts';
import { authorityAllows } from './authority.ts';
import { spanOf, validatePayload } from './schema.ts';
import type { PayloadValidator } from './schema.ts';

/**
 * Rejection details. Profile §9: an error body never mentions other
 * principals, how much they do, or internal ids — these texts are fixed and
 * name only the caller's own input and the limits of the world's Parameters.
 */
const DETAIL = {
  rawTooLong: 'raw body exceeds maxCommandBytes',
  principalNotId: 'principal is not an Id',
  principalReserved: 'principal ids starting with "sys/" are reserved for the system',
  keyReused: 'key was already used with a different body',
  noCommandAuthority: 'no command authority over the actor',
  notOwner: 'the actor is not a body this principal owns',
  noCancelTarget: 'targetKey does not name a running command of this principal that it may still cancel',
  liveOrders: 'maxLiveOrdersPerPrincipal reached',
  cancelWaiting: 'a cancel of this principal is still waiting to run',
  admissions: 'maxAdmissionsPerPrincipalPerTick reached',
  unreachable: 'plan cannot complete before expiresTick',
  envelope: 'not available',
  liveContracts: 'maxLivePerPrincipal reached',
} as const;

/**
 * Envelopes a bundle adds beyond command, cancel and config (r14: the contract envelopes of phase3-rules-m1
 * §4): no order or job; step 3 is the bundle's own check, step 4 may add a limit after the admissions per
 * tick, and step 6 writes the bundle's control rows in the acceptance commit.
 */
export type EnvelopeExtension = {
  /** True for a payload this extension accepts. */
  readonly handles: (payload: Payload) => boolean;
  /** The body the envelope speaks for (its `actor`). */
  readonly actorOf: (payload: Payload) => string;
  /** Step 3: may the principal send it at E? */
  readonly authorized: (state: WorldState, principalId: string, payload: Payload, E: bigint) => boolean;
  /** Step 4, after the admissions per tick: true when the principal is at a limit of the bundle's own. */
  readonly busy: (state: WorldState, principalId: string, payload: Payload) => boolean;
  /** The detail of a BUSY of `busy` (names the limit; default: maxLivePerPrincipal). */
  readonly busyDetail?: (payload: Payload) => string;
  /** The inbox kind (step 6). */
  readonly kind: (payload: Payload) => InboxKind;
  /** Step 6: the envelope's effect, in the acceptance commit at tick `tick`. */
  readonly apply: (draft: StateDraft, principalId: string, payload: Payload, tick: string) => void;
  /**
   * Step 3 of a command-v1, when the bundle widens "command" authority (r14, phase3-rules-m1b §2.2: "work"
   * authorises a plan of MOVE / WORK / CRAFT / SAY only). Absent: the "command" op at E.
   */
  readonly commandAuthorized?: (state: WorldState, principalId: string, payload: CommandV1, E: bigint) => boolean;
};

/** The order a command inbox row created: key "o/" + acceptSeq (profile §6.4). */
function orderOfCommand(state: WorldState, inbox: InboxRow): OrderRow {
  const order = state.get('order', `o/${inbox.acceptSeq}`);
  if (order === undefined) throw new InvariantError('a command inbox row has no order');
  return order;
}

/**
 * Acceptance procedure of rule bundle r2 (profile §6.4). Checks run in the
 * profile's order and the first matching outcome is returned. Outcomes 1–5
 * issue no sequence number, change no row and create no commit. Admission
 * limits count only the requesting principal's own rows; cancels are not
 * counted against the live-order limit, so a principal at that limit can
 * still free a slot by cancelling one of its own orders.
 */
export function acceptR2(
  state: WorldState,
  env: WorldEnv,
  principalId: string,
  rawBody: Uint8Array | string,
): AcceptResult {
  return acceptWith(validatePayload, state, env, principalId, rawBody);
}

/**
 * When a command's first stage job is due (r14, phase2-rules-m3 §3.3): from E, the eligible tick, and the
 * state. The reachability check (step 5) counts from it and the public receipt shows it as eligibleTick
 * (§10); the inbox row keeps E. Absent: E (profile v2 §6.4).
 */
export type FirstDue = (state: WorldState, actorId: string, E: bigint) => bigint;

/**
 * The acceptance procedure of profile v2 §6.4 with a bundle's own payload
 * validator (r3 admits WORK and CRAFT ops, phase1-rules-m1 §6; nothing else
 * of the procedure differs).
 *
 * `config-v1` (phase2-rules-m1 §7; only r14's validator admits it): step 3 needs
 * command authority at E and that the principal owns the body (its muse row);
 * step 4 counts it among the admissions per tick only; there is no step 5;
 * step 6 issues acceptSeq, enqueueSeq and principalSeq as for every acceptance,
 * makes an inbox row of kind "config" and, in the same commit, applies the
 * attention and/or routine to the muse row. No order or job is made.
 */
export function acceptWith(
  validate: PayloadValidator,
  state: WorldState,
  env: WorldEnv,
  principalId: string,
  rawBody: Uint8Array | string,
  firstDueOf?: FirstDue,
  extension?: EnvelopeExtension,
): AcceptResult {
  assertEnvMatches(state, env);
  const limits = limitsOf(env.params);

  // 1. structure — the raw input size is capped before any parsing
  if (rawByteLengthExceeds(rawBody, limits.maxCommandBytes)) {
    return { code: 'INVALID_DECLARATION', detail: DETAIL.rawTooLong };
  }
  let parsed: CValue;
  try {
    parsed = parseStrict(rawBody);
  } catch (e) {
    if (e instanceof CanonError) return { code: 'INVALID_DECLARATION', detail: e.message };
    throw e;
  }
  const checked = validate(parsed, limits);
  if (!checked.ok) return { code: 'INVALID_DECLARATION', detail: checked.detail };
  const payload = checked.value;

  // A principal that is not even an Id can own neither inbox nor authority rows:
  // step 2 would find nothing and step 3 would answer NOT_AVAILABLE (profile §12, principal の型).
  if (!isId(principalId)) return { code: 'NOT_AVAILABLE', detail: DETAIL.principalNotId };
  // reserved for the system's own issuers (profile v2 §6): nobody outside the rules acts as one
  if (isSystemPrincipal(principalId)) return { code: 'NOT_AVAILABLE', detail: DETAIL.principalReserved };

  // 2. idempotency lookup in the caller's own inbox
  const payloadDigest = H('request-v1', payload);
  const existing = state.get('inbox', [principalId, payload.key]);
  if (existing !== undefined) {
    if (existing.payloadDigest !== payloadDigest) return { code: 'KEY_REUSED', detail: DETAIL.keyReused };
    const receipt = publicReceiptOf(state, principalId, payload.key);
    if (receipt === undefined) throw new InvariantError('inbox row without receipt');
    return { code: 'DUPLICATE', receipt };
  }

  const tick = BigInt(clockOf(state).tick);
  const E = tick + 1n;

  // 3. machine authority (missing target and missing authority are not distinguished)
  let actorId: string;
  let targetOrderId: string | null = null;
  const extra = extension !== undefined && extension.handles(payload) ? extension : undefined;
  if (extra !== undefined) {
    actorId = extra.actorOf(payload);
    if (!extra.authorized(state, principalId, payload, E)) return { code: 'NOT_AVAILABLE', detail: DETAIL.envelope };
  } else if (payload.schema === 'command-v1') {
    actorId = payload.actor;
    const allowed = extension?.commandAuthorized !== undefined ? extension.commandAuthorized(state, principalId, payload, E) : authorityAllows(state, principalId, actorId, 'command', E);
    if (!allowed) {
      return { code: 'NOT_AVAILABLE', detail: DETAIL.noCommandAuthority };
    }
  } else if (payload.schema === 'config-v1') {
    // phase2-rules-m1 §7 step 3: command authority at E, and the body's owner (missing body, no authority
    // and another owner are one and the same answer)
    actorId = payload.actor;
    if (!authorityAllows(state, principalId, actorId, 'command', E) || state.get('muse', actorId)?.owner !== principalId) {
      return { code: 'NOT_AVAILABLE', detail: DETAIL.notOwner };
    }
  } else {
    if (payload.schema !== 'cancel-v2') throw new InvariantError(`no acceptance for ${payload.schema}`);
    // cancel-v2: the target is resolved in the caller's own inbox only; it must name a command whose
    // order is still running and has no cancel pending. Not found, not allowed and not cancellable
    // (ended, or a cancel already waiting) are one and the same answer.
    const target = state.get('inbox', [principalId, payload.targetKey]);
    if (target === undefined || target.kind !== 'command') {
      return { code: 'NOT_AVAILABLE', detail: DETAIL.noCancelTarget };
    }
    const order = orderOfCommand(state, target);
    if (
      (order.status !== 'pending' && order.status !== 'waiting') ||
      state.pendingCancelCountFor(order.orderId) > 0 ||
      !authorityAllows(state, principalId, order.actorId, 'cancel', E)
    ) {
      return { code: 'NOT_AVAILABLE', detail: DETAIL.noCancelTarget };
    }
    actorId = order.actorId;
    targetOrderId = order.orderId;
  }

  // 4. admission limits, in this order: (a) live orders (commands only), (b) a deferred cancel of the
  // caller — a pending cancel job with dueTick <= t (cancels only), (c) admissions per tick (both).
  // Only the caller's own rows are counted (derived indexes, never a scan of history). With (b), every
  // pending cancel of the caller was admitted at E when a new one is accepted, so the caller never holds
  // more than maxAdmissionsPerPrincipalPerTick pending cancels (profile §6.4, 未処理の cancel job の上界).
  const eStr = toIntString(E);
  if (payload.schema === 'command-v1' && BigInt(state.liveOrderCountOf(principalId)) >= limits.maxLiveOrdersPerPrincipal) {
    return { code: 'BUSY', retryAfterTick: eStr, detail: DETAIL.liveOrders };
  }
  if (payload.schema === 'cancel-v2' && state.overdueCancelCountOf(principalId, tick) > 0) {
    return { code: 'BUSY', retryAfterTick: eStr, detail: DETAIL.cancelWaiting };
  }
  if (BigInt(state.inboxCountOf(principalId, eStr)) >= limits.maxAdmissionsPerPrincipalPerTick) {
    return { code: 'BUSY', retryAfterTick: eStr, detail: DETAIL.admissions };
  }
  if (extra?.busy(state, principalId, payload) === true) return { code: 'BUSY', retryAfterTick: eStr, detail: extra.busyDetail?.(payload) ?? DETAIL.liveContracts };

  // 5. reachability (command only): the last stage must be able to run before expiry, counted from the first
  // job's due tick (r14: max(E, body.readyTick), phase2-rules-m3 §3.3 and §10; E otherwise)
  const firstDueTick = payload.schema === 'command-v1' && firstDueOf !== undefined ? firstDueOf(state, actorId, E) : E;
  if (payload.schema === 'command-v1') {
    if (!(firstDueTick + spanOf(payload.plan) < BigInt(payload.expiresTick))) {
      return { code: 'INVALID_DECLARATION', detail: DETAIL.unreachable };
    }
  }

  // 6. accept
  const counters = countersOf(state);
  const acceptSeq = toIntString(BigInt(counters.acceptSeq) + 1n);
  // r14 (phase3-rules-m1 §4.1 step 5): a contract envelope issues acceptSeq and principalSeq only (no job is made)
  const enqueueSeq = extra !== undefined ? counters.enqueueSeq : toIntString(BigInt(counters.enqueueSeq) + 1n);
  const principalRow: PrincipalRow = state.get('principal', principalId) ?? { principalId, seq: '0' };
  const principalSeq = toIntString(BigInt(principalRow.seq) + 1n);
  const draft = state.edit();
  draft.put('counters', 'counters', { ...counters, acceptSeq, enqueueSeq });
  draft.put('principal', principalId, { ...principalRow, seq: principalSeq });
  const issuer = [principalId, payload.key] as const;
  // a command's first job may wait for the body (r14: phase2-rules-m3 §3.3); the inbox row keeps E, so that the
  // admissions per tick are counted as before (§10); the public receipt shows the job's due tick
  const firstDue = toIntString(firstDueTick);
  const inboxRow: InboxRow = {
    principalId,
    key: payload.key,
    kind: extra !== undefined ? extra.kind(payload) : payload.schema === 'command-v1' ? 'command' : payload.schema === 'cancel-v2' ? 'cancel' : 'config',
    payloadDigest,
    principalSeq,
    acceptSeq,
    eligibleTick: eStr,
    body: payload,
  };
  draft.put('inbox', issuer, inboxRow);
  if (extra !== undefined) {
    // r14 (phase3-rules-m1 §4.1 step 5): no order or job; the envelope's rows in this commit
    extra.apply(draft, principalId, payload, toIntString(tick));
  } else if (payload.schema === 'command-v1') {
    const orderId = `o/${acceptSeq}`;
    const orderRow: OrderRow = {
      orderId,
      issuer,
      actorId,
      pc: '0',
      stageCount: toIntString(BigInt(payload.plan.length)),
      status: 'pending',
      reason: null,
      expiresTick: payload.expiresTick,
      budgetUsed: '0',
      resultTick: null,
      deltaSeqs: [],
    };
    draft.put('order', orderId, orderRow);
    const jobId = `j/${acceptSeq}/0`;
    const jobRow: JobRow = {
      jobId,
      kind: 'stage',
      orderId,
      stage: '0',
      issuer,
      dueTick: firstDue,
      enqueueSeq,
      status: 'pending',
      outcome: null,
    };
    draft.put('job', jobId, jobRow);
  } else if (payload.schema === 'config-v1') {
    // phase2-rules-m1 §7: the settings take effect in this commit
    const muse = state.get('muse', actorId);
    if (muse === undefined) throw new InvariantError('a config was accepted for an actor without a muse row');
    let next: MuseRow = muse;
    if (payload.attention !== undefined) next = { ...next, attention: { ...payload.attention } };
    if (payload.routine !== undefined) {
      next = { ...next, routine: payload.routine === null ? null : { ...payload.routine, runs: '0', failures: '0', lastRunTick: null, lastOrder: null } };
    }
    draft.put('muse', actorId, next);
  } else {
    if (targetOrderId === null) throw new InvariantError('cancel without a resolved target');
    const jobId = `c/${acceptSeq}`;
    const jobRow: JobRow = {
      jobId,
      kind: 'cancel',
      orderId: targetOrderId,
      stage: null,
      issuer,
      dueTick: eStr,
      enqueueSeq,
      status: 'pending',
      outcome: null,
    };
    draft.put('job', jobId, jobRow);
  }

  // profile §8.2: the body travels only in the after-image of the new inbox row
  const tickStr = toIntString(tick);
  const sealed = sealCommit(state, draft, {
    kind: 'accept',
    tickBefore: tickStr,
    tickAfter: tickStr,
    cutoff: acceptSeq,
    input: { principalId, payloadDigest },
    executed: [],
    deltas: [],
  });
  const receipt = publicReceiptOf(sealed.state, principalId, payload.key);
  if (receipt === undefined) throw new InvariantError('accepted unit has no receipt');
  return { code: 'ACCEPTED', state: sealed.state, commit: sealed.commit, receipt };
}
