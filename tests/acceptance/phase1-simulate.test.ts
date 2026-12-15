// Accelerated multi-seed runs with the monitor (phase1-observation §4), through `mw simulate`.
//
// The default suite keeps them short (three seeds, 30 world-days, each run twice). The full
// set is opt-in: MW_PHASE1_FULL=1 runs five seeds for ten world-years (each twice), and
// MW_PHASE1_CENTURY=1 one seed for a hundred world-years. What is judged: determinism (the
// roots at every year end and at the end of a run are the same in both runs), the
// conservation of resources and people on every day, and no external decision or LLM call.
// Metrics and the chronicle are observations: they are reported, never judged.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { genesis, simulate, tick } from '@mw/core';
import { WorldMonitor } from '@mw/monitor';
import { SLOW_TEST_TIMEOUT_MS, mw, ok, tempDir } from './helpers.ts';
import { DAYS_PER_YEAR, G2_PARAMS, TICKS_PER_DAY, g2Env, seedHex } from './phase1-helpers.ts';

const FULL = process.env['MW_PHASE1_FULL'] === '1';
const CENTURY = process.env['MW_PHASE1_CENTURY'] === '1';

type Summary = { seeds: Record<string, any>[] };

async function simulateRun(args: string[]): Promise<{ out: string; summary: Summary; result: Record<string, any> }> {
  const out = join(tempDir('mw-sim-'), 'run');
  const result = await ok('simulate', '--fixture', 'G2', '--out', out, ...args);
  const summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')) as Summary;
  return { out, summary, result };
}

function judge(summary: Summary, seeds: number): void {
  expect(summary.seeds).toHaveLength(seeds);
  for (const s of summary.seeds) {
    expect(s['ok'], s['error']).toBe(true);
    expect(s['determinism'], s['seed']).toEqual({ runs: 2, identical: true, firstDifferentYear: null });
    expect(s['invariants'], s['seed']).toEqual({ heldEveryDay: true, firstProblemDay: null, problems: [] });
    expect(s['externalCalls']).toBe(0);
    expect(s['rows'].last.decision).toBe('0'); // no decision was adopted on this path
  }
}

function report(label: string, summary: Summary): void {
  for (const s of summary.seeds) {
    console.log(
      `[phase1 ${label}] seed …${String(s['seed']).slice(-4)}: ${String(s['days'])} days in ${String(s['wallSeconds'])} s ` +
        `(${String(s['processing'].msPerDay.mean)} ms/day, p95 ${String(s['processing'].msPerDay.p95)}, heap ≤ ${String(s['processing'].maxHeapMB)} MB); ` +
        `population ${s['final'].map((x: { population: string }) => x.population).join('/')}; chronicle ${JSON.stringify(s['chronicle'])}`,
    );
  }
}

// worlds advanced for days and the `mw` executable: the slow-test timeout, not the 60 s default
describe('mw simulate: several seeds, accelerated, with the monitor', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('three seeds, 30 world-days, run twice: identical roots, conservation every day, no external call; one JSON per seed and a summary', async () => {
    const { out, summary, result } = await simulateRun(['--seeds', '1,2,3', '--days', '30', '--repeat', '2']);
    expect(result['seeds'].map((s: { ok: boolean }) => s.ok)).toEqual([true, true, true]);
    judge(summary, 3);
    // the seeds make different worlds and histories (regional and seed differences are observable)
    const finals = summary.seeds.map((s) => s['finalRoot'].stateRoot as string);
    expect(new Set(finals).size).toBe(3);
    // one file per seed: every day's report, each chronicle event with its evidence
    for (const s of summary.seeds) {
      const file = JSON.parse(readFileSync(join(out, `seed-${String(s['seed'])}.json`), 'utf8')) as Record<string, any>;
      expect(file['schema']).toBe('mw-simulate-v1');
      expect(file['daily']).toHaveLength(30);
      expect(file['daily'].map((d: { day: string }) => d.day)).toEqual(Array.from({ length: 30 }, (_, i) => String(i + 1)));
      const day = file['daily'][29];
      expect(Object.keys(day).sort()).toEqual(['activity', 'day', 'events', 'invariants', 'npcs', 'processing', 'research', 'resources', 'rows', 'season', 'settlements', 'tick', 'year']);
      // NPCs never research (phase3-rules-m3): the laws are there, nothing else
      expect(day.research).toMatchObject({ findings: '0', definitions: '0', inventions: { reviewing: '0', accepted: '0', rejected: '0', abandoned: '0' } });
      expect(Number(day.research.laws)).toBeGreaterThanOrEqual(0);
      expect(day.settlements.map((x: { settlementId: string }) => x.settlementId)).toEqual(['s/0', 's/1', 's/2']);
      expect(day.activity.thinks).toBeNull(); // not observable without commits (simulate path)
      for (const e of file['chronicle']) {
        expect(e.evidence.tick).toMatch(/^[0-9]+$/);
        expect(e.evidence.commitNo).toBeNull();
        expect(e.evidence.rows.length).toBeGreaterThan(0);
      }
    }
    report('30 days', summary);
    // never overwrites a finished run
    const again = await mw('simulate', '--fixture', 'G2', '--out', out, '--seeds', '1', '--days', '1');
    expect(again.exit).toBe(2);
  });

  it('refuses what it cannot run: g1 Parameters, a malformed seed, no length', async () => {
    const out = join(tempDir(), 'run');
    for (const args of [
      ['--fixture', 'G1', '--seeds', '1', '--days', '1'],
      ['--fixture', 'G2', '--seeds', 'xyz', '--days', '1'],
      ['--fixture', 'G2', '--seeds', '1'],
      ['--fixture', 'G2', '--seeds', '1,1', '--days', '1'],
    ]) {
      const r = await mw('simulate', '--out', out, ...args);
      expect({ exit: r.exit, code: r.out['code'] }, args.join(' ')).toEqual({ exit: 2, code: 'INVALID_DECLARATION' });
    }
  });

  it.runIf(FULL)('FULL (MW_PHASE1_FULL=1): five seeds, ten world-years each, run twice', { timeout: 6 * 3600_000 }, async () => {
    const { summary } = await simulateRun(['--seeds', '1,2,3,4,5', '--years', '10', '--repeat', '2', '--every', '30']);
    judge(summary, 5);
    for (const s of summary.seeds) expect(s['yearlyRoots']).toHaveLength(10);
    report('10 years', summary);
  });

  it.runIf(CENTURY)('CENTURY (MW_PHASE1_CENTURY=1): one seed, a hundred world-years, run twice', { timeout: 12 * 3600_000 }, async () => {
    const { summary } = await simulateRun(['--seeds', '1', '--years', '100', '--repeat', '2', '--every', '360']);
    judge(summary, 1);
    expect(summary.seeds[0]!['yearlyRoots']).toHaveLength(100);
    report('100 years', summary);
  });
});

describe('the monitor is read-only and sees the same on both paths', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('observing a day changes nothing, and the sealed path (with commits) adds thinks and evidence commit numbers', () => {
    const env = g2Env(seedHex(1));
    const g = genesis(env);
    // simulate path
    const simulated = simulate(g.state, env, TICKS_PER_DAY);
    const roots = [simulated.stateRoot, simulated.controlRoot];
    const viaSimulate = new WorldMonitor(G2_PARAMS, g.state).observeDay(simulated);
    expect([simulated.stateRoot, simulated.controlRoot]).toEqual(roots);
    // sealed path: the same day tick by tick, with its commits
    let state = g.state;
    const commits = [];
    for (let i = 0n; i < TICKS_PER_DAY; i++) {
      const r = tick(state, env);
      state = r.state;
      commits.push(r.commit);
    }
    expect([state.stateRoot, state.controlRoot]).toEqual(roots); // simulate and the sealed path agree
    const viaCommits = new WorldMonitor(G2_PARAMS, g.state).observeDay(state, commits);
    const { activity: a1, events: e1, ...rest1 } = viaSimulate;
    const { activity: a2, events: e2, ...rest2 } = viaCommits;
    expect(rest2).toEqual(rest1);
    expect({ ...a2, thinks: null, rests: null }).toEqual(a1);
    expect(Number(a2.thinks)).toBeGreaterThanOrEqual(Number(a2.mindOrders.created));
    expect(Number(a2.rests)).toBe(Number(a2.thinks) - Number(a2.mindOrders.created));
    expect(e2.map((e) => e.kind)).toEqual(e1.map((e) => e.kind));
    for (const e of e2) expect(e.evidence.commitNo).toMatch(/^[0-9]+$/);
  });

  it('processing bounds over 60 world-days: per-day time, and which tables grow (observation; the bound is generous)', () => {
    const env = g2Env(seedHex(2));
    let state = genesis(env).state;
    const monitor = new WorldMonitor(G2_PARAMS, state);
    const days = 60;
    const ms: number[] = [];
    const rows: Record<string, string>[] = [];
    for (let d = 1; d <= days; d++) {
      const t0 = performance.now();
      state = simulate(state, env, TICKS_PER_DAY);
      ms.push(performance.now() - t0);
      rows.push(monitor.observeDay(state).rows);
    }
    const first = rows[0]!;
    const last = rows[days - 1]!;
    // tables fixed by the generator stay as they are
    for (const t of ['actor', 'balance', 'body', 'cell', 'ledger', 'market', 'npc', 'population', 'settlement', 'site', 'vital', 'mind', 'authority', 'principal', 'clock', 'counters', 'rules']) {
      expect(last[t], t).toBe(first[t]);
    }
    // what grows: beliefs and boards are bounded by NPCs x markets and markets^2; orders and jobs accumulate (terminal rows are never pruned)
    expect(Number(last['belief'])).toBeLessThanOrEqual(24 * 3);
    expect(Number(last['board'])).toBeLessThanOrEqual(3 * 2);
    expect(Number(last['order'])).toBeGreaterThan(Number(first['order']));
    expect(Number(last['job'])).toBeGreaterThan(Number(first['job']));
    const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
    const early = mean(ms.slice(0, 10));
    const late = mean(ms.slice(-10));
    console.log(
      `[phase1 bounds] ${String(days)} days: ${early.toFixed(1)} ms/day (days 1-10) → ${late.toFixed(1)} ms/day (days ${String(days - 9)}-${String(days)}); ` +
        `order rows ${first['order']} → ${last['order']}, job rows ${first['job']} → ${last['job']} (+${((Number(last['order']) - Number(first['order'])) / (days - 1)).toFixed(1)} orders/day)`,
    );
    expect(Math.max(...ms), 'a world-day takes seconds, not minutes').toBeLessThan(5000);
    expect(DAYS_PER_YEAR).toBe(360);
  });
});
