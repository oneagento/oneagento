import { createServer } from 'node:net';

// Below the ports a system hands out for outgoing connections (from 32768 on Linux, 49152 on macOS and Windows):
// a port from there can be taken by any connection between the check and its use.
const FROM = 20_000;
const PARTS = 48;
const PER_PART = 250;

const listen = (port: number, keep = false) => new Promise<boolean>((resolve) => {
  const s = createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => {
    if (keep) { s.unref(); resolve(true); } else s.close(() => resolve(true));
  });
});

/** Each test process has a part of its own: it listens on the first port of it until it ends, which only one can. */
async function claimPart(): Promise<number> {
  for (let i = 0; i < PARTS; i++) {
    const first = FROM + ((process.pid + i) % PARTS) * PER_PART;
    if (await listen(first, true)) return first;
  }
  throw new Error('no free ports for the tests');
}

const first = await claimPart();
let next = 0;

/** `n` ports nothing listens on; none is given out twice before the part is used up. */
export async function freePorts(n: number): Promise<number[]> {
  const out: number[] = [];
  for (let tries = 0; out.length < n; tries++) {
    if (tries > PER_PART * 2) throw new Error('no free port for the tests');
    const port = first + 1 + (next++ % (PER_PART - 1));
    if (await listen(port)) out.push(port);
  }
  return out;
}
