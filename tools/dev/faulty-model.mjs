// A fake OpenAI-compatible model that breaks on purpose, for trying OneAgento's failure handling by hand.
//   node tools/dev/faulty-model.mjs <empty|truncate|cut|hang|garbage|overloaded|429|503|ok> [failures] [port]
// The first <failures> requests fail (default 1; "all" = every one), later ones answer normally.
import { createServer, request } from 'node:http';
import { URL } from 'node:url';
import { FaultModelServer } from '../../packages/testkit/src/fault-model.ts';

const [mode = 'empty', failures = '1', port = '14199'] = process.argv.slice(2);
const text = 'This is only half of ';
const steps = {
  ok: { do: 'answer', text: 'All good.' }, empty: { do: 'empty' }, truncate: { do: 'truncate', text }, cut: { do: 'cut', text }, hang: { do: 'hang' }, garbage: { do: 'garbage' },
  overloaded: { do: 'error-event', message: 'Overloaded', code: 502 }, 429: { do: 'status', status: 429, headers: { 'retry-after': '2' } }, 503: { do: 'status', status: 503 },
};
if (!steps[mode]) {
  console.error(`unknown mode '${mode}': ${Object.keys(steps).join(', ')}`);
  process.exit(1);
}
const limit = failures === 'all' ? Infinity : Number(failures);
const model = new FaultModelServer((_request, n) => {
  const step = n <= limit ? steps[mode] : steps.ok;
  console.log(`request ${n}: ${step.do}`);
  return step;
});
const at = new URL(await model.listen());
// The model listens on a free port; this gives it a fixed one.
createServer((req, res) => {
  const up = request({ host: at.hostname, port: at.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
    r.on('error', () => res.destroy());
    r.on('aborted', () => res.destroy());
  });
  up.on('error', () => res.destroy());
  req.pipe(up);
}).listen(Number(port), '127.0.0.1', () => console.log(`faulty model (${mode}, first ${failures}) on http://127.0.0.1:${port}/v1`));
