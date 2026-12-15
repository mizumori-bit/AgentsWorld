import { H, canonicalize, compareUtf8, isIntString, sha256Hex } from '@mw/canon';
import { contractDueOf, dueIds, isLiveContract, listMapToggle, museOwnerOf, partiesOf, scheduleToggle } from './contract-index.ts';
import type { ScheduleEntry } from './contract-index.ts';
import { GEN_G2_DIGEST } from './digests.ts';
import { isLiveOrg, isLiveProposal, membersOf, orgDueOf } from './org-index.ts';
import { dueInOrder, inventionActorOf, pairOf, reviewDueOf } from './research-index.ts';
import { InvariantError } from './errors.ts';
import { CONTROL_TABLES, G2_CONTROL_TABLES, G2_STATE_TABLES, STATE_TABLES } from './types.ts';
import type { Domain, Head, Key, Row, RowChange, TableName, TableRows, TableSet } from './types.ts';

// ---------------------------------------------------------------------------
// Hash tree primitives (profile §5)
//
// The incremental path below builds the C1 text of each hash input by string
// concatenation of already-canonical fragments. `WorldState.recomputeRoots`
// recomputes everything through the generic `H` over plain values; tests assert
// that both paths agree.
// ---------------------------------------------------------------------------

const HEX_DIGITS = '0123456789abcdef';

/** "00" .. "ff" in ascending order. */
export const BUCKET_HEX: readonly string[] = (() => {
  const out: string[] = [];
  for (const hi of HEX_DIGITS) for (const lo of HEX_DIGITS) out.push(hi + lo);
  return out;
})();

const BUCKET_INDEX: ReadonlyMap<string, number> = new Map(BUCKET_HEX.map((h, i) => [h, i]));

/** Table set of generator g1 (profile v2 §4.2): state `actor, balance, body, cell`. */
export const G1_TABLES: TableSet = Object.freeze({ name: 'g1', state: STATE_TABLES, control: CONTROL_TABLES });
/**
 * Table set of generator g2 version 2 (phase1-rules-m2 §3.5): state `actor, balance,
 * body, cell, ledger, npc, settlement, site, vital`; control g1's plus `mind`.
 */
export const G2_TABLES: TableSet = Object.freeze({ name: 'g2', state: G2_STATE_TABLES, control: G2_CONTROL_TABLES });

/** The g1 table set by domain (kept for callers that predate per-generator table sets). */
export const DOMAIN_TABLES: { readonly [D in Domain]: readonly TableName[] } = {
  state: STATE_TABLES,
  control: CONTROL_TABLES,
};

/** Domain of every table any generator defines; a name has the same domain in every set. */
const DOMAIN_OF: ReadonlyMap<TableName, Domain> = new Map<TableName, Domain>([
  ...[...STATE_TABLES, ...G2_STATE_TABLES].map((t): [TableName, Domain] => [t, 'state']),
  ...[...CONTROL_TABLES, ...G2_CONTROL_TABLES].map((t): [TableName, Domain] => [t, 'control']),
]);

/** Domain of a table of any generator. Throws InvariantError for a name no generator defines. */
export function domainOf(table: TableName): Domain {
  const d = DOMAIN_OF.get(table);
  if (d === undefined) throw new InvariantError(`unknown table ${table}`);
  return d;
}

/** True for the name of a table of any generator (whether a given world has it is `TableSet` business). */
export function isTableName(v: unknown): v is TableName {
  return typeof v === 'string' && DOMAIN_OF.has(v as TableName);
}

/**
 * The table set a world built from these rows has: g2 when a `rules` row names
 * generator g2, otherwise g1 (rows without a rules row, e.g. bare test states).
 */
export function tableSetForRows(rows: Iterable<{ readonly table: TableName; readonly key: Key; readonly row: Row }>): TableSet {
  for (const r of rows) {
    if (r.table !== 'rules' || r.key !== 'rules') continue;
    const row: unknown = r.row; // rows may come from outside (a snapshot): read defensively
    if (typeof row === 'object' && row !== null && (row as { gen?: unknown }).gen === GEN_G2_DIGEST) return G2_TABLES;
  }
  return G1_TABLES;
}

/** Check a table set: known names of the right domain, ascending byte order, the control tables the indexes need. */
function checkTableSet(set: TableSet): void {
  for (const domain of ['state', 'control'] as const) {
    const list = set[domain];
    for (let i = 0; i < list.length; i++) {
      const name = list[i];
      if (name === undefined || !isTableName(name) || domainOf(name) !== domain) {
        throw new InvariantError(`table set ${set.name}: ${String(name)} is not a ${domain} table`);
      }
      const prev = list[i - 1];
      if (prev !== undefined && compareUtf8(prev, name) >= 0) {
        throw new InvariantError(`table set ${set.name}: ${domain} tables must be distinct and in ascending byte order`);
      }
    }
  }
  for (const needed of ['clock', 'counters', 'inbox', 'job', 'order', 'rules'] as const) {
    if (!set.control.includes(needed)) throw new InvariantError(`table set ${set.name}: control table ${needed} is required`);
  }
}

type Entry = {
  readonly key: Key;
  readonly keyC1: string;
  readonly row: Row;
  readonly rowC1: string;
  readonly rowHash: string;
};

type TableData = {
  readonly name: TableName;
  readonly nameC1: string;
  readonly buckets: ReadonlyMap<string, Entry>[];
  readonly bucketHashes: string[];
  hash: string;
  size: number;
};

/**
 * Memo of bucket indexes (a pure function of table and key). Every row read
 * needs one, and the think phase of r14 reads the same cells and sites over and
 * over; the memo is bounded and simply emptied when full.
 */
const bucketMemo = new Map<string, number>();
const BUCKET_MEMO_LIMIT = 1 << 17;

function bucketIndexOf(nameC1: string, keyC1: string): number {
  const memoKey = nameC1 + keyC1; // nameC1 is a complete JSON string, so the concatenation is unambiguous
  const known = bucketMemo.get(memoKey);
  if (known !== undefined) return known;
  const hex = sha256Hex(`["bucket",${nameC1},${keyC1}]`).slice(0, 2);
  const idx = BUCKET_INDEX.get(hex);
  if (idx === undefined) throw new InvariantError('bad bucket digest');
  if (bucketMemo.size >= BUCKET_MEMO_LIMIT) bucketMemo.clear();
  bucketMemo.set(memoKey, idx);
  return idx;
}

function rowHashOf(nameC1: string, keyC1: string, rowC1: string): string {
  return sha256Hex(`["row",${nameC1},${keyC1},${rowC1}]`);
}

function sortedEntries(bucket: ReadonlyMap<string, Entry>): Entry[] {
  return [...bucket.values()].sort((a, b) => compareUtf8(a.keyC1, b.keyC1));
}

function bucketHashOf(nameC1: string, bucketHex: string, bucket: ReadonlyMap<string, Entry>): string {
  const pairs = sortedEntries(bucket)
    .map((e) => `[${e.keyC1},"${e.rowHash}"]`)
    .join(',');
  return sha256Hex(`["bucket-v1",${nameC1},"${bucketHex}",[${pairs}]]`);
}

function tableHashOf(nameC1: string, bucketHashes: readonly string[]): string {
  return sha256Hex(`["table-v1",${nameC1},[${bucketHashes.map((h) => `"${h}"`).join(',')}]]`);
}

function rootOf(domain: Domain, tables: ReadonlyMap<TableName, TableData>, set: TableSet): string {
  // table-set lists are in ascending byte order of the table name
  const pairs = set[domain]
    .map((name) => {
      const t = mustTable(tables, name);
      return `[${t.nameC1},"${t.hash}"]`;
    })
    .join(',');
  return sha256Hex(`["root-v1","${domain}",[${pairs}]]`);
}

function mustTable(tables: ReadonlyMap<TableName, TableData>, name: TableName): TableData {
  const t = tables.get(name);
  if (t === undefined) throw new InvariantError(`unknown table ${name}`);
  return t;
}

const EMPTY_BUCKET: ReadonlyMap<string, Entry> = new Map();
const emptyTableMemo = new Map<TableName, TableData>();

function emptyTable(name: TableName): TableData {
  let t = emptyTableMemo.get(name);
  if (t === undefined) {
    const nameC1 = canonicalize(name);
    const buckets: ReadonlyMap<string, Entry>[] = [];
    const bucketHashes: string[] = [];
    for (const hex of BUCKET_HEX) {
      buckets.push(EMPTY_BUCKET);
      bucketHashes.push(bucketHashOf(nameC1, hex, EMPTY_BUCKET));
    }
    t = { name, nameC1, buckets, bucketHashes, hash: tableHashOf(nameC1, bucketHashes), size: 0 };
    emptyTableMemo.set(name, t);
  }
  return t;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    if (Array.isArray(v)) {
      for (const item of v) deepFreeze(item);
    } else {
      for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    }
  }
  return v;
}

/**
 * Deep copy of a row or key that comes from outside this package (a stored
 * commit, a snapshot, a caller-built row), so that storing it never freezes or
 * aliases the caller's objects. Anything that is not a C1 value is passed
 * through and rejected later by canonicalization.
 */
export function cloneC1<T>(v: T): T {
  if (Array.isArray(v)) return v.map((item: unknown) => cloneC1(item)) as T;
  if (typeof v === 'object' && v !== null) {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      // defineProperty keeps a key such as "__proto__" an ordinary own property
      Object.defineProperty(out, k, {
        value: cloneC1((v as Record<string, unknown>)[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return v;
}

function canonicalKey(key: Key): string {
  if (typeof key !== 'string') {
    if (!Array.isArray(key) || key.length === 0 || key.some((p) => typeof p !== 'string')) {
      throw new InvariantError('row keys are strings or non-empty arrays of strings');
    }
  }
  return canonicalize(key);
}

function findEntry(t: TableData, keyC1: string): Entry | undefined {
  const bucket = t.buckets[bucketIndexOf(t.nameC1, keyC1)];
  return bucket === undefined ? undefined : bucket.get(keyC1);
}

function allEntries(t: TableData): Entry[] {
  return unorderedEntries(t).sort((a, b) => compareUtf8(a.keyC1, b.keyC1));
}

function unorderedEntries(t: TableData): Entry[] {
  const out: Entry[] = [];
  for (const bucket of t.buckets) for (const e of bucket.values()) out.push(e);
  return out;
}

// ---------------------------------------------------------------------------
// Derived indexes (outside the hash domain)
//
// Every index is a pure function of the rows of one table. They exist so that
// a tick and an acceptance cost time in proportion to live work instead of to
// everything ever accepted: terminal inbox / order / job rows stay in the
// tables (and in the hash tree) but are never enumerated by the rules.
// `WorldState.assertIndexesConsistent` rebuilds them from scratch and compares.
//
//  - pending:          job rows with status "pending", in tick order (profile §7):
//                      (dueTick, enqueueSeq) ascending as integers, then C1(key) bytes
//  - malformedPending: job rows with status "pending" whose dueTick or enqueueSeq is
//                      not an IntString (the rules never write one; only hand-built
//                      rows or a forged history can contain one)
//  - liveOrders:       order rows with status "pending" or "waiting" (rule switching, profile §11.1)
//  - liveByPrincipal:  the same per issuer principal (issuer[0]); zero counts are absent
//                      (the live-order limit of profile §6.4 step 4)
//  - liveByIssuer:     the same per whole issuer ([principal, key], by its C1 text) when
//                      both parts are strings; zero counts are absent (phase1-rules-m2
//                      §6.1: an NPC thinks only without a live mind order ["sys/mind", actorId])
//  - pendingCancelsByPrincipal:
//                      job rows with kind "cancel" and status "pending" per issuer
//                      principal (issuer[0]); zero counts are absent (informational:
//                      no admission limit counts them)
//  - pendingCancelsByOrder:
//                      the same per target order (the job's orderId); zero counts are
//                      absent (profile §6.4 step 3: an order with a pending cancel
//                      cannot be cancelled again)
//  - pendingCancelDue: per issuer principal, the IntString dueTicks of its pending
//                      cancel jobs with their counts (profile §6.4 step 4: a cancel is
//                      BUSY while one of the principal's cancels is overdue, i.e.
//                      deferred). A principal holds at most maxAdmissionsPerPrincipalPerTick
//                      pending cancels in states the rules produce, so a lookup is cheap.
//  - latestInbox:      per principal (the row's principalId), the largest IntString
//                      eligibleTick among its inbox rows and the number of its rows
//                      carrying it. Acceptance asks only for E = tick + 1, and every
//                      inbox row the rules write has eligibleTick <= tick + 1, so the
//                      newest tick of a principal is the only one that is ever looked
//                      up; any other tick is counted directly from the rows.
//                      (A full per-tick map would grow with the number of ticks.)
//  - liveContracts:    contractIds (string keys) of contract rows with status "offered" or
//                      "active", in byte order (phase3-rules-m1 §4.1 step 4, §5: the live
//                      contracts, without enumerating the ended ones). Empty for a table set
//                      without the contract table.
//  - contractSchedule: the live contracts ordered by (the first tick the contract phase may
//                      change them, contractId); a live contract that only a party can move
//                      is absent (phase3-rules-m1b §7; see contract-index.ts).
//  - contractsByParty / liveContractsByParty:
//                      per party actorId, the byte-ordered contractIds of every contract /
//                      every live contract naming it (admission and reads, phase3-rules-m1b §7).
//  - musesByOwner:     per principal, the byte-ordered actorIds of the muse rows it owns.
//  - orgsByMember / orgsByInvited:
//                      per actorId, the byte-ordered orgIds of the org rows listing it among
//                      `members` / `invited` (any status; phase3-rules-m2 §5.9, reads).
//  - liveOrgs:         the orgIds of org rows with status founding or active, byte order.
//  - proposalsByOrg / liveProposalsByOrg:
//                      per orgId, the byte-ordered proposalIds of its proposals / of those still
//                      open or passed (phase3-rules-m2 §5.3 orgMaxOpenProposals).
//  - orgSchedule:      the live organisations ordered by (the first tick the organisation phase may
//                      change them, orgId) (org-index.ts); unlike the contract schedule it reads the
//                      organisation's proposals and its members' actor and body rows, so a change to any
//                      of them marks the organisation for recomputation.
//  - reviewSchedule:   the invention rows under review ordered by (decideTick, inventionId) (phase3-rules-m3 §8.2:
//                      the order the research phase decides them in).
//  - reviewingByActor / inventionsByActor:
//                      per proposing body, the byte-ordered inventionIds of its proposals under review / of all
//                      its proposals (phase3-rules-m3 §8.1 maxOpenInventions, reads).
//  - findingsByActor / knowsByActor:
//                      per body, the byte-ordered findingIds of its finding rows / defIds of its know rows
//                      (phase3-rules-m3 §7.1 maxFindings, §7.4 maxKnown, §8.2 DUPLICATE, reads).
// ---------------------------------------------------------------------------

/** A pending job as the tick orders it (profile §7). */
export type PendingJobRef = { readonly key: Key; readonly dueTick: bigint; readonly enqueueSeq: bigint };

type PendingEntry = PendingJobRef & { readonly keyC1: string };

type LatestInbox = { readonly eligibleTick: string; readonly value: bigint; readonly count: number };

type Indexes = {
  readonly pending: readonly PendingEntry[];
  readonly malformedPending: ReadonlyMap<string, Key>;
  readonly liveOrders: number;
  readonly liveByPrincipal: ReadonlyMap<string, number>;
  readonly liveByIssuer: ReadonlyMap<string, number>;
  /** Live orders per actorId (phase2-rules-m1 §8 step 2: a routine waits while its body has any). */
  readonly liveByActor: ReadonlyMap<string, number>;
  readonly pendingCancelsByPrincipal: ReadonlyMap<string, number>;
  readonly pendingCancelsByOrder: ReadonlyMap<string, number>;
  readonly pendingCancelDue: ReadonlyMap<string, ReadonlyMap<string, number>>;
  readonly latestInbox: ReadonlyMap<string, LatestInbox>;
  readonly liveContracts: readonly string[];
  readonly contractSchedule: readonly ScheduleEntry[];
  readonly contractsByParty: ReadonlyMap<string, readonly string[]>;
  readonly liveContractsByParty: ReadonlyMap<string, readonly string[]>;
  readonly musesByOwner: ReadonlyMap<string, readonly string[]>;
  readonly orgsByMember: ReadonlyMap<string, readonly string[]>;
  readonly orgsByInvited: ReadonlyMap<string, readonly string[]>;
  readonly liveOrgs: readonly string[];
  readonly proposalsByOrg: ReadonlyMap<string, readonly string[]>;
  readonly liveProposalsByOrg: ReadonlyMap<string, readonly string[]>;
  readonly orgDue: ReadonlyMap<string, bigint>;
  readonly orgSchedule: readonly ScheduleEntry[];
  readonly reviewSchedule: readonly ScheduleEntry[];
  readonly reviewingByActor: ReadonlyMap<string, readonly string[]>;
  readonly inventionsByActor: ReadonlyMap<string, readonly string[]>;
  readonly findingsByActor: ReadonlyMap<string, readonly string[]>;
  readonly knowsByActor: ReadonlyMap<string, readonly string[]>;
};

const EMPTY_INDEXES: Indexes = Object.freeze({
  pending: Object.freeze([]),
  malformedPending: new Map<string, Key>(),
  liveOrders: 0,
  liveByPrincipal: new Map<string, number>(),
  liveByIssuer: new Map<string, number>(),
  liveByActor: new Map<string, number>(),
  pendingCancelsByPrincipal: new Map<string, number>(),
  pendingCancelsByOrder: new Map<string, number>(),
  pendingCancelDue: new Map<string, ReadonlyMap<string, number>>(),
  latestInbox: new Map<string, LatestInbox>(),
  liveContracts: Object.freeze([]),
  contractSchedule: Object.freeze([]),
  contractsByParty: new Map<string, readonly string[]>(),
  liveContractsByParty: new Map<string, readonly string[]>(),
  musesByOwner: new Map<string, readonly string[]>(),
  orgsByMember: new Map<string, readonly string[]>(),
  orgsByInvited: new Map<string, readonly string[]>(),
  liveOrgs: Object.freeze([]),
  proposalsByOrg: new Map<string, readonly string[]>(),
  liveProposalsByOrg: new Map<string, readonly string[]>(),
  orgDue: new Map<string, bigint>(),
  orgSchedule: Object.freeze([]),
  reviewSchedule: Object.freeze([]),
  reviewingByActor: new Map<string, readonly string[]>(),
  inventionsByActor: new Map<string, readonly string[]>(),
  findingsByActor: new Map<string, readonly string[]>(),
  knowsByActor: new Map<string, readonly string[]>(),
});

/** How the organisation schedule reads the rows it depends on. */
type RowLookup = (table: TableName, key: Key) => Row | undefined;

/** The schedule entry of organisation `id` (org-index.ts orgDueOf), or null when it is not live or has nothing due. */
function orgDueFrom(id: string, lookup: RowLookup, liveProposals: readonly string[]): bigint | null {
  const org = lookup('org', id);
  if (org === undefined || !isLiveOrg(id, org)) return null;
  const proposals: Row[] = [];
  for (const p of liveProposals) {
    const row = lookup('proposal', p);
    if (row !== undefined) proposals.push(row);
  }
  return orgDueOf(org, proposals, (actorId) => {
    const actor = lookup('actor', actorId);
    const body = lookup('body', actorId);
    if (actor?.['status'] !== 'active' || body === undefined) return 0n;
    const end = body['end'];
    return typeof end === 'string' && isIntString(end) ? BigInt(end) : 0n;
  });
}

/** The orgId of a proposal row, or undefined. */
function proposalOrgOf(row: Row): string | undefined {
  const org = row['org'];
  return typeof org === 'string' ? org : undefined;
}

/** The actorIds an org row invites. */
function invitedOf(row: Row): readonly string[] {
  const invited = row['invited'];
  return Array.isArray(invited) ? [...new Set(invited.filter((x): x is string => typeof x === 'string'))] : [];
}

/** For a live contract row (offered or active) with a string key, that key; otherwise undefined. */
function liveContractOf(key: Key, row: Row): string | undefined {
  return isLiveContract(key, row) ? key : undefined;
}

/** Insert or remove `id` in a byte-ordered list of contractIds. */
function sortedToggle(list: string[], id: string, present: boolean): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = list[mid];
    if (e !== undefined && compareUtf8(e, id) < 0) lo = mid + 1;
    else hi = mid;
  }
  const found = list[lo] === id;
  if (present && !found) list.splice(lo, 0, id);
  else if (!present && found) list.splice(lo, 1);
}

function comparePending(a: PendingEntry, b: PendingEntry): number {
  if (a.dueTick !== b.dueTick) return a.dueTick < b.dueTick ? -1 : 1;
  if (a.enqueueSeq !== b.enqueueSeq) return a.enqueueSeq < b.enqueueSeq ? -1 : 1;
  return compareUtf8(a.keyC1, b.keyC1);
}

/** First position whose entry is not before `probe`. */
function lowerBound(list: readonly PendingEntry[], probe: PendingEntry): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = list[mid];
    if (e !== undefined && comparePending(e, probe) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Number of leading entries with dueTick <= atTick. */
function dueCount(list: readonly PendingEntry[], atTick: bigint): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = list[mid];
    if (e !== undefined && e.dueTick <= atTick) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const MALFORMED = 'malformed';

/** The index entry a job row contributes: none, a pending entry, or "malformed". */
function pendingEntryOf(key: Key, keyC1: string, row: Row): PendingEntry | typeof MALFORMED | null {
  if (row['status'] !== 'pending') return null;
  const dueTick = row['dueTick'];
  const enqueueSeq = row['enqueueSeq'];
  if (!isIntString(dueTick) || !isIntString(enqueueSeq)) return MALFORMED;
  return Object.freeze({ key, keyC1, dueTick: BigInt(dueTick), enqueueSeq: BigInt(enqueueSeq) });
}

/** issuer[0] of a row when it is a string, else null. */
function issuerPrincipalOf(row: Row): string | null {
  const issuer = row['issuer'];
  if (!Array.isArray(issuer)) return null;
  const principal: unknown = issuer[0];
  return typeof principal === 'string' ? principal : null;
}

/** For a live order row (pending/waiting), its issuer principal (null when the issuer is malformed); otherwise undefined. */
function liveIssuerOf(row: Row): string | null | undefined {
  const status = row['status'];
  if (status !== 'pending' && status !== 'waiting') return undefined;
  return issuerPrincipalOf(row);
}

/** For a live order row whose issuer is two strings, the C1 text of the issuer; otherwise undefined. */
function liveIssuerKeyOf(row: Row): string | undefined {
  const status = row['status'];
  if (status !== 'pending' && status !== 'waiting') return undefined;
  const issuer = row['issuer'];
  if (!Array.isArray(issuer) || issuer.length !== 2) return undefined;
  const [principal, key] = issuer as readonly unknown[];
  return typeof principal === 'string' && typeof key === 'string' ? canonicalize([principal, key]) : undefined;
}

/** For a live order row whose actorId is a string, that actorId; otherwise undefined. */
function liveActorOf(row: Row): string | undefined {
  const status = row['status'];
  if (status !== 'pending' && status !== 'waiting') return undefined;
  const actorId = row['actorId'];
  return typeof actorId === 'string' ? actorId : undefined;
}

/**
 * For a pending cancel job row, its issuer principal; otherwise (including a
 * malformed issuer, which no principal can own) undefined.
 */
function pendingCancelIssuerOf(row: Row): string | undefined {
  if (row['kind'] !== 'cancel' || row['status'] !== 'pending') return undefined;
  return issuerPrincipalOf(row) ?? undefined;
}

/** For a pending cancel job row with an issuer principal and an IntString dueTick, both; otherwise undefined. */
function pendingCancelDueOf(row: Row): { readonly principal: string; readonly dueTick: string } | undefined {
  const principal = pendingCancelIssuerOf(row);
  const dueTick = row['dueTick'];
  return principal !== undefined && isIntString(dueTick) ? { principal, dueTick } : undefined;
}

/** Add `by` to the count of (principal, dueTick); empty inner maps are removed. The inner map is replaced, never mutated. */
function bumpDue(outer: Map<string, ReadonlyMap<string, number>>, slot: { readonly principal: string; readonly dueTick: string }, by: number): void {
  const inner = new Map(outer.get(slot.principal) ?? []);
  bumpIn(inner, slot.dueTick, by);
  if (inner.size === 0) outer.delete(slot.principal);
  else outer.set(slot.principal, inner);
}

/** For a pending cancel job row, the order it targets (its orderId when that is a string); otherwise undefined. */
function pendingCancelTargetOf(row: Row): string | undefined {
  if (row['kind'] !== 'cancel' || row['status'] !== 'pending') return undefined;
  const orderId = row['orderId'];
  return typeof orderId === 'string' ? orderId : undefined;
}

/** The (principal, eligibleTick) an inbox row is counted under, or null when either is malformed. */
function inboxSlotOf(row: Row): { readonly principal: string; readonly tick: string } | null {
  const principal = row['principalId'];
  const tick = row['eligibleTick'];
  return typeof principal === 'string' && isIntString(tick) ? { principal, tick } : null;
}

function latestInboxOf(rows: Iterable<Row>, only?: string): Map<string, LatestInbox> {
  const out = new Map<string, LatestInbox>();
  for (const row of rows) {
    const slot = inboxSlotOf(row);
    if (slot === null || (only !== undefined && slot.principal !== only)) continue;
    const value = BigInt(slot.tick);
    const latest = out.get(slot.principal);
    if (latest === undefined || value > latest.value) out.set(slot.principal, { eligibleTick: slot.tick, value, count: 1 });
    else if (value === latest.value) out.set(slot.principal, { eligibleTick: latest.eligibleTick, value, count: latest.count + 1 });
  }
  return out;
}

function rowsOf(t: TableData): Row[] {
  return unorderedEntries(t).map((e) => e.row);
}

function bumpIn(map: Map<string, number>, principal: string, by: number): void {
  const n = (map.get(principal) ?? 0) + by;
  if (n === 0) map.delete(principal);
  else map.set(principal, n);
}

/** Every index, computed from the rows alone. */
function deriveIndexes(tables: ReadonlyMap<TableName, TableData>): Indexes {
  const pending: PendingEntry[] = [];
  const malformedPending = new Map<string, Key>();
  const pendingCancelsByPrincipal = new Map<string, number>();
  const pendingCancelsByOrder = new Map<string, number>();
  const pendingCancelDue = new Map<string, ReadonlyMap<string, number>>();
  for (const e of unorderedEntries(mustTable(tables, 'job'))) {
    const p = pendingEntryOf(e.key, e.keyC1, e.row);
    if (p === MALFORMED) malformedPending.set(e.keyC1, e.key);
    else if (p !== null) pending.push(p);
    const issuer = pendingCancelIssuerOf(e.row);
    if (issuer !== undefined) bumpIn(pendingCancelsByPrincipal, issuer, 1);
    const target = pendingCancelTargetOf(e.row);
    if (target !== undefined) bumpIn(pendingCancelsByOrder, target, 1);
    const due = pendingCancelDueOf(e.row);
    if (due !== undefined) bumpDue(pendingCancelDue, due, 1);
  }
  pending.sort(comparePending);
  let liveOrders = 0;
  const liveByPrincipal = new Map<string, number>();
  const liveByIssuer = new Map<string, number>();
  const liveByActor = new Map<string, number>();
  for (const row of rowsOf(mustTable(tables, 'order'))) {
    const principal = liveIssuerOf(row);
    if (principal === undefined) continue;
    const actor = liveActorOf(row);
    if (actor !== undefined) bumpIn(liveByActor, actor, 1);
    liveOrders += 1;
    if (principal !== null) bumpIn(liveByPrincipal, principal, 1);
    const issuer = liveIssuerKeyOf(row);
    if (issuer !== undefined) bumpIn(liveByIssuer, issuer, 1);
  }
  const liveContracts: string[] = [];
  const contractSchedule: ScheduleEntry[] = [];
  const contractsByParty = new Map<string, readonly string[]>();
  const liveContractsByParty = new Map<string, readonly string[]>();
  const contracts = tables.get('contract');
  if (contracts !== undefined) {
    for (const e of unorderedEntries(contracts)) {
      if (typeof e.key !== 'string') continue;
      const live = isLiveContract(e.key, e.row);
      for (const p of partiesOf(e.row)) {
        listMapToggle(contractsByParty, p, e.key, true);
        if (live) listMapToggle(liveContractsByParty, p, e.key, true);
      }
      if (!live) continue;
      liveContracts.push(e.key);
      const due = contractDueOf(e.row);
      if (due !== null) scheduleToggle(contractSchedule, { due, id: e.key }, true);
    }
    liveContracts.sort(compareUtf8);
  }
  const orgsByMember = new Map<string, readonly string[]>();
  const orgsByInvited = new Map<string, readonly string[]>();
  const liveOrgs: string[] = [];
  const proposalsByOrg = new Map<string, readonly string[]>();
  const liveProposalsByOrg = new Map<string, readonly string[]>();
  const orgDue = new Map<string, bigint>();
  const orgSchedule: ScheduleEntry[] = [];
  const orgs = tables.get('org');
  const proposals = tables.get('proposal');
  if (proposals !== undefined) {
    for (const e of unorderedEntries(proposals)) {
      const org = proposalOrgOf(e.row);
      if (typeof e.key !== 'string' || org === undefined) continue;
      listMapToggle(proposalsByOrg, org, e.key, true);
      if (isLiveProposal(e.row)) listMapToggle(liveProposalsByOrg, org, e.key, true);
    }
  }
  if (orgs !== undefined) {
    const lookup: RowLookup = (table, key) => {
      const t = tables.get(table);
      return t === undefined ? undefined : findEntry(t, canonicalKey(key))?.row;
    };
    for (const e of unorderedEntries(orgs)) {
      if (typeof e.key !== 'string') continue;
      for (const m of new Set(membersOf(e.row))) listMapToggle(orgsByMember, m, e.key, true);
      for (const a of invitedOf(e.row)) listMapToggle(orgsByInvited, a, e.key, true);
      if (!isLiveOrg(e.key, e.row)) continue;
      liveOrgs.push(e.key);
      const due = orgDueFrom(e.key, lookup, liveProposalsByOrg.get(e.key) ?? []);
      if (due !== null) {
        orgDue.set(e.key, due);
        scheduleToggle(orgSchedule, { due, id: e.key }, true);
      }
    }
    liveOrgs.sort(compareUtf8);
  }
  const musesByOwner = new Map<string, readonly string[]>();
  const muses = tables.get('muse');
  if (muses !== undefined) {
    for (const e of unorderedEntries(muses)) {
      const owner = museOwnerOf(e.key, e.row);
      if (owner !== undefined) listMapToggle(musesByOwner, owner, e.key as string, true);
    }
  }
  const reviewSchedule: ScheduleEntry[] = [];
  const reviewingByActor = new Map<string, readonly string[]>();
  const inventionsByActor = new Map<string, readonly string[]>();
  const inventions = tables.get('invention');
  if (inventions !== undefined) {
    for (const e of unorderedEntries(inventions)) {
      const actor = inventionActorOf(e.key, e.row);
      const due = reviewDueOf(e.key, e.row);
      if (actor !== undefined) {
        listMapToggle(inventionsByActor, actor, e.key as string, true);
        if (due !== null) listMapToggle(reviewingByActor, actor, e.key as string, true);
      }
      if (due !== null) scheduleToggle(reviewSchedule, { due, id: e.key as string }, true);
    }
  }
  const findingsByActor = new Map<string, readonly string[]>();
  const knowsByActor = new Map<string, readonly string[]>();
  for (const [name, map] of [['finding', findingsByActor], ['know', knowsByActor]] as const) {
    const t = tables.get(name);
    if (t === undefined) continue;
    for (const e of unorderedEntries(t)) {
      const pair = pairOf(e.key);
      if (pair !== undefined) listMapToggle(map, pair[0], pair[1], true);
    }
  }
  return {
    pending,
    malformedPending,
    liveOrders,
    liveByPrincipal,
    liveByIssuer,
    liveByActor,
    pendingCancelsByPrincipal,
    pendingCancelsByOrder,
    pendingCancelDue,
    latestInbox: latestInboxOf(rowsOf(mustTable(tables, 'inbox'))),
    liveContracts,
    contractSchedule,
    contractsByParty,
    liveContractsByParty,
    musesByOwner,
    orgsByMember,
    orgsByInvited,
    liveOrgs,
    proposalsByOrg,
    liveProposalsByOrg,
    orgDue,
    orgSchedule,
    reviewSchedule,
    reviewingByActor,
    inventionsByActor,
    findingsByActor,
    knowsByActor,
  };
}

function listMapMismatch(name: string, have: ReadonlyMap<string, readonly string[]>, want: ReadonlyMap<string, readonly string[]>): string | null {
  if (have.size !== want.size) return `${name}: different keys`;
  for (const [k, list] of want) {
    const got = have.get(k);
    if (got === undefined || got.join(' ') !== list.join(' ')) return `${name}[${k}]: [${(got ?? []).join(', ')}], rows give [${list.join(', ')}]`;
  }
  return null;
}

function countMapMismatch(name: string, have: ReadonlyMap<string, number>, want: ReadonlyMap<string, number>): string | null {
  if (have.size !== want.size) return `${name}: different principals`;
  for (const [p, n] of want) {
    if (have.get(p) !== n) return `${name}[${p}]: ${String(have.get(p))}, rows give ${String(n)}`;
  }
  return null;
}

/** Description of the first difference between two index sets, or null. */
function indexMismatch(have: Indexes, want: Indexes): string | null {
  if (have.pending.length !== want.pending.length) {
    return `pending: ${String(have.pending.length)} entries, rows give ${String(want.pending.length)}`;
  }
  for (let i = 0; i < want.pending.length; i++) {
    const a = have.pending[i];
    const b = want.pending[i];
    if (a === undefined || b === undefined) return 'pending: missing entry';
    if (a.keyC1 !== b.keyC1 || a.dueTick !== b.dueTick || a.enqueueSeq !== b.enqueueSeq || canonicalize(a.key) !== a.keyC1) {
      return `pending[${String(i)}]: ${a.keyC1} (${a.dueTick.toString()}, ${a.enqueueSeq.toString()}), rows give ${b.keyC1} (${b.dueTick.toString()}, ${b.enqueueSeq.toString()})`;
    }
  }
  if (have.malformedPending.size !== want.malformedPending.size || [...want.malformedPending.keys()].some((k) => !have.malformedPending.has(k))) {
    return 'malformedPending differs from the rows';
  }
  if (have.liveOrders !== want.liveOrders) {
    return `liveOrders: ${String(have.liveOrders)}, rows give ${String(want.liveOrders)}`;
  }
  const counts =
    countMapMismatch('liveByPrincipal', have.liveByPrincipal, want.liveByPrincipal) ??
    countMapMismatch('liveByIssuer', have.liveByIssuer, want.liveByIssuer) ??
    countMapMismatch('liveByActor', have.liveByActor, want.liveByActor) ??
    countMapMismatch('pendingCancelsByPrincipal', have.pendingCancelsByPrincipal, want.pendingCancelsByPrincipal) ??
    countMapMismatch('pendingCancelsByOrder', have.pendingCancelsByOrder, want.pendingCancelsByOrder);
  if (counts !== null) return counts;
  if (have.pendingCancelDue.size !== want.pendingCancelDue.size) return 'pendingCancelDue: different principals';
  for (const [p, inner] of want.pendingCancelDue) {
    const problem = countMapMismatch(`pendingCancelDue[${p}]`, have.pendingCancelDue.get(p) ?? new Map<string, number>(), inner);
    if (problem !== null) return problem;
  }
  if (have.liveContracts.join(' ') !== want.liveContracts.join(' ')) return `liveContracts: [${have.liveContracts.join(', ')}], rows give [${want.liveContracts.join(', ')}]`;
  const schedule = (s: readonly ScheduleEntry[]): string => s.map((e) => `${e.due.toString()}:${e.id}`).join(' ');
  if (schedule(have.contractSchedule) !== schedule(want.contractSchedule)) return `contractSchedule: [${schedule(have.contractSchedule)}], rows give [${schedule(want.contractSchedule)}]`;
  const lists = listMapMismatch('contractsByParty', have.contractsByParty, want.contractsByParty) ??
    listMapMismatch('liveContractsByParty', have.liveContractsByParty, want.liveContractsByParty) ??
    listMapMismatch('musesByOwner', have.musesByOwner, want.musesByOwner) ??
    listMapMismatch('orgsByMember', have.orgsByMember, want.orgsByMember) ??
    listMapMismatch('orgsByInvited', have.orgsByInvited, want.orgsByInvited) ??
    listMapMismatch('proposalsByOrg', have.proposalsByOrg, want.proposalsByOrg) ??
    listMapMismatch('liveProposalsByOrg', have.liveProposalsByOrg, want.liveProposalsByOrg) ??
    listMapMismatch('reviewingByActor', have.reviewingByActor, want.reviewingByActor) ??
    listMapMismatch('inventionsByActor', have.inventionsByActor, want.inventionsByActor) ??
    listMapMismatch('findingsByActor', have.findingsByActor, want.findingsByActor) ??
    listMapMismatch('knowsByActor', have.knowsByActor, want.knowsByActor);
  if (lists !== null) return lists;
  if (schedule(have.reviewSchedule) !== schedule(want.reviewSchedule)) return `reviewSchedule: [${schedule(have.reviewSchedule)}], rows give [${schedule(want.reviewSchedule)}]`;
  if (have.liveOrgs.join(' ') !== want.liveOrgs.join(' ')) return `liveOrgs: [${have.liveOrgs.join(', ')}], rows give [${want.liveOrgs.join(', ')}]`;
  if (schedule(have.orgSchedule) !== schedule(want.orgSchedule)) return `orgSchedule: [${schedule(have.orgSchedule)}], rows give [${schedule(want.orgSchedule)}]`;
  if (have.latestInbox.size !== want.latestInbox.size) return 'latestInbox: different principals';
  for (const [p, b] of want.latestInbox) {
    const a = have.latestInbox.get(p);
    if (a === undefined || a.eligibleTick !== b.eligibleTick || a.value !== b.value || a.count !== b.count) {
      return `latestInbox[${p}]: ${JSON.stringify(a === undefined ? null : [a.eligibleTick, a.count])}, rows give ${JSON.stringify([b.eligibleTick, b.count])}`;
    }
  }
  return null;
}

function orderedPending(ix: Indexes): readonly PendingEntry[] {
  if (ix.malformedPending.size > 0) {
    const keys = [...ix.malformedPending.keys()].sort(compareUtf8);
    throw new InvariantError(`pending job ${keys.join(', ')} has a dueTick or enqueueSeq that is not an IntString`);
  }
  return ix.pending;
}

function overdueIn(ix: Indexes, principalId: string, atTick: bigint): number {
  let n = 0;
  for (const [dueTick, count] of ix.pendingCancelDue.get(principalId) ?? []) if (BigInt(dueTick) <= atTick) n += count;
  return n;
}

function inboxCountIn(ix: Indexes, principalId: string, eligibleTick: string, inbox: TableData): number {
  if (isIntString(eligibleTick)) {
    const latest = ix.latestInbox.get(principalId);
    if (latest === undefined) return 0;
    const value = BigInt(eligibleTick);
    if (value > latest.value) return 0;
    if (value === latest.value) return latest.count;
  }
  // an older tick (never asked for by the rules) or a value that is not an IntString: count the rows
  let n = 0;
  for (const row of rowsOf(inbox)) if (row['principalId'] === principalId && row['eligibleTick'] === eligibleTick) n += 1;
  return n;
}

/**
 * Copy-on-write editor of the indexes, driven by every row change a StateDraft
 * makes. Unchanged parts stay shared with the base state.
 */
class IndexEditor {
  readonly #base: Indexes;
  #pending: PendingEntry[] | null = null;
  #malformed: Map<string, Key> | null = null;
  #liveOrders: number;
  #byPrincipal: Map<string, number> | null = null;
  #byIssuer: Map<string, number> | null = null;
  #byActor: Map<string, number> | null = null;
  #cancelsByPrincipal: Map<string, number> | null = null;
  #cancelsByOrder: Map<string, number> | null = null;
  #cancelDue: Map<string, ReadonlyMap<string, number>> | null = null;
  #latest: Map<string, LatestInbox> | null = null;
  #contracts: string[] | null = null;
  #schedule: ScheduleEntry[] | null = null;
  #byParty: Map<string, readonly string[]> | null = null;
  #liveByParty: Map<string, readonly string[]> | null = null;
  #musesByOwner: Map<string, readonly string[]> | null = null;
  #orgsByMember: Map<string, readonly string[]> | null = null;
  #orgsByInvited: Map<string, readonly string[]> | null = null;
  #liveOrgs: string[] | null = null;
  #proposalsByOrg: Map<string, readonly string[]> | null = null;
  #liveProposalsByOrg: Map<string, readonly string[]> | null = null;
  #orgDue: Map<string, bigint> | null = null;
  #orgSchedule: ScheduleEntry[] | null = null;
  #reviewSchedule: ScheduleEntry[] | null = null;
  #reviewingByActor: Map<string, readonly string[]> | null = null;
  #inventionsByActor: Map<string, readonly string[]> | null = null;
  #findingsByActor: Map<string, readonly string[]> | null = null;
  #knowsByActor: Map<string, readonly string[]> | null = null;
  /** Organisations whose schedule entry must be recomputed (from `#lookup`) before the indexes are read. */
  readonly #dirtyOrgs = new Set<string>();
  readonly #lookup: RowLookup;
  /** Principals whose newest-tick count went to zero; recounted from the rows when next needed. */
  readonly #staleInbox = new Set<string>();

  constructor(base: Indexes, lookup: RowLookup) {
    this.#base = base;
    this.#liveOrders = base.liveOrders;
    this.#lookup = lookup;
  }

  /** Row `before` at `key` of `table` was replaced by `after` (undefined = absent). */
  change(table: TableName, key: Key, keyC1: string, before: Row | undefined, after: Row | undefined): void {
    if (table === 'job') this.#job(key, keyC1, before, after);
    else if (table === 'order') this.#order(before, after);
    else if (table === 'inbox') this.#inbox(before, after);
    else if (table === 'contract') this.#contract(key, before, after);
    else if (table === 'muse') this.#muse(key, before, after);
    else if (table === 'org') this.#org(key, before, after);
    else if (table === 'proposal') this.#proposal(key, before, after);
    else if (table === 'invention') this.#invention(key, before, after);
    else if (table === 'finding') this.#pair('finding', key, before, after);
    else if (table === 'know') this.#pair('know', key, before, after);
    else if (table === 'actor' || table === 'body') {
      // a member's actor or body row: its organisations' schedule may change (§6.2)
      if (typeof key === 'string') for (const org of (this.#orgsByMember ?? this.#base.orgsByMember).get(key) ?? []) this.#dirtyOrgs.add(org);
    }
  }

  #invention(key: Key, before: Row | undefined, after: Row | undefined): void {
    const oldActor = before === undefined ? undefined : inventionActorOf(key, before);
    const nowActor = after === undefined ? undefined : inventionActorOf(key, after);
    const oldDue = before === undefined ? null : reviewDueOf(key, before);
    const nowDue = after === undefined ? null : reviewDueOf(key, after);
    const id = key as string;
    if (oldActor !== nowActor) {
      this.#inventionsByActor ??= new Map(this.#base.inventionsByActor);
      if (oldActor !== undefined) listMapToggle(this.#inventionsByActor, oldActor, id, false);
      if (nowActor !== undefined) listMapToggle(this.#inventionsByActor, nowActor, id, true);
    }
    const oldReviewing = oldDue === null ? undefined : oldActor;
    const nowReviewing = nowDue === null ? undefined : nowActor;
    if (oldReviewing !== nowReviewing) {
      this.#reviewingByActor ??= new Map(this.#base.reviewingByActor);
      if (oldReviewing !== undefined) listMapToggle(this.#reviewingByActor, oldReviewing, id, false);
      if (nowReviewing !== undefined) listMapToggle(this.#reviewingByActor, nowReviewing, id, true);
    }
    if (oldDue !== nowDue) {
      this.#reviewSchedule ??= [...this.#base.reviewSchedule];
      if (oldDue !== null) scheduleToggle(this.#reviewSchedule, { due: oldDue, id }, false);
      if (nowDue !== null) scheduleToggle(this.#reviewSchedule, { due: nowDue, id }, true);
    }
  }

  #pair(table: 'finding' | 'know', key: Key, before: Row | undefined, after: Row | undefined): void {
    const pair = pairOf(key);
    if (pair === undefined || (before === undefined) === (after === undefined)) return;
    const map = table === 'finding' ? (this.#findingsByActor ??= new Map(this.#base.findingsByActor)) : (this.#knowsByActor ??= new Map(this.#base.knowsByActor));
    listMapToggle(map, pair[0], pair[1], after !== undefined);
  }

  #org(key: Key, before: Row | undefined, after: Row | undefined): void {
    if (typeof key !== 'string') return;
    const oldMembers = before === undefined ? [] : [...new Set(membersOf(before))];
    const nowMembers = after === undefined ? [] : [...new Set(membersOf(after))];
    if (oldMembers.join(' ') !== nowMembers.join(' ')) {
      this.#orgsByMember ??= new Map(this.#base.orgsByMember);
      for (const m of oldMembers) listMapToggle(this.#orgsByMember, m, key, false);
      for (const m of nowMembers) listMapToggle(this.#orgsByMember, m, key, true);
    }
    const oldInvited = before === undefined ? [] : invitedOf(before);
    const nowInvited = after === undefined ? [] : invitedOf(after);
    if (oldInvited.join(' ') !== nowInvited.join(' ')) {
      this.#orgsByInvited ??= new Map(this.#base.orgsByInvited);
      for (const a of oldInvited) listMapToggle(this.#orgsByInvited, a, key, false);
      for (const a of nowInvited) listMapToggle(this.#orgsByInvited, a, key, true);
    }
    const wasLive = before !== undefined && isLiveOrg(key, before);
    const isLive = after !== undefined && isLiveOrg(key, after);
    if (wasLive !== isLive) {
      this.#liveOrgs ??= [...this.#base.liveOrgs];
      sortedToggle(this.#liveOrgs, key, isLive);
    }
    this.#dirtyOrgs.add(key);
  }

  #proposal(key: Key, before: Row | undefined, after: Row | undefined): void {
    if (typeof key !== 'string') return;
    const oldOrg = before === undefined ? undefined : proposalOrgOf(before);
    const nowOrg = after === undefined ? undefined : proposalOrgOf(after);
    if (oldOrg !== nowOrg) {
      this.#proposalsByOrg ??= new Map(this.#base.proposalsByOrg);
      if (oldOrg !== undefined) listMapToggle(this.#proposalsByOrg, oldOrg, key, false);
      if (nowOrg !== undefined) listMapToggle(this.#proposalsByOrg, nowOrg, key, true);
    }
    const oldLive = before !== undefined && oldOrg !== undefined && isLiveProposal(before) ? oldOrg : undefined;
    const nowLive = after !== undefined && nowOrg !== undefined && isLiveProposal(after) ? nowOrg : undefined;
    if (oldLive !== nowLive) {
      this.#liveProposalsByOrg ??= new Map(this.#base.liveProposalsByOrg);
      if (oldLive !== undefined) listMapToggle(this.#liveProposalsByOrg, oldLive, key, false);
      if (nowLive !== undefined) listMapToggle(this.#liveProposalsByOrg, nowLive, key, true);
    }
    if (oldOrg !== undefined) this.#dirtyOrgs.add(oldOrg);
    if (nowOrg !== undefined) this.#dirtyOrgs.add(nowOrg);
  }

  /** Recompute the schedule entries of the organisations marked dirty. */
  #settleOrgs(): void {
    if (this.#dirtyOrgs.size === 0) return;
    const live = this.#liveProposalsByOrg ?? this.#base.liveProposalsByOrg;
    this.#orgDue ??= new Map(this.#base.orgDue);
    this.#orgSchedule ??= [...this.#base.orgSchedule];
    for (const id of this.#dirtyOrgs) {
      const old = this.#orgDue.get(id);
      const now = orgDueFrom(id, this.#lookup, live.get(id) ?? []);
      if (old === now) continue;
      if (old !== undefined) {
        scheduleToggle(this.#orgSchedule, { due: old, id }, false);
        this.#orgDue.delete(id);
      }
      if (now !== null) {
        scheduleToggle(this.#orgSchedule, { due: now, id }, true);
        this.#orgDue.set(id, now);
      }
    }
    this.#dirtyOrgs.clear();
  }

  #contract(key: Key, before: Row | undefined, after: Row | undefined): void {
    if (typeof key !== 'string') return;
    const old = before === undefined ? undefined : liveContractOf(key, before);
    const now = after === undefined ? undefined : liveContractOf(key, after);
    if (old !== now) {
      this.#contracts ??= [...this.#base.liveContracts];
      if (old !== undefined) sortedToggle(this.#contracts, old, false);
      if (now !== undefined) sortedToggle(this.#contracts, now, true);
    }
    // the schedule
    const oldDue = old === undefined || before === undefined ? null : contractDueOf(before);
    const nowDue = now === undefined || after === undefined ? null : contractDueOf(after);
    if (oldDue !== nowDue) {
      this.#schedule ??= [...this.#base.contractSchedule];
      if (oldDue !== null) scheduleToggle(this.#schedule, { due: oldDue, id: key }, false);
      if (nowDue !== null) scheduleToggle(this.#schedule, { due: nowDue, id: key }, true);
    }
    // the parties (the parties of a contract never change in rows the rules write; any row is handled)
    const oldParties = before === undefined ? [] : partiesOf(before);
    const nowParties = after === undefined ? [] : partiesOf(after);
    if (oldParties.join(' ') !== nowParties.join(' ')) {
      this.#byParty ??= new Map(this.#base.contractsByParty);
      for (const p of oldParties) listMapToggle(this.#byParty, p, key, false);
      for (const p of nowParties) listMapToggle(this.#byParty, p, key, true);
    }
    if (old !== now || oldParties.join(' ') !== nowParties.join(' ')) {
      this.#liveByParty ??= new Map(this.#base.liveContractsByParty);
      if (old !== undefined) for (const p of oldParties) listMapToggle(this.#liveByParty, p, key, false);
      if (now !== undefined) for (const p of nowParties) listMapToggle(this.#liveByParty, p, key, true);
    }
  }

  #muse(key: Key, before: Row | undefined, after: Row | undefined): void {
    const old = before === undefined ? undefined : museOwnerOf(key, before);
    const now = after === undefined ? undefined : museOwnerOf(key, after);
    if (old === now) return;
    this.#musesByOwner ??= new Map(this.#base.musesByOwner);
    if (old !== undefined) listMapToggle(this.#musesByOwner, old, key as string, false);
    if (now !== undefined) listMapToggle(this.#musesByOwner, now, key as string, true);
  }

  /** The current indexes; arrays and maps may be this editor's working copies. */
  peek(inbox: TableData): Indexes {
    this.#settleOrgs();
    if (this.#staleInbox.size > 0) {
      const map = this.#latestMap();
      const rows = rowsOf(inbox);
      for (const p of this.#staleInbox) {
        const latest = latestInboxOf(rows, p).get(p);
        if (latest === undefined) map.delete(p);
        else map.set(p, latest);
      }
      this.#staleInbox.clear();
    }
    return {
      pending: this.#pending ?? this.#base.pending,
      malformedPending: this.#malformed ?? this.#base.malformedPending,
      liveOrders: this.#liveOrders,
      liveByPrincipal: this.#byPrincipal ?? this.#base.liveByPrincipal,
      liveByIssuer: this.#byIssuer ?? this.#base.liveByIssuer,
      liveByActor: this.#byActor ?? this.#base.liveByActor,
      pendingCancelsByPrincipal: this.#cancelsByPrincipal ?? this.#base.pendingCancelsByPrincipal,
      pendingCancelsByOrder: this.#cancelsByOrder ?? this.#base.pendingCancelsByOrder,
      pendingCancelDue: this.#cancelDue ?? this.#base.pendingCancelDue,
      latestInbox: this.#latest ?? this.#base.latestInbox,
      liveContracts: this.#contracts ?? this.#base.liveContracts,
      contractSchedule: this.#schedule ?? this.#base.contractSchedule,
      contractsByParty: this.#byParty ?? this.#base.contractsByParty,
      liveContractsByParty: this.#liveByParty ?? this.#base.liveContractsByParty,
      musesByOwner: this.#musesByOwner ?? this.#base.musesByOwner,
      orgsByMember: this.#orgsByMember ?? this.#base.orgsByMember,
      orgsByInvited: this.#orgsByInvited ?? this.#base.orgsByInvited,
      liveOrgs: this.#liveOrgs ?? this.#base.liveOrgs,
      proposalsByOrg: this.#proposalsByOrg ?? this.#base.proposalsByOrg,
      liveProposalsByOrg: this.#liveProposalsByOrg ?? this.#base.liveProposalsByOrg,
      orgDue: this.#orgDue ?? this.#base.orgDue,
      orgSchedule: this.#orgSchedule ?? this.#base.orgSchedule,
      reviewSchedule: this.#reviewSchedule ?? this.#base.reviewSchedule,
      reviewingByActor: this.#reviewingByActor ?? this.#base.reviewingByActor,
      inventionsByActor: this.#inventionsByActor ?? this.#base.inventionsByActor,
      findingsByActor: this.#findingsByActor ?? this.#base.findingsByActor,
      knowsByActor: this.#knowsByActor ?? this.#base.knowsByActor,
    };
  }

  /** Final indexes; the editor must not be used afterwards. */
  build(inbox: TableData): Indexes {
    const ix = this.peek(inbox);
    if (
      ix.pending === this.#base.pending &&
      ix.malformedPending === this.#base.malformedPending &&
      ix.liveOrders === this.#base.liveOrders &&
      ix.liveByPrincipal === this.#base.liveByPrincipal &&
      ix.liveByIssuer === this.#base.liveByIssuer &&
      ix.liveByActor === this.#base.liveByActor &&
      ix.pendingCancelsByPrincipal === this.#base.pendingCancelsByPrincipal &&
      ix.pendingCancelsByOrder === this.#base.pendingCancelsByOrder &&
      ix.pendingCancelDue === this.#base.pendingCancelDue &&
      ix.latestInbox === this.#base.latestInbox &&
      ix.liveContracts === this.#base.liveContracts &&
      ix.contractSchedule === this.#base.contractSchedule &&
      ix.contractsByParty === this.#base.contractsByParty &&
      ix.liveContractsByParty === this.#base.liveContractsByParty &&
      ix.musesByOwner === this.#base.musesByOwner &&
      ix.orgsByMember === this.#base.orgsByMember &&
      ix.orgsByInvited === this.#base.orgsByInvited &&
      ix.liveOrgs === this.#base.liveOrgs &&
      ix.proposalsByOrg === this.#base.proposalsByOrg &&
      ix.liveProposalsByOrg === this.#base.liveProposalsByOrg &&
      ix.orgDue === this.#base.orgDue &&
      ix.orgSchedule === this.#base.orgSchedule &&
      ix.reviewSchedule === this.#base.reviewSchedule &&
      ix.reviewingByActor === this.#base.reviewingByActor &&
      ix.inventionsByActor === this.#base.inventionsByActor &&
      ix.findingsByActor === this.#base.findingsByActor &&
      ix.knowsByActor === this.#base.knowsByActor
    ) {
      return this.#base;
    }
    if (this.#pending !== null) Object.freeze(this.#pending);
    if (this.#contracts !== null) Object.freeze(this.#contracts);
    if (this.#schedule !== null) Object.freeze(this.#schedule);
    if (this.#liveOrgs !== null) Object.freeze(this.#liveOrgs);
    if (this.#orgSchedule !== null) Object.freeze(this.#orgSchedule);
    if (this.#reviewSchedule !== null) Object.freeze(this.#reviewSchedule);
    return Object.freeze(ix);
  }

  #job(key: Key, keyC1: string, before: Row | undefined, after: Row | undefined): void {
    // pending cancel jobs per issuer
    const oldCancel = before === undefined ? undefined : pendingCancelIssuerOf(before);
    const nowCancel = after === undefined ? undefined : pendingCancelIssuerOf(after);
    if (oldCancel !== nowCancel) {
      this.#cancelsByPrincipal ??= new Map(this.#base.pendingCancelsByPrincipal);
      if (oldCancel !== undefined) bumpIn(this.#cancelsByPrincipal, oldCancel, -1);
      if (nowCancel !== undefined) bumpIn(this.#cancelsByPrincipal, nowCancel, 1);
    }
    // pending cancel jobs per target order
    const oldTarget = before === undefined ? undefined : pendingCancelTargetOf(before);
    const nowTarget = after === undefined ? undefined : pendingCancelTargetOf(after);
    if (oldTarget !== nowTarget) {
      this.#cancelsByOrder ??= new Map(this.#base.pendingCancelsByOrder);
      if (oldTarget !== undefined) bumpIn(this.#cancelsByOrder, oldTarget, -1);
      if (nowTarget !== undefined) bumpIn(this.#cancelsByOrder, nowTarget, 1);
    }
    // due ticks of pending cancel jobs per issuer
    const oldDue = before === undefined ? undefined : pendingCancelDueOf(before);
    const nowDue = after === undefined ? undefined : pendingCancelDueOf(after);
    if (oldDue?.principal !== nowDue?.principal || oldDue?.dueTick !== nowDue?.dueTick) {
      this.#cancelDue ??= new Map(this.#base.pendingCancelDue);
      if (oldDue !== undefined) bumpDue(this.#cancelDue, oldDue, -1);
      if (nowDue !== undefined) bumpDue(this.#cancelDue, nowDue, 1);
    }
    // pending jobs in tick order
    const old = before === undefined ? null : pendingEntryOf(key, keyC1, before);
    const now = after === undefined ? null : pendingEntryOf(key, keyC1, after);
    if (old === null && now === null) return;
    if (old !== null && now !== null && old !== MALFORMED && now !== MALFORMED && comparePending(old, now) === 0) return;
    if (old === MALFORMED) this.#malformedMap().delete(keyC1);
    else if (old !== null) {
      const list = this.#pendingList();
      const at = lowerBound(list, old);
      if (list[at]?.keyC1 !== keyC1) throw new InvariantError(`pending-job index has no entry for ${keyC1}`);
      list.splice(at, 1);
    }
    if (now === MALFORMED) this.#malformedMap().set(keyC1, key);
    else if (now !== null) {
      const list = this.#pendingList();
      list.splice(lowerBound(list, now), 0, now);
    }
  }

  #order(before: Row | undefined, after: Row | undefined): void {
    const oldIssuer = before === undefined ? undefined : liveIssuerKeyOf(before);
    const nowIssuer = after === undefined ? undefined : liveIssuerKeyOf(after);
    if (oldIssuer !== nowIssuer) {
      this.#byIssuer ??= new Map(this.#base.liveByIssuer);
      if (oldIssuer !== undefined) bumpIn(this.#byIssuer, oldIssuer, -1);
      if (nowIssuer !== undefined) bumpIn(this.#byIssuer, nowIssuer, 1);
    }
    const oldActor = before === undefined ? undefined : liveActorOf(before);
    const nowActor = after === undefined ? undefined : liveActorOf(after);
    if (oldActor !== nowActor) {
      this.#byActor ??= new Map(this.#base.liveByActor);
      if (oldActor !== undefined) bumpIn(this.#byActor, oldActor, -1);
      if (nowActor !== undefined) bumpIn(this.#byActor, nowActor, 1);
    }
    const old = before === undefined ? undefined : liveIssuerOf(before);
    const now = after === undefined ? undefined : liveIssuerOf(after);
    if (old === now) return; // both not live, or live under the same principal
    if (old !== undefined) {
      this.#liveOrders -= 1;
      if (old !== null) this.#bump(old, -1);
    }
    if (now !== undefined) {
      this.#liveOrders += 1;
      if (now !== null) this.#bump(now, 1);
    }
  }

  #inbox(before: Row | undefined, after: Row | undefined): void {
    const old = before === undefined ? null : inboxSlotOf(before);
    const now = after === undefined ? null : inboxSlotOf(after);
    if (old !== null && now !== null && old.principal === now.principal && old.tick === now.tick) return;
    if (old !== null && !this.#staleInbox.has(old.principal)) {
      const map = this.#latestMap();
      const latest = map.get(old.principal);
      if (latest === undefined) throw new InvariantError('inbox index has no entry for an existing row');
      if (old.tick === latest.eligibleTick) {
        if (latest.count > 1) map.set(old.principal, { eligibleTick: latest.eligibleTick, value: latest.value, count: latest.count - 1 });
        else {
          map.delete(old.principal);
          this.#staleInbox.add(old.principal);
        }
      }
    }
    if (now !== null && !this.#staleInbox.has(now.principal)) {
      const map = this.#latestMap();
      const value = BigInt(now.tick);
      const latest = map.get(now.principal);
      if (latest === undefined || value > latest.value) map.set(now.principal, { eligibleTick: now.tick, value, count: 1 });
      else if (value === latest.value) map.set(now.principal, { eligibleTick: now.tick, value, count: latest.count + 1 });
    }
  }

  #pendingList(): PendingEntry[] {
    this.#pending ??= [...this.#base.pending];
    return this.#pending;
  }

  #malformedMap(): Map<string, Key> {
    this.#malformed ??= new Map(this.#base.malformedPending);
    return this.#malformed;
  }

  #latestMap(): Map<string, LatestInbox> {
    this.#latest ??= new Map(this.#base.latestInbox);
    return this.#latest;
  }

  #bump(principal: string, by: number): void {
    this.#byPrincipal ??= new Map(this.#base.liveByPrincipal);
    bumpIn(this.#byPrincipal, principal, by);
  }
}

// ---------------------------------------------------------------------------
// Reader interface shared by WorldState, StateDraft and op overlays
// ---------------------------------------------------------------------------

export interface RowReader {
  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined;
}

export type KeyedRow<T extends TableName = TableName> = { readonly key: Key; readonly row: TableRows[T] };

export type StateDump = {
  readonly state: { readonly [table: string]: readonly (readonly [Key, Row])[] };
  readonly control: { readonly [table: string]: readonly (readonly [Key, Row])[] };
};

const INTERNAL = Symbol('WorldState.internal');

/**
 * Empty-bucket hashes for `recomputeRoots`, computed through the generic `H`.
 * Kept apart from the incremental path's own memo so the two stay independent.
 */
const scratchEmptyBucketMemo = new Map<string, string>();

function scratchEmptyBucketHash(table: TableName, bucketHex: string): string {
  const memoKey = `${table} ${bucketHex}`;
  let h = scratchEmptyBucketMemo.get(memoKey);
  if (h === undefined) {
    h = H('bucket-v1', table, bucketHex, []);
    scratchEmptyBucketMemo.set(memoKey, h);
  }
  return h;
}

/** Genesis prevHash and the logHead of a state that has no commit yet. */
export const ZERO_HASH = '0'.repeat(64);

// ---------------------------------------------------------------------------
// WorldState: immutable row sets + incrementally maintained hash tree
// ---------------------------------------------------------------------------

export class WorldState implements RowReader {
  readonly #tables: ReadonlyMap<TableName, TableData>;
  readonly #indexes: Indexes;
  /** The tables of this world, chosen by its generator; the hash tree covers exactly these. */
  readonly tableSet: TableSet;
  readonly stateRoot: string;
  readonly controlRoot: string;
  /** Number of the last commit applied to this state (-1 before genesis is sealed). */
  readonly commitNo: bigint;
  /** Hash of the last commit applied to this state. */
  readonly logHead: string;

  /** @internal use WorldState.empty / fromRows / StateDraft.build */
  constructor(
    token: symbol,
    tableSet: TableSet,
    tables: ReadonlyMap<TableName, TableData>,
    stateRoot: string,
    controlRoot: string,
    commitNo: bigint,
    logHead: string,
    indexes: Indexes,
  ) {
    if (token !== INTERNAL) throw new InvariantError('WorldState cannot be constructed directly');
    this.#tables = tables;
    this.#indexes = indexes;
    this.tableSet = tableSet;
    this.stateRoot = stateRoot;
    this.controlRoot = controlRoot;
    this.commitNo = commitNo;
    this.logHead = logHead;
    Object.freeze(this);
  }

  /** A state with every table of the set (default: generator g1's) present and empty. */
  static empty(tableSet: TableSet = G1_TABLES): WorldState {
    checkTableSet(tableSet);
    const tables = new Map<TableName, TableData>();
    for (const name of [...tableSet.state, ...tableSet.control]) tables.set(name, emptyTable(name));
    return new WorldState(
      INTERNAL,
      tableSet,
      tables,
      rootOf('state', tables, tableSet),
      rootOf('control', tables, tableSet),
      -1n,
      ZERO_HASH,
      EMPTY_INDEXES,
    );
  }

  /**
   * Build a state from explicit rows (genesis, snapshot restore, tests).
   * Insertion order does not matter. Duplicate keys are rejected, and so are
   * rows of a table outside the table set. Without `tableSet` the set is the
   * one the rows' `rules` row names (`tableSetForRows`: g2 for a g2 world,
   * otherwise g1).
   */
  static fromRows(
    rows: Iterable<{ readonly table: TableName; readonly key: Key; readonly row: Row }>,
    head: { readonly commitNo: bigint; readonly logHead: string } = { commitNo: -1n, logHead: ZERO_HASH },
    tableSet?: TableSet,
  ): WorldState {
    const list = [...rows];
    const draft = WorldState.empty(tableSet ?? tableSetForRows(list)).edit();
    for (const r of list) {
      if (draft.get(r.table, r.key) !== undefined) {
        throw new InvariantError(`duplicate key in table ${r.table}: ${canonicalize(r.key)}`);
      }
      draft.put(r.table, cloneC1(r.key), cloneC1(r.row));
    }
    return draft.build().withHead(head.commitNo, head.logHead);
  }

  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined {
    const e = findEntry(mustTable(this.#tables, table), canonicalKey(key));
    return e === undefined ? undefined : (e.row as TableRows[T]);
  }

  /** All rows of a table in C1(key) byte order. */
  rows<T extends TableName>(table: T): TableRows[T][] {
    return allEntries(mustTable(this.#tables, table)).map((e) => e.row as TableRows[T]);
  }

  /** All [key,row] pairs of a table in C1(key) byte order. */
  entries<T extends TableName>(table: T): KeyedRow<T>[] {
    return allEntries(mustTable(this.#tables, table)).map((e) => ({ key: e.key, row: e.row as TableRows[T] }));
  }

  size(table: TableName): number {
    return mustTable(this.#tables, table).size;
  }

  tableHash(table: TableName): string {
    return mustTable(this.#tables, table).hash;
  }

  /** True when `table` is a table of this world's set. */
  hasTable(table: string): boolean {
    return this.#tables.has(table as TableName);
  }

  /** Start a copy-on-write edit. The receiver is never modified. */
  edit(): StateDraft {
    return new StateDraft(INTERNAL, this, this.#tables, this.#indexes);
  }

  /** Same rows and roots, different head position. */
  withHead(commitNo: bigint, logHead: string): WorldState {
    return new WorldState(INTERNAL, this.tableSet, this.#tables, this.stateRoot, this.controlRoot, commitNo, logHead, this.#indexes);
  }

  // --- derived indexes (outside the hash domain; a pure function of the rows) ---

  /**
   * Every job row with status "pending", in the order the tick takes them
   * (profile §7): (dueTick, enqueueSeq) ascending as integers, then C1(key)
   * byte order. Costs nothing per terminal job. Throws InvariantError when a
   * pending job row has a dueTick or enqueueSeq that is not an IntString.
   */
  pendingJobs(): readonly PendingJobRef[] {
    return orderedPending(this.#indexes);
  }

  /** The prefix of `pendingJobs()` with dueTick <= atTick. */
  duePendingJobs(atTick: bigint): readonly PendingJobRef[] {
    const list = orderedPending(this.#indexes);
    return list.slice(0, dueCount(list, atTick));
  }

  /** Number of order rows with status "pending" or "waiting". */
  liveOrderCount(): number {
    return this.#indexes.liveOrders;
  }

  /** Number of order rows with status "pending" or "waiting" whose issuer principal is `principalId`. */
  liveOrderCountOf(principalId: string): number {
    return this.#indexes.liveByPrincipal.get(principalId) ?? 0;
  }

  /** Number of order rows with status "pending" or "waiting" whose issuer is exactly [principalId, key]. */
  liveOrderCountOfIssuer(principalId: string, key: string): number {
    return this.#indexes.liveByIssuer.get(canonicalize([principalId, key])) ?? 0;
  }

  /**
   * Number of order rows with status "pending" or "waiting" whose actorId is
   * `actorId`, whoever issued them (phase2-rules-m1 §8 step 2).
   */
  liveOrderCountOfActor(actorId: string): number {
    return this.#indexes.liveByActor.get(actorId) ?? 0;
  }

  /** Number of order rows with status "pending" or "waiting" whose issuer principal starts with `prefix`. */
  liveOrderCountOfPrincipalsWithPrefix(prefix: string): number {
    let n = 0;
    for (const [principal, count] of this.#indexes.liveByPrincipal) if (principal.startsWith(prefix)) n += count;
    return n;
  }

  /** Number of job rows with kind "cancel" and status "pending" whose issuer principal is `principalId`. */
  pendingCancelCountOf(principalId: string): number {
    return this.#indexes.pendingCancelsByPrincipal.get(principalId) ?? 0;
  }

  /**
   * Number of job rows with kind "cancel" and status "pending" that target the
   * order `orderId` (profile §6.4 step 3: a second cancel of it is NOT_AVAILABLE).
   */
  pendingCancelCountFor(orderId: string): number {
    return this.#indexes.pendingCancelsByOrder.get(orderId) ?? 0;
  }

  /**
   * Number of the principal's pending cancel jobs whose dueTick is <= `atTick`.
   * With `atTick` = the current tick these are the deferred cancels of profile
   * §6.4 step 4: while there is one, a new cancel of that principal is BUSY.
   */
  overdueCancelCountOf(principalId: string, atTick: bigint): number {
    return overdueIn(this.#indexes, principalId, atTick);
  }

  /**
   * The principal's pending/waiting orders plus its pending cancel jobs.
   * Informational only: since the profile v2 revision no admission limit
   * counts cancels (the live-order limit is `liveOrderCountOf`).
   */
  liveUnitCountOf(principalId: string): number {
    return this.liveOrderCountOf(principalId) + this.pendingCancelCountOf(principalId);
  }

  /**
   * Number of inbox rows with this principalId and this eligibleTick. Constant
   * time for the principal's newest eligibleTick and any later one (the only
   * values acceptance asks for); older ticks are counted from the rows.
   */
  inboxCountOf(principalId: string, eligibleTick: string): number {
    return inboxCountIn(this.#indexes, principalId, eligibleTick, mustTable(this.#tables, 'inbox'));
  }

  /** The contractIds of the live (offered or active) contracts, in byte order (phase3-rules-m1 §5). */
  liveContractIds(): readonly string[] {
    return this.#indexes.liveContracts;
  }

  /** The live contracts the contract phase may change at T, in byte order (phase3-rules-m1b §7). */
  dueContractIds(T: bigint): string[] {
    return dueIds(this.#indexes.contractSchedule, T);
  }

  /** The contractIds of every contract naming `actorId` as a party, in byte order. */
  contractIdsOfParty(actorId: string): readonly string[] {
    return this.#indexes.contractsByParty.get(actorId) ?? [];
  }

  /** The contractIds of the live contracts naming `actorId` as a party, in byte order. */
  liveContractIdsOfParty(actorId: string): readonly string[] {
    return this.#indexes.liveContractsByParty.get(actorId) ?? [];
  }

  /** The actorIds of the muse rows owned by `principalId`, in byte order. */
  museIdsOf(principalId: string): readonly string[] {
    return this.#indexes.musesByOwner.get(principalId) ?? [];
  }

  /** The orgIds of the organisations listing `actorId` among their members (any status), in byte order. */
  orgIdsOfMember(actorId: string): readonly string[] {
    return this.#indexes.orgsByMember.get(actorId) ?? [];
  }

  /** The orgIds of the organisations inviting `actorId` (any status), in byte order. */
  orgIdsInviting(actorId: string): readonly string[] {
    return this.#indexes.orgsByInvited.get(actorId) ?? [];
  }

  /** The orgIds of the organisations founding or active, in byte order. */
  liveOrgIds(): readonly string[] {
    return this.#indexes.liveOrgs;
  }

  /** The live organisations the organisation phase may change at T, in byte order (phase3-rules-m2 §6). */
  dueOrgIds(T: bigint): string[] {
    return dueIds(this.#indexes.orgSchedule, T);
  }

  /** The proposalIds of an organisation's proposals (all / open or passed only), in byte order. */
  proposalIdsOf(orgId: string, liveOnly = false): readonly string[] {
    return (liveOnly ? this.#indexes.liveProposalsByOrg : this.#indexes.proposalsByOrg).get(orgId) ?? [];
  }

  /** The inventionIds under review whose decideTick is at or before T, in (decideTick, inventionId) order (phase3-rules-m3 §8.2). */
  dueInventionIds(T: bigint): string[] {
    return dueInOrder(this.#indexes.reviewSchedule, T);
  }

  /** The inventionIds of a body's proposals (all / under review only), in byte order. */
  inventionIdsOf(actorId: string, reviewingOnly = false): readonly string[] {
    return (reviewingOnly ? this.#indexes.reviewingByActor : this.#indexes.inventionsByActor).get(actorId) ?? [];
  }

  /** The findingIds of a body's finding rows, in byte order. */
  findingIdsOf(actorId: string): readonly string[] {
    return this.#indexes.findingsByActor.get(actorId) ?? [];
  }

  /** The defIds of a body's know rows, in byte order. */
  knownDefIdsOf(actorId: string): readonly string[] {
    return this.#indexes.knowsByActor.get(actorId) ?? [];
  }

  /** rowHash(table, key, row) of the stored row (profile §5), or undefined when there is no such row. */
  rowHashOf(table: TableName, key: Key): string | undefined {
    return findEntry(mustTable(this.#tables, table), canonicalKey(key))?.rowHash;
  }

  /**
   * Rebuild every derived index from the rows alone and throw InvariantError
   * when it differs from the incrementally maintained one. Costs a full scan
   * of the job, order and inbox tables: for tests and verification tooling.
   */
  assertIndexesConsistent(): void {
    const problem = indexMismatch(this.#indexes, deriveIndexes(this.#tables));
    if (problem !== null) throw new InvariantError(`derived index out of step with the rows: ${problem}`);
  }

  /** Head projection (profile §8.2), without worldId. */
  head(): Head {
    const clock = this.get('clock', 'clock');
    const counters = this.get('counters', 'counters');
    const rules = this.get('rules', 'rules');
    if (clock === undefined || counters === undefined || rules === undefined) {
      throw new InvariantError('state has no clock/counters/rules row');
    }
    return {
      commitNo: this.commitNo.toString(),
      tick: clock.tick,
      lastAccept: counters.acceptSeq,
      lastDelta: counters.deltaSeq,
      enqueueSeq: counters.enqueueSeq,
      rules: rules.rules,
      stateRoot: this.stateRoot,
      controlRoot: this.controlRoot,
      logHead: this.logHead,
    };
  }

  /**
   * Recompute both roots from the rows alone, ignoring every cached bucket,
   * table and root hash, through the generic `H`.
   */
  recomputeRoots(): { stateRoot: string; controlRoot: string } {
    const root = (domain: Domain): string => {
      const tableHashes: [string, string][] = [];
      for (const name of [...this.tableSet[domain]].sort(compareUtf8)) {
        const byBucket = new Map<string, { key: Key; keyC1: string; rowHash: string }[]>();
        for (const e of allEntries(mustTable(this.#tables, name))) {
          const b = H('bucket', name, e.key).slice(0, 2);
          const list = byBucket.get(b) ?? [];
          list.push({ key: e.key, keyC1: canonicalize(e.key), rowHash: H('row', name, e.key, e.row) });
          byBucket.set(b, list);
        }
        const bucketHashes = BUCKET_HEX.map((b) => {
          const list = byBucket.get(b);
          if (list === undefined) return scratchEmptyBucketHash(name, b);
          list.sort((x, y) => compareUtf8(x.keyC1, y.keyC1));
          return H(
            'bucket-v1',
            name,
            b,
            list.map((x) => [x.key, x.rowHash]),
          );
        });
        tableHashes.push([name, H('table-v1', name, bucketHashes)]);
      }
      return H('root-v1', domain, tableHashes);
    };
    return { stateRoot: root('state'), controlRoot: root('control') };
  }

  /** Every row of both domains, per table, in C1(key) byte order (snapshot shape of architecture §4.4). */
  dump(): StateDump {
    const part = (domain: Domain): { [table: string]: (readonly [Key, Row])[] } => {
      const out: { [table: string]: (readonly [Key, Row])[] } = {};
      for (const name of this.tableSet[domain]) {
        out[name] = allEntries(mustTable(this.#tables, name)).map((e) => [e.key, e.row] as const);
      }
      return out;
    };
    return { state: part('state'), control: part('control') };
  }
}

// ---------------------------------------------------------------------------
// StateDraft: copy-on-write editor
// ---------------------------------------------------------------------------

export class StateDraft implements RowReader {
  readonly #base: WorldState;
  readonly #tables: Map<TableName, TableData>;
  readonly #ownedTables = new Set<TableName>();
  /** Buckets copied (and therefore possibly changed) per table. */
  readonly #dirty = new Map<TableName, Set<number>>();
  /** First before-image of every key touched through this draft. */
  readonly #first = new Map<TableName, Map<string, { readonly key: Key; readonly before: Entry | null }>>();
  readonly #indexes: IndexEditor;
  #sealed = false;

  /** @internal use WorldState.edit */
  constructor(token: symbol, base: WorldState, tables: ReadonlyMap<TableName, TableData>, indexes: Indexes) {
    if (token !== INTERNAL) throw new InvariantError('StateDraft cannot be constructed directly');
    this.#base = base;
    this.#tables = new Map(tables);
    this.#indexes = new IndexEditor(indexes, (table, key) => this.get(table, key));
  }

  /** The table set of the state being edited. */
  get tableSet(): TableSet {
    return this.#base.tableSet;
  }

  /**
   * The hash of a table this draft has not written to (it is still the base
   * state's table, whose hash is current); undefined once the draft wrote to it.
   * Lets readers memoize what they derive from a table that did not change.
   */
  cleanTableHash(table: TableName): string | undefined {
    return this.#ownedTables.has(table) ? undefined : mustTable(this.#tables, table).hash;
  }

  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined {
    const e = findEntry(mustTable(this.#tables, table), canonicalKey(key));
    return e === undefined ? undefined : (e.row as TableRows[T]);
  }

  rows<T extends TableName>(table: T): TableRows[T][] {
    return allEntries(mustTable(this.#tables, table)).map((e) => e.row as TableRows[T]);
  }

  /** `WorldState.pendingJobs` for the rows as edited so far (a copy: later edits do not change it). */
  pendingJobs(): PendingJobRef[] {
    return [...orderedPending(this.#peekIndexes())];
  }

  /** `WorldState.duePendingJobs` for the rows as edited so far (a copy). */
  duePendingJobs(atTick: bigint): PendingJobRef[] {
    const list = orderedPending(this.#peekIndexes());
    return list.slice(0, dueCount(list, atTick));
  }

  /** `WorldState.liveOrderCount` for the rows as edited so far. */
  liveOrderCount(): number {
    return this.#peekIndexes().liveOrders;
  }

  /** `WorldState.liveOrderCountOf` for the rows as edited so far. */
  liveOrderCountOf(principalId: string): number {
    return this.#peekIndexes().liveByPrincipal.get(principalId) ?? 0;
  }

  /** `WorldState.liveOrderCountOfIssuer` for the rows as edited so far. */
  liveOrderCountOfIssuer(principalId: string, key: string): number {
    return this.#peekIndexes().liveByIssuer.get(canonicalize([principalId, key])) ?? 0;
  }

  /** `WorldState.liveOrderCountOfActor` for the rows as edited so far. */
  liveOrderCountOfActor(actorId: string): number {
    return this.#peekIndexes().liveByActor.get(actorId) ?? 0;
  }

  /** `WorldState.pendingCancelCountOf` for the rows as edited so far. */
  pendingCancelCountOf(principalId: string): number {
    return this.#peekIndexes().pendingCancelsByPrincipal.get(principalId) ?? 0;
  }

  /** `WorldState.overdueCancelCountOf` for the rows as edited so far. */
  overdueCancelCountOf(principalId: string, atTick: bigint): number {
    return overdueIn(this.#peekIndexes(), principalId, atTick);
  }

  /** `WorldState.pendingCancelCountFor` for the rows as edited so far. */
  pendingCancelCountFor(orderId: string): number {
    return this.#peekIndexes().pendingCancelsByOrder.get(orderId) ?? 0;
  }

  /** `WorldState.liveUnitCountOf` for the rows as edited so far. */
  liveUnitCountOf(principalId: string): number {
    return this.liveOrderCountOf(principalId) + this.pendingCancelCountOf(principalId);
  }

  /** `WorldState.inboxCountOf` for the rows as edited so far. */
  inboxCountOf(principalId: string, eligibleTick: string): number {
    return inboxCountIn(this.#peekIndexes(), principalId, eligibleTick, mustTable(this.#tables, 'inbox'));
  }

  /** `WorldState.liveContractIds` for the rows as edited so far (a copy). */
  liveContractIds(): string[] {
    return [...this.#peekIndexes().liveContracts];
  }

  /** `WorldState.dueContractIds` for the rows as edited so far. */
  dueContractIds(T: bigint): string[] {
    return dueIds(this.#peekIndexes().contractSchedule, T);
  }

  /** `WorldState.contractIdsOfParty` for the rows as edited so far. */
  contractIdsOfParty(actorId: string): readonly string[] {
    return this.#peekIndexes().contractsByParty.get(actorId) ?? [];
  }

  /** `WorldState.liveContractIdsOfParty` for the rows as edited so far. */
  liveContractIdsOfParty(actorId: string): readonly string[] {
    return this.#peekIndexes().liveContractsByParty.get(actorId) ?? [];
  }

  /** `WorldState.museIdsOf` for the rows as edited so far. */
  museIdsOf(principalId: string): readonly string[] {
    return this.#peekIndexes().musesByOwner.get(principalId) ?? [];
  }

  /** `WorldState.orgIdsOfMember` for the rows as edited so far. */
  orgIdsOfMember(actorId: string): readonly string[] {
    return this.#peekIndexes().orgsByMember.get(actorId) ?? [];
  }

  /** `WorldState.orgIdsInviting` for the rows as edited so far. */
  orgIdsInviting(actorId: string): readonly string[] {
    return this.#peekIndexes().orgsByInvited.get(actorId) ?? [];
  }

  /** `WorldState.liveOrgIds` for the rows as edited so far (a copy). */
  liveOrgIds(): string[] {
    return [...this.#peekIndexes().liveOrgs];
  }

  /** `WorldState.dueOrgIds` for the rows as edited so far. */
  dueOrgIds(T: bigint): string[] {
    return dueIds(this.#peekIndexes().orgSchedule, T);
  }

  /** `WorldState.proposalIdsOf` for the rows as edited so far (a copy). */
  proposalIdsOf(orgId: string, liveOnly = false): string[] {
    const ix = this.#peekIndexes();
    return [...((liveOnly ? ix.liveProposalsByOrg : ix.proposalsByOrg).get(orgId) ?? [])];
  }

  /** `WorldState.dueInventionIds` for the rows as edited so far. */
  dueInventionIds(T: bigint): string[] {
    return dueInOrder(this.#peekIndexes().reviewSchedule, T);
  }

  /** `WorldState.inventionIdsOf` for the rows as edited so far (a copy). */
  inventionIdsOf(actorId: string, reviewingOnly = false): string[] {
    const ix = this.#peekIndexes();
    return [...((reviewingOnly ? ix.reviewingByActor : ix.inventionsByActor).get(actorId) ?? [])];
  }

  /** `WorldState.findingIdsOf` for the rows as edited so far (a copy). */
  findingIdsOf(actorId: string): string[] {
    return [...(this.#peekIndexes().findingsByActor.get(actorId) ?? [])];
  }

  /** `WorldState.knownDefIdsOf` for the rows as edited so far (a copy). */
  knownDefIdsOf(actorId: string): string[] {
    return [...(this.#peekIndexes().knowsByActor.get(actorId) ?? [])];
  }

  /** `WorldState.rowHashOf` for the rows as edited so far. */
  rowHashOf(table: TableName, key: Key): string | undefined {
    return findEntry(mustTable(this.#tables, table), canonicalKey(key))?.rowHash;
  }

  /** Insert or replace a row. A put that leaves the row unchanged is a no-op. */
  put<T extends TableName>(table: T, key: Key, row: TableRows[T]): void {
    this.#assertOpen();
    const t = mustTable(this.#tables, table);
    const keyC1 = canonicalKey(key);
    const rowC1 = canonicalize(row);
    const idx = bucketIndexOf(t.nameC1, keyC1);
    const old = t.buckets[idx]?.get(keyC1);
    if (old !== undefined && old.rowC1 === rowC1) return;
    this.#remember(table, keyC1, key, old ?? null);
    const bucket = this.#writableBucket(table, idx);
    const entry: Entry = {
      key: deepFreeze(key),
      keyC1,
      row: deepFreeze<Row>(row),
      rowC1,
      rowHash: rowHashOf(t.nameC1, keyC1, rowC1),
    };
    bucket.set(keyC1, entry);
    if (old === undefined) mustTable(this.#tables, table).size += 1;
    this.#indexes.change(table, entry.key, keyC1, old?.row, entry.row);
  }

  /** Remove a row. Removing a missing row is a no-op. */
  delete(table: TableName, key: Key): void {
    this.#assertOpen();
    const t = mustTable(this.#tables, table);
    const keyC1 = canonicalKey(key);
    const idx = bucketIndexOf(t.nameC1, keyC1);
    const old = t.buckets[idx]?.get(keyC1);
    if (old === undefined) return;
    this.#remember(table, keyC1, key, old);
    this.#writableBucket(table, idx).delete(keyC1);
    mustTable(this.#tables, table).size -= 1;
    this.#indexes.change(table, old.key, keyC1, old.row, undefined);
  }

  /**
   * Net changes made through this draft in one domain, as change items of
   * profile §8.0: one element per row (the first before-row, the final
   * after-row), unchanged rows omitted, ordered by (table byte order, C1(key)
   * byte order).
   */
  changes(domain: Domain): RowChange[] {
    const out: RowChange[] = [];
    for (const table of this.#base.tableSet[domain]) {
      const touched = this.#first.get(table);
      if (touched === undefined) continue;
      const t = mustTable(this.#tables, table);
      const keys = [...touched.keys()].sort(compareUtf8);
      for (const keyC1 of keys) {
        const first = touched.get(keyC1);
        if (first === undefined) continue;
        const now = findEntry(t, keyC1) ?? null;
        if ((first.before?.rowC1 ?? null) === (now?.rowC1 ?? null)) continue;
        out.push({ table, key: first.key, before: first.before?.row ?? null, after: now?.row ?? null });
      }
    }
    return out;
  }

  /** Finish the edit: rehash dirty buckets, their tables and both roots. Head position is inherited. */
  build(): WorldState {
    this.#assertOpen();
    this.#sealed = true;
    let stateDirty = false;
    let controlDirty = false;
    for (const [table, buckets] of this.#dirty) {
      const t = mustTable(this.#tables, table);
      for (const idx of buckets) {
        const bucket = t.buckets[idx];
        const hex = BUCKET_HEX[idx];
        if (bucket === undefined || hex === undefined) throw new InvariantError('bucket index out of range');
        t.bucketHashes[idx] = bucketHashOf(t.nameC1, hex, bucket);
      }
      t.hash = tableHashOf(t.nameC1, t.bucketHashes);
      if (domainOf(table) === 'state') stateDirty = true;
      else controlDirty = true;
    }
    const set = this.#base.tableSet;
    const stateRoot = stateDirty ? rootOf('state', this.#tables, set) : this.#base.stateRoot;
    const controlRoot = controlDirty ? rootOf('control', this.#tables, set) : this.#base.controlRoot;
    const indexes = this.#indexes.build(mustTable(this.#tables, 'inbox'));
    return new WorldState(INTERNAL, set, this.#tables, stateRoot, controlRoot, this.#base.commitNo, this.#base.logHead, indexes);
  }

  #assertOpen(): void {
    if (this.#sealed) throw new InvariantError('StateDraft was already built');
  }

  #peekIndexes(): Indexes {
    return this.#indexes.peek(mustTable(this.#tables, 'inbox'));
  }

  #remember(table: TableName, keyC1: string, key: Key, before: Entry | null): void {
    let touched = this.#first.get(table);
    if (touched === undefined) {
      touched = new Map();
      this.#first.set(table, touched);
    }
    if (!touched.has(keyC1)) touched.set(keyC1, { key: before?.key ?? key, before });
  }

  #writableBucket(table: TableName, idx: number): Map<string, Entry> {
    let t = mustTable(this.#tables, table);
    if (!this.#ownedTables.has(table)) {
      t = { ...t, buckets: [...t.buckets], bucketHashes: [...t.bucketHashes] };
      this.#tables.set(table, t);
      this.#ownedTables.add(table);
    }
    let dirty = this.#dirty.get(table);
    if (dirty === undefined) {
      dirty = new Set();
      this.#dirty.set(table, dirty);
    }
    if (!dirty.has(idx)) {
      const copy = new Map(t.buckets[idx]);
      t.buckets[idx] = copy;
      dirty.add(idx);
      return copy;
    }
    return t.buckets[idx] as Map<string, Entry>;
  }
}
