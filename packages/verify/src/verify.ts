import { H, canonicalize, compareUtf8 } from '@mw/canon';
import {
  CorruptHistoryError,
  InvalidParamsError,
  UnsupportedVersionError,
  accept,
  adoptDecision,
  genOfParams,
  generatorOf,
  genesis,
  incarnate,
  makeWorldEnv,
  paramsDigestOf,
  switchRules,
  tick,
} from '@mw/core';
import type { CommitBundle, DeltaRecord, Head, Key, RowChange, RuleRegistry, TableName, WorldEnv, WorldState } from '@mw/core';
import { HistoryRangeError, IMPLEMENTED_GENERATORS, c1OrNull, checkSnapshotAnchor, foreignGenerator, restoreSnapshot } from './history.ts';
import type { HistorySource, RecordedCommit } from './history.ts';
import { lastPoint, toCommitNo } from './replay.ts';
import type { CommitNo } from './replay.ts';

export type VerifyOptions = {
  /** Last commit to verify (default: the last recorded commit). */
  readonly throughCommit?: CommitNo;
  /** Start from the snapshot at this commit, taken as a trusted boundary, instead of Genesis. */
  readonly fromSnapshot?: CommitNo;
};

/**
 * `genesis`: every commit from Genesis on was independently re-evaluated.
 * `trusted-boundary`: verification started at a snapshot that was taken on
 * trust; nothing before it was verified.
 */
export type VerifyBasis = 'genesis' | 'trusted-boundary';

export type VerifyMismatch = {
  /** First commit at which the recorded history and the re-evaluation disagree. */
  readonly commitNo: string;
  /** Recorded kind of that commit (null when it cannot be read). */
  readonly kind: string | null;
  /**
   * What disagreed:
   *  - `snapshot` / `manifest` / `missing`: the starting point or the commit itself is unusable;
   *  - `reexecution`: the recorded input does not lead to a commit under the rules (or the kind is unknown);
   *  - `delta`: a delta (state change) differs;
   *  - `control`: a control-domain change differs;
   *  - `record`: another field of the commit record differs;
   *  - `hash`: only the chain hashes differ.
   */
  readonly what: 'snapshot' | 'manifest' | 'missing' | 'reexecution' | 'delta' | 'control' | 'record' | 'hash';
  /** Record or delta field that differs, where one can be named. */
  readonly field: string | null;
  /** Local key of the first differing row, where the difference is a row. */
  readonly table: TableName | null;
  readonly key: Key | null;
  readonly detail: string;
};

type Common = {
  readonly basis: VerifyBasis;
  /** Commit of the trusted snapshot when `basis` is "trusted-boundary", else null. */
  readonly trustedBoundary: string | null;
  /** Human-readable statement of what the result does and does not cover. */
  readonly scope: string;
  /** Number of commits whose re-evaluation matched the record (Genesis counts when verified). */
  readonly verifiedCommits: string;
};

export type VerifyResult =
  | (Common & { readonly ok: true; readonly code: 'VERIFIED'; readonly throughCommit: string; readonly head: Head })
  | (Common & { readonly ok: false; readonly code: 'CORRUPT_HISTORY'; readonly mismatch: VerifyMismatch })
  | (Common & {
      readonly ok: false;
      readonly code: 'UNSUPPORTED_VERSION';
      /** The rule bundle digest that is not registered. */
      readonly digest: string;
      /** First commit that needs it. */
      readonly commitNo: string;
      readonly detail: string;
    });

type Produced = { readonly state: WorldState; readonly commit: CommitBundle };
type Reexecution =
  | { readonly kind: 'ok'; readonly produced: Produced }
  | {
      readonly kind: 'rejected';
      readonly detail: string;
      readonly table: TableName | null;
      readonly key: Key | null;
      /** Record field the recorded input was taken from. */
      readonly field: 'input' | 'control';
    }
  | { readonly kind: 'unsupported'; readonly digest: string; readonly detail: string };

function isRecordObject(v: unknown): v is { readonly [k: string]: unknown } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The change items of an accept commit's control diff that create an inbox
 * row (`before: null`, an after-image): profile §8.2 says the accepted
 * body travels in exactly one of them. Null when the diff is not a list.
 */
function newInboxRows(control: unknown): RowChange[] | null {
  if (!Array.isArray(control)) return null;
  return (control as readonly unknown[]).filter(
    (c): c is RowChange => isRecordObject(c) && c['table'] === 'inbox' && c['before'] === null && c['after'] !== null && c['after'] !== undefined,
  );
}

/** Re-execute one recorded commit from its recorded input on the verifier's own state. */
function reexecute(state: WorldState, env: WorldEnv, worldId: string, recorded: RecordedCommit): Reexecution {
  const rejected = (detail: string, table: TableName | null = null, key: Key | null = null, field: 'input' | 'control' = 'input'): Reexecution => ({
    kind: 'rejected',
    detail,
    table,
    key,
    field,
  });
  const record = recorded.record;
  const input: unknown = record.input;
  switch (record.kind) {
    case 'accept': {
      // profile §8.2: input = {principalId, payloadDigest}; the body is the after-image of the one new inbox row
      if (!isRecordObject(input) || typeof input['principalId'] !== 'string') return rejected('accept commit without a principal');
      const principalId = input['principalId'];
      const payloadDigest = input['payloadDigest'];
      if (typeof payloadDigest !== 'string') return rejected('accept commit without a payload digest');
      const created = newInboxRows(record.control);
      if (created === null) return rejected('the recorded control diff is not a list', null, null, 'control');
      const carrier = created[0];
      if (carrier === undefined) return rejected('the accept commit creates no inbox row, so it records no accepted body', 'inbox', null, 'control');
      const extra = created[1];
      if (extra !== undefined) {
        return rejected(`the accept commit creates ${String(created.length)} inbox rows; an acceptance creates exactly one`, 'inbox', extra.key, 'control');
      }
      const after: unknown = carrier.after;
      const body: unknown = isRecordObject(after) ? after['body'] : undefined;
      const bodyText = body === undefined ? null : c1OrNull(body);
      if (bodyText === null) return rejected('the new inbox row carries no body that is a C1 value', 'inbox', carrier.key, 'control');
      if (H('request-v1', body) !== payloadDigest) {
        return rejected('the body carried by the new inbox row does not hash to input.payloadDigest', 'inbox', carrier.key, 'input');
      }
      const result = accept(state, env, principalId, bodyText);
      if (result.code === 'ACCEPTED') return { kind: 'ok', produced: { state: result.state, commit: result.commit } };
      const unitKey = isRecordObject(body) && typeof body['key'] === 'string' ? [principalId, body['key']] : null;
      return rejected(`the rules answer ${result.code} to the recorded input, they do not accept it`, 'inbox', unitKey);
    }
    case 'tick': {
      if (input !== null) return rejected('a tick commit must not carry an input');
      return { kind: 'ok', produced: tick(state, env) };
    }
    case 'rules': {
      if (!isRecordObject(input) || typeof input['rules'] !== 'string') return rejected('rules commit without a target digest');
      const result = switchRules(state, env, input['rules']);
      if (result.code === 'RULES_SWITCHED') return { kind: 'ok', produced: { state: result.state, commit: result.commit } };
      if (result.code === 'UNSUPPORTED_VERSION') return { kind: 'unsupported', digest: input['rules'], detail: result.detail };
      return rejected(`switching rules here is ${result.code}`, 'rules', 'rules');
    }
    case 'decision': {
      if (!isRecordObject(input)) return rejected('decision commit without an input');
      const body = c1OrNull(input['payload']);
      if (body === null) return rejected('the recorded adoption envelope is not a C1 value');
      const result = adoptDecision(state, env, worldId, body);
      if (result.code === 'ADOPTED') return { kind: 'ok', produced: { state: result.state, commit: result.commit } };
      const payload = input['payload'];
      const request = isRecordObject(payload) ? payload['request'] : undefined;
      const requestId = isRecordObject(request) && typeof request['requestId'] === 'string' ? request['requestId'] : null;
      return rejected(`the recorded adoption is ${result.code} (${result.detail})`, 'decision', requestId);
    }
    case 'incarnate': {
      // phase2-rules-m1 §5: input = {principalId, settlementId}
      if (!isRecordObject(input) || typeof input['principalId'] !== 'string' || typeof input['settlementId'] !== 'string') {
        return rejected('incarnate commit without a principal and a settlement');
      }
      const result = incarnate(state, env, input['principalId'], input['settlementId']);
      if (result.code === 'INCARNATED') return { kind: 'ok', produced: { state: result.state, commit: result.commit } };
      return rejected(`the rules answer ${result.code} to the recorded incarnation`, 'muse', null);
    }
    case 'genesis':
      return rejected('a genesis commit can only be commit 0');
    default:
      return rejected(`unknown commit kind ${String(record.kind)}`);
  }
}

type ChangeMap = Map<string, { readonly change: RowChange; readonly text: string | null }>;

function indexChanges(changes: readonly RowChange[]): ChangeMap {
  const out: ChangeMap = new Map();
  for (const change of changes) {
    const keyText = c1OrNull(change.key) ?? '?';
    out.set(`${change.table} ${keyText}`, { change, text: c1OrNull(change) });
  }
  return out;
}

function firstChange(delta: DeltaRecord | undefined): RowChange | null {
  const changes: unknown = delta?.changes;
  if (!Array.isArray(changes)) return null;
  return (changes as readonly RowChange[])[0] ?? null;
}

/** First row (in table, then key order) on which two change lists disagree. */
function firstChangeDifference(recorded: readonly RowChange[], produced: readonly RowChange[]): RowChange | null {
  const a = indexChanges(recorded);
  const b = indexChanges(produced);
  const ids = [...new Set([...a.keys(), ...b.keys()])].sort(compareUtf8);
  for (const id of ids) {
    const x = a.get(id);
    const y = b.get(id);
    if (x === undefined || y === undefined) return (x ?? y)?.change ?? null;
    if (x.text === null || x.text !== y.text) return x.change;
  }
  return null;
}

const RECORD_FIELDS = [
  'commitNo',
  'kind',
  'tickBefore',
  'tickAfter',
  'cutoff',
  'input',
  'executed',
  'deltas',
  'stateRoot',
  'controlRoot',
  'rules',
] as const;

const DELTA_FIELDS = ['deltaSeq', 'tick', 'execIndex', 'class', 'cause', 'rules', 'ops', 'rng'] as const;

/**
 * Compare a recorded commit with the one the verifier produced. Returns null
 * when they are identical, else the most local description of the first
 * difference: a delta row, then a control row, then a record field, then the hashes.
 */
export function diffCommit(recorded: RecordedCommit, produced: CommitBundle): VerifyMismatch | null {
  const commitNo = produced.record.commitNo;
  const kind = typeof recorded.record.kind === 'string' ? recorded.record.kind : null;
  const mismatch = (
    what: VerifyMismatch['what'],
    field: string | null,
    detail: string,
    row: RowChange | null = null,
  ): VerifyMismatch => ({ commitNo, kind, what, field, table: row?.table ?? null, key: row?.key ?? null, detail });

  const recordedText = c1OrNull(recorded.record);
  const sameRecord = recordedText !== null && recordedText === canonicalize(produced.record);
  const sameDeltas =
    recorded.deltas.length === produced.deltas.length &&
    recorded.deltas.every((d, i) => {
      const text = c1OrNull(d);
      return text !== null && text === canonicalize(produced.deltas[i]);
    });
  if (sameRecord && sameDeltas && recorded.hash === produced.hash && recorded.prevHash === produced.prevHash) return null;

  // 1. deltas (state rows)
  const deltaCount = recorded.deltas.length > produced.deltas.length ? recorded.deltas.length : produced.deltas.length;
  for (let i = 0; i < deltaCount; i++) {
    const r: DeltaRecord | undefined = recorded.deltas[i];
    const p: DeltaRecord | undefined = produced.deltas[i];
    const where = `deltas[${i.toString()}]`;
    if (r === undefined || p === undefined) {
      const row = firstChange(r ?? p);
      return mismatch(
        'delta',
        where,
        r === undefined
          ? 'the rules produce a delta here that the record does not contain'
          : 'the record contains a delta that the rules do not produce',
        row,
      );
    }
    const rText = c1OrNull(r);
    if (rText !== null && rText === canonicalize(p)) continue;
    const row = Array.isArray(r.changes) ? firstChangeDifference(r.changes, p.changes) : null;
    if (row !== null) return mismatch('delta', `${where}.changes`, 'a recorded state change is not what the rules produce', row);
    for (const f of DELTA_FIELDS) {
      const text = c1OrNull(r[f]);
      if (text === null || text !== canonicalize(p[f])) return mismatch('delta', `${where}.${f}`, `recorded ${f} differs from the re-evaluation`);
    }
    return mismatch('delta', where, 'the recorded delta differs from the re-evaluation');
  }

  // 2. control rows
  if (Array.isArray(recorded.record.control)) {
    const row = firstChangeDifference(recorded.record.control, produced.record.control);
    if (row !== null) return mismatch('control', 'control', 'a recorded control change is not what the rules produce', row);
  } else {
    return mismatch('record', 'control', 'the recorded control diff is not a list');
  }

  // 3. remaining record fields
  for (const f of RECORD_FIELDS) {
    const text = c1OrNull(recorded.record[f]);
    if (text === null || text !== canonicalize(produced.record[f])) {
      return mismatch('record', f, `recorded ${f} differs from the re-evaluation`);
    }
  }
  if (!sameRecord) return mismatch('record', null, 'the recorded commit record has unknown or malformed fields');

  // 4. chain
  if (recorded.prevHash !== produced.prevHash) return mismatch('hash', 'prevHash', 'prevHash does not continue the verified chain');
  return mismatch('hash', 'hash', 'the recorded commit hash is not the hash of the record');
}

function scopeOf(basis: VerifyBasis, boundary: string | null): string {
  return basis === 'genesis'
    ? 'full history: Genesis regenerated from seed and params, every later commit re-evaluated'
    : `from trusted boundary: started at the snapshot of commit ${boundary ?? '?'}, which was taken on trust; nothing before it was verified`;
}

/**
 * Verify (architecture §5): independent re-evaluation of a recorded history.
 *
 * Genesis is regenerated from the manifest and compared with commit 0. Every
 * later commit is re-executed from its recorded input on the verifier's own
 * running state — accept → `core.accept` on C1(body) of the one new inbox row
 * of its control diff, after checking H("request-v1", body) against
 * `input.payloadDigest` (profile §8.2); tick → `core.tick`; rules →
 * `switchRules`; decision → `adoptDecision` — and the commit this produces
 * (hash, record, deltas) is compared with the recorded one. A history whose
 * before- and after-images, roots and hashes are all mutually consistent but
 * which the rules would not have produced is reported at its first such commit.
 *
 * A history made by another generator version (profile §13.3: a v1 world) is
 * UNSUPPORTED_VERSION naming that generator digest.
 *
 * Adopted decisions are read from their `decision` commits; no decision
 * provider is called (this package does not depend on any).
 *
 * With `fromSnapshot`, verification starts at that snapshot as a trusted
 * boundary and the result says so (`basis: "trusted-boundary"`).
 *
 * Returns a result for every outcome of the history itself; throws
 * HistoryRangeError only when the requested range is not in the source.
 */
export function verify(source: HistorySource, registry: RuleRegistry, options: VerifyOptions = {}): VerifyResult {
  const fromSnapshot = options.fromSnapshot === undefined ? null : toCommitNo(options.fromSnapshot, 'fromSnapshot');
  const last = lastPoint(source, fromSnapshot);
  const through = options.throughCommit === undefined ? last : toCommitNo(options.throughCommit, 'throughCommit');
  if (through > last) throw new HistoryRangeError(`commit ${through.toString()} is beyond the last commit ${last.toString()}`);
  if (fromSnapshot !== null && fromSnapshot > through) {
    throw new HistoryRangeError(`snapshot commit ${fromSnapshot.toString()} is beyond the requested end ${through.toString()}`);
  }

  const basis: VerifyBasis = fromSnapshot === null ? 'genesis' : 'trusted-boundary';
  const trustedBoundary = fromSnapshot === null ? null : fromSnapshot.toString();
  let verified = 0n;
  const common = (): Common => ({ basis, trustedBoundary, scope: scopeOf(basis, trustedBoundary), verifiedCommits: verified.toString() });
  const corrupt = (mismatch: VerifyMismatch): VerifyResult => ({ ...common(), ok: false, code: 'CORRUPT_HISTORY', mismatch });
  const unsupported = (digest: string, commitNo: bigint, detail: string): VerifyResult => ({
    ...common(),
    ok: false,
    code: 'UNSUPPORTED_VERSION',
    digest,
    commitNo: commitNo.toString(),
    detail,
  });
  const startMismatch = (what: 'snapshot' | 'manifest' | 'missing', commitNo: bigint, detail: string): VerifyResult =>
    corrupt({ commitNo: commitNo.toString(), kind: null, what, field: null, table: null, key: null, detail });

  // a history made by another generator version (a profile v1 world, say) cannot be evaluated by this build
  const foreign = foreignGenerator(source, fromSnapshot);
  if (foreign !== null) {
    return unsupported(foreign, fromSnapshot ?? 0n, `the history was generated by generator digest ${foreign}; this build implements ${IMPLEMENTED_GENERATORS}`);
  }

  const manifest = source.manifest();
  let env: WorldEnv;
  try {
    env = makeWorldEnv(manifest.seed, manifest.params, registry);
  } catch (e) {
    if (e instanceof InvalidParamsError) return startMismatch('manifest', 0n, e.message);
    throw e;
  }
  const generator = generatorOf(genOfParams(env.params));

  // --- starting point ---
  let state: WorldState;
  let at: bigint;
  if (fromSnapshot === null) {
    // the bundle the generator's worlds are generated under: r2 version 1 for g1, r14 version 1 for g2 version 10
    if (generator === undefined || !registry.hasFor(generator.digest, generator.initialRules)) {
      const initial = generator?.initialRules ?? genOfParams(env.params);
      const bundle = generator?.name === 'g2' ? 'r14 version 1' : 'r2 version 1';
      return unsupported(initial, 0n, `the world was generated under rule bundle ${bundle}, which is not registered`);
    }
    let generated: ReturnType<typeof genesis>;
    try {
      generated = genesis(env);
    } catch (e) {
      // e.g. a g2 seed for which the settlements cannot be placed: the manifest names no world
      if (e instanceof InvalidParamsError) return startMismatch('manifest', 0n, e.message);
      throw e;
    }
    const recorded = source.commit(0n);
    if (recorded === undefined) return startMismatch('missing', 0n, 'the source does not hold the genesis commit');
    const difference = diffCommit(recorded, generated.commit);
    if (difference !== null) return corrupt(difference);
    state = generated.state;
    at = 0n;
    verified = 1n;
  } else {
    const snapshot = source.snapshot(fromSnapshot);
    if (snapshot === undefined) throw new HistoryRangeError(`the source has no snapshot at commit ${fromSnapshot.toString()}`);
    try {
      if (snapshot.commitNo !== fromSnapshot.toString()) {
        throw new CorruptHistoryError(`snapshot says it was taken at commit ${snapshot.commitNo}`);
      }
      state = restoreSnapshot(snapshot);
    } catch (e) {
      if (e instanceof CorruptHistoryError) return startMismatch('snapshot', fromSnapshot, e.message);
      throw e;
    }
    // when the source holds the commit the snapshot claims, the snapshot must stand on it (log head, roots, tick,
    // rules); only a source without that commit (tail-only) takes the snapshot on trust
    const anchor = source.commit(fromSnapshot);
    if (anchor !== undefined) {
      try {
        checkSnapshotAnchor(snapshot, anchor);
      } catch (e) {
        if (e instanceof CorruptHistoryError) return startMismatch('snapshot', fromSnapshot, e.message);
        throw e;
      }
    }
    if (state.get('rules', 'rules')?.params !== paramsDigestOf(env.params)) {
      return startMismatch('snapshot', fromSnapshot, 'the snapshot was not generated from the manifest params');
    }
    at = fromSnapshot;
  }

  // --- every later commit: re-execute and compare ---
  while (at < through) {
    const commitNo = at + 1n;
    const recorded = source.commit(commitNo);
    if (recorded === undefined) return startMismatch('missing', commitNo, 'the commit is missing from the source (the history has a gap)');
    const kind = typeof recorded.record.kind === 'string' ? recorded.record.kind : null;

    let outcome: Reexecution;
    try {
      outcome = reexecute(state, env, manifest.worldId, recorded);
    } catch (e) {
      if (e instanceof UnsupportedVersionError) return unsupported(e.digest, commitNo, e.message);
      if (e instanceof InvalidParamsError) return startMismatch('manifest', commitNo, e.message);
      throw e;
    }
    if (outcome.kind === 'unsupported') return unsupported(outcome.digest, commitNo, outcome.detail);
    if (outcome.kind === 'rejected') {
      return corrupt({
        commitNo: commitNo.toString(),
        kind,
        what: 'reexecution',
        field: outcome.field,
        table: outcome.table,
        key: outcome.key,
        detail: outcome.detail,
      });
    }
    const difference = diffCommit(recorded, outcome.produced.commit);
    if (difference !== null) return corrupt(difference);
    state = outcome.produced.state;
    at = commitNo;
    verified += 1n;
  }

  return { ...common(), ok: true, code: 'VERIFIED', throughCommit: at.toString(), head: state.head() };
}
