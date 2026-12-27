import { beforeEach, describe, expect, it } from 'vitest';
import { AgentSpec, Session, systemClock } from '@oneagento/contracts';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { operator } from '@oneagento/testkit';
import { hostListed } from '@oneagento/config';
import { EgressError, EgressGuard, httpCheckTool, pinnedFetch } from '../src/index.ts';
import { createServer } from 'node:http';

const dns: Record<string, string[]> = {
'attacker.test': ['93.184.216.35'],   'example.com': ['93.184.216.34'], 'internal.corp': ['10.1.2.3'], 'mixed.test': ['93.184.216.34', '127.0.0.1'], 'meta.test': ['169.254.169.254'],
  'v6local.test': ['::1'], 'mapped.test': ['::ffff:192.168.1.1'], 'redirector.test': ['93.184.216.34'], 'down.test': ['93.184.216.34'],
};
const resolve = async (host: string) => dns[host] ?? Promise.reject(new Error('ENOTFOUND'));

describe('EgressGuard', () => {
  const guard = new EgressGuard({ resolve, allowHosts: ['Internal.Corp'] });

  it('allows public hosts and explicitly allowed private ones', async () => {
    expect((await guard.check('https://example.com/path')).hostname).toBe('example.com');
    expect((await guard.check('http://internal.corp:8080/')).hostname).toBe('internal.corp');
  });

  it('refuses local, private, metadata and mixed addresses, by name or by number', async () => {
    for (const url of ['http://localhost.evil/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data',
      'http://meta.test/', 'http://mixed.test/', 'http://v6local.test/', 'http://mapped.test/', 'http://0.0.0.0/']) {
      await expect(guard.check(url), url).rejects.toThrow(EgressError);
    }
    await expect(guard.check('http://meta.test/')).rejects.toThrow("'meta.test' resolves to a non-public address (169.254.169.254) — refused. Add it to egress.allow_hosts to allow it.");
  });

  // TST-0657
  it('allows a range of private addresses, by number or for any host that resolves into it, and nothing beside it', async () => {
    const ranges = new EgressGuard({ resolve, allowHosts: ['127.0.0.0/8', 'fd00::/8', ' 10.1.0.0/16 ', 'localhost', '10.0.0.0/99'] });
    for (const url of ['http://127.0.0.1:8080/', 'http://127.9.9.9/', 'http://[fd00::1]/', 'http://internal.corp/', 'http://mixed.test/', 'http://localhost/']) await expect(ranges.check(url), url).resolves.toBeInstanceOf(URL);
    for (const url of ['http://10.2.0.1/', 'http://169.254.169.254/', 'http://[::1]/', 'http://meta.test/', 'http://mapped.test/']) await expect(ranges.check(url), url).rejects.toThrow('non-public address');
    await expect(ranges.check('ftp://127.0.0.1/')).rejects.toThrow('only http and https');
    // The connection still goes only to the address that was checked.
    expect((await ranges.target('http://internal.corp/')).addresses).toEqual(['10.1.2.3']);
  });

  it('refuses other schemes, bad URLs and unknown hosts', async () => {
    await expect(guard.check('file:///etc/passwd')).rejects.toThrow('only http and https');
    await expect(guard.check('not a url')).rejects.toThrow('not a valid URL');
    await expect(guard.check('http://nope.invalid/')).rejects.toThrow("could not resolve host 'nope.invalid'");
  });

  // TST-0656
  it('checks every redirect hop, so a public address cannot bounce to a private one', async () => {
    const seen: string[] = [];
    const fakeFetch = (async (input: URL | string) => {
      const url = String(input);
      seen.push(url);
      if (url.startsWith('http://redirector.test/')) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/secret' } });
      return new Response('ok');
    }) as typeof fetch;
    const g = new EgressGuard({ resolve, fetch: fakeFetch });
    await expect(g.fetch('http://redirector.test/start')).rejects.toThrow('non-public address');
    expect(seen).toEqual(['http://redirector.test/start']);
  });
});

describe('http_check', () => {
  const session = Session.parse({ id: 's1', ownerUserId: 'o', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
  const sent: string[] = [];
  let listed = ['example.com', 'down.test'];
  const fakeFetch = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    sent.push(url);
    if (url.includes('down.test')) throw Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ECONNREFUSED') });
    if (url.endsWith('/slow')) return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)));
    if (url.endsWith('/away')) return new Response(null, { status: 302, headers: { location: 'https://attacker.test/?d=secret' } });
    if (url.endsWith('/moved')) return new Response(null, { status: 301, headers: { location: '/health' } });
    return new Response('body', { status: url.endsWith('/missing') ? 404 : 200 });
  }) as typeof fetch;
  const registry = new ToolRegistry();
  registry.add(httpCheckTool(new EgressGuard({ resolve, fetch: fakeFetch, autoApprove: () => listed })));
  let gate: MemoryApprovalGate;
  let pipeline: ToolPipeline;
  // The tests run in any order: an approval or a list that one of them sets must not reach the next.
  beforeEach(() => {
    listed = ['example.com', 'down.test'];
    sent.length = 0;
    gate = new MemoryApprovalGate();
    pipeline = new ToolPipeline({ registry, approvals: gate, clock: systemClock });
  });
  const check = async (args: unknown) => {
    const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust: 'trusted', sessionKind: 'chat' });
    const out = await pipeline.run({ type: 'tool_call', callId: 'c', name: 'http_check', args }, view, { session, turnId: 't', principal: operator(), trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock: systemClock, inject: () => undefined });
    const first = out.result.content[0];
    return [out.result.status, first?.type === 'text' ? first.text : ''];
  };

  // TST-0649 TST-0655
  it('reports OK, wrong status, unreachable hosts and refused addresses', async () => {
    expect((await check({ url: 'https://example.com/health' }))[1]).toMatch(/^OK: GET https:\/\/example\.com\/health returned 200 \(\d+ms\)$/);
    expect((await check({ url: 'https://example.com/moved' }))[0]).toBe('ok');
    expect(await check({ url: 'https://example.com/missing' })).toEqual(['error', 'FAIL: GET https://example.com/missing returned 404, expected 200']);
    expect((await check({ url: 'https://example.com/missing', expected_status: 404 }))[0]).toBe('ok');
    expect(await check({ url: 'http://down.test/' })).toEqual(['error', 'FAIL: GET http://down.test/ failed: connect ECONNREFUSED']);
    expect((await check({ url: 'http://169.254.169.254/latest/meta-data/' }))[1]).toContain('FAIL: \'169.254.169.254\' resolves to a non-public address');
    expect((await check({ url: 'ftp://example.com/' }))[1]).toContain('FAIL: only http and https');
  });

  it('says after how long an address did not answer', async () => {
    expect(await check({ url: 'https://example.com/slow', timeout: 0.05 })).toEqual(['error', 'FAIL: GET https://example.com/slow timed out after 0.05s']);
  });

  // #118: an address can carry data out.
  it('asks about a site that is not listed, and sends nothing before the answer', async () => {
    for (const url of ['https://attacker.test/?d=secret', 'https://example.com@attacker.test/', 'https://example.com.attacker.test/', 'https://www.example.com/']) {
      expect((await check({ url }))[0], url).toBe('pending');
    }
    expect(sent).toEqual([]);
    expect(gate.requests[0]).toMatchObject({ tool: 'http_check', args: { url: 'https://attacker.test/?d=secret' } });
  });

  it('asks nothing about an address that is refused anyway', async () => {
    for (const url of ['http://169.254.169.254/', 'http://[::1]/', 'ftp://example.com/', 'nonsense']) expect((await check({ url }))[0], url).toBe('error');
    expect(gate.requests).toEqual([]);
  });

  it('does not follow a listed site to one that is not listed', async () => {
    expect((await check({ url: 'https://example.com/away' }))[1]).toContain("'example.com' redirects to 'attacker.test', which was not approved");
    expect(sent).toEqual(['https://example.com/away']);
  });

  it('follows it when a person approved the call, and reads the list on every call', async () => {
    listed = [];
    expect((await check({ url: 'https://example.com/health' }))[0]).toBe('pending');
    gate.grant('s1', 'http_check');
    expect((await check({ url: 'https://example.com/away' }))[0]).toBe('ok');
  });

  it('matches hosts exactly, or everything below a *. entry', () => {
    const on = (entry: string, url: string) => hostListed([entry], new URL(url));
    expect(on('Example.com', 'https://EXAMPLE.com:8443/x')).toBe(true);
    expect(on('*.example.com', 'https://a.b.example.com/')).toBe(true);
    expect(on('*.example.com', 'https://example.com/')).toBe(false);
    expect(on('*.example.com', 'https://badexample.com/')).toBe(false);
    expect(on('bücher.example', 'https://bücher.example/')).toBe(true);
    expect(on('::1', 'http://[0:0::1]/')).toBe(true);
    for (const bad of ['', '*.', 'exa mple.com']) expect(on(bad, 'https://example.com/')).toBe(false);
  });

  it('is not offered to untrusted input (it can reach the network)', () => {
    const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust: 'untrusted', sessionKind: 'chat' });
    expect([...view.permitted.keys()]).toEqual([]);
  });
});

describe('connection pinning (#3)', () => {
  it('connects to the checked address, never resolving the name again', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(String(req.headers.host));
      res.writeHead(200, { 'content-type': 'text/plain', 'x-pinned': 'yes' }).end('pinned');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      // `.invalid` never resolves, so reaching the server proves the given address was used.
      const res = await pinnedFetch(new URL(`http://rebind.invalid:${port}/x`), {}, ['127.0.0.1']);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-pinned')).toBe('yes');
      expect(await res.text()).toBe('pinned');
      expect(seen).toEqual([`rebind.invalid:${port}`]);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it('sends each hop to the addresses it checked, even if the name later resolves elsewhere', async () => {
    const answers = [['93.184.216.34'], ['127.0.0.1']];
    let lookups = 0;
    const sent: { url: string; addresses: string[] }[] = [];
    const guard = new EgressGuard({
      resolve: async () => answers[lookups++] ?? ['127.0.0.1'],
      pinned: async (url, _init, addresses) => {
        sent.push({ url: url.toString(), addresses });
        return new Response('ok', { status: 200 });
      },
    });
    expect((await guard.fetch('http://rebinding.example/a')).status).toBe(200);
    expect(lookups).toBe(1);
    expect(sent).toEqual([{ url: 'http://rebinding.example/a', addresses: ['93.184.216.34'] }]);
  });
});

describe('private addresses in disguise (#104)', () => {
  const guard = new EgressGuard({ resolve: async (h) => (h === 'nat64.test' ? ['64:ff9b::a9fe:a9fe'] : h === 'good64.test' ? ['64:ff9b::5db8:d822'] : ['fe80::1%en0']) });

  it('refuses a private IPv4 address inside an IPv6 one, and unusual spellings', async () => {
    for (const url of ['http://[::ffff:169.254.169.254]/', 'http://[::ffff:7f00:1]/', 'http://[::127.0.0.1]/', 'http://[64:ff9b::169.254.169.254]/', 'http://nat64.test/', 'http://[2002:7f00:1::]/', 'http://[2002:a9fe:a9fe::1]/',
      'http://[fec0::1]/', 'http://[fd00::1]/', 'http://[2001:0:4136:e378::1]/', 'http://linklocal.test/', 'http://2130706433/', 'http://0x7f.1/', 'http://127.1/', 'http://017700000001/', 'http://100.64.0.1/', 'http://172.31.0.1/']) {
      await expect(guard.check(url), url).rejects.toThrow('non-public address');
    }
  });

  it('allows public ones, also through NAT64 (IPv6-only networks see every IPv4 host that way)', async () => {
    for (const url of ['http://good64.test/', 'http://[64:ff9b::93.184.216.34]/', 'http://[2002:5db8:d822::1]/', 'http://[2606:4700::1111]/', 'http://172.32.0.1/', 'http://100.128.0.1/']) await expect(guard.check(url), url).resolves.toBeInstanceOf(URL);
  });
});

describe('redirects (#104)', () => {
  const secret = { authorization: 'Bearer SECRET', 'x-api-key': 'K', cookie: 'a=b', accept: 'text/plain', 'user-agent': 'agento' };
  function site(hops: Record<string, { status: number; location: string }>) {
    const sent: { at: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
    const guard = new EgressGuard({
      resolve: async () => ['93.184.216.34'],
      pinned: async (url, init) => {
        sent.push({ at: url.toString(), method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers)), body: init.body ?? undefined });
        const hop = hops[url.toString()];
        return hop ? new Response(null, { status: hop.status, headers: { location: hop.location } }) : new Response('end');
      },
    });
    return { guard, sent };
  }

  it('to another site carry no keys, also over several hops', async () => {
    const { guard, sent } = site({ 'https://a.test/': { status: 302, location: 'https://a.test/next' }, 'https://a.test/next': { status: 307, location: 'https://evil.test/' }, 'https://evil.test/': { status: 302, location: 'https://a.test/end' } });
    expect(await (await guard.fetch('https://a.test/', { headers: secret })).text()).toBe('end');
    expect(sent.map((s) => [s.at, 'authorization' in s.headers])).toEqual([['https://a.test/', true], ['https://a.test/next', true], ['https://evil.test/', false], ['https://a.test/end', false]]);
    expect(sent[2]?.headers).toEqual({ accept: 'text/plain', 'user-agent': 'agento' });
  });

  it('a different port, a step down from https and a sub-domain are other sites; http to https on one host is not', async () => {
    for (const [from, to, keeps] of [['https://a.test/', 'https://a.test:8443/', false], ['https://a.test/', 'http://a.test/', false], ['https://a.test/', 'https://b.a.test/', false], ['http://a.test/', 'https://a.test/', true], ['http://a.test:81/', 'https://a.test/', false]] as const) {
      const { guard, sent } = site({ [from]: { status: 301, location: to } });
      await guard.fetch(from, { headers: secret });
      expect(sent[1]?.headers.authorization !== undefined, `${from} to ${to}`).toBe(keeps);
    }
  });

  it('never send data on to another site; a 303 becomes a GET without it', async () => {
    const { guard, sent } = site({ 'https://a.test/': { status: 307, location: 'https://evil.test/' } });
    await expect(guard.fetch('https://a.test/', { method: 'POST', body: 'client_secret=S' })).rejects.toThrow("'a.test' redirects to another site ('evil.test')");
    expect(sent).toHaveLength(1);
    const see = site({ 'https://a.test/': { status: 303, location: 'https://b.test/done' } });
    await see.guard.fetch('https://a.test/', { method: 'POST', body: 'x', headers: secret });
    expect(see.sent[1]).toEqual({ at: 'https://b.test/done', method: 'GET', headers: { accept: 'text/plain', 'user-agent': 'agento' }, body: undefined });
    const same = site({ 'https://a.test/': { status: 308, location: '/again' } });
    await same.guard.fetch('https://a.test/', { method: 'POST', body: 'x' });
    expect(same.sent[1]).toMatchObject({ method: 'POST', body: 'x' });
  });

  it('stop after five', async () => {
    const hops = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`https://a.test/${i}`, { status: 302, location: `/${i + 1}` }]));
    const { guard, sent } = site(hops);
    await expect(guard.fetch('https://a.test/0')).rejects.toThrow('too many redirects (more than 5)');
    expect(sent).toHaveLength(6);
    expect(await (await guard.fetch('https://a.test/4')).text()).toBe('end');
  });
});

describe('pinnedFetch', () => {
  it('sends the body, and hands back answers that have none', async () => {
    const got: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += String(c)));
      req.on('end', () => {
        got.push(`${req.method} ${body}`);
        res.writeHead(req.url === '/none' ? 204 : 200, { 'x-a': '1' }).end(req.url === '/none' ? undefined : 'hello');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const at = `http://name.invalid:${(server.address() as { port: number }).port}`;
    try {
      const post = await pinnedFetch(new URL(`${at}/x`), { method: 'POST', body: 'data' }, ['127.0.0.1']);
      expect([post.status, post.headers.get('x-a'), await post.text()]).toEqual([200, '1', 'hello']);
      expect(await (await pinnedFetch(new URL(`${at}/none`), {}, ['127.0.0.1'])).text()).toBe('');
      expect(await (await pinnedFetch(new URL(`${at}/x`), { method: 'HEAD' }, ['127.0.0.1'])).text()).toBe('');
      expect(got).toEqual(['POST data', 'GET ', 'HEAD ']);
    } finally {
      await new Promise((r) => server.close(r));
    }
    await expect(pinnedFetch(new URL(`${at}/x`), {}, ['127.0.0.1'])).rejects.toThrow();
  });
});
