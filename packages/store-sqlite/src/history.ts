// HistorySource (architecture §5) over a world database.
import type { HistoryManifest, HistorySource, RecordedCommit, Snapshot } from '@mw/verify';
import type { ReadView } from './store.ts';

/**
 * The history of a world database as replay and verify read it. Bound to a
 * ReadView, so use it inside `withReadSnapshot`: every commit then comes from
 * the same committed boundary.
 *
 * Commits are fetched a page at a time as replay and verify walk forward; a
 * page is bounded by count and by the size of the stored records (see
 * ReadView.pageEnd), so the memory taken does not grow with the history, nor
 * with the size of single commits beyond one page budget.
 *
 * A database holds no snapshots of its own. Snapshots read from snapshot
 * files (and already checked to belong to this world) can be supplied by the
 * caller; they are served as they are and checked again by replay/verify
 * against the commit they claim to stand on.
 */
export class SqliteHistory implements HistorySource {
  readonly #view: ReadView;
  readonly #snapshots = new Map<bigint, Snapshot>();
  readonly #page = new Map<bigint, RecordedCommit>();
  #manifest: HistoryManifest | null = null;

  constructor(view: ReadView, snapshots: Iterable<Snapshot> = []) {
    this.#view = view;
    for (const s of snapshots) this.#snapshots.set(BigInt(s.commitNo), s);
  }

  manifest(): HistoryManifest {
    if (this.#manifest === null) {
      const m = this.#view.readManifest();
      this.#manifest = { worldId: m.worldId, seed: m.seed, params: m.params };
    }
    return this.#manifest;
  }

  lastCommitNo(): bigint | null {
    return this.#view.lastCommitNo();
  }

  commit(commitNo: bigint): RecordedCommit | undefined {
    if (commitNo < 0n) return undefined;
    let found = this.#page.get(commitNo);
    if (found === undefined) {
      const last = this.lastCommitNo();
      if (last === null || commitNo > last) return undefined;
      // replay and verify walk forward: fetch the next stretch in one query, bounded by count and size
      this.#page.clear();
      for (const c of this.#view.readCommits(commitNo, this.#view.pageEnd(commitNo, last))) {
        this.#page.set(BigInt(c.record.commitNo), { record: c.record, hash: c.hash, prevHash: c.prevHash, deltas: c.deltas });
      }
      found = this.#page.get(commitNo);
    }
    return found;
  }

  snapshotCommitNos(): readonly bigint[] {
    return [...this.#snapshots.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  snapshot(commitNo: bigint): Snapshot | undefined {
    return this.#snapshots.get(commitNo);
  }
}
