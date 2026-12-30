import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakePerson {
  sub: string;
  [claim: string]: unknown;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/**
 * A login service on this computer: OpenID Connect (discovery, keys, authorize, token) and the parts of GitHub
 * a sign-in needs. It lets `person` in at once, without a page. Tests change the fields to make it lie or fail.
 */
export class FakeLoginServer {
  person: FakePerson = { sub: '1184', email: 'mara@example.com', email_verified: true, name: 'Mara' };
  /** Changes the ID token's claims before it is signed. */
  tamper: (claims: Record<string, unknown>) => Record<string, unknown> = (c) => c;
  /** Answers every request with 503. */
  down = false;
  /** Signs with a key it does not publish. */
  forge = false;
  /** Refuses at the login page, as when the person presses "Cancel". */
  cancel = false;
  /** Left out of the ID token, and said at the userinfo address only. */
  smallToken = false;
  /** Gives the client a token of its own, too. */
  clientCredentials = false;
  authMethods: string[] | undefined = ['client_secret_basic', 'client_secret_post'];
  readonly clientId = 'agento-test';
  readonly clientSecret = 'login-secret';
  readonly requests: { path: string; form: URLSearchParams; headers: Record<string, unknown> }[] = [];
  url = '';

  private readonly codes = new Map<string, { challenge: string; redirectUri: string; nonce: string; person: FakePerson }>();
  private readonly tokens = new Map<string, FakePerson>();
  private readonly key = createPrivateKey(generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);
  private readonly otherKey = createPrivateKey(generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', this.url);
        const form = new URLSearchParams(body);
        this.requests.push({ path: url.pathname, form, headers: req.headers });
        const json = (status: number, value: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        if (this.down) return json(503, { error: 'temporarily_unavailable' });
        const bearer = (req.headers.authorization ?? '').replace('Bearer ', '');
        switch (url.pathname) {
          case '/.well-known/openid-configuration':
            return json(200, {
              issuer: this.url, authorization_endpoint: `${this.url}/authorize`, token_endpoint: `${this.url}/token`, jwks_uri: `${this.url}/jwks`, userinfo_endpoint: `${this.url}/userinfo`,
              response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['ES256'], ...(this.authMethods ? { token_endpoint_auth_methods_supported: this.authMethods } : {}),
            });
          case '/jwks':
            return json(200, { keys: [{ ...createPublicKey(this.key).export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'ES256' }] });
          case '/authorize':
          case '/login/oauth/authorize': {
            const q = url.searchParams;
            const back = new URL(q.get('redirect_uri') ?? '');
            if (this.cancel) back.searchParams.set('error', 'access_denied');
            else {
              const code = randomBytes(8).toString('hex');
              this.codes.set(code, { challenge: q.get('code_challenge') ?? '', redirectUri: back.href, nonce: q.get('nonce') ?? '', person: this.person });
              back.searchParams.set('code', code);
            }
            back.searchParams.set('state', q.get('state') ?? '');
            return void res.writeHead(302, { location: back.href }).end();
          }
          case '/token':
          case '/login/oauth/access_token': {
            const github = url.pathname !== '/token';
            const refuse = (error: string) => json(github ? 200 : 400, { error }); // GitHub says so with 200
            const basic = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString().split(':').map((v) => decodeURIComponent(v)).join(':'); // RFC 6749 §2.3.1
            const known = basic === `${this.clientId}:${this.clientSecret}` || (form.get('client_id') === this.clientId && form.get('client_secret') === this.clientSecret);
            const code = this.codes.get(form.get('code') ?? '');
            this.codes.delete(form.get('code') ?? '');
            if (known && this.clientCredentials && form.get('grant_type') === 'client_credentials') return json(200, { access_token: `provider-token-${randomBytes(8).toString('hex')}`, token_type: 'Bearer', expires_in: 300 });
            if (!known) return refuse(github ? 'incorrect_client_credentials' : 'invalid_client');
            if (!code || form.get('redirect_uri') !== code.redirectUri || createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== code.challenge) return refuse(github ? 'bad_verification_code' : 'invalid_grant');
            const access = `provider-token-${randomBytes(8).toString('hex')}`;
            this.tokens.set(access, code.person);
            if (github) return json(200, { access_token: access, token_type: 'bearer', scope: 'read:user' });
            const now = Math.floor(Date.now() / 1000);
            const said = this.smallToken ? { sub: code.person.sub } : code.person;
            const claims = this.tamper({ iss: this.url, aud: this.clientId, iat: now, exp: now + 300, nonce: code.nonce, ...said });
            const head = `${b64({ alg: 'ES256', kid: 'k1' })}.${b64(claims)}`;
            const idToken = `${head}.${sign('sha256', Buffer.from(head), { key: this.forge ? this.otherKey : this.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
            return json(200, { access_token: access, token_type: 'Bearer', expires_in: 300, id_token: idToken });
          }
          case '/userinfo':
          case '/api/v3/user':
          case '/api/v3/user/emails': {
            const person = this.tokens.get(bearer);
            if (!person) return json(401, {});
            if (url.pathname === '/userinfo') return json(200, person);
            if (url.pathname === '/api/v3/user') return json(200, { id: Number(person.sub), login: person.login ?? 'mara-gh', name: person.name, email: 'typed-by-the-user@company.com' });
            return json(200, [{ email: 'old@example.com', primary: false, verified: true }, { email: person.email, primary: true, verified: person.email_verified === true }]);
          }
          default:
            return json(404, {});
        }
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  /** What the browser does there: opens the address and is sent back. Returns where to. */
  async visit(address: string): Promise<URL> {
    const res = await fetch(address, { redirect: 'manual', headers: { connection: 'close' } });
    return new URL(res.headers.get('location') ?? '', this.url);
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}
