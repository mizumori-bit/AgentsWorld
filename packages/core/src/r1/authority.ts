import type { RowReader } from '../state.ts';

/**
 * Machine authority check: authority[[principal, actor]] exists, lists `op`,
 * and is valid at `atTick`: fromTick <= atTick and (untilTick is null or atTick < untilTick).
 */
export function authorityAllows(
  reader: RowReader,
  principalId: string,
  actorId: string,
  op: 'command' | 'cancel',
  atTick: bigint,
): boolean {
  const row = reader.get('authority', [principalId, actorId]);
  if (row === undefined) return false;
  if (!row.ops.includes(op)) return false;
  if (BigInt(row.fromTick) > atTick) return false;
  if (row.untilTick !== null && atTick >= BigInt(row.untilTick)) return false;
  return true;
}
