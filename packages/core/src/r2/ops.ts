import { H, INT64_MAX, canonicalize, compareUtf8, toIntString } from '@mw/canon';
import type { RowReader, StateDraft } from '../state.ts';
import { DOMAIN_TABLES } from '../state.ts';
import type { Key, Op, Row, RowChange, StateTable, TableName, TableRows } from '../types.ts';

export type OpFailure = 'NOT_AVAILABLE' | 'INSUFFICIENT';

type Slot = { readonly table: StateTable; readonly key: Key; readonly keyC1: string; row: Row };

/**
 * A working copy over a reader: ops read through it and write into it, leaving
 * the underlying reader untouched until `applyTo`.
 */
export class WorkingCopy implements RowReader {
  readonly #base: RowReader;
  readonly #slots = new Map<string, Slot>();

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
   * per row (rowHash of the base row, final after-row), unchanged rows
   * omitted, ordered by (table, C1(key)) byte order. Ops never delete a row.
   */
  diff(): RowChange[] {
    const out: RowChange[] = [];
    for (const table of DOMAIN_TABLES.state) {
      const slots = [...this.#slots.values()]
        .filter((s) => s.table === table)
        .sort((a, b) => compareUtf8(a.keyC1, b.keyC1));
      for (const s of slots) {
        const before: Row | undefined = this.#base.get(s.table, s.key);
        if (before !== undefined && canonicalize(before) === canonicalize(s.row)) continue;
        out.push({ table: s.table, key: s.key, beforeHash: before === undefined ? null : H('row', s.table, s.key, before), after: s.row });
      }
    }
    return out;
  }

  applyTo(draft: StateDraft): void {
    for (const s of this.#slots.values()) draft.put(s.table, s.key, s.row as TableRows[StateTable]);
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
