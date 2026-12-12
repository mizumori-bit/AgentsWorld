// In-process checks of the CLI's pure parts. The end-to-end behaviour of the
// executable is covered by tests/acceptance.
import { describe, expect, it } from 'vitest';
import { COMMAND_NAMES, exitCodeOf, render, runCli } from '../src/cli.ts';
import { percentile, summarizeOps } from '../src/metrics.ts';

describe('exit values (profile §9)', () => {
  it('maps every public code to its class', () => {
    const table: [number, string[]][] = [
      [0, ['OK', 'ACCEPTED', 'DUPLICATE', 'TICKED', 'VERIFIED', 'RULES_SWITCHED', 'ADOPTED']],
      [2, ['INVALID_DECLARATION', 'NOT_AVAILABLE', 'KEY_REUSED', 'WORLD_CLOSED', 'NO_CHANGE', 'NOT_QUIESCENT', 'DECISION_MISMATCH', 'NOT_ADOPTABLE']],
      [3, ['BUSY', 'UNAVAILABLE']],
      [4, ['CORRUPT_HISTORY', 'UNSUPPORTED_VERSION']],
    ];
    for (const [exit, codes] of table) for (const code of codes) expect(exitCodeOf(code), code).toBe(exit);
  });
});

describe('runCli', () => {
  it('never throws: usage problems are documents with exit 2', async () => {
    for (const argv of [[], ['nope'], ['step'], ['step', '--dir'], ['observe', '--dir', 'x', '--bogus', '1'], ['toString'], ['__proto__']]) {
      const outcome = await runCli(argv);
      expect(outcome.exitCode, argv.join(' ')).toBe(2);
      expect(outcome.output).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
      expect(outcome.keepAlive).toBeUndefined();
    }
    // a single-value flag given twice is refused before anything is opened, whatever the values
    for (const argv of [
      ['step', '--dir', 'x', '--count', '1', '--count', '0'],
      ['submit', '--dir', 'x', '--as', 'pA', '--as', 'pB', '--file', 'f'],
      ['observe', '--dir=x', '--dir', 'x', '--as', 'pA'],
    ]) {
      const outcome = await runCli(argv);
      expect(outcome, argv.join(' ')).toMatchObject({ exitCode: 2, output: { code: 'INVALID_DECLARATION', retryable: false } });
      expect(String(outcome.output['detail'])).toMatch(/given more than once/);
    }
    expect(await runCli(['help'])).toMatchObject({ exitCode: 0, output: { code: 'OK', commands: COMMAND_NAMES } });
    expect(COMMAND_NAMES).toEqual(['init', 'step', 'submit', 'receipt', 'observe', 'inspect', 'snapshot', 'archive', 'restore', 'replay', 'verify', 'metrics', 'run', 'simulate', 'serve', 'muse']);
  });

  it('renders one line of JSON, with big integers as decimal strings', () => {
    const text = render({ code: 'OK', retryable: false, n: 12345678901234567890n, nested: [{ m: 1n }] });
    expect(text).toBe('{"code":"OK","retryable":false,"n":"12345678901234567890","nested":[{"m":"1"}]}\n');
    expect(text.split('\n').length).toBe(2);
  });
});

describe('metrics summaries', () => {
  it('nearest-rank percentiles', () => {
    expect(percentile([], 99)).toBe(0);
    expect(percentile([5], 50)).toBe(5);
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([percentile(hundred, 50), percentile(hundred, 95), percentile(hundred, 99), percentile(hundred, 100)]).toEqual([50, 95, 99, 100]);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  });

  it('summarizes ops_tick rows: durations in milliseconds, lag only where it was recorded', () => {
    const row = (tick: bigint, durationUs: bigint, lagMs: bigint | null, queueLen = 0n) => ({
      tick,
      wallMs: 0n,
      durationUs,
      executed: 2n,
      deferred: tick === 3n ? 4n : 0n,
      queueLen,
      lagMs,
    });
    const s = summarizeOps([row(1n, 1000n, null), row(2n, 3000n, 0n, 7n), row(3n, 2000n, 25n), row(4n, 9000n, 5n)]);
    expect(s).toEqual({
      ticks: 4,
      durationMs: { p50: 2, p95: 9, p99: 9, max: 9 },
      lagMs: { samples: 3, late: 2, p95: 25, max: 25 },
      executed: '8',
      maxDeferred: '4',
      maxQueueLen: '7',
    });
    expect(summarizeOps([])).toMatchObject({ ticks: 0, durationMs: { p50: 0, max: 0 }, lagMs: { samples: 0, max: 0 } });
  });
});
