// Vitest global setup: everything a test puts in the system's temporary folder goes into one folder
// of this run, which is removed when the run ends. Without it each run left about 260 MB behind.
// AGENTO_TEST_KEEP_TMP=1 keeps it, to look at what a failed test wrote.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function setup(): () => void {
  const before = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  // Short, because the path of a Unix socket may have about 100 characters.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agt-'));
  // The test processes start after this and take these over.
  Object.assign(process.env, { TMPDIR: dir, TEMP: dir, TMP: dir });
  return () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    if (process.env.AGENTO_TEST_KEEP_TMP === '1') console.log(`kept the tests' files: ${dir}`);
    else rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  };
}
