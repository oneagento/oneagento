# Let your own system see the messages

A company often has rules for what people and an agent write to each other: no personal data to the AI provider, no promises about
prices, a record of every conversation in its own system. With `message_hooks` your agent asks an address of yours, or sends it copies.
You need no plugin for that and no access to the database.

| `when` | What happens | Waits for your answer |
|---|---|---|
| `before_store` | A person's message is shown to you before anything of it is kept. You allow, change or refuse it | yes |
| `before_answer` | The agent's answer is shown to you before the person sees it. You allow, change or refuse it | yes |
| `after_store` | You get a copy of each message, as it was stored | no |

## Check messages

1. Make a secret with `agento auth new-secret`. Give it to your agent (`agento secrets set HOOK_SECRET`) and to your system.
2. Name the address:

```yaml [agento.yaml]
message_hooks:
  - name: privacy
    when: before_store
    url: "https://api.example.com/agent-messages"
    auth: { mode: signature, secret: "${secret:HOOK_SECRET}" }
    on_error: refuse
  - name: promises
    when: before_answer
    url: "https://api.example.com/agent-messages"
    auth: { mode: signature, secret: "${secret:HOOK_SECRET}" }
    on_error: refuse
    refused_text: "I cannot answer that here. Please call our office."
```

Your address gets this:

```json
{
  "type": "message.before_store",
  "id": "msg_01…",
  "session_id": "ses_01…",
  "agent": "assistant",
  "surface": "web",
  "user": { "id": "mara", "kind": "user", "role": "customer" },
  "message": { "from": "user", "text": "My number is 0771234567" }
}
```

`session_id` is missing for the first message of a conversation, because there is no conversation yet. Files are named in
`files` of the message (`name`, `type`, `size`); their content is not sent.

It answers with one of these, as JSON:

| Answer | Effect |
|---|---|
| `{ "action": "allow" }` | Goes on as it is |
| `{ "action": "replace", "text": "My number is [removed]" }` | Goes on with your text. The old one is kept nowhere |
| `{ "action": "refuse", "reason": "Please leave phone numbers out." }` | A message: the person sees your reason, and nothing of the message is kept, nor its files. An answer: the person sees `refused_text` |

A receiver in Node.js:

```js
import { createServer } from 'node:http';
import { Webhook } from 'standardwebhooks';

const webhook = new Webhook(process.env.HOOK_SECRET);

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  let event;
  try {
    event = webhook.verify(body, req.headers); // throws when it is false, changed or older than 5 minutes
  } catch {
    return res.writeHead(401).end();
  }
  const text = event.message?.text.replace(/\d{7,}/g, '[removed]');
  const answer = text === event.message?.text ? { action: 'allow' } : { action: 'replace', text };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
}).listen(8080);
```

The other ways to prove that the call comes from your agent work here too: see [Prove to other systems that it is your agent](prove-identity.md).

**When your address does not answer** in time (2 seconds, or `timeout_seconds`), or answers something else, `on_error` decides:

- `refuse`: nobody can chat until it works again. The message is not kept, and the person is asked to try again later.
- `allow`: messages pass unchecked meanwhile.

You have to choose one, because only you know which is worse. `/health` and the log name an address that does not work, `agento doctor` a mistake in the setting.

**Several checks** are asked in the order of the list, each with the text the one before left. `agents: [shop]` limits a check to some agents.

**With `before_answer`** an answer appears at once when it is ready, not word by word: nobody may see words that you would refuse a second later.

## Get copies

```yaml [agento.yaml]
message_hooks:
  - name: records
    when: after_store
    url: "https://api.example.com/agent-messages"
    auth: { mode: signature, secret: "${secret:HOOK_SECRET}" }
```

Nothing waits for these. A copy is queued together with the message, so none is lost when your agent or your system stops. While your address
does not take them, they are tried again for a day, with growing pauses. Any answer from 200 to 299 means "received".

- **The same copy can come twice.** `webhook-id` tells: drop ids you have seen.
- **Copies can arrive in another order.** `number` grows with every message of a conversation. It may skip numbers.
- **What tools gave back** is left out, because it can hold data of other systems. `messages: [user, assistant, tool]` adds it. When a call
  had to wait, for an approval for example, it is sent again, with `resolved` in the message, once the result is there.
- **When something is erased here** you get `{"type": "conversation.erased", "session_id": …}` or `{"type": "user.erased", "user": {"id": …}}`.
  `reason` is `request` when somebody asked for it, and `retention` when your settings remove old conversations.

## What a check does not see

- Tasks from schedules and webhooks, notes of the engine, and what helper agents say to each other. Their results are seen when the main agent
  answers with them.
- What a tool is called with. An agent that may send mails can write there what you would refuse in an answer: let such tools
  [ask first](permissions.md).
- The content of files, and what a voice message says. You get their names.
- What tools read. A check does not protect against bad instructions on a web page.
- `before_answer` checks after the AI provider wrote the text, so it keeps nothing from the provider. `before_store` does.

Only you can set this, in the settings. The agent cannot add, change or remove a hook, not even with an approval. While an entry has a mistake,
no message is taken at all, so that none passes unchecked.

A plugin can see the same three moments in the agent itself: see [Write a plugin](plugins.md#see-messages-on-their-way).
