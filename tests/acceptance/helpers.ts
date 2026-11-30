// Harness of the end-to-end acceptance tests: the real `mw` executable, run as
// child processes, against world directories under the OS temp directory.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { spawnTs, tempDir } from '../../packages/store-sqlite/test/helpers.ts';
import type { Child } from '../../packages/store-sqlite/test/helpers.ts';

export * from '../../packages/store-sqlite/test/helpers.ts';
export * from '../../packages/store-sqlite/test/archive-tools.ts';

const MW_BIN = fileURLToPath(new URL('../../apps/mw/bin/mw.mjs', import.meta.url));
const MW_ENTRY = new URL('../../apps/mw/src/index.ts', import.meta.url);

export type MwResult = {
  /** Exit value of the process. */
  readonly exit: number;
  /** stdout exactly as printed. */
  readonly stdout: string;
  readonly stderr: string;
  /** The one JSON document the command printed. */
  readonly out: Record<string, any>;
};

/**
 * Run one `mw` command to completion through its executable (`apps/mw/bin/mw.mjs`).
 * Asserts the output contract of every command: exactly one JSON document, on one line, with `code` and `retryable`.
 */
export function mw(...args: string[]): Promise<MwResult> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env['MW_FAULT'];
    execFile(process.execPath, [MW_BIN, ...args], { env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== 'number') {
        reject(new Error(`mw ${args.join(' ')} did not run: ${error.message}\n${stderr}`));
        return;
      }
      try {
        const lines = stdout.split('\n');
        expect(lines.length, `stdout of mw ${args.join(' ')} must be one line: ${stdout}\n${stderr}`).toBe(2);
        expect(lines[1]).toBe('');
        const out = JSON.parse(lines[0]!) as Record<string, any>;
        expect(typeof out['code']).toBe('string');
        expect(typeof out['retryable']).toBe('boolean');
        resolve({ exit: error === null ? 0 : (error.code as number), stdout, stderr, out });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  });
}

/** Run a command and require exit 0. */
export async function ok(...args: string[]): Promise<Record<string, any>> {
  const r = await mw(...args);
  expect(r.exit, `mw ${args.join(' ')} → ${r.stdout}${r.stderr}`).toBe(0);
  return r.out;
}

/** Start a long-running `mw` command (`run`); it is killed when the test ends. */
export function mwSpawn(...args: string[]): Child {
  return spawnTs(MW_ENTRY, args);
}

/** The spec §7 commands with any expiry. */
export function k1(expiresTick = '9'): string {
  return `{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"${expiresTick}","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}`;
}
export function k2(expiresTick = '9'): string {
  return `{"schema":"command-v1","key":"k2","actor":"A","expiresTick":"${expiresTick}","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"8"}]}]}`;
}

/** A directory with command files; returns a function that writes one and gives its path. */
export function commandFiles(): (name: string, body: string | Uint8Array) => string {
  const dir = tempDir('mw-cmd-');
  return (name, body) => {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, body);
    return path;
  };
}

export type Golden = {
  genesis: { stateRoot: string; controlRoot: string; logHead: string };
  steps: { code: string; commitNo: string; tick: string; stateRoot: string; controlRoot: string; logHead: string }[];
  final: { balances: Record<string, string>; orders: Record<string, { status: string; pc: string; reason: string | null }> };
};

/** The independent reference implementation's result for the §7 baseline (read-only). */
export const GOLDEN = JSON.parse(readFileSync(new URL('../../fixtures/golden/s2-baseline.json', import.meta.url), 'utf8')) as Golden;

/** Expected {commitNo, tick, stateRoot, controlRoot, logHead} after commit n of the baseline, from the golden file. */
export function goldenHead(n: number): { commitNo: string; tick: string; stateRoot: string; controlRoot: string; logHead: string } {
  if (n === 0) {
    const g = GOLDEN.genesis;
    return { commitNo: '0', tick: '0', stateRoot: g.stateRoot, controlRoot: g.controlRoot, logHead: g.logHead };
  }
  const { code: _code, ...head } = GOLDEN.steps[n - 1]!;
  return head;
}

type Dump = { state: Record<string, [any, any][]>; control: Record<string, [any, any][]> };

/** "A/B/G" grain balances of an `inspect` document. */
export function abg(dump: Dump): string {
  const qty = (actor: string): string => dump.state['balance']!.find(([k]) => k[0] === actor && k[1] === 'grain')?.[1].qty ?? '-';
  return `${qty('A')}/${qty('B')}/${qty('G')}`;
}

export function rowsOf(dump: Dump, table: string): any[] {
  return (dump.state[table] ?? dump.control[table] ?? []).map(([, row]) => row);
}

export function pendingJobs(dump: Dump): { jobId: string; dueTick: string; enqueueSeq: string }[] {
  return rowsOf(dump, 'job')
    .filter((j) => j.status === 'pending')
    .map((j) => ({ jobId: j.jobId, dueTick: j.dueTick, enqueueSeq: j.enqueueSeq }));
}
