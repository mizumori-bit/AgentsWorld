// Entry point of the `mw` command: one JSON document on stdout, then the exit value.
import { writeSync } from 'node:fs';
import { render, runCli } from './cli.ts';

const outcome = await runCli(process.argv.slice(2));
writeSync(1, render(outcome.output));
// `run` keeps the process alive until it is signalled or its runner halts; every other command is finished here
if (outcome.keepAlive !== true) process.exit(outcome.exitCode);
if (outcome.ended !== undefined) {
  const end = await outcome.ended;
  writeSync(1, render(end.output));
  process.exit(end.exitCode);
}
