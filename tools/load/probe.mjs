// Loaded into the server under test (--import): on SIGUSR2 it collects garbage and writes what is left,
// with how long the event loop was held up since the last time.
import { renameSync, writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { writeHeapSnapshot } from 'node:v8';

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
process.on('SIGUSR2', () => {
  const loop = { p99Ms: Math.round(delay.percentile(99) / 1e6), maxMs: Math.round(delay.max / 1e6) };
  globalThis.gc?.();
  if (process.env.LOAD_SNAPSHOTS) writeHeapSnapshot(`${process.env.LOAD_SNAPSHOTS}/${Date.now()}.heapsnapshot`);
  // In one step: the driver is waiting for this file and must not see half of it.
  writeFileSync(`${process.env.LOAD_PROBE}.new`, JSON.stringify({ at: Date.now(), ...process.memoryUsage(), loop }));
  renameSync(`${process.env.LOAD_PROBE}.new`, process.env.LOAD_PROBE);
  delay.reset();
});
