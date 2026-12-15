import { H, canonicalize, compareUtf8, divNonNeg, modNonNeg, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { G2_RESOURCES } from '../g2/params.ts';
import { decide } from '../org-index.ts';
import { WorkingCopy } from '../r2/ops.ts';
import type { PhaseUnit } from '../r2/tick.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type { ActorRow, G2Env, InboxKind, OrgAction, OrgEnvelope, OrgEvent, OrgRow, ProposalRow, RowChange, Wage } from '../types.ts';
import { isLiveBody, orgAccept, orgFulfil, orgOffer, orgWithdraw } from './contract.ts';
import { appendExp } from './muse.ts';
import { qtyOf, setQty } from './ops.ts';

// Organisations (phase3-rules-m2): the ids, the acceptance of the six envelopes (§5) and the organisation phase
// of a tick (§6), which runs after the contract phase and before the routine phase.

// §2: the rule bundle's constants
export const ORG_MAX_MEMBERS = 16n;
export const ORG_MAX_PER_PRINCIPAL = 4n;
export const ORG_MAX_OPEN_PROPOSALS = 16n;
export const ORG_MAX_WAGES = 16n;
export const ORG_MAX_LIVE_CONTRACTS = 8n;

/** orgId = "g/" + the first 24 hex digits of H("org-id", [p, key]) (phase3-rules-m2 §4.1). */
export function orgIdOf(principalId: string, key: string): string {
  return `g/${H('org-id', [principalId, key]).slice(0, 24)}`;
}

/** proposalId = "q/" + the first 24 hex digits of H("proposal-id", [p, key]) (phase3-rules-m2 §4.1). */
export function proposalIdOf(principalId: string, key: string): string {
  return `q/${H('proposal-id', [principalId, key]).slice(0, 24)}`;
}

/** True for the schemas of phase3-rules-m2 §5. */
export function isOrgEnvelope(payload: { readonly schema: string }): payload is OrgEnvelope {
  return (
    payload.schema === 'org-found-v1' ||
    payload.schema === 'org-propose-v1' ||
    payload.schema === 'org-vote-v1' ||
    payload.schema === 'org-join-v1' ||
    payload.schema === 'org-leave-v1' ||
    payload.schema === 'org-decline-v1'
  );
}

/** The inbox kind of an envelope: its schema without "-v1" (phase3-rules-m2 §5.1). */
export function orgInboxKindOf(payload: OrgEnvelope): InboxKind {
  switch (payload.schema) {
    case 'org-found-v1':
      return 'org-found';
    case 'org-propose-v1':
      return 'org-propose';
    case 'org-vote-v1':
      return 'org-vote';
    case 'org-join-v1':
      return 'org-join';
    case 'org-leave-v1':
      return 'org-leave';
    case 'org-decline-v1':
      return 'org-decline';
  }
}

const byteOrder = (a: string, b: string): number => compareUtf8(a, b);
const memberIds = (org: OrgRow): string[] => org.members.map((m) => m.actor);
const isMember = (org: OrgRow, actorId: string): boolean => org.members.some((m) => m.actor === actorId);

/** muse[a].owner, or undefined for an actor that is not an external body. */
function ownerOf(reader: RowReader, actorId: string): string | undefined {
  return reader.get('muse', actorId)?.owner;
}

/** An active person with a muse row (phase3-rules-m2 §5.3 admit). */
function isMusePerson(reader: RowReader, actorId: string): boolean {
  const actor = reader.get('actor', actorId);
  return actor?.kind === 'person' && actor.status === 'active' && reader.get('muse', actorId) !== undefined;
}

/** A member still alive at T (phase3-rules-m2 §6.2): active, with a body, T < body.end. */
function memberLive(reader: RowReader, actorId: string, T: bigint): boolean {
  if (reader.get('actor', actorId)?.status !== 'active') return false;
  const body = reader.get('body', actorId);
  return body !== undefined && T < BigInt(body.end);
}

/**
 * Who may be named to receive from a treasury (a pay or a wage, §5.3, §12): an actor of kind person, or an
 * organisation with an org row (not an escrow, not a settlement).
 */
function isRecipient(reader: RowReader, id: string): boolean {
  return reader.get('actor', id)?.kind === 'person' || reader.get('org', id) !== undefined;
}

/**
 * Who may receive now (§6.4, §6.5, §12): an active person, or an active organisation with an org row (a dissolved
 * organisation does not receive).
 */
function isPayee(reader: RowReader, id: string): boolean {
  const actor: ActorRow | undefined = reader.get('actor', id);
  if (actor?.status !== 'active') return false;
  return actor.kind === 'person' || reader.get('org', id)?.status === 'active';
}

/** The organisation without `actorId` among its members; a head that leaves passes to the first who stays (§5.6). */
function withoutMember(org: OrgRow, actorId: string): OrgRow {
  const members = org.members.filter((m) => m.actor !== actorId);
  const head = org.head === actorId ? (members[0]?.actor ?? null) : org.head;
  return { ...org, members, head };
}

// ---------------------------------------------------------------------------
// Experience (phase3-rules-m2 §7)
// ---------------------------------------------------------------------------

function orgItem(draft: StateDraft, body: string, orgId: string, event: OrgEvent, proposal: string | null, detail: CValue, tick: string, raise = false): void {
  appendExp(draft, body, { kind: 'org', org: orgId, event, proposal, detail }, tick, raise);
}

/** The same item for every member, in the order of `members`. */
function toMembers(draft: StateDraft, org: OrgRow, event: OrgEvent, proposal: string | null, detail: CValue, tick: string): void {
  for (const m of org.members) orgItem(draft, m.actor, org.orgId, event, proposal, detail, tick);
}

// ---------------------------------------------------------------------------
// Acceptance (phase3-rules-m2 §5)
// ---------------------------------------------------------------------------

/** p's live affiliations (§5.9): organisations founding or active that one of p's bodies is a member of. */
export function liveAffiliationsOf(state: WorldState, principalId: string): bigint {
  const orgs = new Set<string>();
  for (const body of state.museIdsOf(principalId)) {
    for (const id of state.orgIdsOfMember(body)) {
      const org = state.get('org', id);
      if ((org?.status === 'founding' || org?.status === 'active') && isMember(org, body)) orgs.add(id);
    }
  }
  return BigInt(orgs.size);
}

/** Step 3 of the per-action conditions of a proposal (§5.3), at acceptance. */
function actionAllowed(reader: RowReader, org: OrgRow, action: OrgAction): boolean {
  switch (action.kind) {
    case 'pay':
    case 'wage':
      return isRecipient(reader, action.to);
    case 'admit':
      return isMusePerson(reader, action.actor) && !isMember(org, action.actor) && !org.invited.includes(action.actor);
    case 'expel':
    case 'head':
      return isMember(org, action.actor);
    case 'stopWage':
      return org.wages.some((w) => w.wageId === action.wageId);
    case 'charter':
    case 'dissolve':
    case 'offer':
    case 'accept':
    case 'fulfil':
    case 'withdraw':
      // checked when the proposal is executed (§6.4, §8)
      return true;
  }
}

/**
 * Step 3 (machine authority) of an organisation envelope (§5.1–§5.7): true when it may be accepted.
 * Common: muse[actor].owner == p, the actor active with a body and E < body.end.
 */
export function orgAuthorized(state: WorldState, principalId: string, payload: OrgEnvelope, E: bigint): boolean {
  const a = payload.actor;
  if (ownerOf(state, a) !== principalId || !isLiveBody(state, a, E)) return false;
  switch (payload.schema) {
    case 'org-found-v1':
      return state.get('org', orgIdOf(principalId, payload.key)) === undefined;
    case 'org-propose-v1': {
      const org = state.get('org', payload.org);
      if (org?.status !== 'active' || !isMember(org, a)) return false;
      if (state.get('proposal', proposalIdOf(principalId, payload.key)) !== undefined) return false;
      return actionAllowed(state, org, payload.action);
    }
    case 'org-vote-v1': {
      const q = state.get('proposal', payload.proposal);
      if (q?.status !== 'open' || Object.hasOwn(q.votes, a)) return false;
      const org = state.get('org', q.org);
      return org !== undefined && isMember(org, a);
    }
    case 'org-join-v1': {
      const org = state.get('org', payload.org);
      // §5.5: a join that would take the members beyond orgMaxMembers is not available
      return org?.status === 'active' && org.invited.includes(a) && BigInt(org.members.length) + 1n <= ORG_MAX_MEMBERS;
    }
    case 'org-leave-v1': {
      const org = state.get('org', payload.org);
      return (org?.status === 'active' || org?.status === 'founding') && isMember(org, a);
    }
    case 'org-decline-v1':
      return state.get('org', payload.org)?.invited.includes(a) === true;
  }
}

/** Step 4 (admission limits) of §5.2, §5.3, §5.5: true when the envelope is BUSY. */
export function orgBusy(state: WorldState, principalId: string, payload: OrgEnvelope): boolean {
  switch (payload.schema) {
    case 'org-found-v1':
    case 'org-join-v1':
      return liveAffiliationsOf(state, principalId) >= ORG_MAX_PER_PRINCIPAL;
    case 'org-propose-v1':
      return BigInt(state.proposalIdsOf(payload.org, true).length) >= ORG_MAX_OPEN_PROPOSALS;
    case 'org-vote-v1':
    case 'org-leave-v1':
    case 'org-decline-v1':
      return false;
  }
}

/**
 * §6.3 for one open proposal: passed (passedTick `at`) or rejected by the votes ("VOTED_DOWN", §12), with the
 * items to every member; the row as it is now.
 */
function judge(draft: StateDraft, org: OrgRow, q: ProposalRow, at: string, tick: string): ProposalRow {
  const d = decide(org, q);
  if (d === null) return q;
  const next: ProposalRow = d === 'passed' ? { ...q, status: 'passed', passedTick: at } : { ...q, status: 'rejected', reason: 'VOTED_DOWN' };
  draft.put('proposal', q.proposalId, next);
  toMembers(draft, org, d, q.proposalId, d === 'passed' ? null : 'VOTED_DOWN', tick);
  return next;
}

/** The org row of an envelope's organisation; it exists once the envelope was accepted. */
function orgOf(draft: StateDraft, orgId: string): OrgRow {
  const org = draft.get('org', orgId);
  if (org === undefined) throw new InvariantError(`an accepted envelope names a missing organisation ${orgId}`);
  return org;
}

/** Step 5's effect of an accepted envelope (§5.2–§5.7), in the acceptance commit at tick t (E = t + 1). */
export function applyOrgEnvelope(draft: StateDraft, principalId: string, payload: OrgEnvelope, tick: string): void {
  const E = toIntString(BigInt(tick) + 1n);
  const a = payload.actor;
  switch (payload.schema) {
    case 'org-found-v1': {
      const orgId = orgIdOf(principalId, payload.key);
      draft.put('org', orgId, {
        orgId,
        nameB64: payload.nameB64,
        founder: a,
        status: 'founding',
        charter: payload.charter,
        head: a,
        members: [{ actor: a, joinedTick: E }],
        invited: [],
        wages: [],
        wageSeq: '0',
        createdTick: null,
        endTick: null,
      });
      // §5.8: the founder hears of the founding in the acceptance commit
      orgItem(draft, a, orgId, 'founded', null, null, tick);
      return;
    }
    case 'org-propose-v1': {
      const org = orgOf(draft, payload.org);
      const proposalId = proposalIdOf(principalId, payload.key);
      const q: ProposalRow = {
        proposalId,
        org: org.orgId,
        proposer: a,
        action: payload.action,
        openedTick: E,
        closeTick: toIntString(BigInt(E) + BigInt(org.charter.votingTicks)),
        status: 'open',
        reason: null,
        votes: { [a]: 'yes' },
        passedTick: null,
      };
      draft.put('proposal', proposalId, q);
      // §7: a proposal that awaits a member's own vote (majority) is raised one level for that member
      for (const m of org.members) orgItem(draft, m.actor, org.orgId, 'proposed', proposalId, q.action, tick, org.charter.decision === 'majority' && m.actor !== a);
      judge(draft, org, q, E, tick);
      return;
    }
    case 'org-vote-v1': {
      const q0 = draft.get('proposal', payload.proposal);
      if (q0 === undefined) throw new InvariantError(`an accepted vote names a missing proposal ${payload.proposal}`);
      const org = orgOf(draft, q0.org);
      const q: ProposalRow = { ...q0, votes: { ...q0.votes, [a]: payload.vote } };
      draft.put('proposal', q.proposalId, q);
      toMembers(draft, org, 'voted', q.proposalId, { actor: a, vote: payload.vote }, tick);
      judge(draft, org, q, E, tick);
      return;
    }
    case 'org-join-v1': {
      const org0 = orgOf(draft, payload.org);
      const org: OrgRow = { ...org0, invited: org0.invited.filter((x) => x !== a), members: [...org0.members, { actor: a, joinedTick: E }] };
      draft.put('org', org.orgId, org);
      toMembers(draft, org, 'joined', null, { actor: a }, tick);
      return;
    }
    case 'org-leave-v1': {
      const org0 = orgOf(draft, payload.org);
      draft.put('org', org0.orgId, withoutMember(org0, a));
      // every member as it was, the one who leaves included (§7)
      toMembers(draft, org0, 'left', null, { actor: a, reason: 'LEFT' }, tick);
      return;
    }
    case 'org-decline-v1': {
      const org0 = orgOf(draft, payload.org);
      const org: OrgRow = { ...org0, invited: org0.invited.filter((x) => x !== a) };
      draft.put('org', org.orgId, org);
      toMembers(draft, org, 'declined', null, { actor: a }, tick);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// The organisation phase (phase3-rules-m2 §6)
// ---------------------------------------------------------------------------

/**
 * The organisation phase of tick T (§6): the founding organisations, then the active ones, each in orgId byte
 * order, only those the phase may change at T (the schedule, phase3-rules-m1b §7 pattern). One unit of state
 * changes per organisation that changed state ("sys/org/" + orgId), in orgId order.
 */
export function orgPhase(draft: StateDraft, env: G2Env, T: bigint): PhaseUnit[] {
  return runOrgs(draft, env, draft.dueOrgIds(T), T);
}

/** The organisation phase by the letter of §6: every live organisation, every tick (the reference for the schedule). */
export function orgPhaseNaive(draft: StateDraft, env: G2Env, T: bigint): PhaseUnit[] {
  return runOrgs(draft, env, draft.liveOrgIds(), T);
}

function runOrgs(draft: StateDraft, _env: G2Env, ids: readonly string[], T: bigint): PhaseUnit[] {
  const tick = toIntString(T);
  const changes = new Map<string, RowChange[]>();
  const record = (id: string, work: WorkingCopy): void => {
    const d = work.diff();
    work.applyTo(draft);
    if (d.length > 0) changes.set(id, [...(changes.get(id) ?? []), ...d]);
  };
  // 1. founding organisations (§6.1)
  const founded = new Set<string>();
  for (const id of ids) {
    const org = draft.get('org', id);
    if (org?.status !== 'founding') continue;
    founded.add(id);
    const work = new WorkingCopy(draft);
    found(work, draft, org, T, tick);
    record(id, work);
  }
  // 2. active organisations: §6.2 → §6.3 → §6.4 → §6.5 (not those that became active in step 1, §12)
  for (const id of ids) {
    if (founded.has(id) || draft.get('org', id)?.status !== 'active') continue;
    const work = new WorkingCopy(draft);
    runActive(work, draft, id, T, tick);
    record(id, work);
  }
  const out: PhaseUnit[] = [];
  for (const id of ids) {
    const c = changes.get(id);
    if (c !== undefined) out.push({ id: `sys/org/${id}`, changes: merged(c) });
  }
  return out;
}

/** One change per row: the first before and the last after; unchanged rows dropped; (table, C1(key)) order. */
function merged(changes: readonly RowChange[]): RowChange[] {
  const byKey = new Map<string, RowChange>();
  for (const ch of changes) {
    const k = `${ch.table} ${canonicalize(ch.key)}`;
    const prev = byKey.get(k);
    byKey.set(k, prev === undefined ? ch : { ...prev, after: ch.after });
  }
  const out = [...byKey.values()].filter((ch) => canonicalize(ch.before) !== canonicalize(ch.after));
  return out.sort((a, b) => compareUtf8(a.table, b.table) || compareUtf8(canonicalize(a.key), canonicalize(b.key)));
}

/**
 * §6.1: the founder is still a member (§12) and its body is alive at T: the organisation's actor and treasury,
 * active; otherwise dissolved, without an actor.
 */
function found(work: WorkingCopy, draft: StateDraft, org: OrgRow, T: bigint, tick: string): void {
  if (!isMember(org, org.founder) || !memberLive(work, org.founder, T)) {
    draft.put('org', org.orgId, { ...org, status: 'dissolved', endTick: tick });
    return;
  }
  work.put('actor', org.orgId, { actorId: org.orgId, capabilities: [], kind: 'org', status: 'active' });
  for (const r of G2_RESOURCES) work.put('balance', [org.orgId, r], { actorId: org.orgId, resource: r, qty: '0' });
  draft.put('org', org.orgId, { ...org, status: 'active', createdTick: tick });
}

function runActive(work: WorkingCopy, draft: StateDraft, orgId: string, T: bigint, tick: string): void {
  const current = (): OrgRow => orgOf(draft, orgId);
  // §6.2 the members whose bodies are gone
  for (const m of [...current().members]) {
    if (memberLive(work, m.actor, T)) continue;
    const before = current();
    draft.put('org', orgId, withoutMember(before, m.actor));
    toMembers(draft, before, 'left', null, { actor: m.actor, reason: 'NO_BODY' }, tick);
  }
  // §6.3 the open proposals, decided by the votes, or expired
  for (const id of draft.proposalIdsOf(orgId, true)) {
    const q = draft.get('proposal', id);
    if (q?.status !== 'open') continue;
    const judged = judge(draft, current(), q, tick, tick);
    if (judged.status === 'open' && T >= BigInt(q.closeTick)) {
      draft.put('proposal', id, { ...q, status: 'rejected', reason: 'EXPIRED' });
      toMembers(draft, current(), 'rejected', id, 'EXPIRED', tick);
    }
  }
  // §6.4 the passed proposals in (passedTick, proposalId) order
  const passed = draft
    .proposalIdsOf(orgId, true)
    .map((id) => draft.get('proposal', id))
    .filter((q): q is ProposalRow => q?.status === 'passed')
    .sort((a, b) => {
      const pa = BigInt(a.passedTick ?? '0');
      const pb = BigInt(b.passedTick ?? '0');
      return pa < pb ? -1 : pa > pb ? 1 : byteOrder(a.proposalId, b.proposalId);
    });
  for (const q of passed) {
    const org = current();
    // after a dissolution in this same tick, nothing more can be done for the organisation
    const failure = org.status === 'active' ? execute(work, draft, org, q, T, tick) : 'NOT_AVAILABLE';
    draft.put('proposal', q.proposalId, failure === null ? { ...q, status: 'executed' } : { ...q, status: 'failed', reason: failure });
    toMembers(draft, current(), failure === null ? 'executed' : 'failed', q.proposalId, failure, tick);
  }
  // §6.5 the standing payments
  if (current().status === 'active') wages(work, draft, current(), T, tick);
}

/** §6.4: one passed proposal; null when it was executed, else the reason it failed. */
function execute(work: WorkingCopy, draft: StateDraft, org: OrgRow, q: ProposalRow, T: bigint, tick: string): 'INSUFFICIENT' | 'NOT_AVAILABLE' | null {
  const action = q.action;
  const orgId = org.orgId;
  switch (action.kind) {
    case 'pay': {
      if (!isPayee(work, action.to)) return 'NOT_AVAILABLE';
      const held = qtyOf(work, orgId, action.resource);
      const qty = BigInt(action.qty);
      if (held < qty) return 'INSUFFICIENT';
      setQty(work, orgId, action.resource, held - qty);
      setQty(work, action.to, action.resource, qtyOf(work, action.to, action.resource) + qty);
      return null;
    }
    case 'admit': {
      if (!isMusePerson(work, action.actor) || isMember(org, action.actor) || org.invited.includes(action.actor)) return 'NOT_AVAILABLE';
      draft.put('org', orgId, { ...org, invited: [...org.invited, action.actor].sort(byteOrder) });
      orgItem(draft, action.actor, orgId, 'invited', null, { nameB64: org.nameB64, charter: org.charter, members: memberIds(org) }, tick);
      return null;
    }
    case 'expel': {
      if (!isMember(org, action.actor)) return 'NOT_AVAILABLE';
      draft.put('org', orgId, withoutMember(org, action.actor));
      toMembers(draft, org, 'left', null, { actor: action.actor, reason: 'EXPELLED' }, tick);
      return null;
    }
    case 'wage': {
      if (BigInt(org.wages.length) >= ORG_MAX_WAGES) return 'NOT_AVAILABLE';
      const wage: Wage = {
        wageId: org.wageSeq,
        to: action.to,
        resource: action.resource,
        qty: action.qty,
        everyTicks: action.everyTicks,
        nextTick: toIntString(T + BigInt(action.everyTicks)),
        untilTick: action.untilTick,
      };
      draft.put('org', orgId, { ...org, wages: [...org.wages, wage], wageSeq: toIntString(BigInt(org.wageSeq) + 1n) });
      return null;
    }
    case 'stopWage': {
      if (!org.wages.some((w) => w.wageId === action.wageId)) return 'NOT_AVAILABLE';
      draft.put('org', orgId, { ...org, wages: org.wages.filter((w) => w.wageId !== action.wageId) });
      return null;
    }
    case 'charter':
      draft.put('org', orgId, { ...org, charter: { decision: action.decision, votingTicks: action.votingTicks } });
      return null;
    case 'head':
      if (!isMember(org, action.actor)) return 'NOT_AVAILABLE';
      draft.put('org', orgId, { ...org, head: action.actor });
      return null;
    case 'dissolve':
      dissolve(work, draft, org, tick);
      return null;
    case 'offer':
      return orgOffer(draft, orgId, q.proposalId, action.contract, ORG_MAX_LIVE_CONTRACTS, T);
    case 'accept':
      return orgAccept(draft, orgId, action.contract, ORG_MAX_LIVE_CONTRACTS, T);
    case 'fulfil':
      return orgFulfil(draft, orgId, action.contract, action.term);
    case 'withdraw':
      return orgWithdraw(draft, orgId, action.contract);
  }
}

/** §6.6: the treasury shared out among the members, the organisation dissolved, its open proposals rejected. */
function dissolve(work: WorkingCopy, draft: StateDraft, org: OrgRow, tick: string): void {
  const members = memberIds(org);
  const n = BigInt(members.length);
  const got = members.map(() => new Map<string, bigint>());
  if (n > 0n) {
    for (const r of G2_RESOURCES) {
      const held = qtyOf(work, org.orgId, r);
      const share = divNonNeg(held, n);
      const rest = modNonNeg(held, n);
      members.forEach((m, i) => {
        const amount = share + (BigInt(i) < rest ? 1n : 0n);
        got[i]?.set(r, amount);
        if (amount === 0n) return;
        setQty(work, org.orgId, r, qtyOf(work, org.orgId, r) - amount);
        setQty(work, m, r, qtyOf(work, m, r) + amount);
      });
    }
  }
  const dissolved: OrgRow = { ...org, status: 'dissolved', endTick: tick };
  draft.put('org', org.orgId, dissolved);
  const actor = work.get('actor', org.orgId);
  if (actor !== undefined) work.put('actor', org.orgId, { ...actor, status: 'dissolved' });
  members.forEach((m, i) => {
    // what moved to this member, resource by resource (a resource of which it got nothing is left out)
    const detail: Record<string, string> = {};
    for (const r of G2_RESOURCES) {
      const amount = got[i]?.get(r) ?? 0n;
      if (amount > 0n) detail[r] = toIntString(amount);
    }
    orgItem(draft, m, org.orgId, 'dissolved', null, detail, tick);
  });
  for (const id of draft.proposalIdsOf(org.orgId, true)) {
    const q = draft.get('proposal', id);
    if (q?.status !== 'open') continue;
    draft.put('proposal', id, { ...q, status: 'rejected', reason: 'DISSOLVED' });
    toMembers(draft, dissolved, 'rejected', id, 'DISSOLVED', tick);
  }
}

/** §6.5: the standing payments due by T, in wageId order. */
function wages(work: WorkingCopy, draft: StateDraft, org: OrgRow, T: bigint, tick: string): void {
  let changed = false;
  const kept: Wage[] = [];
  const hear = (w: Wage, event: OrgEvent): void => {
    const detail = { wageId: w.wageId, to: w.to, resource: w.resource, qty: w.qty };
    toMembers(draft, org, event, null, detail, tick);
    // the recipient too, when it is a body with a muse row that is not a member
    if (!isMember(org, w.to)) orgItem(draft, w.to, org.orgId, event, null, detail, tick);
  };
  for (const w of org.wages) {
    if (BigInt(w.nextTick) > T) {
      kept.push(w);
      continue;
    }
    changed = true;
    if (T > BigInt(w.untilTick)) {
      hear(w, 'wageEnded');
      continue;
    }
    const held = qtyOf(work, org.orgId, w.resource);
    const qty = BigInt(w.qty);
    if (held >= qty && isPayee(work, w.to)) {
      setQty(work, org.orgId, w.resource, held - qty);
      setQty(work, w.to, w.resource, qtyOf(work, w.to, w.resource) + qty);
      hear(w, 'wagePaid');
    } else {
      hear(w, 'wageUnpaid');
    }
    kept.push({ ...w, nextTick: toIntString(BigInt(w.nextTick) + BigInt(w.everyTicks)) });
  }
  if (changed) draft.put('org', org.orgId, { ...org, wages: kept });
}

// ---------------------------------------------------------------------------
// Read helpers (for the gateway; no rule depends on them). phase3-rules-m2 §9: an organisation, its proposals and
// its treasury are seen by the owners of its members only; to anybody else they do not exist.
// ---------------------------------------------------------------------------

/** True when one of the principal's bodies is a member of the organisation. */
function seenBy(reader: RowReader, principalId: string, org: OrgRow): boolean {
  return org.members.some((m) => ownerOf(reader, m.actor) === principalId);
}

/** The org row if one of the principal's bodies is a member, else undefined. */
export function orgFor(reader: RowReader, principalId: string, orgId: string): OrgRow | undefined {
  const org = reader.get('org', orgId);
  return org !== undefined && seenBy(reader, principalId, org) ? org : undefined;
}

/** The proposal row if one of the principal's bodies is a member of its organisation, else undefined. */
export function proposalFor(reader: RowReader, principalId: string, proposalId: string): ProposalRow | undefined {
  const q = reader.get('proposal', proposalId);
  if (q === undefined) return undefined;
  const org = reader.get('org', q.org);
  return org !== undefined && seenBy(reader, principalId, org) ? q : undefined;
}

/** An organisation's treasury (resource → qty); empty before its actor exists. */
export function treasuryOf(reader: RowReader, orgId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of G2_RESOURCES) {
    const row = reader.get('balance', [orgId, r]);
    if (row !== undefined) out[r] = row.qty;
  }
  return out;
}
