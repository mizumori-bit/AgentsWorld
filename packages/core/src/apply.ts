import { CanonError, canonicalize, isHex64, isIntString } from '@mw/canon';
import { CorruptHistoryError, InvariantError } from './errors.ts';
import { clockOf, commitHashOf, deltaDigestOf, rulesRowOf } from './records.ts';
import { cloneC1 } from './state.ts';
import type { StateDraft, WorldState } from './state.ts';
import type { CommitBundle, Domain, RowChange } from './types.ts';

function applyChange(draft: StateDraft, change: RowChange, domain: Domain, commitNo: string): void {
  // only the tables of this world's generator (its table set) exist in it
  if (!draft.tableSet[domain].includes(change.table)) {
    throw new CorruptHistoryError(`commit ${commitNo}: table ${change.table} is not in the ${domain} domain`, {
      commitNo,
    });
  }
  const where = { commitNo, table: change.table, key: change.key };
  const at = `${change.table} ${canonicalize(change.key)}`;
  const before: unknown = change.before;
  if (before === undefined) throw new CorruptHistoryError(`commit ${commitNo}: malformed record (the change at ${at} has no before)`, where);
  // profile §8.0: the current row must equal the before-row by C1 bytes; null stands for "no row"
  const current = draft.get(change.table, change.key);
  const have = current === undefined ? 'null' : canonicalize(current);
  const want = before === null ? 'null' : canonicalize(before);
  if (have !== want) throw new CorruptHistoryError(`commit ${commitNo}: before-image mismatch at ${at}`, where);
  if (change.after === null) draft.delete(change.table, change.key);
  else draft.put(change.table, cloneC1(change.key), cloneC1(change.after)); // never freeze or alias the caller's bundle
}

/**
 * Replay application of one recorded commit (architecture §3, §5): verifies the
 * chain position and hashes, checks every `before` against the current row by
 * C1 bytes (null for an absent row, profile §8.0), applies every `after`, and
 * checks both roots. No rule is evaluated.
 *
 * Only hashed material is trusted: state changes are taken from `bundle.deltas`
 * (each checked against its digest in the record) and control changes from
 * `record.control`. `bundle.stateChanges` / `bundle.controlChanges` are ignored.
 * A genesis commit cannot be applied; genesis is regenerated from its inputs.
 *
 * Throws CorruptHistoryError; `state` is not modified.
 */
export function applyCommit(state: WorldState, bundle: CommitBundle): WorldState {
  const record = bundle.record;
  const commitNo = typeof record.commitNo === 'string' ? record.commitNo : '?';
  const corrupt = (msg: string): never => {
    throw new CorruptHistoryError(`commit ${commitNo}: ${msg}`, { commitNo });
  };
  try {
    if (!isIntString(record.commitNo)) return corrupt('commitNo is not an IntString');
    if (record.kind === 'genesis') return corrupt('a genesis commit is regenerated, not applied');
    if (BigInt(record.commitNo) !== state.commitNo + 1n) {
      return corrupt(`expected commitNo ${(state.commitNo + 1n).toString()}`);
    }
    if (!isHex64(bundle.prevHash) || bundle.prevHash !== state.logHead) {
      return corrupt('prevHash does not match the log head');
    }
    if (commitHashOf(bundle.prevHash, record) !== bundle.hash) return corrupt('commit hash mismatch');
    if (record.deltas.length !== bundle.deltas.length) return corrupt('delta count mismatch');
    if (record.tickBefore !== clockOf(state).tick) return corrupt('tickBefore does not match the clock');

    const draft = state.edit();
    for (let i = 0; i < bundle.deltas.length; i++) {
      const delta = bundle.deltas[i];
      if (delta === undefined || deltaDigestOf(delta) !== record.deltas[i]) {
        return corrupt(`delta ${String(i)} digest mismatch`);
      }
      for (const change of delta.changes) applyChange(draft, change, 'state', commitNo);
    }
    for (const change of record.control) applyChange(draft, change, 'control', commitNo);

    const built = draft.build();
    if (built.stateRoot !== record.stateRoot) return corrupt('stateRoot mismatch');
    if (built.controlRoot !== record.controlRoot) return corrupt('controlRoot mismatch');
    if (record.tickAfter !== clockOf(built).tick) return corrupt('tickAfter does not match the clock');
    if (record.rules !== rulesRowOf(built).rules) return corrupt('rules digest does not match the rules row');
    return built.withHead(BigInt(record.commitNo), bundle.hash);
  } catch (e) {
    if (e instanceof CanonError || e instanceof InvariantError) return corrupt(`malformed record (${e.message})`);
    throw e;
  }
}
