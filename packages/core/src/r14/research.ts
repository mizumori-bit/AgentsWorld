import { H, canonicalize, compareUtf8, divNonNeg, toIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { MATERIALS, MAX_FLAT_STEPS, MAX_KNOWN, MAX_OPEN_INVENTIONS } from '../g2/constants.ts';
import { g2Numbers } from '../g2/params.ts';
import { clockOf } from '../records.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type {
  Bag,
  DefRow,
  DefStep,
  FindingRow,
  G2Env,
  InboxKind,
  InventionRow,
  InventV1,
  KnowRow,
  LawRow,
  ResearchEnvelope,
  ResearchReason,
} from '../types.ts';
import { appendExp } from './muse.ts';

// Laws and inventions under rule bundle r14 (phase3-rules-m3): the place of a body (§5), the outcome of an
// experiment (§6.2), the ids (§7), the acceptance of invent-v1 and forget-v1 (§8.1, §8.4) and the research phase of a
// tick (§8.2), which runs after the organisation phase and before the routine phase, and changes no state row.

// ---------------------------------------------------------------------------
// Places and experiments (§5, §6.2)
// ---------------------------------------------------------------------------

/** The place a body stands on (§5): a settlement centre (no grade), or a site with its kind and grade. */
export type Place = { readonly kind: string; readonly grade: bigint | null };

type Rows = RowReader;

/**
 * The place at (x, y) (§5): the centre of a settlement row, else the kind and grade of the site row "x,y", else none
 * (null). `centres` are the "x,y" of the settlement rows.
 */
export function placeOf(reader: Rows, centres: ReadonlySet<string>, x: string, y: string): Place | null {
  const key = `${x},${y}`;
  if (centres.has(key)) return { kind: 'centre', grade: null };
  const site = reader.get('site', key);
  if (site === undefined) return null;
  return { kind: site.kind, grade: BigInt(site.grade) };
}

/** What an experiment observed (§6.2, §9 `observed`). */
export type ExperimentResult = {
  readonly outcome: 'none' | 'faint' | 'partial' | 'complete';
  readonly took: readonly string[];
  readonly short: readonly string[];
  readonly times: string;
  readonly outputs: Bag;
};

const qtyIn = (bag: Bag, r: string): bigint => BigInt(Object.hasOwn(bag, r) ? (bag[r] ?? '0') : '0');

/** n × bag (n >= 1). */
function scaled(bag: Bag, n: bigint): Bag {
  const out: Record<string, string> = {};
  for (const r of MATERIALS) if (Object.hasOwn(bag, r)) out[r] = toIntString(qtyIn(bag, r) * n);
  return out;
}

/**
 * The outcome of putting the bag X through the law L (or none) at a place (§6.2), in this order:
 *  1. none: no law, or no material of X is one of L's inputs;
 *  2. faint: not a centre and the grade is below L.minGrade;
 *  3. complete: X holds every input of L; n = min_r (X[r] div L.inputs[r]); the outputs n × L.outputs;
 *  4. partial: took = the materials of X that L takes, short = those of them X holds too few of (byte order).
 */
export function experimentOutcome(law: LawRow | undefined, place: Place, X: Bag): ExperimentResult {
  const none: ExperimentResult = { outcome: 'none', took: [], short: [], times: '0', outputs: {} };
  if (law === undefined) return none;
  const active = MATERIALS.filter((r) => Object.hasOwn(X, r) && Object.hasOwn(law.inputs, r));
  if (active.length === 0) return none;
  if (place.kind !== 'centre' && place.grade !== null && place.grade < BigInt(law.minGrade)) return { ...none, outcome: 'faint' };
  const needs = MATERIALS.filter((r) => Object.hasOwn(law.inputs, r));
  if (needs.every((r) => qtyIn(X, r) >= qtyIn(law.inputs, r))) {
    let n: bigint | null = null;
    for (const r of needs) {
      const k = divNonNeg(qtyIn(X, r), qtyIn(law.inputs, r));
      if (n === null || k < n) n = k;
    }
    const times = n ?? 0n;
    return { outcome: 'complete', took: [], short: [], times: toIntString(times), outputs: scaled(law.outputs, times) };
  }
  return { outcome: 'partial', took: active, short: active.filter((r) => qtyIn(X, r) < qtyIn(law.inputs, r)), times: '0', outputs: {} };
}

/** hex24(x): the first 24 hex digits of a digest (§7). */
const hex24 = (digest: string): string => digest.slice(0, 24);

/** findingId = hex24(H("finding", [m, k, X, outputs])) (§7.1). */
export function findingIdOf(method: string, place: string, inputs: Bag, outputs: Bag): string {
  return hex24(H('finding', [method, place, inputs, outputs]));
}

/** inventionId = "i/" + hex24(H("invention-id", [p, key])) (§7.5). */
export function inventionIdOf(principalId: string, key: string): string {
  return `i/${hex24(H('invention-id', [principalId, key]))}`;
}

/** The defId an accepted invention makes: "d/" + the same 24 hex digits (§7.5). */
export function defIdOf(inventionId: string): string {
  return `d/${inventionId.slice(2)}`;
}

// ---------------------------------------------------------------------------
// Acceptance (§8.1, §8.4)
// ---------------------------------------------------------------------------

/** True for the schemas of §8. */
export function isResearchEnvelope(payload: { readonly schema: string }): payload is ResearchEnvelope {
  return payload.schema === 'invent-v1' || payload.schema === 'forget-v1';
}

/** The inbox kind of a research envelope (§8.1, §8.4). */
export function researchInboxKindOf(payload: ResearchEnvelope): InboxKind {
  return payload.schema === 'invent-v1' ? 'invent' : 'forget';
}

/** An active body at `at` (§8.1 common conditions, §8.2 body check): active, with a body, at < body.end. */
function bodyLive(reader: Rows, actorId: string, at: bigint): boolean {
  if (reader.get('actor', actorId)?.status !== 'active') return false;
  const body = reader.get('body', actorId);
  return body !== undefined && at < BigInt(body.end);
}

/**
 * Step 3 (machine authority) of a research envelope: muse[actor].owner == p, the actor active with a body and
 * E < body.end; invent-v1: no invention row of its id yet; forget-v1: the know (or finding) row exists.
 */
export function researchAuthorized(state: WorldState, principalId: string, payload: ResearchEnvelope, E: bigint): boolean {
  const a = payload.actor;
  if (state.get('muse', a)?.owner !== principalId || state.get('actor', a)?.kind !== 'person' || !bodyLive(state, a, E)) return false;
  if (payload.schema === 'invent-v1') return state.get('invention', inventionIdOf(principalId, payload.key)) === undefined;
  if (payload.def !== null) return state.get('know', [a, payload.def]) !== undefined;
  return payload.finding !== null && state.get('finding', [a, payload.finding]) !== undefined;
}

/**
 * The proposals under review of a principal's bodies that are still alive at E (§8.1 admission limit): a dead
 * body's proposal is not counted (it is abandoned at its decideTick).
 */
export function openInventionCountOf(state: WorldState, principalId: string, E: bigint): bigint {
  let n = 0n;
  for (const b of state.museIdsOf(principalId)) {
    if (!bodyLive(state, b, E)) continue;
    n += BigInt(state.inventionIdsOf(b, true).length);
  }
  return n;
}

/** Step 4 (admission limit) of a research envelope: invent-v1 is BUSY at maxOpenInventions; forget-v1 never. */
export function researchBusy(state: WorldState, principalId: string, payload: ResearchEnvelope): boolean {
  if (payload.schema !== 'invent-v1') return false;
  const E = BigInt(clockOf(state).tick) + 1n;
  return openInventionCountOf(state, principalId, E) >= MAX_OPEN_INVENTIONS;
}

/** The number of method steps of a proposal (§8.1: each adds reviewPerStep to its review). */
function methodSteps(steps: readonly DefStep[]): bigint {
  return BigInt(steps.filter((s) => s.kind === 'method').length);
}

/**
 * Step 5's effect of a research envelope, in the acceptance commit at tick t (E = t + 1):
 *  - invent-v1 (§8.1): the invention row, under review until decideTick = E + reviewTicks + reviewPerStep × (method
 *    steps); the item "submitted" {decideTick};
 *  - forget-v1 (§8.4): the know (or finding) row is removed; no item.
 */
export function applyResearchEnvelope(draft: StateDraft, env: G2Env, principalId: string, payload: ResearchEnvelope, tick: string): void {
  const a = payload.actor;
  if (payload.schema === 'forget-v1') {
    if (payload.def !== null) draft.delete('know', [a, payload.def]);
    else if (payload.finding !== null) draft.delete('finding', [a, payload.finding]);
    return;
  }
  const n = g2Numbers(env.params);
  const E = BigInt(tick) + 1n;
  const inventionId = inventionIdOf(principalId, payload.key);
  const decideTick = toIntString(E + n.reviewTicks + n.reviewPerStep * methodSteps(payload.steps));
  const row: InventionRow = {
    inventionId,
    actor: a,
    nameB64: payload.nameB64,
    place: payload.place,
    inputs: payload.inputs,
    outputs: payload.outputs,
    steps: payload.steps,
    openedTick: toIntString(E),
    decideTick,
    status: 'reviewing',
    reasons: [],
    def: null,
  };
  draft.put('invention', inventionId, row);
  appendExp(draft, a, { kind: 'research', event: 'submitted', invention: inventionId, def: null, detail: { decideTick } }, tick);
}

// ---------------------------------------------------------------------------
// The review (§8.2, §8.3)
// ---------------------------------------------------------------------------

/** The part of a proposal the review reads (the invention row, or an invent-v1 body). */
export type Proposal = Pick<InventV1, 'place' | 'inputs' | 'outputs' | 'steps'>;

const reason = (code: string, step: number | null, detail: CValue = null): ResearchReason => ({ code, step: step === null ? null : toIntString(BigInt(step)), detail });

/** The flatSteps of a list of steps (§7.3): 1 per method step, times × the used definition's flatSteps per use step. */
function flatStepsOf(steps: readonly DefStep[], defOf: (id: string) => DefRow): bigint {
  let total = 0n;
  for (const s of steps) total += s.kind === 'method' ? 1n : BigInt(s.times) * BigInt(defOf(s.def).flatSteps);
  return total;
}

/**
 * The reasons the review gives proposal `q` of body `a` (§8.2 judgement table), read from a's finding and know rows,
 * the definitions a knows, the proposal and the rule bundle's constants only (§8.3):
 *  1. each step in order: a method step needs a finding of a with its method, the proposal's place, its inputs and
 *     outputs (NO_EVIDENCE); a use step needs know[a, def] (UNKNOWN_DEF) and the definition at the same place (PLACE);
 *  2. stop there with any reason;
 *  3. the flow from the inputs through every step: the first material (byte order) a step needs more of than the pool
 *     holds (FLOW_SHORT); in the end the pool must be the outputs (FLOW_END);
 *  4. stop there with any reason;
 *  5. more than maxFlatSteps method steps once expanded (TOO_COMPLEX);
 *  6. a definition a knows with the same {place, inputs, outputs, steps} (DUPLICATE, the first by defId);
 *  7. a knows maxKnown definitions already (LIMIT).
 */
export function reviewOf(reader: RowReader & { knownDefIdsOf(actorId: string): readonly string[]; findingIdsOf(actorId: string): readonly string[] }, a: string, q: Proposal): ResearchReason[] {
  const reasons: ResearchReason[] = [];
  const known = (id: string): DefRow | undefined => (reader.get('know', [a, id]) === undefined ? undefined : reader.get('def', id));
  const defOf = (id: string): DefRow => {
    const def = known(id);
    if (def === undefined) throw new InvariantError(`the review read a definition ${id} that ${a} does not know`);
    return def;
  };
  // 1. the evidence of every step
  const findings = new Set<string>();
  for (const id of reader.findingIdsOf(a)) {
    const f: FindingRow | undefined = reader.get('finding', [a, id]);
    if (f !== undefined) findings.add(canonicalize([f.method, f.place, f.inputs, f.outputs]));
  }
  q.steps.forEach((s, i) => {
    if (s.kind === 'method') {
      if (!findings.has(canonicalize([s.method, q.place, s.inputs, s.outputs]))) reasons.push(reason('NO_EVIDENCE', i));
      return;
    }
    const def = known(s.def);
    if (def === undefined) reasons.push(reason('UNKNOWN_DEF', i));
    else if (def.place !== q.place) reasons.push(reason('PLACE', i));
  });
  // 2.
  if (reasons.length > 0) return reasons;
  // 3. the flow
  const pool = new Map<string, bigint>();
  for (const r of MATERIALS) pool.set(r, qtyIn(q.inputs, r));
  for (let i = 0; i < q.steps.length; i++) {
    const s = q.steps[i];
    if (s === undefined) continue;
    const times = s.kind === 'method' ? 1n : BigInt(s.times);
    const from = s.kind === 'method' ? s : defOf(s.def);
    const need = (r: string): bigint => qtyIn(from.inputs, r) * times;
    const make = (r: string): bigint => qtyIn(from.outputs, r) * times;
    const short = MATERIALS.find((r) => (pool.get(r) ?? 0n) < need(r));
    if (short !== undefined) {
      reasons.push(reason('FLOW_SHORT', i, { resource: short, need: toIntString(need(short)), have: toIntString(pool.get(short) ?? 0n) }));
      return reasons;
    }
    for (const r of MATERIALS) pool.set(r, (pool.get(r) ?? 0n) - need(r) + make(r));
  }
  const left: Record<string, string> = {};
  for (const r of MATERIALS) {
    const v = pool.get(r) ?? 0n;
    if (v !== 0n) left[r] = toIntString(v);
  }
  if (canonicalize(left) !== canonicalize(q.outputs)) {
    reasons.push(reason('FLOW_END', null, { left }));
    return reasons;
  }
  // 5. the expanded size
  if (flatStepsOf(q.steps, defOf) > MAX_FLAT_STEPS) reasons.push(reason('TOO_COMPLEX', null));
  // 6. a known definition with the same content
  const content = canonicalize({ place: q.place, inputs: q.inputs, outputs: q.outputs, steps: q.steps });
  const knownIds = reader.knownDefIdsOf(a);
  for (const id of knownIds) {
    const def = known(id);
    if (def !== undefined && canonicalize({ place: def.place, inputs: def.inputs, outputs: def.outputs, steps: def.steps }) === content) {
      reasons.push(reason('DUPLICATE', null, { def: id }));
      break;
    }
  }
  // 7. the most a body knows
  if (BigInt(knownIds.length) >= MAX_KNOWN) reasons.push(reason('LIMIT', null));
  return reasons;
}

/**
 * The definition row an accepted proposal makes (§7.3): methods are every method of the expanded definition, used
 * definitions' methods included, without repeats in byte order; flatSteps counts the expanded method steps.
 */
function definitionOf(reader: RowReader, inv: InventionRow, T: bigint): DefRow {
  const methods = new Set<string>();
  const defOf = (id: string): DefRow => {
    const def = reader.get('def', id);
    if (def === undefined) throw new InvariantError(`an accepted proposal ${inv.inventionId} uses a missing definition ${id}`);
    return def;
  };
  for (const s of inv.steps) {
    if (s.kind === 'method') methods.add(s.method);
    else for (const m of defOf(s.def).methods) methods.add(m);
  }
  return {
    defId: defIdOf(inv.inventionId),
    inventor: inv.actor,
    nameB64: inv.nameB64,
    place: inv.place,
    inputs: inv.inputs,
    outputs: inv.outputs,
    steps: inv.steps,
    methods: [...methods].sort(compareUtf8),
    flatSteps: toIntString(flatStepsOf(inv.steps, defOf)),
    createdTick: toIntString(T),
    invention: inv.inventionId,
  };
}

/**
 * The research phase of tick T (§8.2): the proposals under review with decideTick <= T, in (decideTick,
 * inventionId) order. A proposal of a body that is not active with a body and T < body.end is abandoned (no item).
 * Otherwise the judgement table decides it: accepted (the def row, know[a, defId] via "invented", the item
 * "accepted") or rejected (its reasons, the item "rejected"). Control rows only; no tick budget.
 */
export function researchPhase(draft: StateDraft, _env: G2Env, T: bigint): void {
  const tick = toIntString(T);
  for (const id of draft.dueInventionIds(T)) {
    const inv = draft.get('invention', id);
    if (inv?.status !== 'reviewing') continue;
    const a = inv.actor;
    if (!bodyLive(draft, a, T)) {
      draft.put('invention', id, { ...inv, status: 'abandoned' });
      continue;
    }
    const reasons = reviewOf(draft, a, inv);
    if (reasons.length > 0) {
      draft.put('invention', id, { ...inv, status: 'rejected', reasons });
      appendExp(draft, a, { kind: 'research', event: 'rejected', invention: id, def: null, detail: reasons }, tick);
      continue;
    }
    const def = definitionOf(draft, inv, T);
    draft.put('def', def.defId, def);
    const know: KnowRow = { actorId: a, defId: def.defId, tick, via: 'invented', contract: null };
    draft.put('know', [a, def.defId], know);
    draft.put('invention', id, { ...inv, status: 'accepted', def: def.defId });
    appendExp(draft, a, { kind: 'research', event: 'accepted', invention: id, def: def.defId, detail: null }, tick);
  }
}

// ---------------------------------------------------------------------------
// Read helpers (for the gateway; no rule depends on them). §13: findings and proposals are seen by the owner of the
// body only (not by a delegate); a definition by the owners of the bodies that know it, and its inventor, creation
// tick, invention, methods and flatSteps by the inventor's owner only. Anything else does not exist.
// ---------------------------------------------------------------------------

/** What a body's owner sees of its research: its findings, its proposals and the defIds it knows; undefined for anybody else. */
export function researchFor(
  reader: WorldState,
  principalId: string,
  actorId: string,
): { readonly findings: FindingRow[]; readonly inventions: InventionRow[]; readonly knows: KnowRow[] } | undefined {
  if (reader.get('muse', actorId)?.owner !== principalId) return undefined;
  const findings = reader.findingIdsOf(actorId).flatMap((id) => reader.get('finding', [actorId, id]) ?? []);
  const inventions = reader.inventionIdsOf(actorId).flatMap((id) => reader.get('invention', id) ?? []);
  const knows = reader.knownDefIdsOf(actorId).flatMap((id) => reader.get('know', [actorId, id]) ?? []);
  return { findings, inventions, knows };
}

/** The columns of a definition every knower's owner sees (§13). */
export type DefinitionView = Pick<DefRow, 'defId' | 'nameB64' | 'place' | 'inputs' | 'outputs' | 'steps'> &
  Partial<Pick<DefRow, 'inventor' | 'createdTick' | 'invention' | 'methods' | 'flatSteps'>>;

/**
 * A definition as `principalId` may see it (§13): when one of its bodies knows it, the defId, name, place, bags and
 * steps; with the inventor, createdTick, invention, methods and flatSteps when it also owns the inventor. Undefined
 * otherwise (as if there were none).
 */
export function definitionFor(reader: WorldState, principalId: string, defId: string): DefinitionView | undefined {
  const def = reader.get('def', defId);
  if (def === undefined) return undefined;
  const bodies = reader.museIdsOf(principalId);
  if (!bodies.some((b) => reader.get('know', [b, defId]) !== undefined)) return undefined;
  const visible: DefinitionView = { defId: def.defId, nameB64: def.nameB64, place: def.place, inputs: def.inputs, outputs: def.outputs, steps: def.steps };
  if (reader.get('muse', def.inventor)?.owner !== principalId) return visible;
  return { ...visible, inventor: def.inventor, createdTick: def.createdTick, invention: def.invention, methods: def.methods, flatSteps: def.flatSteps };
}

/** A know row with the definition as the owner of the knowing body sees it (§13). */
export type KnowledgeView = KnowRow & { readonly definition: DefinitionView };

/**
 * The definitions one of `principalId`'s bodies knows, in its know order, each with the columns of the definition the
 * principal may see (§13: the visible ones; the inventor's too when the principal owns the inventor). Undefined for
 * anybody but the body's owner. One read for what would otherwise be a read per definition.
 */
export function knowledgeFor(reader: WorldState, principalId: string, actorId: string): KnowledgeView[] | undefined {
  if (reader.get('muse', actorId)?.owner !== principalId) return undefined;
  return reader.knownDefIdsOf(actorId).flatMap((id) => {
    const know = reader.get('know', [actorId, id]);
    const definition = definitionFor(reader, principalId, id);
    return know === undefined || definition === undefined ? [] : [{ ...know, definition }];
  });
}

/** One proposal, for the owner of the body that made it only (§13, a delegate not); undefined otherwise (as if there were none). */
export function inventionFor(reader: WorldState, principalId: string, inventionId: string): InventionRow | undefined {
  const inv = reader.get('invention', inventionId);
  if (inv === undefined || reader.get('muse', inv.actor)?.owner !== principalId) return undefined;
  return inv;
}
