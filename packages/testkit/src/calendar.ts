import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeMcpServer } from './mcp-server.ts';

const id = () => randomBytes(9).toString('base64url');
interface Access {
  person: string;
  family: string;
  /** Milliseconds. */
  until: number;
}

/**
 * A calendar other people run: an MCP server that asks each person to sign in at its own login server. The login lets `person`
 * in at once. It is strict: keys are good for this server only, and a renewal token is good once (a second
 * use ends the access, because somebody may have a copy).
 */
export class FakeCalendar {
  readonly mcp = new FakeMcpServer();
  /** Whose browser opens the login page. */
  person = 'mara';
  /** Presses "Cancel". */
  cancel = false;
  /** Login server answers with 503. */
  down = false;
  lifeSeconds = 3600;
  /** Happens after a renewal reached the login server, and before it answers. */
  duringRenewal: (() => Promise<void>) | undefined;
  /** Given with every key; without it a key cannot be renewed. */
  renewable = true;
  /** A client from the settings, which then needs its secret. */
  client: { id: string; secret: string } | undefined;
  readonly log: { path: string; form: URLSearchParams }[] = [];
  readonly entries: { person: string; tool: string; args: Record<string, unknown> }[] = [];
  login = '';

  private readonly clients = new Set<string>();
  private readonly codes = new Map<string, { person: string; challenge: string; redirect: string; client: string; resource: string }>();
  private readonly access = new Map<string, Access>();
  private readonly renewals = new Map<string, { person: string; family: string; used: boolean }>();
  private readonly ended = new Set<string>();
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', this.login);
        const form = new URLSearchParams(body);
        this.log.push({ path: url.pathname, form });
        const json = (status: number, value: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        if (this.down) return json(503, { error: 'temporarily_unavailable' });
        if (url.pathname.startsWith('/.well-known/')) return json(200, this.metadata());
        if (url.pathname === '/register') {
          const client_id = id();
          this.clients.add(client_id);
          return json(201, { ...(JSON.parse(body) as object), client_id });
        }
        if (url.pathname === '/authorize') return this.authorize(url.searchParams, (to) => void res.writeHead(302, { location: to }).end());
        if (url.pathname === '/token') return void (form.get('grant_type') === 'refresh_token' ? this.duringRenewal?.() ?? Promise.resolve() : Promise.resolve()).then(() => this.token(form, json));
        if (url.pathname === '/revoke') {
          const family = this.renewals.get(form.get('token') ?? '')?.family ?? this.access.get(form.get('token') ?? '')?.family;
          if (family) this.ended.add(family);
          return json(200, {});
        }
        return json(404, {});
      });
    });
    this.mcp.tools = [
      { name: 'list_events', description: 'Appointments of the person who asks.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, openWorldHint: false } },
      { name: 'add_event', description: 'Adds an appointment.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }, annotations: { destructiveHint: false } },
    ];
    this.mcp.refuse = (headers) => (this.who(headers.authorization) ? undefined : 401);
    this.mcp.answer = (c) => {
      const person = this.who(c.headers.authorization) as string;
      this.entries.push({ person, tool: c.tool, args: c.args });
      return c.tool === 'add_event' ? `added to the calendar of ${person}` : `${person}: dentist on Friday`;
    };
  }

  private metadata() {
    return {
      issuer: this.login, authorization_endpoint: `${this.login}/authorize`, token_endpoint: `${this.login}/token`, registration_endpoint: `${this.login}/register`, revocation_endpoint: `${this.login}/revoke`,
      response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    };
  }

  /** Whose key it is, while it is good. */
  who(authorization: unknown): string | undefined {
    const a = this.access.get(String(authorization ?? '').replace('Bearer ', ''));
    return a && a.until > Date.now() && !this.ended.has(a.family) ? a.person : undefined;
  }

  private authorize(q: URLSearchParams, go: (to: string) => void): void {
    const back = new URL(q.get('redirect_uri') ?? '');
    if (this.cancel) back.searchParams.set('error', 'access_denied');
    else {
      const code = id();
      this.codes.set(code, { person: this.person, challenge: q.get('code_challenge') ?? '', redirect: back.href, client: q.get('client_id') ?? '', resource: q.get('resource') ?? '' });
      back.searchParams.set('code', code);
    }
    back.searchParams.set('state', q.get('state') ?? '');
    go(back.href);
  }

  private token(form: URLSearchParams, json: (status: number, value: unknown) => void): void {
    const client = form.get('client_id') ?? '';
    if (this.client ? client !== this.client.id || form.get('client_secret') !== this.client.secret : !this.clients.has(client)) return json(401, { error: 'invalid_client' });
    if (form.get('grant_type') === 'refresh_token') {
      const r = this.renewals.get(form.get('refresh_token') ?? '');
      if (r?.used) this.ended.add(r.family);
      if (!r || r.used || this.ended.has(r.family)) return json(400, { error: 'invalid_grant' });
      r.used = true;
      return this.give(r.person, r.family, json);
    }
    const c = this.codes.get(form.get('code') ?? '');
    this.codes.delete(form.get('code') ?? '');
    const fits = c && c.client === client && c.redirect === form.get('redirect_uri') && c.resource === this.mcp.url && form.get('resource') === this.mcp.url && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === c.challenge;
    return fits ? this.give(c.person, id(), json) : json(400, { error: 'invalid_grant' });
  }

  private give(person: string, family: string, json: (status: number, value: unknown) => void): void {
    const access_token = `cal-key-${id()}`;
    const refresh_token = `cal-renew-${id()}`;
    this.access.set(access_token, { person, family, until: Date.now() + this.lifeSeconds * 1000 });
    if (this.renewable) this.renewals.set(refresh_token, { person, family, used: false });
    json(200, { access_token, token_type: 'Bearer', expires_in: this.lifeSeconds, ...(this.renewable ? { refresh_token } : {}) });
  }

  /** Ends every key now; what they are renewed with stays good. */
  expireKeys(): void {
    for (const a of this.access.values()) a.until = 0;
  }
  /** The person took the access back at the calendar itself. */
  endAll(): void {
    for (const a of this.access.values()) this.ended.add(a.family);
  }

  async start(): Promise<this> {
    await this.mcp.start();
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.login = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.mcp.pages['/.well-known/oauth-protected-resource/mcp'] = { resource: this.mcp.url, authorization_servers: [this.login], scopes_supported: ['calendar'] };
    return this;
  }

  /** What the browser of `person` does there: opens the address and is sent back. Returns where to. */
  async visit(address: string, person = this.person): Promise<URL> {
    this.person = person;
    const res = await fetch(address, { redirect: 'manual', headers: { connection: 'close' } });
    return new URL(res.headers.get('location') ?? '', this.login);
  }

  stop(): void {
    this.mcp.stop();
    this.server.closeAllConnections();
    this.server.close();
  }
}
