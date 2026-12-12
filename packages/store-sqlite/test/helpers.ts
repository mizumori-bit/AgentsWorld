// Test harness: temp world directories with cleanup, child processes, retries.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { createWorld } from '../src/index.ts';
import type { StoreOptions } from '../src/index.ts';
import { manifestFor } from './fixtures.ts';
import type { Control } from './fixtures.ts';

export * from './fixtures.ts';

/**
 * Timeout of the tests that drive real processes (the `mw` executable, child worlds) or a long
 * history: alone they take seconds to half a minute, under the whole suite's load several times
 * that (the spec §7 baseline: 27.6 s alone, over the 60 s default in a full `npm test`).
 */
export const SLOW_TEST_TIMEOUT_MS = 300_000;

// ---------------------------------------------------------------------------
// Temp directories (removed after each test; handles must be closed first on Windows)
// ---------------------------------------------------------------------------
const cleanups: (() => void | Promise<void>)[] = [];

/** Register something to close before the temp directories of this test are removed. */
export function onCleanup(fn: () => void | Promise<void>): void {
  cleanups.push(fn);
}

function removeDir(dir: string): void {
  // a killed child may still be releasing its handles
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

export function tempDir(prefix = 'mw-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    removeDir(dir);
  });
  return dir;
}

afterEach(async () => {
  // closers were registered after the directory they live in: run in reverse order
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // keep cleaning
    }
  }
});

/** Create a G1 world directory from a control run's genesis. */
export function createG1(control: Control, options: StoreOptions = {}, dir: string = tempDir()): string {
  const g = control.commits[0]!;
  createWorld(dir, manifestFor(g, control.env), g, control.states[0]!, { fault: null, ...options });
  return dir;
}


// ---------------------------------------------------------------------------
// Child processes (run through tsx, like every other entry point of the repo)
// ---------------------------------------------------------------------------
export type Child = {
  readonly proc: ChildProcess;
  /** Lines printed on stdout so far. */
  readonly lines: string[];
  stderr(): string;
  /** Resolves with the first stdout line matching `test` (also one printed earlier); rejects if the child exits first. */
  waitForLine(test: (line: string) => boolean, timeoutMs?: number): Promise<string>;
  /** Resolves when the process has exited. */
  exited(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** TerminateProcess / SIGKILL, then wait for the exit. */
  kill(): Promise<void>;
  send(line: string): void;
};

export function spawnTs(scriptUrl: URL, args: readonly string[], env: { [name: string]: string } = {}): Child {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (!('MW_FAULT' in env)) delete childEnv['MW_FAULT'];
  const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(scriptUrl), ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
    windowsHide: true,
  });
  const lines: string[] = [];
  const watchers: { test: (line: string) => boolean; resolve: (line: string) => void }[] = [];
  let pendingOut = '';
  let err = '';
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exitWaiters: (() => void)[] = [];
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    pendingOut += chunk;
    for (let nl = pendingOut.indexOf('\n'); nl !== -1; nl = pendingOut.indexOf('\n')) {
      const line = pendingOut.slice(0, nl).replace(/\r$/, '');
      pendingOut = pendingOut.slice(nl + 1);
      lines.push(line);
      for (const w of watchers.filter((x) => x.test(line))) {
        watchers.splice(watchers.indexOf(w), 1);
        w.resolve(line);
      }
    }
  });
  proc.stderr.on('data', (chunk: string) => {
    err += chunk;
  });
  // 'close' fires after the stdio streams ended, so `lines` is complete by then
  proc.on('close', (code, signal) => {
    exit = { code, signal };
    for (const w of exitWaiters.splice(0)) w();
  });
  const exited = (): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
    new Promise((resolve) => {
      const done = (): void => {
        resolve(exit ?? { code: null, signal: null });
      };
      if (exit !== null) done();
      else exitWaiters.push(done);
    });
  const child: Child = {
    proc,
    lines,
    stderr: () => err,
    waitForLine(test, timeoutMs = 20_000) {
      const seen = lines.find(test);
      if (seen !== undefined) return Promise.resolve(seen);
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`child printed no matching line within ${timeoutMs} ms; stdout=${JSON.stringify(lines)} stderr=${err}`));
        }, timeoutMs);
        watchers.push({
          test,
          resolve: (line) => {
            clearTimeout(timer);
            resolve(line);
          },
        });
        void exited().then(() => {
          clearTimeout(timer);
          const late = lines.find(test);
          if (late !== undefined) resolve(late);
          else reject(new Error(`child exited before printing a matching line; stdout=${JSON.stringify(lines)} stderr=${err}`));
        });
      });
    },
    exited,
    async kill() {
      if (exit === null) proc.kill('SIGKILL');
      await exited();
    },
    send(line) {
      proc.stdin.write(`${line}\n`);
    },
  };
  onCleanup(() => child.kill());
  return child;
}

/** Retry `fn` until it stops throwing or rejecting (e.g. while the OS finishes tearing down a killed process). */
export async function eventually<T>(fn: () => T | Promise<T>, timeoutMs = 5000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, stepMs));
    }
  }
}
