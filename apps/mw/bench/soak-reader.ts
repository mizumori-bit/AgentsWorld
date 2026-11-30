// One concurrent reader of the soak harness: repeatedly reads head + every row and
// recomputes both roots inside one read transaction. Prints a JSON summary on "stop".
import { writeSync } from 'node:fs';
import { openReader } from '@mw/store-sqlite';

const dir = process.argv[2];
const periodMs = Number(process.argv[3] ?? '200');
if (dir === undefined) throw new Error('usage: soak-reader <dir> [periodMs]');

const reader = openReader(dir);
const durations: number[] = [];
const seen = new Set<string>();
let failures = 0;
let stopped = false;

function readOnce(): void {
  const started = performance.now();
  try {
    reader.withReadSnapshot((view) => {
      seen.add(view.readHead().commitNo);
      view.loadState(); // throws unless rows, roots, log tail and head agree
    });
  } catch {
    failures += 1;
  }
  durations.push(performance.now() - started);
}

function loop(): void {
  if (stopped) return;
  readOnce();
  setTimeout(loop, periodMs);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  if (!chunk.includes('stop')) return;
  stopped = true;
  reader.close();
  const sorted = [...durations].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? 0;
  writeSync(
    1,
    `${JSON.stringify({ reads: durations.length, boundariesSeen: seen.size, failures, readMs: { p50: at(50), p95: at(95), max: sorted.at(-1) ?? 0 } })}\n`,
  );
  process.exit(0);
});

loop();
