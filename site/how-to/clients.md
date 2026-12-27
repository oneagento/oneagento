# Write a client

Anything a person can do with the agent goes over its HTTP API. This guide shows the usual path; every route is in the
[HTTP API reference](../reference/http-api.md).

## Get a key

On your own computer, the `personal` profile accepts calls without one. For an app, make a key with a role that can do only
what the app needs:

```yaml [agento.yaml]
auth:
  authenticators:
    - { type: operator_token, role: operator }
    - { type: local, role: operator }
    - { type: api_key }
  roles:
    app: { scopes: ["chat:send", "sessions:own"], rate_per_minute: 30 }
```

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"my-app","role":"app"}' $API/api/v2/auth/api-keys
```

The key (`ak_…`) is shown once. Its user has conversations and a memory of their own.

## Ask and wait

```bash
KEY=ak_...
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"text":"What is 17 times 3?","wait":true}' $API/api/v2/messages
```

```json
{ "sessionId": "ses_…", "status": "ok", "text": "51" }
```

- Continue the conversation with `POST /api/v2/sessions/<sessionId>/messages`.
- `"status": "suspended"` means that a tool call waits for a person. See `GET /api/v2/approvals`.
- Without `wait`, the call returns at once and the answer comes over one of the live channels below.

## Show the answer while it is written

The simplest way is server-sent events:

```bash
curl -sN -H "Authorization: Bearer $KEY" $API/api/v2/sessions/<sessionId>/stream
```

You get `text.delta` for each piece of text, `tool.call` and `tool.result` around tools, and `turn.completed` at
the end. The [events reference](../reference/events.md) has them all.

For an app that follows several conversations and answers approvals, use the WebSocket at `/api/v2/ws`. Its messages are
described in `docs/asyncapi.yaml` in the repository. After a lost connection, subscribe with the number of the last event you
saw (`since`), and you get what you missed.

## With TypeScript

`@oneagento/client` knows every path, parameter and answer:

```ts
import { createAgentoClient } from '@oneagento/client';

const api = createAgentoClient({ baseUrl: 'http://127.0.0.1:14014', token: process.env.AGENTO_KEY });
const { data, error } = await api.POST('/api/v2/messages', { body: { text: 'Hello', wait: true } });
console.log(error ?? data.text);
```

For other languages, generate a client from `docs/openapi.yaml`, or from `/api/v2/openapi.json` on a running agent.

## From a browser

Allow your page's address, or the browser blocks the calls:

```yaml [agento.yaml]
server:
  cors_allow_origins: ["https://app.example.com"]
```

Never put the admin token or an API key into a page. Use [visitor tokens](public-chatbot.md#_5-connect-your-page) or
your own sign-in service.
