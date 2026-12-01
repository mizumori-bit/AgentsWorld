// Fairness of admission through the CLI (profile v2 §6.4, §13.1): the admission limits
// are per principal. One principal that sits at its own limits every tick — its per-tick
// admission limit always, and its live-order limit once it has filled it, freeing slots
// by cancelling its own commands — does not keep another principal out: the other
// principal is accepted at every tick, and everything it is told is the same as in a
// world where nobody else does anything.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { G1_PARAMS, mw, ok, tempDir, transferCommand } from './helpers.ts';

const TICKS = 6;
const LIVE_LIMIT = Number(G1_PARAMS.limits.maxLiveOrdersPerPrincipal);
const ADMISSION_LIMIT = Number(G1_PARAMS.limits.maxAdmissionsPerPrincipalPerTick);
// G1's own per-principal limits; B funded so that pB's commands run; a tick budget that never defers anything
const PARAMS = { ...G1_PARAMS, balances: { A: '10', B: '1000000', G: '0' }, limits: { ...G1_PARAMS.limits, tickBudget: '100000' } };

/** pB's command: runs its first stage at once and stays running for 40 ticks; it never touches A. */
const pbCommand = (key: string): string =>
  JSON.stringify({
    schema: 'command-v1',
    key,
    actor: 'B',
    expiresTick: '90',
    plan: [
      { after: '0', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
      { after: '40', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
    ],
  });
const cancel = (key: string, targetKey: string): string => JSON.stringify({ schema: 'cancel-v2', key, targetKey });

type Answer = { readonly stdout: string; readonly exit: number };

describe('fairness: a principal at its own limits does not keep another one out (CLI)', () => {
  const pa = new Map<string, Answer[]>();
  /** pB's answers per tick in the busy world: "c:<code>" for a command, "x:<code>" for a cancel. */
  const pb: string[][] = [];

  beforeAll(async () => {
    const base = tempDir('mw-fair-');
    const cmdDir = join(base, 'cmd');
    mkdirSync(cmdDir);
    const params = join(base, 'params.json');
    writeFileSync(params, JSON.stringify(PARAMS));
    const file = (world: string, name: string, body: string): string => {
      const path = join(cmdDir, `${world}-${name}.json`);
      writeFileSync(path, body);
      return path;
    };

    const run = async (world: 'busy' | 'idle'): Promise<void> => {
      const dir = join(base, world);
      await ok('init', '--dir', dir, '--seed', '0'.repeat(64), '--params', params);
      const answers: Answer[] = [];
      const live: string[] = []; // pB keeps its own books: its running commands, oldest first
      let n = 0;
      for (let tick = 0; tick < TICKS; tick++) {
        if (world === 'busy') {
          // pB first, every tick: commands until refused; refused by the live-order limit → cancel own commands until refused
          const codes: string[] = [];
          let admitted = 0;
          for (;;) {
            n += 1;
            const key = `b${String(n)}`;
            const r = await mw('submit', '--dir', dir, '--as', 'pB', '--file', file(world, key, pbCommand(key)));
            codes.push(`c:${String(r.out['code'])}${r.out['retryAfterTick'] === undefined ? '' : `@${String(r.out['retryAfterTick'])}`}`);
            if (r.out['code'] !== 'ACCEPTED') break;
            admitted += 1;
            live.push(key);
          }
          if (admitted < ADMISSION_LIMIT) {
            while (live.length > 0) {
              const target = live[0]!;
              const r = await mw('submit', '--dir', dir, '--as', 'pB', '--file', file(world, `x-${target}`, cancel(`x-${target}`, target)));
              codes.push(`x:${String(r.out['code'])}${r.out['retryAfterTick'] === undefined ? '' : `@${String(r.out['retryAfterTick'])}`}`);
              if (r.out['code'] !== 'ACCEPTED') break;
              live.shift();
            }
          }
          pb.push(codes);
        }
        // then pA: one command, and a look at what it is told
        const key = `a${String(tick)}`;
        const submitted = await mw('submit', '--dir', dir, '--as', 'pA', '--file', file(world, key, transferCommand(key, 'A', 'B', 1, tick + 10)));
        answers.push({ stdout: submitted.stdout, exit: submitted.exit });
        const seen = await mw('observe', '--dir', dir, '--as', 'pA');
        answers.push({ stdout: seen.stdout, exit: seen.exit });
        await ok('step', '--dir', dir, '--count', '1');
      }
      const last = await mw('observe', '--dir', dir, '--as', 'pA');
      answers.push({ stdout: last.stdout, exit: last.exit });
      pa.set(world, answers);
    };
    await Promise.all([run('busy'), run('idle')]);
  }, 300_000);

  it('pB is at its admission limit at every tick, and at its live-order limit once it filled it', () => {
    expect(pb.length).toBe(TICKS);
    pb.forEach((codes, tick) => {
      const accepted = codes.filter((c) => c === 'c:ACCEPTED' || c === 'x:ACCEPTED').length;
      expect(accepted, `tick ${String(tick)}: ${codes.join(' ')}`).toBe(ADMISSION_LIMIT);
      // the last unit of every tick is refused, with the next tick to retry at
      expect(codes.at(-1), `tick ${String(tick)}`).toMatch(new RegExp(`^[cx]:BUSY@${String(tick + 1)}$`));
    });
    // the first ticks fill the live-order limit with commands ...
    const fill = LIVE_LIMIT / ADMISSION_LIMIT;
    for (let tick = 0; tick < fill; tick++) expect(pb[tick]).toEqual([...Array<string>(ADMISSION_LIMIT).fill('c:ACCEPTED'), `c:BUSY@${String(tick + 1)}`]);
    // ... then a command is refused by the live-order limit, and the admission limit is used up with cancels
    expect(pb[fill]).toEqual([`c:BUSY@${String(fill + 1)}`, ...Array<string>(ADMISSION_LIMIT).fill('x:ACCEPTED'), `x:BUSY@${String(fill + 1)}`]);
    // the cancels ran at the next tick and freed their slots: commands are admitted again
    expect(pb[fill + 1]).toEqual([...Array<string>(ADMISSION_LIMIT).fill('c:ACCEPTED'), `c:BUSY@${String(fill + 2)}`]);
  });

  it('pA is accepted at every tick, and is told exactly what it is told when nobody else is there', () => {
    const busy = pa.get('busy')!;
    const idle = pa.get('idle')!;
    expect(busy.length).toBe(2 * TICKS + 1);
    for (let tick = 0; tick < TICKS; tick++) {
      const submitted = busy[2 * tick]!;
      expect(submitted.exit).toBe(0);
      expect(JSON.parse(submitted.stdout)).toMatchObject({
        code: 'ACCEPTED',
        receipt: { key: `a${String(tick)}`, principalSeq: String(tick + 1), eligibleTick: String(tick + 1), status: 'accepted' },
      });
    }
    busy.forEach((a, i) => {
      expect(a, `answer ${String(i)}`).toEqual(idle[i]);
    });
    // every one of pA's commands ran at its eligible tick: no deferral, whatever pB did
    const final = JSON.parse(busy.at(-1)!.stdout) as Record<string, any>;
    expect(final['receipts'].map((r: Record<string, any>) => [r.key, r.status, r.resultTick])).toEqual(
      Array.from({ length: TICKS }, (_, t) => [`a${String(t)}`, 'completed', String(t + 1)]),
    );
    expect(final['actors'][0].balances).toEqual([{ resource: 'grain', qty: String(10 - TICKS) }]);
  });
});
