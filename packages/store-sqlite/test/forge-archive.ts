// Consistent forgeries of a published archive (the reviewer's E5 reproduction).
//
// The archive is rewritten so that every check short of re-evaluating the rules
// passes: deltas and their digests, the control diff, both roots, the commit
// chain, the tail snapshot, the manifest's head fields, every file length and
// digest, and manifest.sha256 are all recomputed. Only Verify can tell.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { H, canonicalize, compareUtf8 } from '@mw/canon';
import { commitHashOf, deltaDigestOf } from '@mw/core';
import type { CommitRecord, DeltaRecord } from '@mw/core';
import { MemoryHistory, replay, snapshotOf } from '@mw/verify';
import type { RecordedCommit } from '@mw/verify';
import { readCommitLines, readManifestJson, reseal, writeCommitLines } from './archive-tools.ts';

/**
 * Rewrite the LAST commit of the archive in `dir` so that it mints `amount`
 * grain for actor A out of nothing: one extra delta (caused by a job that never
 * existed), counters.deltaSeq bumped to match, everything re-sealed.
 * Returns A's balance before and after and the new log head.
 */
export function mintOnLastCommit(dir: string, amount = 1_000_000n): { before: string; after: string; logHead: string; commitNo: string } {
  const manifest = readManifestJson(dir);
  const lines = readCommitLines(dir);
  const world = manifest['world'];
  const history = new MemoryHistory({ worldId: world.worldId, seed: world.seed, params: world.params }, lines as unknown as RecordedCommit[]);
  const lastNo = BigInt(lines.length - 1);
  const before = replay(history, { atCommit: lastNo - 1n }).state;
  const last = lines[lines.length - 1]!;

  // the rows as the commit leaves them
  const draft = before.edit();
  const apply = (c: { table: never; key: never; after: Record<string, unknown> | null }): void => {
    if (c.after === null) draft.delete(c.table, c.key);
    else draft.put(c.table, c.key, c.after as never);
  };
  for (const d of last['deltas']) d.changes.forEach(apply);
  last['record'].control.forEach(apply);

  const balKey = ['A', 'grain'];
  const bal = draft.get('balance', balKey) as { qty: string };
  const minted = { ...bal, qty: (BigInt(bal.qty) + amount).toString() };
  const counters = draft.get('counters', 'counters') as { deltaSeq: string };
  const newSeq = (BigInt(counters.deltaSeq) + 1n).toString();
  last['deltas'] = [
    ...last['deltas'],
    {
      deltaSeq: newSeq,
      tick: last['record'].tickAfter,
      execIndex: '0',
      class: 'V',
      cause: { jobId: 'j/1/0', orderId: 'o/1', stage: '0' },
      rules: last['record'].rules,
      ops: [],
      changes: [{ table: 'balance', key: balKey, beforeHash: H('row', 'balance', balKey, bal), after: minted }],
      rng: [],
    },
  ];
  // control diff: counters.deltaSeq follows the extra delta (on top of whatever the commit already changed)
  const ctr = last['record'].control.find((c: { table: string }) => c.table === 'counters');
  const newCounters = { ...counters, deltaSeq: newSeq };
  if (ctr === undefined) last['record'].control.push({ table: 'counters', key: 'counters', beforeHash: H('row', 'counters', 'counters', counters), after: newCounters });
  else ctr.after = newCounters;
  last['record'].control.sort(
    (a: { table: string; key: unknown }, b: { table: string; key: unknown }) => compareUtf8(a.table, b.table) || compareUtf8(canonicalize(a.key), canonicalize(b.key)),
  );
  draft.put('counters', 'counters', newCounters as never);
  draft.put('balance', balKey, minted as never);
  const built = draft.build();
  last['record'].stateRoot = built.stateRoot;
  last['record'].controlRoot = built.controlRoot;
  last['record'].deltas = last['deltas'].map((d: DeltaRecord) => deltaDigestOf(d));
  last['hash'] = commitHashOf(last['prevHash'], last['record'] as CommitRecord);
  const forged = built.withHead(lastNo, last['hash']);

  writeCommitLines(dir, lines);
  const snapshot = { schema: 'mw-snapshot-v1', worldId: world.worldId, lineageId: world.lineageId, genesisHash: world.genesisHash, ...snapshotOf(forged) };
  writeFileSync(join(dir, `snapshots/${lastNo.toString()}.json`), `${canonicalize(snapshot)}\n`);
  const head = forged.head();
  reseal(dir, (m) => {
    m['lastDelta'] = head.lastDelta;
    m['stateRoot'] = head.stateRoot;
    m['controlRoot'] = head.controlRoot;
    m['logHead'] = head.logHead;
  });
  return { before: bal.qty, after: minted.qty, logHead: head.logHead, commitNo: lastNo.toString() };
}
