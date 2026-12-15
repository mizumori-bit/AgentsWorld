// Replay and Verify of g2 / r3 histories (phase1-rules-m1): the daily system
// job's delta is replayed and re-evaluated like any other, and forgeries that
// keep the resource ledger consistent are still caught by Verify.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { canonicalize } from '@mw/canon';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  CorruptHistoryError,
  G2_TABLES,
  RULES_R14_DIGEST,
  R2_RULES,
  RuleRegistry,
  accept,
  defaultRegistry,
  genesis,
  incarnate,
  makeWorldEnv,
  switchRules,
  testRegistry,
  tick,
} from '../../core/src/index.ts';
import type { CommitBundle, WorldEnv, WorldState } from '../../core/src/index.ts';
import { G2World, G2_CENTRES, T_PARAMS, g2With, nearestSite, movesAlong, work } from '../../core/test/g2-helpers.ts';
import { driveG2, g2ScenarioArb } from '../../core/test/g2-history.ts';
import { WORLD_ID, indepC1 } from '../../core/test/helpers.ts';
import { fcParams } from '../../core/test/history.ts';
import { MemoryHistory, replay, restoreSnapshot, snapshotOf, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose, rechain, reseal } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

const CENTRE0 = G2_CENTRES[0]!;

/**
 * commit 0 genesis; 1 accept (n/0/0 steps onto the field at tick 1 and works it at tick 2: under r14 one body op
 * a tick, with ticksPerStep 1 here, phase2-rules-m3 §3); 2..6 ticks 1..5
 * (tick 4 = commit 5 starts day 1: the daily job); 7 accept (works again); 8..9 ticks 6..7.
 */
function g2Baseline(): { w: G2World; states: WorldState[]; dayStart: number } {
  const w = new G2World(g2With({ laws: { ticksPerStep: '1' } }, T_PARAMS));
  const states: WorldState[] = [w.state];
  const field = nearestSite(w.state, CENTRE0, 's/0', 'field');
  const step = (f: () => unknown): void => {
    const n = w.commits.length;
    f();
    for (let i = n; i < w.commits.length; i++) states.push(w.state);
  };
  step(() => w.order('pA', 'n/0/0', ...movesAlong(field.path), work(field.key)));
  for (let i = 0; i < 5; i++) step(() => w.tick());
  step(() => w.order('pA', 'n/0/0', work(field.key)));
  for (let i = 0; i < 2; i++) step(() => w.tick());
  return { w, states, dayStart: 5 };
}

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what: string; field?: string | null; table?: string | null; key?: unknown }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

function expectReplayCorrupt(f: () => unknown, message: RegExp, commitNo: string): void {
  let error: unknown;
  try {
    f();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(CorruptHistoryError);
  expect((error as Error).message).toMatch(message);
  expect(error).toMatchObject({ commitNo });
}

describe('verify and replay a g2 history', () => {
  const { w, states, dayStart } = g2Baseline();

  it('the baseline contains a day-start tick whose first delta is the daily system job', () => {
    const c = w.commits[dayStart]!;
    expect(c.record.tickAfter).toBe('4');
    expect(c.record.executed[0]).toMatchObject({ jobId: 'sys/day/1', outcome: 'ok' });
    expect(c.deltas[0]!.cause).toEqual({ jobId: 'sys/day/1', orderId: null, stage: null });
    expect(w.commits).toHaveLength(10);
  });

  it('verify re-evaluates every commit, the daily job included, with the default registry', () => {
    const result = verify(historyOf(w), defaultRegistry());
    expect(result).toMatchObject({ ok: true, code: 'VERIFIED', basis: 'genesis', verifiedCommits: '10', throughCommit: '9' });
    if (result.ok) expect(result.head).toEqual(w.state.head());
  });

  it('replay reaches the live state at every commit and tick, from Genesis and from every snapshot', () => {
    const h = historyOf(w, states.map((s) => snapshotOf(s)));
    for (let k = 0; k < states.length; k++) {
      const r = replay(h, { atCommit: BigInt(k) });
      expect(r.head).toEqual(states[k]!.head());
      expect(r.state.tableSet).toBe(G2_TABLES);
      const viaSnapshot = replay(h, { resume: true, fromSnapshot: BigInt(k) });
      expect(indepC1(viaSnapshot.state.dump())).toBe(indepC1(w.state.dump()));
      expect(verify(h, testRegistry(), { fromSnapshot: BigInt(k) })).toMatchObject({ ok: true, basis: 'trusted-boundary' });
    }
    expect(replay(h, { atTick: 4n }).commitNo).toBe(String(dayStart));
  });

  it('a g2 snapshot restores with the g2 table set and must hold exactly those tables', () => {
    const snap = snapshotOf(states[dayStart]!);
    expect(Object.keys(snap.state)).toEqual(['actor', 'balance', 'body', 'cell', 'law', 'ledger', 'market', 'npc', 'population', 'settlement', 'site', 'vital']);
    expect(Object.keys(snap.control)).toContain('mind');
    expect(Object.keys(snap.control)).toContain('board');
    expect(restoreSnapshot(snap).tableSet).toBe(G2_TABLES);
    const missing = JSON.parse(JSON.stringify(snap)) as { state: Record<string, unknown> };
    delete missing.state['vital'];
    expect(() => restoreSnapshot(missing as never)).toThrow(/does not hold exactly the state tables/);
  });

  it('a registry without r14 cannot verify a g2 world: UNSUPPORTED_VERSION naming r14 version 1 at commit 0', () => {
    expect(verify(historyOf(w), new RuleRegistry([R2_RULES]))).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION', digest: RULES_R14_DIGEST, commitNo: '0' });
  });
});

describe('g2 forgeries', () => {
  const { w, states, dayStart } = g2Baseline();
  const base = states[dayStart - 1]!;
  const original = (): LooseCommit => loose(w.commits[dayStart]!);
  const truncated = (forged: LooseCommit): MemoryHistory => historyOf({ commits: w.commits.slice(0, dayStart), env: w.env }).put(asRecorded(forged));

  /** The change of `table`/`key` inside a change list, or undefined. */
  const changeOf = (changes: LooseChange[], table: string, key: unknown): LooseChange | undefined =>
    changes.find((c) => c.table === table && indepC1(c.key) === indepC1(key));

  it('a minted resource with the ledger adjusted to match: replay accepts it (ledger balanced), verify does not', () => {
    // in the daily job's delta, n/0/0 also receives 1 coin and coin.sources.harvest goes 0 → 1:
    // Σ coin = genesis + harvest still holds, every root and hash is recomputed
    const c = original();
    const sys = c.deltas[0]!;
    const coinRow = base.get('balance', ['n/0/0', 'coin'])!;
    const coinLedger = base.get('ledger', 'coin')!;
    sys.changes.push(
      { table: 'balance', key: ['n/0/0', 'coin'], before: { ...coinRow }, after: { ...coinRow, qty: (BigInt(coinRow.qty) + 1n).toString() } },
      { table: 'ledger', key: 'coin', before: JSON.parse(JSON.stringify(coinLedger)), after: { ...JSON.parse(JSON.stringify(coinLedger)), sources: { craft: '0', harvest: '1' } } },
    );
    const forged = forgeOn(base, c);
    const h = truncated(forged.commit);
    const replayed = replay(h, { resume: true }).state;
    // the forged world is internally consistent, ledger included
    let coins = 0n;
    for (const b of replayed.rows('balance')) if (b.resource === 'coin') coins += BigInt(b.qty);
    const l = replayed.get('ledger', 'coin')!;
    expect(coins).toBe(BigInt(l.genesis) + BigInt(l.sources.harvest));
    expect(coins).toBe(BigInt(base.get('ledger', 'coin')!.genesis) + 1n);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(dayStart), what: 'delta', field: 'deltas[0].changes', table: 'balance', key: ['n/0/0', 'coin'] });
  });

  it('a ledger row tampered alone: replay catches the root mismatch; recomputed roots still fail verify', () => {
    const c = original();
    const grain = changeOf(c.deltas[0]!.changes, 'ledger', 'grain')!;
    const after = grain.after as { sinks: { eat: string } };
    after.sinks.eat = (BigInt(after.sinks.eat) + 1n).toString();
    // hashes resealed, recorded roots kept: the rows no longer hash to the recorded stateRoot
    const h1 = truncated(reseal(JSON.parse(JSON.stringify(c)) as LooseCommit, base.logHead));
    expectReplayCorrupt(() => replay(h1, { resume: true }), /stateRoot mismatch/, String(dayStart));
    expect(verify(h1, testRegistry()).ok).toBe(false);
    // roots recomputed too: replay cannot tell (it evaluates no rule), verify can
    const forged = forgeOn(base, c);
    const h2 = truncated(forged.commit);
    expect(replay(h2, { resume: true }).commitNo).toBe(String(dayStart));
    expectMismatch(verify(h2, testRegistry()), { commitNo: String(dayStart), what: 'delta', field: 'deltas[0].changes', table: 'ledger', key: 'grain' });
    // and a later commit standing on the untampered row: replay's before-image check catches it
    const h3 = historyOf({ commits: w.commits.slice(0, dayStart), env: w.env }).put(asRecorded(forged.commit));
    for (const later of rechain(forged.state, w.commits.slice(dayStart + 1), true).commits) h3.put(asRecorded(later));
    expect(verify(h3, testRegistry()).ok).toBe(false);
  });

  it('a skipped daily job (its delta and executed entry removed, counters fixed): replay accepts, verify does not', () => {
    const c = original();
    c.deltas.shift();
    c.record.executed.shift();
    c.record.executed.forEach((e) => {
      if (e.deltaSeq !== null) e.deltaSeq = (BigInt(e.deltaSeq) - 1n).toString();
    });
    for (const d of c.deltas) {
      d.deltaSeq = (BigInt(d.deltaSeq) - 1n).toString();
      d.execIndex = (BigInt(d.execIndex) - 1n).toString();
    }
    const counters = changeOf(c.record.control, 'counters', 'counters')!;
    (counters.after as Record<string, string>)['deltaSeq'] = (BigInt((counters.after as Record<string, string>)['deltaSeq']!) - 1n).toString();
    const forged = forgeOn(base, c);
    expect(forged.commit.record.executed.some((e) => e.jobId.startsWith('sys/'))).toBe(false);
    const h = truncated(forged.commit);
    expect(replay(h, { resume: true }).commitNo).toBe(String(dayStart));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(dayStart), what: 'delta', field: 'deltas[0]' });
  });

  it('a daily job moved to a tick that does not start a day is caught at that tick', () => {
    // put the day-1 meal into tick 3 instead (commit 4), forged consistently
    const c3 = loose(w.commits[dayStart - 1]!);
    const meal = original().deltas[0]!;
    meal.tick = '3';
    c3.deltas.unshift(meal);
    c3.record.executed.unshift({ jobId: 'sys/day/1', outcome: 'ok', reason: null, deltaSeq: meal.deltaSeq });
    const forged = forgeOn(states[dayStart - 2]!, c3);
    const h = historyOf({ commits: w.commits.slice(0, dayStart - 1), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).commitNo).toBe(String(dayStart - 1));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(dayStart - 1), what: 'delta' });
  });
});

describe('the g2 cross-check scenarios (fixtures/scenarios/g2-*) as recorded histories', () => {
  const dir = new URL('../../../fixtures/scenarios/', import.meta.url);
  const names = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('g2-') && f.endsWith('.json')) : [];

  /** Drive a scenario's steps through the pure transitions, keeping every commit. */
  function record(doc: { seed: string; params: unknown; steps: Record<string, unknown>[] }): { env: WorldEnv; commits: CommitBundle[]; heads: string[] } | null {
    let env: WorldEnv;
    let g: ReturnType<typeof genesis>;
    try {
      env = makeWorldEnv(doc.seed, doc.params, testRegistry());
      g = genesis(env);
    } catch {
      return null; // a genesis-failure scenario records no history
    }
    let state = g.state;
    const commits: CommitBundle[] = [g.commit];
    const heads: string[] = [];
    const keep = (result: object): void => {
      if ('state' in result && 'commit' in result) {
        state = result.state as WorldState;
        commits.push(result.commit as CommitBundle);
      }
      heads.push(state.logHead);
    };
    for (const step of doc.steps) {
      if (step['op'] === 'tick') for (let i = 0n; i < BigInt(step['count'] as string); i += 1n) keep(tick(state, env));
      else if (step['op'] === 'accept') keep(accept(state, env, step['as'] as string, canonicalize(step['payload'])));
      else if (step['op'] === 'acceptRaw') keep(accept(state, env, step['as'] as string, (step['utf8'] as string | undefined) ?? Buffer.from(step['hex'] as string, 'hex')));
      else if (step['op'] === 'switchRules') keep(switchRules(state, env, step['rules'] as string));
      else if (step['op'] === 'incarnate') keep(incarnate(state, env, step['principal'] as string, step['settlement'] as string));
      else throw new Error(`step ${String(step['op'])} is not used by the g2 scenarios`);
    }
    return { env, commits, heads };
  }

  it.each(names)('%s: verify(ok) and replay reach the golden log heads', (file) => {
    const doc = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as { seed: string; params: unknown; steps: Record<string, unknown>[] };
    const recorded = record(doc);
    const golden = new URL(`../../../fixtures/golden/${file}`, import.meta.url);
    if (recorded === null) {
      expect(existsSync(golden) ? JSON.parse(readFileSync(golden, 'utf8')) : { genesisError: 'INVALID_PARAMS' }).toMatchObject({ genesisError: 'INVALID_PARAMS' });
      return;
    }
    if (existsSync(golden)) {
      const steps = (JSON.parse(readFileSync(golden, 'utf8')) as { steps: { logHead: string }[] }).steps;
      expect(recorded.heads).toEqual(steps.map((s) => s.logHead));
    }
    const h = historyOf({ commits: recorded.commits, env: recorded.env });
    const result = verify(h, testRegistry());
    expect(result).toMatchObject({ ok: true, verifiedCommits: String(recorded.commits.length) });
    expect(replay(h, { resume: true }).state.logHead).toBe(recorded.commits.at(-1)!.hash);
  });
});

describe('property: random g2 histories verify, and replay reproduces them at every commit', () => {
  it('verify(ok); replay heads equal the live heads; mid-history snapshots give the same end state', () => {
    fc.assert(
      fc.property(g2ScenarioArb, fc.nat({ max: 1000 }), (scenario, pick) => {
        const states: WorldState[] = [];
        const result = driveG2(scenario, (step) => {
          if (step.commit !== null) states.push(step.after);
        });
        states.unshift(result.genesisState);
        const manifest = { worldId: WORLD_ID, seed: scenario.seed, params: scenario.params };
        const last = result.commits.length - 1;
        const mid = pick % (last + 1);
        const h = new MemoryHistory(manifest, result.commits, [snapshotOf(states[mid]!)]);
        const verified = verify(h, testRegistry());
        expect(verified).toMatchObject({ ok: true, verifiedCommits: String(last + 1) });
        if (verified.ok) expect(verified.head).toEqual(result.state.head());
        for (let k = 0; k <= last; k++) expect(replay(h, { atCommit: BigInt(k) }).head).toEqual(states[k]!.head());
        const viaSnapshot = replay(h, { resume: true, fromSnapshot: BigInt(mid) });
        expect(indepC1(viaSnapshot.state.dump())).toBe(indepC1(result.state.dump()));
        expect(verify(h, testRegistry(), { fromSnapshot: BigInt(mid) })).toMatchObject({ ok: true, basis: 'trusted-boundary' });
      }),
      fcParams(25),
    );
  }, 600_000);

  it('any single-field alteration of a recorded g2 commit, re-sealed, makes verify fail at that commit', () => {
    fc.assert(
      fc.property(g2ScenarioArb, fc.nat({ max: 1000 }), fc.constantFrom('cutoff', 'tickAfter', 'stateRoot', 'controlRoot', 'rules'), (scenario, pick, field) => {
        const result = driveG2(scenario);
        const last = result.commits.length - 1;
        if (last === 0) return;
        const target = 1 + (pick % last);
        const h = new MemoryHistory({ worldId: WORLD_ID, seed: scenario.seed, params: scenario.params }, result.commits);
        const c = loose(h.commit(BigInt(target))!);
        const record = c.record as unknown as Record<string, string>;
        record[field] = `${record[field]!.slice(0, -1)}${record[field]!.endsWith('1') ? '2' : '1'}`;
        h.put(asRecorded(reseal(c)));
        const verified = verify(h, testRegistry());
        expect(verified.ok).toBe(false);
        if (!verified.ok && verified.code === 'CORRUPT_HISTORY') expect(verified.mismatch.commitNo).toBe(String(target));
      }),
      fcParams(25),
    );
  }, 600_000);
});
