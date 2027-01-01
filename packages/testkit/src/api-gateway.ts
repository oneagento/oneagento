import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/**
 * A company's API gateway on this computer, as the well-known products work: it knows its clients by an
 * access token of its own, cuts off the path the API is published under, tells the system behind it who
 * the user is in a signed token in a header of its own, and passes answers on while they are written.
 * It shows that the agent follows the standards, not how one product behaves.
 */
export class FakeApiGateway {
  /** The path the API is published under. */
  context = '/support/1.0';
  /** Where the system behind finds the user. */
  header = 'x-jwt-assertion';
  /** Access token → what the signed token says about its owner. */
  readonly clients = new Map<string, Record<string, unknown>>();
  /** Programs that get an access token for themselves at `/token`: id → secret. */
  readonly programs = new Map<string, string>();
  /** Paths published without the gateway's own sign-in; there the `authorization` header is the agent's. */
  open: string[] = [];
  /** Requests each client may make; more are answered with 429. */
  allowance = Infinity;
  /** Changes the signed token before it is sent; an empty one leaves the header out. */
  tamper: (token: string) => string = (t) => t;
  /** What reached the system behind. */
  readonly passed: { method: string; path: string; headers: IncomingHttpHeaders }[] = [];
  readonly issuer = 'https://gateway.example.com';
  url = '';

  private target = new URL('http://127.0.0.1');
  private readonly used = new Map<string, number>();
  private readonly sockets = new Set<Socket>();
  private readonly key = createPrivateKey(generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);
  private readonly server: Server = createServer((req, res) => {
    const say = (status: number, value: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/jwks') return say(200, { keys: [{ ...createPublicKey(this.key).export({ format: 'jwk' }), kid: 'gw', alg: 'RS256', use: 'sig' }] });
    if (req.url === '/token') {
      const [id = '', secret] = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':');
      req.resume();
      if (!secret || this.programs.get(id) !== secret) return say(401, { error: 'invalid_client' });
      const token = randomBytes(12).toString('hex');
      this.clients.set(token, { sub: id });
      return say(200, { access_token: token, token_type: 'Bearer', expires_in: 3600 });
    }
    const onward = this.admit(req);
    if (typeof onward === 'number') return say(onward, { code: 900_000 + onward, message: 'refused by the gateway' });
    const out = request(this.target, { method: req.method, path: onward.path, headers: onward.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      res.flushHeaders();
      answer.pipe(res);
    });
    out.on('error', () => (res.headersSent ? res.destroy() : say(502, { message: 'the backend gave no answer' })));
    res.on('close', () => out.destroy());
    req.pipe(out);
  });

  constructor() {
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    this.server.on('upgrade', (req, socket: Socket, head: Buffer) => {
      const onward = this.admit(req);
      if (typeof onward === 'number') return void socket.end(`HTTP/1.1 ${onward} Refused\r\nconnection: close\r\n\r\n`);
      const out = request(this.target, { method: 'GET', path: onward.path, headers: { ...onward.headers, connection: 'Upgrade', upgrade: 'websocket' } });
      out.on('upgrade', (answer, behind, first: Buffer) => {
        const lines = answer.rawHeaders.flatMap((h, i) => (i % 2 ? [] : [`${h}: ${answer.rawHeaders[i + 1]}`]));
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
        if (first.length) socket.write(first);
        if (head.length) behind.write(head);
        behind.pipe(socket).pipe(behind);
        for (const [a, b] of [[socket, behind], [behind, socket]] as const) a.on('close', () => b.destroy()).on('error', () => b.destroy());
      });
      out.on('response', (answer) => void socket.end(`HTTP/1.1 ${answer.statusCode} Refused\r\nconnection: close\r\n\r\n`));
      out.on('error', () => socket.destroy());
      out.end();
    });
  }

  /** A signed token for the system behind. */
  sign(claims: Record<string, unknown>, seconds = 900): string {
    const head = `${b64({ typ: 'JWT', alg: 'RS256', kid: 'gw' })}.${b64({ iss: this.issuer, exp: Math.floor(Date.now() / 1000) + seconds, ...claims })}`;
    return `${head}.${sign('sha256', Buffer.from(head), this.key).toString('base64url')}`;
  }

  /** Where a request goes and with which headers, or the status it is refused with. */
  private admit(req: IncomingMessage): { path: string; headers: IncomingHttpHeaders } | number {
    const url = req.url ?? '/';
    if (!url.startsWith(`${this.context}/`)) return 404;
    const path = url.slice(this.context.length);
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    // A person in a browser has signed in at the gateway before, and shows it with a cookie.
    const cookie = /(?:^|; )gateway=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    const access = this.clients.has(bearer) ? bearer : cookie;
    const claims = this.clients.get(access);
    if (!claims && !this.open.some((p) => path.startsWith(p))) return 401;
    const used = (this.used.get(access) ?? 0) + 1;
    this.used.set(access, used);
    if (used > this.allowance) return 429;
    // The gateway's own token ends here, and what a client writes into the gateway's header is thrown away.
    const { authorization, cookie: _cookie, [this.header]: _claimed, ...others } = req.headers;
    const rest = authorization && access !== bearer ? { ...others, authorization } : others;
    const token = claims ? this.tamper(this.sign(claims)) : '';
    const headers = { ...rest, host: this.target.host, 'x-forwarded-for': [rest['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', '), ...(token ? { [this.header]: token } : {}) };
    this.passed.push({ method: req.method ?? '', path, headers });
    return { path, headers };
  }

  async start(target: string): Promise<this> {
    this.target = new URL(target);
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  /** Points at another system; the address of the gateway stays. */
  pointAt(target: string): void {
    this.target = new URL(target);
  }

  stop(): void {
    this.server.close();
    for (const s of this.sockets) s.destroy();
  }
}
