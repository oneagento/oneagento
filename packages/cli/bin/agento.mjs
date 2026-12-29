#!/usr/bin/env node
import { main } from '../src/main.ts';

// The reader went away (`agento config show | head`): nothing more to print, and no reason to fail or to stop a server.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    // macOS says ENOTCONN when the reader left between two writes.
    if (err.code !== 'EPIPE' && err.code !== 'ENOTCONN') throw err;
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`agento: unexpected error: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exitCode = 2;
  },
);
