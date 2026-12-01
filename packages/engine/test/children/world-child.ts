// Child process for the engine tests. Usage: world-child <mode> <dir> [arg]
//
//   init           Create the G1 world (worldId "w-test") and exit. MW_FAULT=<point>@0 kills it mid-creation.
//   baseline       Run the spec §7 sequence through the engine, resumably: accept k1, accept k2,
//                  then tick until tick 6. Prints one line per acknowledged operation.
//                  MW_FAULT=<point>@<commitNo> makes the store kill this process mid-commit.
//   run <ms>       Start the real-time runner with the request port; "stop" on stdin closes it,
//                  "rss" prints `rss <resident set size in bytes>`.
//   churn <n>      After "go" on stdin: n rounds of (accept a 1-grain transfer, tick), as fast as possible.
import { writeSync } from 'node:fs';
import { G1_PARAMS, G1_SEED, K1_TEXT, K2_TEXT, transferCommand } from '../../../store-sqlite/test/fixtures.ts';
import { WorldEngine, initWorld } from '../../src/index.ts';

/** Synchronous stdout: a line that was printed is in the pipe even if the process dies right after. */
function say(line: string): void {
  writeSync(1, line + '\n');
}

const stdinHandlers = new Map<string, () => void>();
let stdinPending = '';

/** Call `fn` for every line `word` that arrives on stdin. */
function onStdinLine(word: string, fn: () => void): void {
  if (stdinHandlers.size === 0) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      stdinPending += chunk;
      for (let nl = stdinPending.indexOf('\n'); nl !== -1; nl = stdinPending.indexOf('\n')) {
        const line = stdinPending.slice(0, nl).trim();
        stdinPending = stdinPending.slice(nl + 1);
        stdinHandlers.get(line)?.();
      }
    });
  }
  stdinHandlers.set(word, fn);
}

const [mode, dir, arg] = process.argv.slice(2);
if (mode === undefined || dir === undefined) throw new Error('usage: world-child <mode> <dir> [arg]');

if (mode === 'init') {
  const created = initWorld(dir, { seed: G1_SEED, params: G1_PARAMS, worldId: 'w-test', lineageId: 'l-test' });
  say(`created ${created.head.logHead}`);
  process.exit(0);
}

const engine = WorldEngine.open(dir); // fault hook from MW_FAULT
const worldId = engine.worldId;

if (mode === 'baseline') {
  say(`start commitNo=${engine.head().commitNo}`);
  for (const [key, body] of [
    ['k1', K1_TEXT],
    ['k2', K2_TEXT],
  ] as const) {
    const r = engine.accept({ worldId, principalId: 'pA', rawBody: body });
    say(`accept ${key} ${r.code} ${'receipt' in r ? r.receipt.principalSeq : '-'}`);
  }
  while (BigInt(engine.head().tick) < 6n) {
    const r = engine.tick();
    if (r.code !== 'TICKED') throw new Error(`tick failed: ${r.code}`);
    say(`tick ${r.head.tick}`);
  }
  engine.close();
  say('done');
} else if (mode === 'run') {
  await engine.run({ intervalMs: Number(arg ?? '1000') });
  say('ready');
  onStdinLine('rss', () => {
    say(`rss ${String(process.memoryUsage().rss)}`);
  });
  onStdinLine('stop', () => {
    const status = engine.status();
    engine.close();
    say(`closed ${JSON.stringify(status.code === 'OK' ? status.runner : null)}`);
    process.exit(0);
  });
} else if (mode === 'churn') {
  const rounds = Number(arg ?? '100');
  say('ready');
  onStdinLine('go', () => {
    for (let i = 1; i <= rounds; i++) {
      const tick = Number(engine.head().tick);
      const [principal, actor, to] = i % 2 === 1 ? ['pA', 'A', 'B'] : ['pB', 'B', 'A'];
      const a = engine.accept({
        worldId,
        principalId: principal,
        rawBody: transferCommand(`c${i}`, actor, to, 1, tick + 5),
      });
      if (a.code !== 'ACCEPTED') throw new Error(`accept failed: ${a.code}`);
      const t = engine.tick();
      if (t.code !== 'TICKED') throw new Error(`tick failed: ${t.code}`);
    }
    const head = engine.head();
    engine.close();
    say(`done ${head.commitNo} ${head.logHead}`);
    process.exit(0);
  });
} else {
  throw new Error(`unknown mode ${mode}`);
}
