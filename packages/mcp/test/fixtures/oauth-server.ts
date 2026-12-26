// An MCP server behind OAuth, for tests: protected-resource metadata (RFC 9728), authorization
// server metadata (RFC 8414), dynamic client registration (RFC 7591), authorization code with
// PKCE (S256) and refresh tokens. The authorize step approves at once, as if the user clicked yes.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface OAuthFixture {
  base: string;
  url: string;
  registrations: { client_id: string; redirect_uris: string[] }[];
  tokenRequests: Record<string, string>[];
  /** Makes every access token issued so far invalid (forces a refresh). */
  expireAccessTokens(): void;
  /** The next authorize request answers with this OAuth error instead of a code. */
  denyNext(error: string, description?: string): void;
  /** Clients registered out of band ("bring your own client"). */
  preRegister(clientId: string, secret?: string): void;
  close(): Promise<void>;
}

const b64url = (b: Buffer) => b.toString('base64url');

export interface OAuthFixtureOptions {
  port?: number;
  /** Show an Allow / Deny page at the authorize step, as a real provider would (for hand testing). */
  consent?: boolean;
}

export async function startOAuthMcpServer(options: OAuthFixtureOptions = {}): Promise<OAuthFixture> {
  const clients = new Map<string, { secret?: string; redirect_uris: string[] }>();
  const codes = new Map<string, { clientId: string; challenge: string; redirect: string }>();
  const access = new Set<string>();
  const refresh = new Map<string, string>();
  const registrations: OAuthFixture['registrations'] = [];
  const tokenRequests: OAuthFixture['tokenRequests'] = [];
  let deny: { error: string; description?: string } | undefined;
  let base = '';

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const body = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => resolve(data));
    });
  const issue = (clientId: string) => {
    const token = b64url(randomBytes(16));
    const rt = b64url(randomBytes(16));
    access.add(token);
    refresh.set(rt, clientId);
    return { access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: rt };
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', base);
    if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (u.pathname.startsWith('/.well-known/oauth-authorization-server') || u.pathname.startsWith('/.well-known/openid-configuration')) {
      return json(res, 200, {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      });
    }
    if (u.pathname === '/register' && req.method === 'POST') {
      const meta = JSON.parse(await body(req)) as { redirect_uris: string[] };
      const clientId = `dcr-${registrations.length + 1}`;
      clients.set(clientId, { redirect_uris: meta.redirect_uris });
      registrations.push({ client_id: clientId, redirect_uris: meta.redirect_uris });
      return json(res, 201, { ...meta, client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000) });
    }
    if (u.pathname === '/authorize') {
      const q = u.searchParams;
      const client = clients.get(q.get('client_id') ?? '');
      const redirect = q.get('redirect_uri') ?? '';
      if (!client || (client.redirect_uris.length && !client.redirect_uris.includes(redirect))) return json(res, 400, { error: 'invalid_request', error_description: 'unknown client or redirect' });
      if (options.consent && !q.has('decision')) {
        const link = (decision: string) => { const u2 = new URL(u); u2.searchParams.set('decision', decision); return u2.pathname + u2.search; };
        const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><title>Test sign-in</title><body style="font:15px system-ui;max-width:30rem;margin:15vh auto"><h1>Test OAuth server</h1>`
          + `<p>Let <b>${esc(q.get('client_id') ?? '')}</b> use the test MCP server?</p><p><a href="${esc(link('allow'))}">Allow</a> &nbsp; <a href="${esc(link('deny'))}">Deny</a></p></body>`,
        );
        return;
      }
      if (q.get('decision') === 'deny') deny = { error: 'access_denied', description: 'you clicked Deny' };
      const back = new URL(redirect);
      if (q.get('state')) back.searchParams.set('state', q.get('state') as string);
      if (deny) {
        back.searchParams.set('error', deny.error);
        if (deny.description) back.searchParams.set('error_description', deny.description);
        deny = undefined;
      } else {
        if (q.get('code_challenge_method') !== 'S256') return json(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' });
        const code = b64url(randomBytes(12));
        codes.set(code, { clientId: q.get('client_id') as string, challenge: q.get('code_challenge') ?? '', redirect });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { location: back.toString() }).end();
      return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const p = Object.fromEntries(new URLSearchParams(await body(req)));
      tokenRequests.push(p);
      const client = clients.get(p.client_id ?? '');
      if (!client || (client.secret && client.secret !== p.client_secret)) return json(res, 401, { error: 'invalid_client' });
      if (p.grant_type === 'authorization_code') {
        const c = codes.get(p.code ?? '');
        codes.delete(p.code ?? '');
        const verified = c && c.clientId === p.client_id && c.redirect === p.redirect_uri && b64url(createHash('sha256').update(p.code_verifier ?? '').digest()) === c.challenge;
        if (!verified) return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, issue(c?.clientId as string));
      }
      if (p.grant_type === 'refresh_token') {
        const owner = refresh.get(p.refresh_token ?? '');
        if (owner !== p.client_id) return json(res, 400, { error: 'invalid_grant' });
        refresh.delete(p.refresh_token ?? '');
        return json(res, 200, issue(owner as string));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (u.pathname === '/mcp') {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !access.has(auth.slice(7))) {
        res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`, 'content-type': 'application/json' }).end('{"error":"invalid_token"}');
        return;
      }
      const mcp = new McpServer({ name: 'oauth-fixture', version: '1.0.0' });
      mcp.registerTool('whoami', { description: 'Who is signed in.', inputSchema: {}, annotations: { readOnlyHint: true } }, () => ({ content: [{ type: 'text', text: 'signed in' }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => void transport.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    json(res, 404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  return {
    base,
    url: `${base}/mcp`,
    registrations,
    tokenRequests,
    expireAccessTokens: () => access.clear(),
    denyNext: (error, description) => (deny = { error, description }),
    preRegister: (clientId, secret) => clients.set(clientId, { secret, redirect_uris: [] }),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
