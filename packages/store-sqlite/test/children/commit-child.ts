// Child process for the storage crash tests: replay the §7 baseline history
// (computed by @mw/core) into the store of <dir>, starting after the stored
// head, printing "ack <commitNo>" after each commit returned.
//   MW_FAULT=<point>@<commitNo> makes the store kill this process mid-commit.
//   mode "pause": after the first ack, wait to be killed from outside.
import { writeSync } from 'node:fs';
import { openWriter } from '../../src/index.ts';
import { BASELINE_STEPS, controlRun } from '../fixtures.ts';

/** Synchronous stdout: a line that was printed is in the pipe even if the process dies right after. */
function say(line: string): void {
  writeSync(1, line + '\n');
}

const dir = process.argv[2];
const mode = process.argv[3] ?? 'run';
if (dir === undefined) throw new Error('usage: commit-child <dir> [run|pause]');

const control = controlRun(BASELINE_STEPS);
const writer = openWriter(dir); // fault hook from MW_FAULT
const start = Number(writer.readHead().commitNo) + 1;
say(`start ${start}`);
for (let n = start; n < control.commits.length; n++) {
  writer.commit(control.commits[n]!);
  say(`ack ${n}`);
  if (mode === 'pause') {
    setInterval(() => undefined, 1000);
    await new Promise(() => undefined);
  }
}
writer.close();
say('done');
