// CLI wrapper: `npm run scenario -- <scenario.json>` prints the golden-format
// JSON of profile §10 to stdout. This file lives outside `src` because it does
// file I/O; the pure runner is `runScenario` in @mw/core.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { runScenario } from '../src/index.ts';

function main(argv: readonly string[]): number {
  const file = argv[0];
  if (file === undefined || argv.length !== 1) {
    process.stderr.write('usage: npm run scenario -- <scenario.json>\n');
    return 2;
  }
  // The scenario document itself is read leniently on purpose: acceptRaw steps
  // may carry bodies that the strict parser must reject.
  const scenario: unknown = JSON.parse(readFileSync(file, 'utf8'));
  process.stdout.write(`${JSON.stringify(runScenario(scenario), null, 2)}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
