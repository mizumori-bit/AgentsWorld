// Recovery from shocks (phase1-observation §4): test-only forks of a G2 world, each advanced
// for up to three world-years with core's simulate and watched by the monitor. What is checked
// is that a recovery PATH exists — (a) grain is harvested again, (b) births happen, (c) a market
// holds coin again — not that any level comes back. A run stops as soon as its signal is seen.
// The conservation laws are checked on every day of every fork.
import { describe, expect, it } from 'vitest';
import { simulate } from '@mw/core';
import type { G2Env, WorldState } from '@mw/core';
import { WorldMonitor } from '@mw/monitor';
import type { DayReport } from '@mw/monitor';
import { SLOW_TEST_TIMEOUT_MS } from './helpers.ts';
import { DAYS_PER_YEAR, G2_PARAMS, TICKS_PER_DAY, fork, g2Env, worldAtDay } from './phase1-helpers.ts';
import type { Shock } from './phase1-helpers.ts';

const FORK_DAY = 30;
const YEARS = 3;

type Run = { readonly firstSignalDay: number | null; readonly days: number; readonly last: DayReport; readonly reports: readonly DayReport[]; readonly monitor: WorldMonitor };

/** Advance `start` day by day (at most three years) until `signal` holds or `stop` says nothing can change any more. */
function advance(env: G2Env, start: WorldState, signal: (r: DayReport) => boolean, stop: (r: DayReport) => boolean = () => false): Run {
  const monitor = new WorldMonitor(G2_PARAMS, start);
  const reports: DayReport[] = [];
  let state = start;
  let firstSignalDay: number | null = null;
  for (let d = 1; d <= YEARS * DAYS_PER_YEAR; d++) {
    state = simulate(state, env, TICKS_PER_DAY);
    const r = monitor.observeDay(state);
    reports.push(r);
    expect(r.invariants, `day ${String(d)} after the shock: ${r.invariants.problems.join('; ')}`).toMatchObject({ resources: true, population: true, nonNegative: true, prices: true });
    if (signal(r)) {
      firstSignalDay = d;
      break;
    }
    if (stop(r)) break;
  }
  const last = reports.at(-1);
  if (last === undefined) throw new Error('no day was run');
  return { firstSignalDay, days: reports.length, last, reports, monitor };
}

// up to three world-years per fork: the slow-test timeout, not the 60 s default
describe('recovery paths after shocks (G2, forked at day 30, test-only states)', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  const env = g2Env();
  const base = worldAtDay(env, FORK_DAY);
  const shocked = (s: Shock): WorldState => fork(base, s);

  it('the forks are what the shocks say, and still obey the conservation laws', () => {
    const a = shocked('grain');
    expect(a.rows('balance').filter((b) => b.resource === 'grain' && !b.actorId.startsWith('s/') && b.qty !== '0')).toEqual([]);
    expect(a.rows('balance').filter((b) => b.resource === 'grain' && b.actorId.startsWith('s/')).map((b) => b.qty)).toEqual(['0', '0', '0']);
    expect(shocked('population').rows('population').map((p) => p.count)).toEqual(['1', '1', '1']);
    expect(shocked('coin').rows('balance').filter((b) => b.resource === 'coin' && b.actorId.startsWith('s/')).map((b) => b.qty)).toEqual(['0', '0', '0']);
    for (const s of ['grain', 'population', 'coin'] as const) {
      const r = new WorldMonitor(G2_PARAMS, base).observeDay(shocked(s));
      expect(r.invariants.problems, s).toEqual([]);
    }
  });

  it('(a) all grain of markets and NPCs gone: grain is harvested again', () => {
    const run = advance(env, shocked('grain'), (r) => BigInt(r.resources.grain.today.sources['harvest'] ?? '0') > 0n);
    expect(run.firstSignalDay, 'harvest resumed within three years').not.toBeNull();
    // the harvested grain is in someone's hands (the ledger and the holdings agree, checked every day)
    expect(BigInt(run.last.resources.grain.total)).toBeGreaterThan(0n);
    console.log(`[phase1-shock a] harvest resumed on day ${String(run.firstSignalDay)} after the shock`);
  });

  it('(c) all market coin gone: a market holds coin again', () => {
    const run = advance(env, shocked('coin'), (r) => r.settlements.some((s) => BigInt(s.market.coin) > 0n));
    expect(run.firstSignalDay, 'market coin positive within three years').not.toBeNull();
    // the path is the tax (phase1-rules-m5 §3): coin moves from the NPCs to their home markets
    expect(BigInt(run.last.resources.coin.total)).toBe(BigInt(run.reports[0]!.resources.coin.total));
    console.log(`[phase1-shock c] market coin positive again on day ${String(run.firstSignalDay)} after the shock`);
  });

  it('(b) every settlement down to one person: FINDING — no birth within three years under the G2 Parameters', () => {
    // A population of one adds birthPerMille to birthAcc on each hunger-free birth day, and a birth needs 1000:
    // the earliest first birth is ceil(1000 / birthPerMille) birth days later, i.e. 50 x 30 = 1500 days with G2.
    const p = G2_PARAMS.population;
    const birthDays = Math.ceil(1000 / Number(p.birthPerMille));
    const earliestBirthDay = birthDays * Number(p.birthEveryDays);
    const births = (r: DayReport): bigint => r.settlements.reduce((s, x) => s + BigInt(x.births), 0n);
    const start = shocked('population');
    const birthsBefore = start.rows('population').reduce((s, x) => s + BigInt(x.births), 0n);
    const extinct = (r: DayReport): boolean => r.settlements.every((s) => s.population === '0');
    const run = advance(env, start, (r) => births(r) > birthsBefore, extinct);
    // the path the rules give: on a birth day a fed settlement of one adds birthPerMille to its birthAcc (read on the rows)
    let probe = start;
    for (let d = 0; d < Number(p.birthEveryDays) + 1; d++) probe = simulate(probe, env, TICKS_PER_DAY);
    const grew = probe.rows('population').filter((x, i) => x.count === '1' && BigInt(x.birthAcc) > BigInt(start.rows('population')[i]!.birthAcc));
    expect(grew.length, 'a fed settlement of one accumulates towards a birth').toBeGreaterThan(0);
    if (earliestBirthDay > YEARS * DAYS_PER_YEAR) {
      // the recovery the spec asks for cannot occur within three years with these Parameters
      expect(run.firstSignalDay).toBeNull();
    }
    const extinctions = run.monitor.chronicle.filter((e) => e.kind === 'settlement-extinct').map((e) => `${e.settlement ?? '?'}@${e.day}`);
    console.log(
      `[phase1-shock b] earliest possible first birth: day ${String(earliestBirthDay)} after the shock; first birth seen: ${String(run.firstSignalDay)}; ` +
        `run ${String(run.days)} days; final population ${run.last.settlements.map((s) => s.population).join('/')}; extinct: ${extinctions.join(', ') || '-'}`,
    );
  });
});
