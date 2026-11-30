import { isIntString } from '@mw/canon';
import {
  CorruptHistoryError,
  ZERO_HASH,
  applyCommit,
  commitHashOf,
  defaultRegistry,
  genesis,
  makeEnv,
  paramsDigestOf,
  validateParams,
} from '@mw/core';
import type { Head, WorldState } from '@mw/core';
import { HistoryRangeError, asBundle, restoreSnapshot } from './history.ts';
import type { HistorySource, RecordedCommit } from './history.ts';

/** A commit number given as bigint or IntString. */
export type CommitNo = bigint | string;

/**
 * Where to stop:
 *  - `atCommit(k)`: the exact point after commit k (includes accepted-but-unexecuted units);
 *  - `atTick(T)`: the end of the tick commit that first established tick T (0 = Genesis);
 *    units accepted after that commit are not included;
 *  - `resume`: the last recorded commit.
 */
export type ReplayTarget =
  | { readonly atCommit: CommitNo }
  | { readonly atTick: CommitNo }
  | { readonly resume: true };

export type ReplayOptions = ReplayTarget & {
  /** Start from the snapshot taken at this commit instead of regenerating Genesis. */
  readonly fromSnapshot?: CommitNo;
};

export type ReplayResult = {
  readonly state: WorldState;
  readonly head: Head;
  /** Commit the returned state stands at. */
  readonly commitNo: string;
  readonly basis: 'genesis' | 'snapshot';
  /** Commit the replay started from: "0" for Genesis, else the snapshot's commit. */
  readonly startCommitNo: string;
  /** Number of commits applied on top of the starting point. */
  readonly appliedCommits: string;
};

export function toCommitNo(v: CommitNo, what: string): bigint {
  if (typeof v === 'bigint') {
    if (v < 0n) throw new HistoryRangeError(`${what} must not be negative`);
    return v;
  }
  if (!isIntString(v)) throw new HistoryRangeError(`${what} must be a non-negative integer`);
  return BigInt(v);
}

/**
 * The starting state of a replay or verification: a checked snapshot, or
 * Genesis regenerated from the manifest and compared with recorded commit 0.
 * Generation uses generator g1 only; no rule of the world is evaluated.
 */
export function startingState(
  source: HistorySource,
  fromSnapshot: bigint | null,
): { state: WorldState; basis: 'genesis' | 'snapshot'; start: bigint } {
  if (fromSnapshot !== null) {
    const snapshot = source.snapshot(fromSnapshot);
    if (snapshot === undefined) throw new HistoryRangeError(`the source has no snapshot at commit ${fromSnapshot.toString()}`);
    if (snapshot.commitNo !== fromSnapshot.toString()) {
      throw new CorruptHistoryError(`snapshot ${fromSnapshot.toString()}: it says it was taken at commit ${snapshot.commitNo}`, {
        commitNo: fromSnapshot.toString(),
      });
    }
    const state = restoreSnapshot(snapshot);
    // world attribution: when the source also holds that commit, the snapshot must sit on it
    const anchor = source.commit(fromSnapshot);
    if (anchor !== undefined && anchor.hash !== state.logHead) {
      throw new CorruptHistoryError(`snapshot ${snapshot.commitNo}: its log head is not the hash of commit ${snapshot.commitNo}`, {
        commitNo: snapshot.commitNo,
      });
    }
    if (state.get('rules', 'rules')?.params !== paramsDigestOf(validateParams(source.manifest().params))) {
      throw new CorruptHistoryError(`snapshot ${snapshot.commitNo}: it was not generated from the manifest params`, {
        commitNo: snapshot.commitNo,
        table: 'rules',
        key: 'rules',
      });
    }
    return { state, basis: 'snapshot', start: fromSnapshot };
  }

  const manifest = source.manifest();
  const generated = genesis(makeEnv(manifest.seed, manifest.params, defaultRegistry()));
  const recorded = source.commit(0n);
  if (recorded === undefined) throw new CorruptHistoryError('commit 0: the source does not hold the genesis commit', { commitNo: '0' });
  checkGenesisAnchor(recorded, generated.commit.hash);
  return { state: generated.state, basis: 'genesis', start: 0n };
}

function checkGenesisAnchor(recorded: RecordedCommit, generatedHash: string): void {
  const corrupt = (msg: string): never => {
    throw new CorruptHistoryError(`commit 0: ${msg}`, { commitNo: '0' });
  };
  if (recorded.prevHash !== ZERO_HASH) corrupt('prevHash of the genesis commit must be 64 zeros');
  if (recorded.hash !== generatedHash) corrupt('the recorded genesis is not the one generated from the manifest seed and params');
  let rehashed: string;
  try {
    rehashed = commitHashOf(recorded.prevHash, recorded.record);
  } catch {
    return corrupt('malformed genesis record');
  }
  if (rehashed !== recorded.hash) corrupt('commit hash mismatch');
  if (recorded.deltas.length !== 0) corrupt('the genesis commit carries deltas');
}

/**
 * The last point the source can reach: its last commit, or the starting
 * snapshot when that lies beyond every recorded commit (a snapshot-only source).
 */
export function lastPoint(source: HistorySource, fromSnapshot: bigint | null): bigint {
  const lastCommit = source.lastCommitNo();
  if (lastCommit === null) {
    if (fromSnapshot === null) throw new HistoryRangeError('the source holds no commit');
    return fromSnapshot;
  }
  return fromSnapshot !== null && fromSnapshot > lastCommit ? fromSnapshot : lastCommit;
}

function nextCommit(source: HistorySource, commitNo: bigint): RecordedCommit {
  const commit = source.commit(commitNo);
  if (commit === undefined) {
    throw new CorruptHistoryError(`commit ${commitNo.toString()}: missing from the source (the history has a gap)`, {
      commitNo: commitNo.toString(),
    });
  }
  return commit;
}

/**
 * Replay (architecture §5): start from regenerated Genesis or a checked
 * snapshot and fold `applyCommit` over the recorded commits up to the target.
 * Every before-image, both roots and the commit chain are checked; no rule is
 * evaluated and no decision provider exists on this path.
 *
 * Throws CorruptHistoryError (with commit, table and key where known) for a
 * broken history, HistoryRangeError when the target is outside the source.
 */
export function replay(source: HistorySource, options: ReplayOptions): ReplayResult {
  const fromSnapshot = options.fromSnapshot === undefined ? null : toCommitNo(options.fromSnapshot, 'fromSnapshot');
  const last = lastPoint(source, fromSnapshot);
  const started = startingState(source, fromSnapshot);
  let state = started.state;
  let at = started.start;
  let applied = 0n;

  const step = (): RecordedCommit => {
    const commit = nextCommit(source, at + 1n);
    state = applyCommit(state, asBundle(commit));
    at += 1n;
    applied += 1n;
    return commit;
  };

  if ('atTick' in options) {
    const T = toCommitNo(options.atTick, 'atTick');
    const startTick = BigInt(state.head().tick);
    let reached: boolean;
    if (started.basis === 'genesis') {
      reached = T === 0n;
    } else {
      // a snapshot is a valid start only if it is not already past the point "end of the commit that established T"
      const anchor = source.commit(at);
      const isEstablishingCommit =
        anchor !== undefined && anchor.record.kind === (at === 0n ? 'genesis' : 'tick') && anchor.record.tickAfter === T.toString();
      if (startTick > T || (startTick === T && !isEstablishingCommit)) {
        throw new HistoryRangeError(`the snapshot at commit ${at.toString()} is already past the end of tick ${T.toString()}`);
      }
      reached = startTick === T;
    }
    while (!reached) {
      if (at >= last) throw new HistoryRangeError(`tick ${T.toString()} is not established by any recorded commit`);
      const commit = step();
      reached = commit.record.kind === 'tick' && commit.record.tickAfter === T.toString();
    }
  } else {
    const target = 'atCommit' in options ? toCommitNo(options.atCommit, 'atCommit') : last;
    if (target > last) throw new HistoryRangeError(`commit ${target.toString()} is beyond the last commit ${last.toString()}`);
    if (target < at) throw new HistoryRangeError(`commit ${target.toString()} is before the starting snapshot at commit ${at.toString()}`);
    while (at < target) step();
  }

  return {
    state,
    head: state.head(),
    commitNo: at.toString(),
    basis: started.basis,
    startCommitNo: started.start.toString(),
    appliedCommits: applied.toString(),
  };
}
