import { H, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { G2_RESOURCES } from '../g2/params.ts';
import { WorkingCopy } from '../r2/ops.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type {
  AuthorityRow,
  ContractEnvelope,
  ContractEvent,
  ContractRow,
  ContractV1,
  G2Env,
  Lot,
  RowChange,
  Term,
  TermState,
} from '../types.ts';
import { appendExp } from './muse.ts';
import { qtyOf, setQty } from './ops.ts';

// Contracts and delegation (phase3-rules-m1): the ids, the acceptance of the five envelopes (§4) and the
// contract phase of a tick (§5), which runs after the jobs and before the routine phase.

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

/** A person with a muse row, active, with a body; and, when `before` is given, before < body.end. */
function isLiveBody(reader: RowReader, actorId: string, before?: bigint): boolean {
  const actor = reader.get('actor', actorId);
  if (actor === undefined || actor.kind !== 'person' || actor.status !== 'active') return false;
  if (reader.get('muse', actorId) === undefined) return false;
  const body = reader.get('body', actorId);
  return body !== undefined && (before === undefined || before < BigInt(body.end));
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
    return payload.parties.every((p) => isLiveBody(state, p));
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
      return c.status === 'active' && t?.kind === 'grant' && t.from === a && (s === 'open' || s === 'granted') && !c.revoke.includes(payload.term);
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
  let n = 0;
  for (const id of state.liveContractIds()) {
    const c = state.get('contract', id);
    if (c === undefined) continue;
    const mine = (p: string): boolean => ownerOf(state, p) === principalId;
    if (c.status === 'offered' ? c.accepted.some(mine) : c.parties.some(mine)) n += 1;
  }
  return n;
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

/** Append a contract item to the experience log of one body (phase3-rules-m1 §7). */
function item(draft: StateDraft, actorId: string, contract: string, event: ContractEvent, term: string | null, detail: CValue, tick: string): void {
  appendExp(draft, actorId, { kind: 'contract', contract, event, term, detail }, tick);
}

/** The same item for every party, in the order of `parties`. */
function itemAll(draft: StateDraft, c: ContractRow, event: ContractEvent, term: string | null, detail: CValue, tick: string): void {
  for (const p of c.parties) item(draft, p, c.contractId, event, term, detail, tick);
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
    for (const p of c.parties) if (p !== c.proposer) item(draft, p, c.contractId, 'offered', null, offerDetail(c), tick);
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
    case 'revoke-v1':
      draft.put('contract', c.contractId, { ...c, revoke: [...c.revoke, payload.term].sort(numeric) });
      return;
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
    revoke: [],
    withdraw: [],
  };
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
  const out: ContractUnit[] = [];
  for (const id of draft.liveContractIds()) {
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
  if (!c0.parties.every((p) => isLiveBody(draft, p, T))) return fail(draft, c0, 'NOT_AVAILABLE', tick);
  // 2. the delegations: no authority row of owner(to) over from yet
  for (const t of c0.terms) {
    if (t.kind !== 'grant') continue;
    const owner = ownerOf(draft, t.to);
    if (owner === undefined || draft.get('authority', [owner, t.from]) !== undefined) return fail(draft, c0, 'NOT_AVAILABLE', tick);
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
    // b. cancelled by every party: open delivers and pays void, grants ended or void
    cancelled = true;
    c.terms.forEach((t, i) => {
      const s = run.states[i];
      if ((t.kind === 'deliver' || t.kind === 'pay') && s === 'open') {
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
      } else {
        item(draft, t.party, c.contractId, 'fulfilFailed', f, null, tick);
      }
    }
    // d. pays due by date
    c.terms.forEach((p, j) => {
      if (p.kind === 'pay' && p.onDelivery === null && run.states[j] === 'open' && active + BigInt(p.after) === T) pay(run, j, say);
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
    });
    // f. delegations
    c.terms.forEach((t, i) => {
      if (t.kind !== 'grant') return;
      const index = toIntString(BigInt(i));
      const s = run.states[i];
      if (c.revoke.includes(index)) {
        if (s === 'granted') {
          removeGrant(run, t);
          run.states[i] = 'revoked';
          say('revoked', i);
        } else if (s === 'open') {
          run.states[i] = 'revoked';
          say('revoked', i);
        }
      } else if (s === 'open' && active + BigInt(t.after) === T) {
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
  let next: ContractRow = { ...c, termState: [...run.states], lots: [...run.lots], fulfil: [], revoke: [] };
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
  if (held < q || to?.status !== 'active') {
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

/** The contract row if `principalId` owns one of its parties, else undefined (as if there were none). */
export function contractFor(reader: RowReader, principalId: string, contractId: string): ContractRow | undefined {
  const c = reader.get('contract', contractId);
  if (c === undefined || !c.parties.some((p) => ownerOf(reader, p) === principalId)) return undefined;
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
