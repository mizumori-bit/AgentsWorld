// Test tooling for building tampered and forged histories.
//
// A "forged" commit here is one that is internally consistent — delta digests,
// control diff, both roots and the commit chain are all recomputed — but that
// the rules would never have produced. Replay must accept such a history
// (it evaluates no rule); Verify must reject it.
import { commitHashOf, deltaDigestOf } from '../../core/src/index.ts';
import type { CommitBundle, CommitRecord, DeltaRecord, Key, Row, RowChange, TableName, WorldParams, WorldState } from '../../core/src/index.ts';
import { G1_PARAMS, G1_SEED, WORLD_ID } from '../../core/test/helpers.ts';
import type { World } from '../../core/test/helpers.ts';
import { MemoryHistory, snapshotOf } from '../src/index.ts';
import type { RecordedCommit, Snapshot } from '../src/index.ts';

// Writable, loosely typed mirrors of the record types.
export type LooseRow = Record<string, unknown>;
export type LooseChange = { table: TableName; key: Key; before: LooseRow | null; after: LooseRow | null };
export type LooseDelta = {
  deltaSeq: string;
  tick: string;
  execIndex: string;
  class: string;
  cause: { jobId: string; orderId: string | null; stage: string | null };
  rules: string;
  ops: LooseRow[];
  changes: LooseChange[];
  rng: unknown[];
};
export type LooseRecord = {
  commitNo: string;
  kind: string;
  tickBefore: string;
  tickAfter: string;
  cutoff: string;
  input: Record<string, any> | null;
  executed: { jobId: string; outcome: string; reason: string | null; deltaSeq: string | null }[];
  deltas: string[];
  control: LooseChange[];
  stateRoot: string;
  controlRoot: string;
  rules: string;
};
export type LooseCommit = { record: LooseRecord; hash: string; prevHash: string; deltas: LooseDelta[] };

/** A deep, writable copy of a recorded commit. */
export const loose = (commit: RecordedCommit): LooseCommit => JSON.parse(JSON.stringify({ record: commit.record, hash: commit.hash, prevHash: commit.prevHash, deltas: commit.deltas })) as LooseCommit;

export const asRecorded = (commit: LooseCommit): RecordedCommit => commit as unknown as RecordedCommit;

/** Recompute the delta digests and the commit hash of a tampered commit (roots are left as they are). */
export function reseal(commit: LooseCommit, prevHash: string = commit.prevHash): LooseCommit {
  commit.record.deltas = commit.deltas.map((d) => deltaDigestOf(d as unknown as DeltaRecord));
  commit.prevHash = prevHash;
  commit.hash = commitHashOf(prevHash, commit.record as unknown as CommitRecord);
  return commit;
}

/**
 * Put a commit on top of `base` so that it is fully consistent with it: every
 * after-image is applied (before-images are kept from the template and NOT checked), both roots, the
 * delta digests, commitNo, prevHash and the hash are recomputed.
 */
export function forgeOn(base: WorldState, template: LooseCommit): { commit: LooseCommit; state: WorldState } {
  const commit = JSON.parse(JSON.stringify(template)) as LooseCommit;
  const draft = base.edit();
  const apply = (change: LooseChange): void => {
    if (change.after === null) draft.delete(change.table, change.key);
    else draft.put(change.table, change.key, JSON.parse(JSON.stringify(change.after)) as never);
  };
  for (const delta of commit.deltas) delta.changes.forEach(apply);
  commit.record.control.forEach(apply);
  const built = draft.build();
  commit.record.commitNo = (base.commitNo + 1n).toString();
  commit.record.stateRoot = built.stateRoot;
  commit.record.controlRoot = built.controlRoot;
  reseal(commit, base.logHead);
  return { commit, state: built.withHead(base.commitNo + 1n, commit.hash) };
}

/** Re-chain recorded commits on top of a (forged) state, fixing hashes and, optionally, roots. */
export function rechain(base: WorldState, commits: readonly RecordedCommit[], fixRoots: boolean): { commits: LooseCommit[]; state: WorldState } {
  const out: LooseCommit[] = [];
  let state = base;
  for (const original of commits) {
    const forged = forgeOn(state, loose(original));
    if (!fixRoots) {
      forged.commit.record.stateRoot = original.record.stateRoot;
      forged.commit.record.controlRoot = original.record.controlRoot;
      reseal(forged.commit, state.logHead);
      state = forged.state.withHead(forged.state.commitNo, forged.commit.hash);
    } else {
      state = forged.state;
    }
    out.push(forged.commit);
  }
  return { commits: out, state };
}

export const MANIFEST = { worldId: WORLD_ID, seed: G1_SEED, params: G1_PARAMS } as const;

/** The recorded history of a test world as a HistorySource. */
export function historyOf(
  w: { readonly commits: readonly CommitBundle[]; readonly env: { readonly seed: string; readonly params: WorldParams } },
  snapshots: readonly Snapshot[] = [],
  worldId: string = WORLD_ID,
): MemoryHistory {
  return new MemoryHistory({ worldId, seed: w.env.seed, params: w.env.params }, w.commits, snapshots);
}

/** The states of a world after each of its commits, obtained by re-driving it with `step`. */
export class Recorder {
  readonly states: WorldState[];
  readonly #world: World;

  constructor(world: World) {
    this.#world = world;
    this.states = [world.state];
  }

  /** Run something on the world and record the state after every commit it produced. */
  run(action: (w: World) => void): this {
    const before = this.#world.commits.length;
    action(this.#world);
    // every commit corresponds to exactly one state transition; World keeps only the last state,
    // so intermediate states are recovered by the caller driving one commit at a time
    if (this.#world.commits.length - before > 1) throw new Error('Recorder.run: drive one commit at a time');
    if (this.#world.commits.length > before) this.states.push(this.#world.state);
    return this;
  }

  snapshotAt(commitNo: number): Snapshot {
    return snapshotOf(this.states[commitNo]!);
  }
}

export type { RowChange, Row };
