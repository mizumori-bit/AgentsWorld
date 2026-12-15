import { H, canonicalize, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { MAX_KNOWN } from '../g2/constants.ts';
import { G2_RESOURCES } from '../g2/params.ts';
import { WorkingCopy } from '../r2/ops.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type {
  AuthorityRow,
  ContractBody,
  ContractEnvelope,
  ContractEvent,
  ContractRow,
  ContractV1,
  G2Env,
  KnowRow,
  Lot,
  RowChange,
  Stage,
  Term,
  TermState,
} from '../types.ts';
import { appendExp } from './muse.ts';
import { qtyOf, setQty } from './ops.ts';

// Contracts and delegation (phase3-rules-m1, as changed by phase3-rules-m1b, phase3-rules-m2 and phase3-rules-m3):
// the ids, the acceptance of the five envelopes (§4) and the contract phase of a tick (§5), which runs after the
// jobs and before the organisation phase. Collateral (onBreach), revocation in the acceptance commit, the "work"
// grant op, organisations as parties, the "teach" term and contract items written once per body (phase3-rules-m3
// §10, §12).

/** cid = "c/" + the first 24 hex digits of H("contract-id", [p, key]) (phase3-rules-m1 §3.1). */
export function contractIdOf(principalId: string, key: string): string {
  return `c/${H('contract-id', [principalId, key]).slice(0, 24)}`;
}

/** The escrow actor of a contract: "k/" + the same 24 hex digits (phase3-rules-m1 §3.1). */
export function escrowIdOf(contractId: string): string {
  return `k/${contractId.slice(2)}`;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const byteOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const numeric = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

/** Same members, as sets. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/** The term at index `i` (an IntString), or undefined. */
function termAt(terms: readonly Term[], i: string): Term | undefined {
  const at = BigInt(i);
  return terms.find((_, j) => BigInt(j) === at);
}

/** muse[a].owner, or undefined for an actor that is not an external body. */
function ownerOf(reader: RowReader, actorId: string): string | undefined {
  return reader.get('muse', actorId)?.owner;
}

/** An organisation whose org row is active (phase3-rules-m2 §8: an organisation may be a party). */
export function isActiveOrg(reader: RowReader, id: string): boolean {
  return reader.get('org', id)?.status === 'active';
}

/** A party a contract may name (phase3-rules-m2 §8): a live body (`before` as for isLiveBody) or an active organisation. */
function isLiveParty(reader: RowReader, id: string, before?: bigint): boolean {
  return isLiveBody(reader, id, before) || isActiveOrg(reader, id);
}

/**
 * The bodies that hear of a party's contract items (phase3-rules-m2 §8.3): a body itself, or every member of an
 * organisation, in the order of `members`.
 */
function bodiesOfParty(reader: RowReader, party: string): readonly string[] {
  const org = reader.get('org', party);
  return org === undefined ? [party] : org.members.map((m) => m.actor);
}

/**
 * The list of bodies an item for every party is written to (phase3-rules-m3 §12): the parties in order, a body as
 * itself and an organisation as its members at this point in the order of `members`, each body once (where it first
 * appears).
 */
function recipientsOf(reader: RowReader, parties: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of parties) for (const b of bodiesOfParty(reader, p)) if (!out.includes(b)) out.push(b);
  return out;
}

/**
 * Who hears of an offer (phase3-rules-m3 §12): the list of the parties but the proposer, then without the proposer
 * itself when it is a body (a body that offers does not hear of its own offer as a member of a party organisation).
 */
function offerRecipientsOf(reader: RowReader, c: ContractRow): string[] {
  const list = recipientsOf(
    reader,
    c.parties.filter((p) => p !== c.proposer),
  );
  return reader.get('org', c.proposer) === undefined ? list.filter((b) => b !== c.proposer) : list;
}

/** A person with a muse row, active, with a body; and, when `before` is given, before < body.end. */
export function isLiveBody(reader: RowReader, actorId: string, before?: bigint): boolean {
  const actor = reader.get('actor', actorId);
  if (actor === undefined || actor.kind !== 'person' || actor.status !== 'active') return false;
  if (reader.get('muse', actorId) === undefined) return false;
  const body = reader.get('body', actorId);
  return body !== undefined && (before === undefined || before < BigInt(body.end));
}

// ---------------------------------------------------------------------------
// The "work" authority op (phase3-rules-m1b §2)
// ---------------------------------------------------------------------------

const LABOUR_OPS: readonly string[] = ['MOVE', 'WORK', 'CRAFT', 'SAY'];

/** A plan of labour: every op of every stage is MOVE, WORK, CRAFT or SAY (phase3-rules-m1b §2.1). */
export function isLabourPlan(plan: readonly Stage[]): boolean {
  return plan.every((stage) => stage.ops.every((op) => LABOUR_OPS.includes(op.kind)));
}

/**
 * Command authority under r14 (phase3-rules-m1b §2.2), for v2 §6.4 step 3 and v2 §7 step 2: the authority row of
 * [principal, actor] is in force at `atTick` and lists "command", or lists "work" and the plan is labour.
 */
export function commandAllowed(reader: RowReader, principalId: string, actorId: string, plan: readonly Stage[], atTick: bigint): boolean {
  const row = reader.get('authority', [principalId, actorId]);
  if (row === undefined) return false;
  if (BigInt(row.fromTick) > atTick) return false;
  if (row.untilTick !== null && atTick >= BigInt(row.untilTick)) return false;
  return row.ops.includes('command') || (row.ops.includes('work') && isLabourPlan(plan));
}

// ---------------------------------------------------------------------------
// Acceptance (phase3-rules-m1 §4)
// ---------------------------------------------------------------------------

/** True for the schemas of phase3-rules-m1 §4. */
export function isContractEnvelope(payload: { readonly schema: string }): payload is ContractEnvelope {
  return payload.schema === 'contract-v1' || payload.schema === 'accept-v1' || payload.schema === 'fulfil-v1' || payload.schema === 'revoke-v1' || payload.schema === 'withdraw-v1';
}

/** The inbox kind of an envelope (phase3-rules-m1 §4.1 step 5). */
export function inboxKindOf(payload: ContractEnvelope): 'contract' | 'accept' | 'fulfil' | 'revoke' | 'withdraw' {
  switch (payload.schema) {
    case 'contract-v1':
      return 'contract';
    case 'accept-v1':
      return 'accept';
    case 'fulfil-v1':
      return 'fulfil';
    case 'revoke-v1':
      return 'revoke';
    case 'withdraw-v1':
      return 'withdraw';
  }
}

/**
 * Step 3 (machine authority) of an envelope (phase3-rules-m1 §4.1–§4.6): true when it may be accepted.
 * Common: muse[actor].owner == p, the actor active with a body and E < body.end.
 */
export function contractAuthorized(state: WorldState, principalId: string, payload: ContractEnvelope, E: bigint): boolean {
  const a = payload.actor;
  if (ownerOf(state, a) !== principalId || !isLiveBody(state, a, E)) return false;
  if (payload.schema === 'contract-v1') {
    if (state.get('contract', contractIdOf(principalId, payload.key)) !== undefined) return false;
    // phase3-rules-m2 §8: the parties are live bodies or active organisations; a delegation is between bodies, and so
    // is a teach term (phase3-rules-m3 §10; whether `from` knows the definition is not looked at)
    if (!payload.parties.every((p) => isLiveParty(state, p))) return false;
    return payload.terms.every((t) => (t.kind !== 'grant' && t.kind !== 'teach') || (isLiveBody(state, t.from) && isLiveBody(state, t.to)));
  }
  const c = state.get('contract', payload.contract);
  if (c === undefined) return false;
  switch (payload.schema) {
    case 'accept-v1':
      return c.status === 'offered' && E <= BigInt(c.acceptBy) && c.parties.includes(a) && !c.accepted.includes(a);
    case 'fulfil-v1': {
      const t = termAt(c.terms, payload.term);
      return c.status === 'active' && t?.kind === 'deliver' && t.party === a && stateAt(c, payload.term) === 'open' && !c.fulfil.includes(payload.term);
    }
    case 'revoke-v1': {
      const t = termAt(c.terms, payload.term);
      const s = stateAt(c, payload.term);
      return c.status === 'active' && t?.kind === 'grant' && t.from === a && (s === 'open' || s === 'granted');
    }
    case 'withdraw-v1':
      return (c.status === 'offered' || c.status === 'active') && c.parties.includes(a) && !c.withdraw.includes(a);
  }
}

/**
 * The live contracts of a principal (phase3-rules-m1 §4.1 step 4, §12): offered ones that one of p's bodies has
 * accepted, and active ones one of p's bodies is party to (an offer that only names p's body does not count).
 * Only the live contracts are enumerated.
 */
export function liveContractCountOf(state: WorldState, principalId: string): number {
  const bodies = state.museIdsOf(principalId);
  const mine = (p: string): boolean => bodies.includes(p);
  const seen = new Set<string>();
  let n = 0;
  for (const b of bodies) {
    for (const id of state.liveContractIdsOfParty(b)) {
      if (seen.has(id)) continue;
      seen.add(id);
      const c = state.get('contract', id);
      if (c === undefined) continue;
      if (c.status === 'offered' ? c.accepted.some(mine) : c.parties.some(mine)) n += 1;
    }
  }
  return n;
}

/**
 * The contractIds of every contract one of the principal's bodies is party to, or an organisation one of them is
 * a member of (phase3-rules-m2 §8.3), in byte order (reads).
 */
export function contractIdsOfPrincipal(reader: WorldState, principalId: string): string[] {
  const ids = new Set<string>();
  for (const b of reader.museIdsOf(principalId)) {
    for (const id of reader.contractIdsOfParty(b)) ids.add(id);
    for (const org of reader.orgIdsOfMember(b)) for (const id of reader.contractIdsOfParty(org)) ids.add(id);
  }
  return [...ids].sort(byteOrder);
}

/** The state of term i of a contract (an IntString index). */
function stateAt(c: ContractRow, i: string): TermState | undefined {
  const at = BigInt(i);
  return c.termState.find((_, j) => BigInt(j) === at);
}

/** The offer as the "offered" item shows it (phase3-rules-m1 §7). */
function offerDetail(c: ContractRow): CValue {
  return { proposer: c.proposer, parties: c.parties, acceptBy: c.acceptBy, terms: c.terms };
}

/**
 * Append a contract item for one party (phase3-rules-m1 §7): to the body, or to every member of an organisation
 * party (phase3-rules-m2 §8.3). The items of one party (refunded, fulfilFailed).
 */
function item(draft: StateDraft, party: string, contract: string, event: ContractEvent, term: string | null, detail: CValue, tick: string): void {
  for (const body of bodiesOfParty(draft, party)) appendExp(draft, body, { kind: 'contract', contract, event, term, detail }, tick);
}

/** Append the same contract item to each of `bodies`, in order. */
function itemTo(draft: StateDraft, bodies: readonly string[], contract: string, event: ContractEvent, term: string | null, detail: CValue, tick: string): void {
  for (const body of bodies) appendExp(draft, body, { kind: 'contract', contract, event, term, detail }, tick);
}

/** The same item for every party: once to each body of the list of the parties (phase3-rules-m3 §12). */
function itemAll(draft: StateDraft, c: ContractRow, event: ContractEvent, term: string | null, detail: CValue, tick: string): void {
  itemTo(draft, recipientsOf(draft, c.parties), c.contractId, event, term, detail, tick);
}

/**
 * Step 5's effect of an accepted envelope (phase3-rules-m1 §4.2–§4.6), in the acceptance commit at tick t:
 * create or update the contract row; an offer gives every party but the proposer an "offered" item, an
 * acceptance every party an "accepted" item.
 */
export function applyContractEnvelope(draft: StateDraft, principalId: string, payload: ContractEnvelope, tick: string): void {
  if (payload.schema === 'contract-v1') {
    const c = newContract(principalId, payload);
    draft.put('contract', c.contractId, c);
    itemTo(draft, offerRecipientsOf(draft, c), c.contractId, 'offered', null, offerDetail(c), tick);
    return;
  }
  const c = draft.get('contract', payload.contract);
  if (c === undefined) throw new InvariantError(`an accepted ${payload.schema} names a missing contract ${payload.contract}`);
  switch (payload.schema) {
    case 'accept-v1': {
      const next = { ...c, accepted: [...c.accepted, payload.actor].sort(byteOrder) };
      draft.put('contract', c.contractId, next);
      itemAll(draft, next, 'accepted', null, payload.actor, tick);
      return;
    }
    case 'fulfil-v1':
      draft.put('contract', c.contractId, { ...c, fulfil: [...c.fulfil, payload.term].sort(numeric) });
      return;
    case 'revoke-v1': {
      // phase3-rules-m1b §4: in the acceptance commit, a granted term's authority row goes; open or granted,
      // the term is revoked, and every party gets the "revoked" item now
      const i = indexOf(c.terms, payload.term);
      const t = c.terms[i];
      if (t?.kind !== 'grant') throw new InvariantError(`an accepted revoke-v1 names term ${payload.term} that is not a grant`);
      if (c.termState[i] === 'granted') {
        const owner = ownerOf(draft, t.to);
        if (owner !== undefined) draft.delete('authority', [owner, t.from]);
      }
      const next = { ...c, termState: c.termState.map((s, j) => (j === i ? 'revoked' : s)) };
      draft.put('contract', c.contractId, next);
      itemAll(draft, next, 'revoked', payload.term, null, tick);
      return;
    }
    case 'withdraw-v1':
      draft.put('contract', c.contractId, { ...c, withdraw: [...c.withdraw, payload.actor].sort(byteOrder) });
      return;
  }
}

/** The row an offer creates (phase3-rules-m1 §4.2). */
function newContract(principalId: string, offer: ContractV1): ContractRow {
  return {
    contractId: contractIdOf(principalId, offer.key),
    proposer: offer.actor,
    parties: offer.parties,
    terms: offer.terms,
    acceptBy: offer.acceptBy,
    status: 'offered',
    reason: null,
    accepted: [offer.actor],
    activeTick: null,
    endTick: null,
    termState: offer.terms.map((): TermState => 'open'),
    lots: [],
    fulfil: [],
    withdraw: [],
  };
}

// ---------------------------------------------------------------------------
// An organisation's contract actions (phase3-rules-m2 §8), executed by the organisation phase at tick T
// ---------------------------------------------------------------------------

/**
 * The live contracts of an organisation (phase3-rules-m2 §8.1), counted as a principal's are (M1b §12): offered
 * ones the organisation has accepted, and active ones it is party to.
 */
export function liveContractCountOfOrg(reader: StateDraft, orgId: string): bigint {
  let n = 0n;
  for (const id of reader.liveContractIdsOfParty(orgId)) {
    const c = reader.get('contract', id);
    if (c === undefined) continue;
    if (c.status === 'offered' ? c.accepted.includes(orgId) : c.parties.includes(orgId)) n += 1n;
  }
  return n;
}

/**
 * §8.1: the organisation offers `body` as if it had sent contract-v1 itself: cid = contractIdOf(orgId,
 * proposalId), proposer and the first acceptance the organisation; every other party hears of the offer.
 * NOT_AVAILABLE when the organisation has `maxLive` live contracts, the contract exists, T > acceptBy (§12), a
 * party is neither a live body nor an active organisation, or a delegation names an organisation.
 */
export function orgOffer(draft: StateDraft, orgId: string, proposalId: string, body: ContractBody, maxLive: bigint, T: bigint): 'NOT_AVAILABLE' | null {
  const tick = toIntString(T);
  const contractId = contractIdOf(orgId, proposalId);
  if (draft.get('contract', contractId) !== undefined) return 'NOT_AVAILABLE';
  // §12: the offer's deadline is checked again when it is executed
  if (T > BigInt(body.acceptBy)) return 'NOT_AVAILABLE';
  if (liveContractCountOfOrg(draft, orgId) >= maxLive) return 'NOT_AVAILABLE';
  if (!body.parties.every((p) => isLiveParty(draft, p))) return 'NOT_AVAILABLE';
  if (!body.terms.every((t) => (t.kind !== 'grant' && t.kind !== 'teach') || (isLiveBody(draft, t.from) && isLiveBody(draft, t.to)))) return 'NOT_AVAILABLE';
  const c: ContractRow = {
    contractId,
    proposer: orgId,
    parties: body.parties,
    terms: body.terms,
    acceptBy: body.acceptBy,
    status: 'offered',
    reason: null,
    accepted: [orgId],
    activeTick: null,
    endTick: null,
    termState: body.terms.map((): TermState => 'open'),
    lots: [],
    fulfil: [],
    withdraw: [],
  };
  draft.put('contract', contractId, c);
  itemTo(draft, offerRecipientsOf(draft, c), contractId, 'offered', null, offerDetail(c), tick);
  return null;
}

/**
 * §8.2 accept: the organisation joins `accepted` (every party hears of it, detail orgId). NOT_AVAILABLE unless the
 * contract is offered, names the organisation, has not got its acceptance, T ≤ acceptBy (§12; it may then take
 * effect at acceptBy + 1), and the organisation is under `maxLive`.
 */
export function orgAccept(draft: StateDraft, orgId: string, contractId: string, maxLive: bigint, T: bigint): 'NOT_AVAILABLE' | null {
  const c = draft.get('contract', contractId);
  if (c?.status !== 'offered' || !c.parties.includes(orgId) || c.accepted.includes(orgId)) return 'NOT_AVAILABLE';
  if (T > BigInt(c.acceptBy)) return 'NOT_AVAILABLE';
  if (liveContractCountOfOrg(draft, orgId) >= maxLive) return 'NOT_AVAILABLE';
  const next = { ...c, accepted: [...c.accepted, orgId].sort(byteOrder) };
  draft.put('contract', contractId, next);
  itemAll(draft, next, 'accepted', null, orgId, toIntString(T));
  return null;
}

/** §8.2 fulfil: the organisation asks to deliver its open deliver term (from its treasury), as fulfil-v1 would. */
export function orgFulfil(draft: StateDraft, orgId: string, contractId: string, term: string): 'NOT_AVAILABLE' | null {
  const c = draft.get('contract', contractId);
  if (c?.status !== 'active') return 'NOT_AVAILABLE';
  const t = termAt(c.terms, term);
  if (t?.kind !== 'deliver' || t.party !== orgId || stateAt(c, term) !== 'open' || c.fulfil.includes(term)) return 'NOT_AVAILABLE';
  draft.put('contract', contractId, { ...c, fulfil: [...c.fulfil, term].sort(numeric) });
  return null;
}

/** §8.2 withdraw: the organisation withdraws from an offered or active contract, as withdraw-v1 would. */
export function orgWithdraw(draft: StateDraft, orgId: string, contractId: string): 'NOT_AVAILABLE' | null {
  const c = draft.get('contract', contractId);
  if ((c?.status !== 'offered' && c?.status !== 'active') || !c.parties.includes(orgId) || c.withdraw.includes(orgId)) return 'NOT_AVAILABLE';
  draft.put('contract', contractId, { ...c, withdraw: [...c.withdraw, orgId].sort(byteOrder) });
  return null;
}

// ---------------------------------------------------------------------------
// The contract phase (phase3-rules-m1 §5)
// ---------------------------------------------------------------------------

/** One contract's state changes of a tick: the delta the tick records for it. */
export type ContractUnit = { readonly contractId: string; readonly changes: readonly RowChange[] };

/**
 * The contract phase of tick T (phase3-rules-m1 §5): every live contract in contractId byte order, each on a
 * working copy of the state as the contracts before it left it. Control rows (the contract row, authority
 * rows, experience items) are written to the draft; the state changes of each contract that changed state are
 * applied and returned, in order, so that the tick makes one delta of each.
 */
export function contractPhase(draft: StateDraft, _env: G2Env, T: bigint): ContractUnit[] {
  // phase3-rules-m1b §7: only the live contracts the phase may change at T; the others would make no change
  return runContracts(draft, draft.dueContractIds(T), T);
}

/** The contract phase by the letter of §5.3: every live contract, every tick (the reference for the schedule). */
export function contractPhaseNaive(draft: StateDraft, _env: G2Env, T: bigint): ContractUnit[] {
  return runContracts(draft, draft.liveContractIds(), T);
}

function runContracts(draft: StateDraft, ids: readonly string[], T: bigint): ContractUnit[] {
  const out: ContractUnit[] = [];
  for (const id of ids) {
    const c = draft.get('contract', id);
    if (c === undefined) throw new InvariantError(`live contract ${id} has no row`);
    const changes = processContract(draft, c, T);
    if (changes.length > 0) out.push({ contractId: id, changes });
  }
  return out;
}

/** The running state of one contract within a tick. */
type Run = {
  c: ContractRow;
  states: TermState[];
  lots: Lot[];
  readonly work: WorkingCopy;
  readonly draft: StateDraft;
  readonly tick: string;
  readonly T: bigint;
};

function processContract(draft: StateDraft, c0: ContractRow, T: bigint): RowChange[] {
  const tick = toIntString(T);
  if (c0.status === 'offered') {
    // a.1 withdrawn by a party
    if (c0.withdraw.length > 0) {
      const c = { ...c0, status: 'withdrawn' as const, endTick: tick };
      draft.put('contract', c.contractId, c);
      itemAll(draft, c, 'withdrawn', null, null, tick);
      return [];
    }
    // a.2 every party accepted: try to activate
    if (sameSet(c0.accepted, c0.parties)) return activate(draft, c0, T);
    // a.3 out of time
    if (T > BigInt(c0.acceptBy)) {
      const c = { ...c0, status: 'expired' as const, endTick: tick };
      draft.put('contract', c.contractId, c);
      itemAll(draft, c, 'expired', null, null, tick);
    }
    return [];
  }
  const run: Run = { c: c0, states: [...c0.termState], lots: [...c0.lots], work: new WorkingCopy(draft), draft, tick, T };
  return runActive(run);
}

function fail(draft: StateDraft, c0: ContractRow, reason: 'NOT_AVAILABLE' | 'INSUFFICIENT', tick: string): RowChange[] {
  const c = { ...c0, status: 'failed' as const, reason, endTick: tick };
  draft.put('contract', c.contractId, c);
  itemAll(draft, c, 'failed', null, reason, tick);
  return [];
}

/** §5.3 a.2: the checks, the escrow and the deposits; then b–g in the same tick. */
function activate(draft: StateDraft, c0: ContractRow, T: bigint): RowChange[] {
  const tick = toIntString(T);
  // 1. the parties
  if (!c0.parties.every((p) => isLiveParty(draft, p, T))) return fail(draft, c0, 'NOT_AVAILABLE', tick);
  // 2. the delegations: no authority row of owner(to) over from yet
  for (const t of c0.terms) {
    if (t.kind !== 'grant') continue;
    const owner = ownerOf(draft, t.to);
    if (owner === undefined || draft.get('authority', [owner, t.from]) !== undefined) return fail(draft, c0, 'NOT_AVAILABLE', tick);
  }
  // phase3-rules-m3 §10: every teach term's `from` knows the definition, and it is what the spec (if any) says
  for (const t of c0.terms) {
    if (t.kind !== 'teach') continue;
    const def = draft.get('know', [t.from, t.def]) === undefined ? undefined : draft.get('def', t.def);
    if (def === undefined) return fail(draft, c0, 'NOT_AVAILABLE', tick);
    if (t.spec !== null && canonicalize({ place: def.place, inputs: def.inputs, outputs: def.outputs }) !== canonicalize(t.spec)) return fail(draft, c0, 'NOT_AVAILABLE', tick);
  }
  // 3. the escrow and the deposits, on a working copy that is dropped on failure
  const work = new WorkingCopy(draft);
  const escrow = escrowIdOf(c0.contractId);
  work.put('actor', escrow, { actorId: escrow, capabilities: [], kind: 'escrow', status: 'active' });
  // its balance rows, one per resource, as every actor has (phase3-rules-m1 §3.2)
  for (const r of G2_RESOURCES) work.put('balance', [escrow, r], { actorId: escrow, resource: r, qty: '0' });
  const lots: Lot[] = [];
  const states = [...c0.termState];
  for (let i = 0; i < c0.terms.length; i++) {
    const t = c0.terms[i];
    if (t?.kind !== 'deposit') continue;
    const held = qtyOf(work, t.party, t.resource);
    const q = BigInt(t.qty);
    if (held < q) return fail(draft, c0, 'INSUFFICIENT', tick);
    setQty(work, t.party, t.resource, held - q);
    setQty(work, escrow, t.resource, qtyOf(work, escrow, t.resource) + q);
    lots.push({ term: toIntString(BigInt(i)), party: t.party, resource: t.resource, qty: t.qty });
    states[i] = 'done';
  }
  // 4. active
  // (the row is frozen once put: the run keeps copies of its own)
  const c = { ...c0, status: 'active' as const, activeTick: tick, termState: [...states], lots: [...lots] };
  draft.put('contract', c.contractId, c);
  itemAll(draft, c, 'activated', null, null, tick);
  return runActive({ c, states, lots, work, draft, tick, T });
}

/** b–g of §5.3 for an active contract. */
function runActive(run: Run): RowChange[] {
  const { draft, tick, T } = run;
  const c = run.c;
  const active = BigInt(c.activeTick ?? tick);
  const escrow = escrowIdOf(c.contractId);
  const say = (event: ContractEvent, term: number | null, detail: CValue = null): void => {
    itemAll(draft, run.c, event, term === null ? null : toIntString(BigInt(term)), detail, tick);
  };
  let cancelled = false;
  if (c.withdraw.length > 0 && sameSet(c.withdraw, c.parties)) {
    // b. cancelled by every party: open delivers, pays and teach terms void, grants ended or void
    cancelled = true;
    c.terms.forEach((t, i) => {
      const s = run.states[i];
      if ((t.kind === 'deliver' || t.kind === 'pay' || t.kind === 'teach') && s === 'open') {
        run.states[i] = 'void';
        say('void', i);
      } else if (t.kind === 'grant' && s === 'granted') {
        removeGrant(run, t);
        run.states[i] = 'ended';
        say('ended', i);
      } else if (t.kind === 'grant' && s === 'open') {
        run.states[i] = 'void';
        say('void', i);
      }
    });
  } else {
    // c. deliveries asked for
    for (const f of c.fulfil) {
      const i = indexOf(c.terms, f);
      const t = c.terms[i];
      if (t?.kind !== 'deliver' || run.states[i] !== 'open') continue;
      const held = qtyOf(run.work, t.party, t.resource);
      const q = BigInt(t.qty);
      if (held >= q) {
        setQty(run.work, t.party, t.resource, held - q);
        setQty(run.work, escrow, t.resource, qtyOf(run.work, escrow, t.resource) + q);
        run.lots.push({ term: f, party: t.party, resource: t.resource, qty: t.qty });
        run.states[i] = 'delivered';
        say('delivered', i);
        c.terms.forEach((p, j) => {
          if (p.kind === 'pay' && p.onDelivery === f && run.states[j] === 'open') pay(run, j, say);
        });
        // phase3-rules-m1b §3.2 c: the collateral of a delivered term is not paid
        c.terms.forEach((p, j) => {
          if (p.kind === 'pay' && p.onBreach === f && run.states[j] === 'open') {
            run.states[j] = 'void';
            say('void', j);
          }
        });
      } else {
        item(draft, t.party, c.contractId, 'fulfilFailed', f, null, tick);
      }
    }
    // d. pays and teach terms due by date, in the order of the terms (phase3-rules-m3 §10)
    c.terms.forEach((p, j) => {
      if (run.states[j] !== 'open') return;
      if (p.kind === 'pay' && p.onDelivery === null && p.onBreach === null && active + BigInt(p.after) === T) pay(run, j, say);
      else if (p.kind === 'teach' && active + BigInt(p.after) === T) teach(run, j, say);
    });
    // e. delivery deadlines
    c.terms.forEach((t, i) => {
      if (t.kind !== 'deliver' || run.states[i] !== 'open' || active + BigInt(t.within) !== T) return;
      run.states[i] = 'breached';
      say('breached', i);
      const index = toIntString(BigInt(i));
      c.terms.forEach((p, j) => {
        if (p.kind === 'pay' && p.onDelivery === index && run.states[j] === 'open') {
          run.states[j] = 'void';
          say('void', j);
        }
      });
      // phase3-rules-m1b §3.2 e: the collateral passes, first in first out (void when the lots hold too little)
      c.terms.forEach((p, j) => {
        if (p.kind === 'pay' && p.onBreach === index && run.states[j] === 'open') pay(run, j, say);
      });
    });
    // f. delegations
    c.terms.forEach((t, i) => {
      if (t.kind !== 'grant') return;
      const index = toIntString(BigInt(i));
      const s = run.states[i];
      // r14: a revocation took effect in its acceptance commit (phase3-rules-m1b §4)
      if (s === 'open' && active + BigInt(t.after) === T) {
        const owner = ownerOf(draft, t.to);
        if (owner === undefined || draft.get('authority', [owner, t.from]) !== undefined) {
          run.states[i] = 'void';
          say('void', i);
        } else {
          const row: AuthorityRow = {
            principalId: owner,
            actorId: t.from,
            ops: t.ops,
            fromTick: toIntString(T + 1n),
            untilTick: toIntString(active + BigInt(t.until)),
            revision: '0',
            grant: { contract: c.contractId, term: index },
          };
          draft.put('authority', [owner, t.from], row);
          run.states[i] = 'granted';
          say('granted', i);
        }
      } else if (s === 'granted' && active + BigInt(t.until) === T) {
        removeGrant(run, t);
        run.states[i] = 'ended';
        say('ended', i);
      }
    });
  }
  // g. the end, once no term is open or granted
  const over = run.states.every((s) => s !== 'open' && s !== 'granted');
  let next: ContractRow = { ...c, termState: [...run.states], lots: [...run.lots], fulfil: [] };
  if (over) {
    refund(run);
    const actor = run.work.get('actor', escrow);
    if (actor !== undefined) run.work.put('actor', escrow, { ...actor, status: 'closed' });
    const breached = run.states.includes('breached');
    next = {
      ...next,
      lots: [...run.lots],
      status: cancelled ? 'cancelled' : 'completed',
      reason: cancelled ? null : breached ? 'BREACHED' : null,
      endTick: tick,
    };
    run.c = next;
    if (cancelled) say('cancelled', null);
    else say('completed', null, breached ? 'BREACHED' : null);
  }
  draft.put('contract', next.contractId, next);
  const changes = run.work.diff();
  run.work.applyTo(draft);
  return changes;
}

/** The position of term `i` (an IntString) in the terms. */
function indexOf(terms: readonly Term[], i: string): number {
  const at = BigInt(i);
  return terms.findIndex((_, j) => BigInt(j) === at);
}

/** Remove the authority row a granted term made. */
function removeGrant(run: Run, t: Extract<Term, { kind: 'grant' }>): void {
  const owner = ownerOf(run.draft, t.to);
  if (owner !== undefined) run.draft.delete('authority', [owner, t.from]);
}

/**
 * A pay (phase3-rules-m1 §5.2): the lots of its resource in order (first in, first out); void when they hold
 * less than qty or `to` is not active.
 */
function pay(run: Run, j: number, say: (event: ContractEvent, term: number | null, detail?: CValue) => void): void {
  const p = run.c.terms[j];
  if (p?.kind !== 'pay') throw new InvariantError('pay of a term that is not a pay');
  const q = BigInt(p.qty);
  const held = run.lots.filter((l) => l.resource === p.resource).reduce((a, l) => a + BigInt(l.qty), 0n);
  const to = run.work.get('actor', p.to);
  // phase3-rules-m2 §6.6: a dissolved organisation's contracts go on, and what it receives goes to its treasury
  const payee = to !== undefined && (to.status === 'active' || (to.kind === 'org' && to.status === 'dissolved'));
  if (held < q || !payee) {
    run.states[j] = 'void';
    say('void', j);
    return;
  }
  let left = q;
  run.lots = run.lots.map((l) => {
    if (left === 0n || l.resource !== p.resource) return l;
    const take = min(left, BigInt(l.qty));
    left -= take;
    return { ...l, qty: toIntString(BigInt(l.qty) - take) };
  });
  const escrow = escrowIdOf(run.c.contractId);
  setQty(run.work, escrow, p.resource, qtyOf(run.work, escrow, p.resource) - q);
  setQty(run.work, p.to, p.resource, qtyOf(run.work, p.to, p.resource) + q);
  run.states[j] = 'paid';
  say('paid', j, { to: p.to, resource: p.resource, qty: p.qty });
}

/**
 * A teach term (phase3-rules-m3 §10): void unless `from` and `to` are both active with a body at T < body.end;
 * taught without a row when `to` knows the definition already; void when `to` knows maxKnown definitions; else
 * know[to, def] (via "taught", this contract) and taught. The item "taught" {def, to} to every party.
 */
function teach(run: Run, j: number, say: (event: ContractEvent, term: number | null, detail?: CValue) => void): void {
  const t = run.c.terms[j];
  if (t?.kind !== 'teach') throw new InvariantError('teach of a term that is not a teach term');
  const { draft, T } = run;
  if (!isLiveBody(draft, t.from, T) || !isLiveBody(draft, t.to, T)) {
    run.states[j] = 'void';
    say('void', j);
    return;
  }
  if (draft.get('know', [t.to, t.def]) === undefined) {
    if (BigInt(draft.knownDefIdsOf(t.to).length) >= MAX_KNOWN) {
      run.states[j] = 'void';
      say('void', j);
      return;
    }
    const row: KnowRow = { actorId: t.to, defId: t.def, tick: run.tick, via: 'taught', contract: run.c.contractId };
    draft.put('know', [t.to, t.def], row);
  }
  run.states[j] = 'taught';
  say('taught', j, { def: t.def, to: t.to });
}

/**
 * Every remaining lot back to its party (whatever its status); the lots stay with qty "0" (§12). The "refunded"
 * items (§12): the parties in the order of `parties`, and for each, one item per resource, in the order of that
 * resource's first lot that still held something.
 */
function refund(run: Run): void {
  const escrow = escrowIdOf(run.c.contractId);
  for (const party of run.c.parties) {
    const totals = new Map<string, bigint>();
    for (const l of run.lots) {
      const q = BigInt(l.qty);
      if (l.party !== party || q === 0n) continue;
      setQty(run.work, escrow, l.resource, qtyOf(run.work, escrow, l.resource) - q);
      setQty(run.work, l.party, l.resource, qtyOf(run.work, l.party, l.resource) + q);
      totals.set(l.resource, (totals.get(l.resource) ?? 0n) + q);
    }
    for (const [resource, qty] of totals) item(run.draft, party, run.c.contractId, 'refunded', null, { resource, qty: toIntString(qty) }, run.tick);
  }
  run.lots = run.lots.map((l) => (l.qty === '0' ? l : { ...l, qty: '0' }));
}

// ---------------------------------------------------------------------------
// Read helpers (for the gateway; no rule depends on them). phase3-rules-m1 §8: only the owners of the parties
// see a contract; to anybody else it does not exist.
// ---------------------------------------------------------------------------

/**
 * The contract row if `principalId` owns one of its parties, or a member of an organisation party
 * (phase3-rules-m2 §8.3), else undefined (as if there were none).
 */
export function contractFor(reader: RowReader, principalId: string, contractId: string): ContractRow | undefined {
  const c = reader.get('contract', contractId);
  if (c === undefined || !c.parties.some((p) => bodiesOfParty(reader, p).some((b) => ownerOf(reader, b) === principalId))) return undefined;
  return c;
}

/** The escrow balances of a contract the principal may see (resource → qty), or undefined. */
export function escrowBalancesFor(reader: RowReader, principalId: string, contractId: string): Record<string, string> | undefined {
  const c = contractFor(reader, principalId, contractId);
  if (c === undefined) return undefined;
  const out: Record<string, string> = {};
  const escrow = escrowIdOf(contractId);
  for (const r of ['coin', 'grain', 'ore', 'tools', 'wood']) {
    const row = reader.get('balance', [escrow, r]);
    if (row !== undefined) out[r] = row.qty;
  }
  return out;
}
