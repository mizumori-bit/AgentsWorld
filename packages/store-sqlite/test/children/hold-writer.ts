// Child process for the writer-lock tests: open the writer of <dir>, say so, and
// stay alive until killed (or until "stop" arrives on stdin).
import { writeSync } from 'node:fs';
import { openWriter } from '../../src/index.ts';

function say(line: string): void {
  writeSync(1, line + '\n');
}

const dir = process.argv[2];
if (dir === undefined) throw new Error('usage: hold-writer <dir>');

const writer = openWriter(dir, { fault: null });
say(`ready commitNo=${writer.readHead().commitNo}`);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  if (chunk.includes('stop')) {
    writer.close();
    say('closed');
    process.exit(0);
  }
});
// keep the event loop alive and prove the lock is still ours
setInterval(() => {
  if (!writer.lockHeld) {
    say('LOCK-LOST');
    process.exit(3);
  }
}, 50);
