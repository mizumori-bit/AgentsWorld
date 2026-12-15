import type { Row } from './types.ts';

// The decision rule of an organisation (phase3-rules-m2 §6.3) and the derived schedule of the organisation phase
// (phase3-rules-m2 §3, §6; implementation notes like phase3-rules-m1b §7): when each live organisation next needs
// the phase. Pure functions of the rows, so that a state rebuilt from its rows has the same indexes.

/**
 * The decision §6.3 gives an open proposal now, from the votes of the current members only: under "head", the
 * head's yes passes and its no rejects; under "majority", 2y > n passes and 2x ≥ n rejects (n members, y yes and
 * x no among them). null: still open.
 */
export function decide(org: Row, proposal: Row): 'passed' | 'rejected' | null {
  const members = membersOf(org);
  const votes = (proposal['votes'] ?? {}) as Record<string, unknown>;
  const charter = (org['charter'] ?? {}) as Record<string, unknown>;
  if (charter['decision'] === 'head') {
    const head = org['head'];
    if (typeof head !== 'string') return null;
    const v = Object.hasOwn(votes, head) ? votes[head] : undefined;
    return v === 'yes' ? 'passed' : v === 'no' ? 'rejected' : null;
  }
  const n = BigInt(members.length);
  // §12: an organisation without members rejects nothing by votes; its open proposals run until they expire
  if (n === 0n) return null;
  let y = 0n;
  let x = 0n;
  for (const m of members) {
    const v = Object.hasOwn(votes, m) ? votes[m] : undefined;
    if (v === 'yes') y += 1n;
    else if (v === 'no') x += 1n;
  }
  if (2n * y > n) return 'passed';
  if (2n * x >= n) return 'rejected';
  return null;
}

/** The members' actorIds of an org row, in the order of `members`. */
export function membersOf(org: Row): readonly string[] {
  const members = org['members'];
  if (!Array.isArray(members)) return [];
  return members.map((m) => { const a = (m as Record<string, unknown>)['actor']; return typeof a === 'string' ? a : ''; });
}

/** True for an org row the organisation phase still looks at (status founding or active, string key). */
export function isLiveOrg(key: unknown, row: Row): key is string {
  const status = row['status'];
  return typeof key === 'string' && (status === 'founding' || status === 'active');
}

/** True for a proposal row that is still open or passed (not yet executed or failed). */
export function isLiveProposal(row: Row): boolean {
  return row['status'] === 'open' || row['status'] === 'passed';
}

/**
 * The first tick T at which the organisation phase can change the live organisation `org` (0n: the next tick),
 * given its live proposals and, per member, the tick its body ends (0n for a member that is no longer a live
 * body). By §6: founding acts at once; an active organisation acts at once for a passed proposal or an open one
 * its members' votes already decide, at a member's body end (§6.2), at an open proposal's closeTick (§6.3) and at
 * a standing payment's nextTick (§6.5). null: nothing can change it until somebody acts. A row the rules could
 * not have written is looked at at once.
 */
export function orgDueOf(org: Row, proposals: readonly Row[], memberEnd: (actorId: string) => bigint): bigint | null {
  try {
    if (org['status'] === 'founding') return 0n;
    let due: bigint | null = null;
    const at = (t: bigint): void => {
      if (due === null || t < due) due = t;
    };
    for (const m of membersOf(org)) at(memberEnd(m));
    for (const p of proposals) {
      if (p['status'] === 'passed') at(0n);
      else if (p['status'] === 'open') {
        if (decide(org, p) !== null) at(0n);
        else at(BigInt(p['closeTick'] as string));
      }
    }
    const wages = org['wages'];
    if (Array.isArray(wages)) for (const w of wages) at(BigInt((w as Record<string, unknown>)['nextTick'] as string));
    return due;
  } catch {
    return 0n;
  }
}
