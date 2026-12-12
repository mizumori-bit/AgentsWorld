// A scripted Muse lives one world-year through the gateway only (apps/mw/bench/muse-year.ts): fed at
// every return, its experience read gap-free and duplicate-free with `mw muse call poll
// --cursor-file`, get_experience agreeing with poll, an archive and restore half-way, the world
// verified at the end. It takes a quarter of an hour or more, so it runs only when asked:
//
//   MW_YEAR=1 npx vitest run tests/acceptance/phase2-year.test.ts
//
// MW_YEAR_TICKS shortens the year (e.g. 4320 for thirty days, with absences of 3 to 5 days).
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMuseYear } from '../../apps/mw/bench/muse-year.ts';
import { tempDir } from './helpers.ts';

const ENABLED = process.env['MW_YEAR'] !== undefined && process.env['MW_YEAR'] !== '' && process.env['MW_YEAR'] !== '0';
const TICKS = Number(process.env['MW_YEAR_TICKS'] ?? '51840');

describe.skipIf(!ENABLED)('a scripted Muse lives a world-year (opt-in: MW_YEAR=1)', () => {
  it('fed at every return; experience gap-free, duplicate-free and the same through get_experience; restored half-way; verified', { timeout: 3 * 60 * 60 * 1000 }, async () => {
    const short = TICKS < 51_840;
    const report = await runMuseYear({
      dir: join(tempDir('mw-year-'), 'run'),
      intervalMs: 1,
      ticks: TICKS,
      seed: 1,
      absentDays: short ? [3, 5] : [10, 30],
      restore: true,
      log: () => undefined,
    });
    // the report goes to the console in full: its numbers are what this run is for
    console.log(JSON.stringify({ ...report, returns: report.returns.length }, null, 2));
    expect(report.problems).toEqual([]);
    expect(report.finalTick).toBeGreaterThanOrEqual(TICKS);
    expect(report.returns.every((r) => r.hunger < 3)).toBe(true);
    expect(report.experience).toMatchObject({ gapFree: true, duplicateFree: true, getExperienceAgrees: true });
    expect(report.restore).not.toBeNull();
    expect(report.verify).toMatchObject({ code: 'VERIFIED', ok: true, storedState: 'matches' });
    expect(report.code).toBe('OK');
  });
});
