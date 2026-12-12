// Entry point of the `mw` command: one JSON document on stdout, then the exit value.
import { writeSync } from 'node:fs';
import { render, runCli } from './cli.ts';

const outcome = await runCli(process.argv.slice(2));
writeSync(1, render(outcome.output));
// `muse call poll --cursor-file F`: F moves on only after the page went out
if (outcome.afterOutput !== undefined) {
  try {
    outcome.afterOutput();
  } catch (e) {
    // the document stands, but F still holds the cursor before it: poll again (the page repeats)
    writeSync(2, `mw: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(3);
  }
}
// `run` keeps the process alive until it is signalled or its runner halts; every other command is finished here
if (outcome.keepAlive !== true) process.exit(outcome.exitCode);
if (outcome.ended !== undefined) {
  const end = await outcome.ended;
  writeSync(1, render(end.output));
  process.exit(end.exitCode);
}
