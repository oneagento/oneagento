# Write a plugin

Most things are settings: models, tools over [MCP](mcp.md), sign-ins, alerts. Write a plugin when there is no setting for what you
need. A plugin runs inside the agent and may do everything the agent may, so only use code you trust.

## The smallest plugin

A folder with two files, for example `plugins/hello` next to your instance folder `.agento`:

```json
{ "name": "hello", "version": "1.0.0", "type": "module", "exports": "./index.mjs" }
```

```js
// index.mjs
export function agentoFeature() {
  return {
    name: 'hello',
    plugin: {
      name: 'hello',
      setup(ctx) {
        ctx.logger.info('hello from a plugin');
      },
    },
  };
}
```

Name it in the settings. A path starts at the instance folder:

```yaml
plugins: ["../plugins/hello"]
```

Restart the agent. `agento plugin list` shows whether it was loaded. A plugin that fails is reported by `agento doctor`; the agent
runs on without it.

## A sign-in of your own

First check whether [`jwt` or `ask_url`](sign-in.md) fits. If your tokens need something else, add a type to the list of sign-ins:

```js
// index.mjs
export function agentoFeature() {
  return {
    name: 'ticket-sign-in',
    plugin: {
      name: 'ticket-sign-in',
      setup(ctx) {
        ctx.register({ kind: 'authenticator' }, 'ticket', (options, services) => ({
          async authenticate(request) {
            const ticket = request.headers['x-ticket'] ?? '';
            if (!ticket) return undefined; // nothing for me to look at

            let person;
            try {
              person = await lookUp(ticket, services.resolveSecret(options.secret));
            } catch {
              // I cannot tell now: the caller hears 503 and keeps the ticket.
              throw Object.assign(new Error('the ticket system does not answer'), { code: 'sign_in_unavailable' });
            }
            if (!person) return { refused: true }; // there was a ticket, and it is not good

            return { kind: 'login', id: `login:ticket-${person.id}`, userId: `ticket-${person.id}` };
          },
        }));
      },
    },
  };
}

async function lookUp(ticket, secret) {
  const answer = await fetch('https://tickets.example.com/check', {
    method: 'POST', headers: { 'x-api-key': secret }, body: ticket, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (answer.status === 404) return undefined;
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return answer.json();
}
```

```yaml
plugins: ["../plugins/ticket-sign-in"]
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - { type: ticket, role: member, secret: "${secret:TICKET_KEY}" }
  roles:
    member: { scopes: ["chat:send", "sessions:own"], rate_per_minute: 20 }
```

**The four answers**

| You return | Meaning | The caller hears |
|---|---|---|
| an identity | I know this person | what they asked for |
| `undefined` | There was nothing for me to look at | the next type is asked |
| `{ refused: true }` | There was a credential for me, and it is wrong | 401, unless another type knows them |
| throw with `code: 'sign_in_unavailable'` | I cannot tell now | 503, unless another type knows them |

**The identity**

- `kind: 'login'` marks a person from outside. Their messages are untrusted, like those of every outside caller.
- `userId` decides whose conversations and memory these are. Build it from an id that never changes, with a prefix of your own, so that it
  never meets the user of another sign-in.
- `id` is `login:` and the `userId`. It counts for the message limit and in the logs.
- `role` is optional and overrides the `role` in the settings. `attributes` (texts only) go along to tools of plugins.

**Rules that keep it safe**

- Check on every call. The agent asks each time, and again once a minute for open connections. If the check is slow, remember a good
  answer for a minute, by a hash of the ticket.
- Never log the credential, and never send it anywhere but to the system that gave it out.
- Do not read cookies: browsers send them along with requests that other websites make.
- `request.transport` is `http`, `ws` or `channel`. In a browser's WebSocket the credential comes as `Authorization: Bearer …`, made
  from the first message, so read that too when your page uses the socket.

## A login provider of your own

For a "Sign in with …" button whose service speaks neither OpenID Connect nor GitHub's way. The agent does the rest: the check that the
answer belongs to this browser, `who`, the tokens of the page and signing out.

```js
// index.mjs
export function agentoFeature() {
  return {
    name: 'club-login',
    plugin: {
      name: 'club-login',
      setup(ctx) {
        ctx.register({ kind: 'auth-provider' }, 'club', (options, services) => ({
          // Where to send the browser.
          async begin(attempt) {
            const to = new URL('https://club.example.com/login');
            to.search = new URLSearchParams({ client: options.client_id, back: attempt.redirectUri, state: attempt.state });
            return to.href;
          },
          // The browser is back at `callback`. Who is it?
          async finish(attempt, callback) {
            const code = callback.searchParams.get('code');
            if (!code) throw Object.assign(new Error('cancelled at the club'), { code: 'cancelled' });
            const member = await askTheClub(code, services.resolveSecret(options.client_secret));
            return { subject: member.id, name: member.name, email: member.verifiedEmail, claims: member };
          },
        }));
      },
    },
  };
}
```

```yaml
auth:
  providers:
    club: { kind: club, label: Club card, client_id: my-agent, client_secret: "${secret:CLUB_SECRET}" }
```

- The service must send `state` back unchanged. If it knows PKCE, give it `attempt.challenge` and later `attempt.verifier`.
- `subject` must never change and never be given to somebody else. Leave `email` out unless the service has checked it.
- To say why it failed, throw an error with `code`: `cancelled`, `failed`, `unavailable` or `not_allowed`. The page hears only the code; the
  message goes to the log.

## A tool that needs a token of the user

A tool of a plugin knows who is asking (`ctx.principal`). When it needs the user's own token for another system, let the page send it along
with each message, as for [`forward`](mcp.md#forward-the-token-your-page-has):

```js
import { PAGE_SECRETS } from '@oneagento/engine';

// in setup(ctx): which header to take from requests that bring a message
ctx.onStart(() => ctx.services.get(PAGE_SECRETS).want(() => ['x-user-token']));

// in the tool
execute: async (args, ctx) => {
  const token = ctx.pageSecret?.('x-user-token');
  if (!token) return { status: 'error', content: 'Ask the person to sign in on the page, and to send the message again.' };
  // …
}
```

Send it to that one system only, and never put it into a result or a log.

When the tool acts with something that belongs to the person, say so in its definition. Then that person is asked before a step that needs a yes,
also a customer whose role has `connections:own`, and nobody else can answer for them:

```js
account: { service: 'air_tickets', title: 'Air Tickets' },
```

## See messages on their way

The three moments of [`message_hooks`](message-hooks.md) are open to plugins too, without an address in between:

```js
import { MESSAGE_HOOKS } from '@oneagento/engine';

ctx.register(MESSAGE_HOOKS, 'house-rules', {
  // A person's message, before anything of it is kept. Return nothing to let it pass.
  beforeStore: async (m) => (/\d{7,}/.test(m.text) ? { action: 'replace', text: m.text.replace(/\d{7,}/g, '[removed]') } : undefined),
  // An answer, before the person sees it.
  beforeAnswer: async (m) => (m.text.includes('guarantee') ? { action: 'refuse' } : undefined),
  refusedText: 'I cannot promise that.',
  // A copy. It is tried again for a day while this throws, so the same message can come twice.
  afterStore: async (m) => records.add(m.id, m.sessionId, m.from, m.text),
});
```

A check that throws, or takes longer than `timeoutMs` (30 seconds), lets nothing pass. `onError: 'allow'` changes that. Do not log what you see.

## Other things a plugin can add

`ctx.register({ kind }, name, value)` works the same way for every kind of extension. The plugins of OneAgento are the examples to read,
in the folder `plugins` of the [repository](https://github.com/oneagento/oneagento/tree/main/plugins): tools (`tools-image`), an alert or
message source (`triggers-social`), a shared store for limits (`bus-redis`). The interfaces may still change before 1.0.0.
