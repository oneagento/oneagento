import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

/** A company's system that sees messages (message_hooks). It checks the signature as the guide tells people to. */
export class HookReceiver {
  static readonly secret = `whsec_${Buffer.from('a secret of the test company!').toString('base64')}`;
  /** What it says to a check: a JSON value, an HTTP status, or `hang` to never answer. */
  answer: (body: Body) => unknown = () => ({ action: 'allow' });
  /** Everything that came with a good signature. */
  readonly got: { id: string; body: Body }[] = [];
  refused = 0;
  url = '';
  private readonly hanging = new Set<ServerResponse>();
  private readonly server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const id = String(req.headers['webhook-id']);
      if (!HookReceiver.genuine(id, String(req.headers['webhook-timestamp']), raw, String(req.headers['webhook-signature']))) {
        this.refused++;
        return void res.writeHead(401).end();
      }
      const body = JSON.parse(raw) as Body;
      this.got.push({ id, body });
      const answer = this.answer(body);
      if (answer === 'hang') return void this.hanging.add(res);
      if (typeof answer === 'number') return void res.writeHead(answer).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(typeof answer === 'string' ? answer : JSON.stringify(answer));
    });
  });

  static genuine(id: string, timestamp: string, body: string, signature: string, now = Date.now()): boolean {
    if (!(Math.abs(now / 1000 - Number(timestamp)) <= 300)) return false;
    const expected = createHmac('sha256', Buffer.from(HookReceiver.secret.slice(6), 'base64')).update(`${id}.${timestamp}.${body}`).digest();
    return signature.split(' ').some((s) => {
      const given = Buffer.from(s.replace(/^v1,/, ''), 'base64');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  }

  of(type: string): Body[] {
    return this.got.filter((g) => g.body.type === type).map((g) => g.body);
  }

  async start(port = 0): Promise<this> {
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/agent`;
    return this;
  }

  stop(): void {
    for (const r of this.hanging) r.destroy();
    this.server.closeAllConnections();
    this.server.close();
  }
}
