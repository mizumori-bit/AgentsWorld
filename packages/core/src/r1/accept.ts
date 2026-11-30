import { CanonError, H, isId, parseStrict, rawByteLength, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { limitsOf } from '../params.ts';
import { receiptOf } from '../receipt.ts';
import { assertEnvMatches, clockOf, countersOf, sealCommit } from '../records.ts';
import type { WorldState } from '../state.ts';
import type { AcceptResult, Env, InboxRow, JobRow, OrderRow } from '../types.ts';
import { authorityAllows } from './authority.ts';
import { spanOf, validatePayload } from './schema.ts';

/**
 * Acceptance procedure of rule bundle r1 (profile §6.4). Checks run in the
 * profile's order and the first matching outcome is returned. Outcomes 1–5
 * issue no sequence number, change no row and create no commit.
 */
export function acceptR1(
  state: WorldState,
  env: Env,
  principalId: string,
  rawBody: Uint8Array | string,
): AcceptResult {
  assertEnvMatches(state, env);
  const limits = limitsOf(env.params);

  // 1. structure — the raw input size is capped before any parsing
  if (rawByteLength(rawBody) > limits.maxCommandBytes) {
    return { code: 'INVALID_DECLARATION', detail: 'raw body exceeds maxCommandBytes' };
  }
  let parsed: CValue;
  try {
    parsed = parseStrict(rawBody);
  } catch (e) {
    if (e instanceof CanonError) return { code: 'INVALID_DECLARATION', detail: e.message };
    throw e;
  }
  const checked = validatePayload(parsed, limits);
  if (!checked.ok) return { code: 'INVALID_DECLARATION', detail: checked.detail };
  const payload = checked.value;

  // A principal that is not even an Id can own neither inbox nor authority rows.
  if (!isId(principalId)) return { code: 'NOT_AVAILABLE', detail: 'principal is not an Id' };

  // 2. idempotency lookup
  const payloadDigest = H('request-v1', payload);
  const existing = state.get('inbox', [principalId, payload.key]);
  if (existing !== undefined) {
    if (existing.payloadDigest !== payloadDigest) {
      return { code: 'KEY_REUSED', detail: 'key was already used with a different body' };
    }
    const receipt = receiptOf(state, principalId, payload.key);
    if (receipt === undefined) throw new InvariantError('inbox row without receipt');
    return { code: 'DUPLICATE', receipt };
  }

  const tick = BigInt(clockOf(state).tick);
  const E = tick + 1n;

  // 3. machine authority (missing target and missing authority are not distinguished)
  let actorId: string;
  if (payload.schema === 'command-v1') {
    actorId = payload.actor;
    if (!authorityAllows(state, principalId, actorId, 'command', E)) {
      return { code: 'NOT_AVAILABLE', detail: 'no command authority' };
    }
  } else {
    const target = state.get('order', payload.orderId);
    if (target === undefined || !authorityAllows(state, principalId, target.actorId, 'cancel', E)) {
      return { code: 'NOT_AVAILABLE', detail: 'no cancel authority or no such order' };
    }
    actorId = target.actorId;
  }

  // 4. admission limits
  const eStr = toIntString(E);
  if (payload.schema === 'command-v1') {
    let liveWorld = 0n;
    let livePrincipal = 0n;
    for (const o of state.rows('order')) {
      if (o.status !== 'pending' && o.status !== 'waiting') continue;
      liveWorld += 1n;
      if (o.issuer[0] === principalId) livePrincipal += 1n;
    }
    if (liveWorld >= limits.maxLiveOrdersWorld) {
      return { code: 'BUSY', retryAfterTick: eStr, detail: 'maxLiveOrdersWorld reached' };
    }
    if (livePrincipal >= limits.maxLiveOrdersPerPrincipal) {
      return { code: 'BUSY', retryAfterTick: eStr, detail: 'maxLiveOrdersPerPrincipal reached' };
    }
  }
  let admissions = 0n;
  for (const row of state.rows('inbox')) if (row.eligibleTick === eStr) admissions += 1n;
  if (admissions >= limits.maxAdmissionsPerTick) {
    return { code: 'BUSY', retryAfterTick: eStr, detail: 'maxAdmissionsPerTick reached' };
  }

  // 5. reachability (command only): the last stage must be able to run before expiry
  if (payload.schema === 'command-v1') {
    if (!(E + spanOf(payload.plan) < BigInt(payload.expiresTick))) {
      return { code: 'INVALID_DECLARATION', detail: 'plan cannot complete before expiresTick' };
    }
  }

  // 6. accept
  const counters = countersOf(state);
  const acceptSeq = toIntString(BigInt(counters.acceptSeq) + 1n);
  const enqueueSeq = toIntString(BigInt(counters.enqueueSeq) + 1n);
  const draft = state.edit();
  draft.put('counters', 'counters', { ...counters, acceptSeq, enqueueSeq });
  const issuer = [principalId, payload.key] as const;
  const inboxRow: InboxRow = {
    principalId,
    key: payload.key,
    kind: payload.schema === 'command-v1' ? 'command' : 'cancel',
    payloadDigest,
    acceptSeq,
    eligibleTick: eStr,
    body: payload,
  };
  draft.put('inbox', issuer, inboxRow);
  if (payload.schema === 'command-v1') {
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
      dueTick: eStr,
      enqueueSeq,
      status: 'pending',
      outcome: null,
    };
    draft.put('job', jobId, jobRow);
  } else {
    const jobId = `c/${acceptSeq}`;
    const jobRow: JobRow = {
      jobId,
      kind: 'cancel',
      orderId: payload.orderId,
      stage: null,
      issuer,
      dueTick: eStr,
      enqueueSeq,
      status: 'pending',
      outcome: null,
    };
    draft.put('job', jobId, jobRow);
  }

  const tickStr = toIntString(tick);
  const sealed = sealCommit(state, draft, {
    kind: 'accept',
    tickBefore: tickStr,
    tickAfter: tickStr,
    cutoff: acceptSeq,
    input: { principalId, payload: payload as unknown as CValue },
    executed: [],
    deltas: [],
  });
  const receipt = receiptOf(sealed.state, principalId, payload.key);
  if (receipt === undefined) throw new InvariantError('accepted unit has no receipt');
  return { code: 'ACCEPTED', state: sealed.state, commit: sealed.commit, receipt };
}
