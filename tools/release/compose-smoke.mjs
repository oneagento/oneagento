#!/usr/bin/env node
/* global setTimeout */
// Starts each setup in deploy/ as it is written and uses it. Replaced are only the addresses on this
// machine, and the models: a small stand-in answers for OpenRouter and for Ollama, so nothing costs
// money and no model is downloaded.
//
//   npm run release:compose-smoke -- --image agento:dev [--context colima] [ollama website postgres]
//
// The projects are named agento-smoke-<name>-<random> and removed with their volumes at the end.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values: opts, positionals } = parseArgs({ allowPositionals: true, options: { image: { type: 'string', default: 'agento:dev' }, context: { type: 'string' } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = randomBytes(3).toString('hex');
const tmp = mkdtempSync(join(tmpdir(), 'agento-compose-'));
const prefix = opts.context ? ['--context', opts.context] : [];

const expect = (ok, text) => {
  if (!ok) throw new Error(text);
};

// Answers like Ollama and OpenRouter do, with the model's name, the key it was given and the question.
const MODEL = `require('http').createServer(async (q, s) => { let b = ''; for await (const c of q) b += c; if (!q.url.endsWith('/chat/completions')) { s.writeHead(404); return s.end('{}'); } const { model, messages } = JSON.parse(b); s.writeHead(200, { 'content-type': 'text/event-stream' }); const send = (o) => s.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model, ...o }) + '\\n\\n'); const said = 'Answer from ' + model + ', key ' + (q.headers.authorization || 'none') + ', asked: ' + JSON.stringify(messages).slice(-400); send({ choices: [{ index: 0, delta: { role: 'assistant', content: said }, finish_reason: null }] }); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }); s.end('data: [DONE]\\n\\n'); }).listen(11434)`;
const standIn = { image: opts.image, entrypoint: ['node'], command: ['-e', MODEL.replaceAll('$', '$$')], healthcheck: { test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:11434/').then(() => process.exit(0), () => process.exit(1))"], interval: '1s', retries: 20 } };

const SETUPS = {
  ollama: {
    services: { ollama: standIn, model: { image: opts.image, entrypoint: ['node'], command: ['-e', '0'], healthcheck: { disable: true } } },
    async use(c) {
      const said = await c.task('What is new?');
      expect(said.includes('Answer from qwen3:8b'), `the answer was: ${said}`);
    },
  },
  website: {
    env: { DOMAIN: 'localhost', WEBSITE: 'https://www.example.com', OPENROUTER_API_KEY: 'made-up-key' },
    agent: { environment: { AGENTO__PROVIDERS__openrouter__BASE_URL: 'http://stand-in:11434/v1' } },
    services: { 'stand-in': standIn },
    ports: { caddy: ['127.0.0.1::443'] },
    async use(c) {
      const port = Number((await c.compose('port', 'caddy', '443')).trim().split(':').at(-1));
      // Caddy signs the certificate for `localhost` itself; nobody but this test has to believe it.
      const call = (method, path, { token, body, host = 'localhost' } = {}) => new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method, path, servername: 'localhost', rejectUnauthorized: false, headers: { host, origin: 'https://www.example.com', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, async (res) => {
          let text = '';
          for await (const chunk of res) text += chunk;
          resolve({ status: res.statusCode, headers: res.headers, text });
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
      let visitor;
      // The certificate takes a moment.
      for (let i = 0; ; i++) {
        visitor = await call('POST', '/api/v2/auth/visitor').catch((err) => ({ status: 0, text: err.message }));
        if (visitor.status || i === 40) break;
        await sleep(250);
      }
      expect(visitor.status === 200 || visitor.status === 201, `a visitor got ${visitor.status}: ${visitor.text}`);
      expect(visitor.headers['access-control-allow-origin'] === 'https://www.example.com', 'the page may not read the answer');
      const { token } = JSON.parse(visitor.text);
      const reply = await call('POST', '/api/v2/messages', { token, body: { text: 'When are you open?', wait: true } });
      expect(reply.status === 200 && reply.text.includes('made-up-key'), `the answer was ${reply.status}: ${reply.text}`);
      for (const path of ['/health', '/metrics', '/api/v2/config', '/api/v2/secrets', '/api/v2/openapi.json']) {
        const r = await call('GET', path, { token });
        expect(r.status === 404 && !r.text, `${path} is reachable from outside: ${r.status} ${r.text.slice(0, 200)}`);
      }
      const bases = JSON.parse(await c.compose('exec', '-T', 'agento', 'node', '-e', "fetch('http://127.0.0.1:14014/api/v2/knowledge', { headers: { authorization: 'Bearer ' + require('fs').readFileSync('/data/state/admin-token', 'utf8').trim() } }).then((r) => r.text()).then(console.log)"));
      return `a visitor was answered over HTTPS; settings, keys and logs are not reachable; documents: ${JSON.stringify(bases).slice(0, 300)}`;
    },
  },
  postgres: {
    env: { PG_PASSWORD: randomBytes(24).toString('hex'), MONITORING_HOOK: randomBytes(24).toString('hex'), OPENROUTER_API_KEY: 'made-up-key' },
    agent: { environment: { AGENTO__PROVIDERS__openrouter__BASE_URL: 'http://stand-in:11434/v1' } },
    services: { 'stand-in': standIn },
    async use(c) {
      const said = await c.task('Remember the number 4711');
      expect(said.includes('made-up-key'), `the answer was: ${said}`);
      const rows = () => c.compose('exec', '-T', 'postgres', 'psql', '-U', 'agento', '-tAc', "SELECT count(*) FROM messages WHERE parts::text LIKE '%4711%'");
      expect(Number(await rows()) > 0, 'the conversation is not in Postgres');
      // As in an upgrade: new containers, the same volumes.
      await c.compose('down');
      await c.compose('up', '-d', '--wait');
      expect(Number(await rows()) > 0, 'the conversation is gone after down and up');
      expect(/postgres/i.test(await c.agento('doctor')), 'agento doctor does not name Postgres');
      const dump = await c.compose('exec', '-T', 'postgres', 'pg_dump', '-U', 'agento', 'agento');
      expect(dump.includes('4711'), 'pg_dump does not hold the conversation');
      return 'the conversation is in Postgres, survives new containers, and is in the dump';
    },
  },
};

const projects = [];
function open(name) {
  const setup = SETUPS[name];
  const project = `agento-smoke-${name}-${run}`;
  // JSON is YAML, but the tags that replace a list instead of adding to it are not JSON.
  const services = { ...setup.services, agento: { ...setup.agent, image: opts.image, build: '!reset', ports: '!reset' } };
  for (const [service, ports] of Object.entries(setup.ports ?? {})) services[service] = { ports: `!override ${JSON.stringify(ports)}` };
  if (name === 'ollama') for (const s of ['ollama', 'model']) services[s] = { ...services[s], volumes: '!reset' };
  const text = JSON.stringify({ services }, null, 2).replace(/"!reset"/g, '!reset null').replace(/"!override (.*)"/g, (_, list) => `!override ${JSON.parse(`"${list}"`)}`);
  const file = join(tmp, `${name}.yaml`);
  writeFileSync(file, text);
  const base = [...prefix, 'compose', '-p', project, '-f', join(root, 'deploy', name, 'compose.yaml'), '-f', file];
  // Nothing from a .env somebody wrote for real use.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: '1', ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}), ...setup.env };
  projects.push({ base, env });
  const compose = (...args) => new Promise((resolve, reject) => {
    execFile('docker', [...base, ...args], { env, timeout: 180_000, maxBuffer: 50_000_000 }, (err, stdout, stderr) => (err ? reject(new Error(`docker compose ${args.join(' ')}:\n${stdout.slice(-2500)}${stderr.slice(-2500)}`)) : resolve(stdout)));
  });
  const agento = (...args) => compose('exec', '-T', 'agento', 'agento', ...args);
  return { compose, agento, task: (text) => agento('task', text) };
}
process.on('exit', () => {
  for (const { base, env } of projects) {
    try {
      execFileSync('docker', [...base, 'down', '-v', '--remove-orphans', '-t', '3'], { env, stdio: 'ignore' });
    } catch {
      console.error(`could not remove ${base.join(' ')}`);
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(130));

let failures = 0;
await Promise.all((positionals.length ? positionals : Object.keys(SETUPS)).map(async (name) => {
  const t = Date.now();
  let line;
  try {
    const c = open(name);
    try {
      await c.compose('up', '-d', '--wait', '--no-build');
    } catch (err) {
      throw new Error(`${err.message}\n${await c.compose('logs', '--tail', '40').catch(() => '')}`, { cause: err });
    }
    const warnings = (await c.agento('validate').catch((err) => err.message)).trim();
    const note = await SETUPS[name].use(c);
    line = `ok   deploy/${name} (${((Date.now() - t) / 1000).toFixed(1)} s)${note ? `: ${note}` : ''}\n       agento validate: ${warnings.split('\n').at(-1)}`;
  } catch (err) {
    failures++;
    line = `FAIL deploy/${name}: ${err.message}`;
  }
  console.log(line);
}));
console.log(`compose smoke: ${failures} errors`);
process.exit(failures ? 1 : 0);
