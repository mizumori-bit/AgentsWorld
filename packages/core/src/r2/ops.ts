import { INT64_MAX, canonicalize, compareUtf8, toIntString } from '@mw/canon';
import type { RowReader, StateDraft } from '../state.ts';
import type { Key, Op, Row, RowChange, StateTable, TableName, TableRows } from '../types.ts';

/**
 * Terminal reasons an op can fail with: r2's two, DEPLETED (phase1-rules-m1 §6), MARKET_EMPTY
 * (phase1-rules-m3 §5), PACE and EXHAUSTED (phase2-rules-m3 §3.2, §4), NO_REACTION (phase3-rules-m3 §6.1).
 */
export type OpFailure = 'NOT_AVAILABLE' | 'INSUFFICIENT' | 'DEPLETED' | 'MARKET_EMPTY' | 'PACE' | 'EXHAUSTED' | 'NO_REACTION';

/**
 * The op semantics of a rule bundle: check and apply one op on a working copy; null on success.
 * `dryRun` is true for the stage-0 simulation of every stage (profile v2 §7 step 4), false for the
 * execution of a stage (step 5); r14 checks the pace in step 5 only (phase2-rules-m3 §3.2).
 */
export type OpApplier = (view: WorkingCopy, actorId: string, op: Op, dryRun: boolean) => OpFailure | null;

type Slot = { readonly table: StateTable; readonly key: Key; readonly keyC1: string; row: Row };

/**
 * A working copy over a reader: ops read through it and write into it, leaving
 * the underlying reader untouched until `applyTo`. An op may also leave an
 * effect on control rows (a SAY's "heard" items, phase2-rules-m1 §6): it runs
 * only when the copy is applied, so a dry run or a failed stage leaves none.
 */
export class WorkingCopy implements RowReader {
  readonly #base: RowReader;
  readonly #slots = new Map<string, Slot>();
  readonly #effects: ((draft: StateDraft) => void)[] = [];

  constructor(base: RowReader) {
    this.#base = base;
  }

  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined {
    const slot = this.#slots.get(`${table} ${canonicalize(key)}`);
    if (slot !== undefined) return slot.row as TableRows[T];
    return this.#base.get(table, key);
  }

  put<T extends StateTable>(table: T, key: Key, row: TableRows[T]): void {
    const keyC1 = canonicalize(key);
    this.#slots.set(`${table} ${keyC1}`, { table, key, keyC1, row });
  }

  /**
   * State changes against the base as change items (profile §8.0): one element
   * per row (the base row as before-row, the final after-row), unchanged rows
   * omitted, ordered by (table, C1(key)) byte order. Ops never delete a row.
   */
  diff(): RowChange[] {
    const out: RowChange[] = [];
    const slots = [...this.#slots.values()].sort((a, b) => compareUtf8(a.table, b.table) || compareUtf8(a.keyC1, b.keyC1));
    for (const s of slots) {
      const before: Row | undefined = this.#base.get(s.table, s.key);
      if (before !== undefined && canonicalize(before) === canonicalize(s.row)) continue;
      out.push({ table: s.table, key: s.key, before: before ?? null, after: s.row });
    }
    return out;
  }

  /** Run `effect` on the draft when (and only when) this copy is applied, after its rows, in the order added. */
  onApply(effect: (draft: StateDraft) => void): void {
    this.#effects.push(effect);
  }

  applyTo(draft: StateDraft): void {
    for (const s of this.#slots.values()) draft.put(s.table, s.key, s.row as TableRows[StateTable]);
    for (const effect of this.#effects) effect(draft);
  }
}

function abs(n: bigint): bigint {
  return n < 0n ? -n : n;
}

/**
 * Check and apply one op for `actorId` on the working copy (profile §7,
 * "op の成立条件"). Returns null on success, otherwise the failure reason;
 * a failed op leaves the working copy unchanged.
 */
export function applyOp(view: WorkingCopy, actorId: string, op: Op): OpFailure | null {
  const actor = view.get('actor', actorId);
  if (actor === undefined) return 'NOT_AVAILABLE';

  if (op.kind === 'MOVE') {
    if (!actor.capabilities.includes('move')) return 'NOT_AVAILABLE';
    const body = view.get('body', actorId);
    if (body === undefined) return 'NOT_AVAILABLE';
    const distance = abs(BigInt(op.toX) - BigInt(body.x)) + abs(BigInt(op.toY) - BigInt(body.y));
    if (distance !== 1n) return 'NOT_AVAILABLE';
    const cell = view.get('cell', `${op.toX},${op.toY}`);
    if (cell === undefined || !cell.passable) return 'NOT_AVAILABLE';
    view.put('body', actorId, { ...body, x: cell.x, y: cell.y });
    return null;
  }

  // r2 knows MOVE and TRANSFER only; acceptance never admits another kind into an r2 world
  if (op.kind !== 'TRANSFER') return 'NOT_AVAILABLE';

  // TRANSFER
  if (!actor.capabilities.includes('transfer')) return 'NOT_AVAILABLE';
  if (view.get('actor', op.to) === undefined) return 'NOT_AVAILABLE';
  if (op.to === actorId) return 'NOT_AVAILABLE';
  const qty = BigInt(op.qty);
  const from = view.get('balance', [actorId, op.resource]);
  if (from === undefined || BigInt(from.qty) < qty) return 'INSUFFICIENT';
  const to = view.get('balance', [op.to, op.resource]);
  const credited = (to === undefined ? 0n : BigInt(to.qty)) + qty;
  if (credited > INT64_MAX) return 'NOT_AVAILABLE';
  view.put('balance', [actorId, op.resource], { ...from, qty: toIntString(BigInt(from.qty) - qty) });
  view.put(
    'balance',
    [op.to, op.resource],
    to === undefined
      ? { actorId: op.to, resource: op.resource, qty: toIntString(credited) }
      : { ...to, qty: toIntString(credited) },
  );
  return null;
}
