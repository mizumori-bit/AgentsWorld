// Principal-facing reads of a g2 world (phase2-gateway §3): what a principal's own body is, what
// it perceives and what it has experienced, at the engine's current committed boundary. Used by the
// Muse gateway, in the writer's own process or through the request port of a running world.
//
// Profile v2 §8.3: these answers carry the current tick, the principal's own bodies and its own
// public receipts — never a Head field, an internal id (acceptSeq, orderId, jobId, enqueueSeq,
// deltaSeq) or anything about other principals. The perception is core's `perceive`, the same view
// an NPC thinks with (phase1-rules-m2 §6.2, m3 §7.1, m4 §8.1).
import { compareUtf8, isIntString } from '@mw/canon';
import { G2_RESOURCES, contractFor, contractIdsOfPrincipal, definitionFor, escrowBalancesFor, expRange, g2Numbers, inventionFor, isG2Params, knowledgeFor, musesOwnedBy, orgFor, perceive, proposalFor, publicReceiptOf, researchFor, treasuryOf } from '@mw/core';
import type { Attention, ContractRow, DefinitionView, ExpRow, FindingRow, G2Env, InventionRow, KnowRow, KnowledgeView, OrgRow, PerceptionView, ProposalRow, PublicReceipt, RoutineState, WorldEnv, WorldState } from '@mw/core';
import { NOT_AVAILABLE } from './types.ts';
import type { NotAvailable } from './types.ts';

/** A principal's own body, as its principal may know it. */
export type BodySelf = {
  readonly actorId: string;
  readonly position: { readonly x: string; readonly y: string };
  /** The five resources, always all present. */
  readonly balances: { readonly coin: string; readonly grain: string; readonly ore: string; readonly tools: string; readonly wood: string };
  readonly vital: { readonly hunger: string; readonly fatigue: string; readonly toolWear: string };
  readonly home: string;
  /** Tick of birth, tick at which the body ends, ticks left from now (0 when over). */
  readonly lifespan: { readonly born: string; readonly end: string; readonly ticksLeft: string };
  /** The routine the body follows (with its runs so far), or null. */
  readonly routine: RoutineState | null;
  readonly attention: Attention | null;
  /** The last experience seq of the body. */
  readonly expSeq: string;
  /** Public receipts of the principal's live orders (accepted, waiting or deferred), in its own acceptance order. */
  readonly liveOrders: readonly PublicReceipt[];
};

export type SelfResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly self: BodySelf } | NotAvailable;

export type PerceptionResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly view: PerceptionView } | NotAvailable;

/** One of the principal's bodies, living or not, in the order they were born. */
export type BodyRecord = { readonly actorId: string; readonly expSeq: string; readonly active: boolean };

/**
 * A read of a principal's experience: its bodies (oldest first), the items asked for, and how many
 * `wake` items lie after `after` across its bodies.
 */
export type ExperienceResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly tick: string;
      /** The body whose items these are. */
      readonly actorId: string;
      readonly bodies: readonly BodyRecord[];
      readonly items: readonly ExpRow[];
    }
  | NotAvailable;

export type ExperienceRequest = {
  readonly principalId: string;
  /** The body whose items are read; it must be one of the principal's. Default: its living body, else its newest. */
  readonly actorId?: string;
  /** Items with seq in from … to (clipped to the body's log). */
  readonly from: string;
  readonly to: string;
};

const LIVE = new Set(['accepted', 'waiting', 'deferred']);

function bigOf(s: string): bigint {
  return BigInt(s);
}

function byBirth(state: WorldState): (a: string, b: string) => number {
  return (a, b) => {
    const x = bigOf(state.get('body', a)?.born ?? '0');
    const y = bigOf(state.get('body', b)?.born ?? '0');
    if (x !== y) return x < y ? -1 : 1;
    return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  };
}

/** Every body `principalId` owns (its muse rows), oldest first; [] for a principal without any. */
export function bodiesOf(state: WorldState, principalId: string): BodyRecord[] {
  if (!state.hasTable('muse')) return [];
  return musesOwnedBy(state, principalId)
    .map((m) => m.actorId)
    .sort(byBirth(state))
    .map((actorId) => ({
      actorId,
      expSeq: state.get('muse', actorId)?.expSeq ?? '0',
      active: state.get('actor', actorId)?.status === 'active' && state.get('body', actorId) !== undefined,
    }));
}

/**
 * The body `principalId` lives in now: its living body (phase2-rules-m1 §4.1: the owner of a muse
 * row; at most one living body per Muse). In a world without muse rows: an external person it holds
 * machine authority over ("command", in force now). Null when there is none — an unknown principal
 * looks the same as one without a body.
 */
export function bodyOf(state: WorldState, principalId: string): string | null {
  if (state.hasTable('muse')) {
    const living = bodiesOf(state, principalId).filter((b) => b.active);
    return living.at(-1)?.actorId ?? null;
  }
  const T = bigOf(state.get('clock', 'clock')?.tick ?? '0');
  const candidates: string[] = [];
  for (const row of state.rows('authority')) {
    if (row.principalId !== principalId || !row.ops.includes('command')) continue;
    if (bigOf(row.fromTick) > T || (row.untilTick !== null && T >= bigOf(row.untilTick))) continue;
    const actor = state.get('actor', row.actorId);
    if (actor?.kind !== 'person' || actor.status !== 'active') continue;
    if (state.get('npc', row.actorId)?.controller !== 'external' || state.get('body', row.actorId) === undefined) continue;
    candidates.push(row.actorId);
  }
  return candidates.sort(byBirth(state))[0] ?? null;
}

/** The principal's own live receipts, by principalSeq. */
function liveReceipts(state: WorldState, principalId: string): PublicReceipt[] {
  const out: PublicReceipt[] = [];
  for (const inbox of state.rows('inbox')) {
    if (inbox.principalId !== principalId || inbox.kind !== 'command') continue;
    const receipt = publicReceiptOf(state, principalId, inbox.key);
    if (receipt !== undefined && LIVE.has(receipt.status)) out.push(receipt);
  }
  return out.sort((a, b) => {
    const x = bigOf(a.principalSeq);
    const y = bigOf(b.principalSeq);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** What `principalId`'s body is now (phase2-gateway §3 `get_self`). NOT_AVAILABLE without a living body or in a g1 world. */
export function selfOf(state: WorldState, env: WorldEnv, principalId: string): SelfResponse {
  if (!isG2Params(env.params)) return NOT_AVAILABLE;
  const actorId = bodyOf(state, principalId);
  if (actorId === null) return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  const body = state.get('body', actorId);
  const vital = state.get('vital', actorId);
  const npc = state.get('npc', actorId);
  if (body === undefined || vital === undefined || npc === undefined) return NOT_AVAILABLE;
  const qty = (r: string): string => state.get('balance', [actorId, r])?.qty ?? '0';
  const left = bigOf(body.end) - bigOf(tick);
  const balances = Object.fromEntries(G2_RESOURCES.map((r) => [r, qty(r)])) as BodySelf['balances'];
  const muse = state.hasTable('muse') ? state.get('muse', actorId) : undefined;
  return {
    code: 'OK',
    retryable: false,
    tick,
    self: {
      actorId,
      position: { x: body.x, y: body.y },
      balances,
      vital: { hunger: vital.hunger, fatigue: vital.fatigue, toolWear: vital.toolWear },
      home: npc.home,
      lifespan: { born: body.born, end: body.end, ticksLeft: (left > 0n ? left : 0n).toString() },
      routine: muse?.routine ?? null,
      attention: muse?.attention ?? null,
      expSeq: muse?.expSeq ?? '0',
      liveOrders: liveReceipts(state, principalId),
    },
  };
}

/** What `principalId`'s body perceives now (phase2-gateway §3 `observe`): core's perception view. */
export function perceptionOf(state: WorldState, env: WorldEnv, principalId: string): PerceptionResponse {
  if (!isG2Params(env.params)) return NOT_AVAILABLE;
  const actorId = bodyOf(state, principalId);
  if (actorId === null) return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  return { code: 'OK', retryable: false, tick, view: perceive(state, env as G2Env, actorId, bigOf(tick)) };
}

/**
 * What a body the principal may drive perceives now (phase3-rules-m1 §6): its own body, or a body whose
 * owner delegated command or cancel authority to the principal, in force at the current tick. Another
 * body, an unknown actor and an ended delegation all look the same (NOT_AVAILABLE).
 */
export function observedBodyOf(state: WorldState, env: WorldEnv, principalId: string, actorId: string): PerceptionResponse {
  if (!isG2Params(env.params) || typeof actorId !== 'string') return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  const T = bigOf(tick);
  const own = state.hasTable('muse') && state.get('muse', actorId)?.owner === principalId;
  const row = state.get('authority', [principalId, actorId]);
  const delegated =
    row !== undefined &&
    row.grant !== undefined &&
    row.grant !== null &&
    bigOf(row.fromTick) <= T &&
    (row.untilTick === null || T < bigOf(row.untilTick));
  const actor = state.get('actor', actorId);
  if ((!own && !delegated) || actor?.status !== 'active' || state.get('body', actorId) === undefined) return NOT_AVAILABLE;
  return { code: 'OK', retryable: false, tick, view: perceive(state, env as G2Env, actorId, T) };
}

/** One contract as a party's owner may see it (phase3-rules-m1 §8, §11): the row and the escrow's balances. */
export type ContractResponse =
  | { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly contract: ContractRow; readonly escrow: { readonly [resource: string]: string } }
  | NotAvailable;

/**
 * A contract for the owner of one of its parties (phase3-rules-m1 §8): anybody else, and an unknown contract,
 * get NOT_AVAILABLE — the contract does not exist for them.
 */
export function contractOf(state: WorldState, principalId: string, contractId: string): ContractResponse {
  if (typeof principalId !== 'string' || typeof contractId !== 'string' || !state.hasTable('contract')) return NOT_AVAILABLE;
  const contract = contractFor(state, principalId, contractId);
  const escrow = escrowBalancesFor(state, principalId, contractId);
  if (contract === undefined || escrow === undefined) return NOT_AVAILABLE;
  return { code: 'OK', retryable: false, tick: state.get('clock', 'clock')?.tick ?? '0', contract, escrow };
}

/** The principal's contracts: live ones, and those that ended within the last day. */
export type ContractListResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly contracts: readonly ContractRow[] } | NotAvailable;

/**
 * The contracts one of the principal's bodies is party to (phase3-rules-m1 §11 `list_contracts`): the live
 * ones (offered, active) and those that ended within the last ticksPerDay ticks, in contractId order.
 */
export function contractsOf(state: WorldState, env: WorldEnv, principalId: string): ContractListResponse {
  if (typeof principalId !== 'string' || !isG2Params(env.params) || !state.hasTable('contract')) return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  const since = bigOf(tick) - g2Numbers(env.params).ticksPerDay;
  const contracts: ContractRow[] = [];
  // the contracts of the principal's bodies, from the index by party (phase3-rules-m1b §7)
  for (const id of contractIdsOfPrincipal(state, principalId)) {
    const mine = contractFor(state, principalId, id);
    if (mine === undefined) continue;
    if (mine.status === 'offered' || mine.status === 'active' || (mine.endTick !== null && bigOf(mine.endTick) >= since)) contracts.push(mine);
  }
  return { code: 'OK', retryable: false, tick, contracts };
}

/** Most items one experience read returns. */
export const MAX_EXPERIENCE_ITEMS = 1000;

/**
 * Experience items of one of the principal's bodies (phase2-rules-m1 §4.2), with the list of all its
 * bodies. NOT_AVAILABLE when the body is not the principal's (another principal's body and an
 * unknown actor look the same) or the range is malformed. At most MAX_EXPERIENCE_ITEMS items.
 */
export function experienceOf(state: WorldState, request: ExperienceRequest): ExperienceResponse {
  const { principalId, from, to } = request;
  if (typeof principalId !== 'string' || (request.actorId !== undefined && typeof request.actorId !== 'string') || !isIntString(from) || !isIntString(to)) {
    return NOT_AVAILABLE;
  }
  const bodies = bodiesOf(state, principalId);
  const actorId = request.actorId ?? (bodies.filter((b) => b.active).at(-1) ?? bodies.at(-1))?.actorId;
  if (actorId === undefined || !bodies.some((b) => b.actorId === actorId)) return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  const lo = bigOf(from) < 1n ? 1n : bigOf(from);
  const cap = lo + BigInt(MAX_EXPERIENCE_ITEMS) - 1n;
  const hi = bigOf(to) > cap ? cap : bigOf(to);
  return { code: 'OK', retryable: false, tick, actorId, bodies, items: expRange(state, actorId, lo, hi) };
}

/** A read position per body: the last seq already delivered. */
export type ReadPositions = readonly (readonly [actorId: string, seq: string])[];

export type PollResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly tick: string;
      /** Items after the positions, oldest body first, each body in seq order. */
      readonly items: readonly ExpRow[];
      /** The positions after these items, for every body of the principal (oldest first). */
      readonly positions: ReadPositions;
      /** Items remain beyond `max`. */
      readonly more: boolean;
      /** `wake` items after the new positions. */
      readonly wakeUnread: string;
    }
  | NotAvailable;

/**
 * The poll walk of phase2-gateway §3, in one read: from the given position of each of the
 * principal's bodies (0 for a body not named), the next items, oldest body first, at most `max`.
 * Every body keeps its own position, so an item written late to an older body is never skipped.
 * NOT_AVAILABLE without bodies, for a position naming a body that is not the principal's, or one
 * beyond a body's log (not a position this world ever gave).
 */
export function pollOf(state: WorldState, request: { readonly principalId: string; readonly positions: ReadPositions; readonly max: number }): PollResponse {
  const { principalId, positions, max } = request;
  if (typeof principalId !== 'string' || !Array.isArray(positions) || !Number.isSafeInteger(max) || max < 1) return NOT_AVAILABLE;
  const bodies = bodiesOf(state, principalId);
  if (bodies.length === 0) return NOT_AVAILABLE;
  const at = new Map<string, bigint>(bodies.map((b) => [b.actorId, 0n]));
  for (const entry of positions) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !isIntString(entry[1]) || !at.has(entry[0])) return NOT_AVAILABLE;
    at.set(entry[0], bigOf(entry[1]));
  }
  const limit = max > MAX_EXPERIENCE_ITEMS ? MAX_EXPERIENCE_ITEMS : max;
  const items: ExpRow[] = [];
  for (const b of bodies) {
    const last = bigOf(b.expSeq);
    const from = at.get(b.actorId) ?? 0n;
    if (from > last) return NOT_AVAILABLE;
    const room = BigInt(limit - items.length);
    if (room <= 0n || from === last) continue;
    const to = from + room < last ? from + room : last;
    const taken = expRange(state, b.actorId, from + 1n, to);
    items.push(...taken);
    at.set(b.actorId, to);
  }
  let more = false;
  let wake = 0n;
  for (const b of bodies) {
    const from = at.get(b.actorId) ?? 0n;
    const last = bigOf(b.expSeq);
    if (from < last) {
      more = true;
      for (const item of expRange(state, b.actorId, from + 1n, last)) if (item.attention === 'wake') wake += 1n;
    }
  }
  return {
    code: 'OK',
    retryable: false,
    tick: state.get('clock', 'clock')?.tick ?? '0',
    items,
    positions: bodies.map((b) => [b.actorId, (at.get(b.actorId) ?? 0n).toString()] as const),
    more,
    wakeUnread: wake.toString(),
  };
}

// ---------------------------------------------------------------------------
// Organisations (phase3-rules-m2 §9): an organisation, its proposals and its treasury are seen by the owners of its
// members only; to anybody else they do not exist (the same NOT_AVAILABLE as an unknown id).
// ---------------------------------------------------------------------------

/** Whether a decided proposal still shows (decided within the last ticksPerDay: its passedTick or closeTick). */
function recentProposal(q: ProposalRow, since: bigint): boolean {
  if (q.status === 'open' || q.status === 'passed') return true;
  return (q.passedTick !== null && bigOf(q.passedTick) >= since) || bigOf(q.closeTick) >= since;
}

/** One organisation as its members' owners see it. */
export type OrgResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly tick: string;
      readonly org: OrgRow;
      readonly treasury: { readonly [resource: string]: string };
      readonly proposals: readonly ProposalRow[];
    }
  | NotAvailable;

/**
 * An organisation for the owner of one of its members: the row, the treasury (resource → qty; empty while
 * founding) and its proposals that are open or passed or were decided within the last ticksPerDay ticks, in
 * proposalId order.
 */
export function orgOf(state: WorldState, env: WorldEnv, principalId: string, orgId: string): OrgResponse {
  if (typeof principalId !== 'string' || typeof orgId !== 'string' || !isG2Params(env.params) || !state.hasTable('org')) return NOT_AVAILABLE;
  const org = orgFor(state, principalId, orgId);
  if (org === undefined) return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  const since = bigOf(tick) - g2Numbers(env.params).ticksPerDay;
  const proposals: ProposalRow[] = [];
  for (const id of state.proposalIdsOf(orgId)) {
    const q = state.get('proposal', id);
    if (q !== undefined && recentProposal(q, since)) proposals.push(q);
  }
  return { code: 'OK', retryable: false, tick, org, treasury: treasuryOf(state, orgId), proposals };
}

/** An invitation as the invited body's owner sees it: the invited item's detail plus the orgId. */
export type OrgInvitation = { readonly org: string; readonly nameB64: string; readonly charter: OrgRow['charter']; readonly members: readonly string[] };

export type OrgListResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly orgs: readonly OrgRow[]; readonly invitations: readonly OrgInvitation[] } | NotAvailable;

/**
 * The organisations one of the principal's bodies is a member of (founding, active, or dissolved within the last
 * ticksPerDay ticks) and the invitations of its bodies to active organisations, each in orgId order.
 */
export function orgsOf(state: WorldState, env: WorldEnv, principalId: string): OrgListResponse {
  if (typeof principalId !== 'string' || !isG2Params(env.params) || !state.hasTable('org')) return NOT_AVAILABLE;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  const since = bigOf(tick) - g2Numbers(env.params).ticksPerDay;
  const member = new Set<string>();
  const invited = new Set<string>();
  for (const body of state.museIdsOf(principalId)) {
    for (const id of state.orgIdsOfMember(body)) member.add(id);
    for (const id of state.orgIdsInviting(body)) invited.add(id);
  }
  const orgs: OrgRow[] = [];
  for (const id of [...member].sort(compareUtf8)) {
    const org = orgFor(state, principalId, id);
    if (org === undefined) continue;
    if (org.status !== 'dissolved' || (org.endTick !== null && bigOf(org.endTick) >= since)) orgs.push(org);
  }
  const invitations: OrgInvitation[] = [];
  for (const id of [...invited].sort(compareUtf8)) {
    const org = state.get('org', id);
    if (org?.status !== 'active') continue;
    invitations.push({ org: id, nameB64: org.nameB64, charter: org.charter, members: org.members.map((m) => m.actor) });
  }
  return { code: 'OK', retryable: false, tick, orgs, invitations };
}

export type ProposalResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly proposal: ProposalRow } | NotAvailable;

/** One proposal, for the owner of a member of its organisation. */
export function proposalOf(state: WorldState, principalId: string, proposalId: string): ProposalResponse {
  if (typeof principalId !== 'string' || typeof proposalId !== 'string' || !state.hasTable('proposal')) return NOT_AVAILABLE;
  const proposal = proposalFor(state, principalId, proposalId);
  if (proposal === undefined) return NOT_AVAILABLE;
  return { code: 'OK', retryable: false, tick: state.get('clock', 'clock')?.tick ?? '0', proposal };
}

export type ResearchResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly tick: string;
      readonly findings: readonly FindingRow[];
      readonly inventions: readonly InventionRow[];
      readonly knows: readonly KnowRow[];
    }
  | NotAvailable;

/**
 * The research of one of the principal's own bodies (phase3-rules-m3 §13): its findings, its proposals and the
 * definitions it knows. A delegate does not see them; for anybody but the owner the body has none (NOT_AVAILABLE).
 */
export function researchOf(state: WorldState, principalId: string, actorId: string): ResearchResponse {
  if (typeof principalId !== 'string' || typeof actorId !== 'string' || !state.hasTable('finding')) return NOT_AVAILABLE;
  const research = researchFor(state, principalId, actorId);
  if (research === undefined) return NOT_AVAILABLE;
  return { code: 'OK', retryable: false, tick: state.get('clock', 'clock')?.tick ?? '0', ...research };
}

export type DefinitionResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly definition: DefinitionView } | NotAvailable;

/**
 * A definition one of the principal's bodies knows (phase3-rules-m3 §13): its visible columns, and the inventor's
 * columns for the inventor's owner only. NOT_AVAILABLE otherwise, whether the definition exists or not.
 */
export function definitionOf(state: WorldState, principalId: string, defId: string): DefinitionResponse {
  if (typeof principalId !== 'string' || typeof defId !== 'string' || !state.hasTable('def')) return NOT_AVAILABLE;
  const definition = definitionFor(state, principalId, defId);
  if (definition === undefined) return NOT_AVAILABLE;
  return { code: 'OK', retryable: false, tick: state.get('clock', 'clock')?.tick ?? '0', definition };
}

/** Decided proposals per research page: the default and the most. */
export const DEFAULT_DECIDED_PAGE = 20;
export const MAX_DECIDED_PAGE = 200;

/**
 * One page of a body's research. The first page (no `before`) has everything bounded: its findings (at most
 * maxFindings), its proposals under review (at most maxOpenInventions while it lives), the definitions it knows (at
 * most maxKnown, each with the columns its owner may see), and the newest decided proposals. A later page (`before`
 * given) has only the next decided proposals. `older` is the proposal to pass as `before` for the next page, null at
 * the end.
 */
export type ResearchPageResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly tick: string;
      readonly actorId: string;
      readonly findings?: readonly FindingRow[];
      readonly reviewing?: readonly InventionRow[];
      readonly knows?: readonly KnowledgeView[];
      readonly decided: readonly InventionRow[];
      readonly older: string | null;
    }
  | NotAvailable;

export type ResearchPageRequest = {
  readonly principalId: string;
  /** One of the principal's bodies; default: its living body. */
  readonly actorId?: string;
  /** Decided proposals on this page, 1 … MAX_DECIDED_PAGE (default DEFAULT_DECIDED_PAGE). */
  readonly max?: number;
  /** A decided proposal of the body, from `older` of the page before: the page goes on after it. */
  readonly before?: string;
};

/** Decided proposals, newest first: decideTick descending, then inventionId in byte order. */
function newestFirst(a: InventionRow, b: InventionRow): number {
  const x = bigOf(a.decideTick);
  const y = bigOf(b.decideTick);
  if (x !== y) return x > y ? -1 : 1;
  return compareUtf8(a.inventionId, b.inventionId);
}

/** Proposals under review, in the order the research phase decides them: (decideTick, inventionId). */
function dueFirst(a: InventionRow, b: InventionRow): number {
  const x = bigOf(a.decideTick);
  const y = bigOf(b.decideTick);
  if (x !== y) return x < y ? -1 : 1;
  return compareUtf8(a.inventionId, b.inventionId);
}

/**
 * A page of the research of one of the principal's bodies (phase3-rules-m3 §13), for the gateway's get_research in
 * one read: see ResearchPageResponse. NOT_AVAILABLE for anybody but the body's owner (a delegate too), without a living
 * body when none is named, for a malformed page, and for a `before` that is not a decided proposal of that body.
 */
export function researchPageOf(state: WorldState, request: ResearchPageRequest): ResearchPageResponse {
  const { principalId, before } = request;
  const max = request.max ?? DEFAULT_DECIDED_PAGE;
  if (typeof principalId !== 'string' || !state.hasTable('finding') || !Number.isSafeInteger(max) || max < 1 || max > MAX_DECIDED_PAGE) return NOT_AVAILABLE;
  if ((request.actorId !== undefined && typeof request.actorId !== 'string') || (before !== undefined && typeof before !== 'string')) return NOT_AVAILABLE;
  const actorId = request.actorId ?? bodyOf(state, principalId);
  if (actorId === null) return NOT_AVAILABLE;
  const research = researchFor(state, principalId, actorId);
  const knows = knowledgeFor(state, principalId, actorId);
  if (research === undefined || knows === undefined) return NOT_AVAILABLE;
  const decided = research.inventions.filter((i) => i.status !== 'reviewing').sort(newestFirst);
  let from = 0;
  if (before !== undefined) {
    const at = decided.findIndex((i) => i.inventionId === before);
    if (at < 0) return NOT_AVAILABLE;
    from = at + 1;
  }
  const page = decided.slice(from, from + max);
  const older = from + max < decided.length ? (page.at(-1)?.inventionId ?? null) : null;
  const tick = state.get('clock', 'clock')?.tick ?? '0';
  if (before !== undefined) return { code: 'OK', retryable: false, tick, actorId, decided: page, older };
  const reviewing = research.inventions.filter((i) => i.status === 'reviewing').sort(dueFirst);
  return { code: 'OK', retryable: false, tick, actorId, findings: research.findings, reviewing, knows, decided: page, older };
}

export type InventionResponse = { readonly code: 'OK'; readonly retryable: false; readonly tick: string; readonly invention: InventionRow } | NotAvailable;

/** One proposal, for the owner of the body that made it only (phase3-rules-m3 §13); NOT_AVAILABLE otherwise, whether it exists or not. */
export function inventionOf(state: WorldState, principalId: string, inventionId: string): InventionResponse {
  if (typeof principalId !== 'string' || typeof inventionId !== 'string' || !state.hasTable('invention')) return NOT_AVAILABLE;
  const invention = inventionFor(state, principalId, inventionId);
  if (invention === undefined) return NOT_AVAILABLE;
  return { code: 'OK', retryable: false, tick: state.get('clock', 'clock')?.tick ?? '0', invention };
}
