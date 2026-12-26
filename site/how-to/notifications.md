# Get notified

OneAgento tells you about things on the channels you choose: your desktop, your phone, a chat, a web page, or another
program. Three things raise an alert:

- The agent decides to, with its tool `notify_user`.
- A scheduled task or reminder gives its answer while **nobody is looking** at that conversation. If you have the chat open,
  you see the answer there and get no alert. `scheduler.alert_results: never` turns this off.
- A scheduled task fails, or waits for your approval.

Every alert is stored first. `agento chat` shows what you missed when you open it.

## Choose the channels

With the `personal` profile, alerts appear as notifications on the computer the agent runs on: macOS, Linux and Windows.
To send them elsewhere, say which level goes where:

```yaml [agento.yaml]
notify_router:
  enabled: true
  telegram_chat_id: "123456789"
  sinks:
    - { name: phone, type: webhook, url: "https://ntfy.sh/your-secret-topic", format: text }
    - { name: ops, type: webhook, url: "https://example.com/hook", headers: { Authorization: "Bearer ${secret:OPS_TOKEN}" } }
  routes:
    info: [desktop]
    warning: [desktop, telegram]
    critical: [desktop, telegram, phone, ops]
```

| Channel | Reaches you |
|---|---|
| `desktop` | On the agent's own computer. Linux needs `notify-send` (package `libnotify-bin` or `libnotify`) |
| `telegram`, `discord` | In a chat with [your bot](chat-channels.md). Reply `/continue <id>` to go on from the alert |
| type `webhook` | Any web address. `format: text` suits push services such as ntfy; `json` suits programs |
| your own | See [below](#add-a-channel-of-your-own) |

A failed delivery is tried again later. `agento doctor` says which channels can work here. macOS shows them only
if notifications are allowed for *Script Editor* in System Settings.

## In a web page or your own app

An app that is open gets alerts as they are raised, and shows them its own way. Over the WebSocket, ask for them with one
frame:

```js
const ws = new WebSocket('ws://127.0.0.1:14014/api/v2/ws', ['agento.v2']);
ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'auth', token }));
  ws.send(JSON.stringify({ type: 'alerts' }));
};
ws.onmessage = (m) => {
  const frame = JSON.parse(m.data);
  if (frame.type !== 'event' || frame.event.type !== 'notification.created') return;
  const alert = frame.event.payload;
  // Allowed once, after a click: await Notification.requestPermission()
  new Notification('OneAgento', { body: alert.text, tag: alert.id });
};
```

Programs can read the same as a stream:

```bash
curl -N -H "Authorization: Bearer $TOKEN" $API/api/v2/notifications/stream
```

Get what was missed with `GET /api/v2/notifications?status=unread`, and mark it with `POST /api/v2/notifications/<id>/read`.
An app that shows a conversation counts as someone looking at it. When its window is hidden, unsubscribe from the
conversation, so that answers there become alerts again.

## Add a channel of your own

A channel is a small plugin: a name, and a function that sends one alert. Routing, retries and the record of deliveries
come with it. Save this as `file-channel.mjs` in the instance folder:

```js [file-channel.mjs]
import { appendFile } from 'node:fs/promises';

export function agentoFeature({ baseDir }) {
  return {
    name: 'file-channel',
    plugin: {
      name: 'file-channel',
      setup(ctx) {
        // settings: what the entry under notify_router.sinks says besides name and type
        ctx.register({ kind: 'notify-sink' }, 'file', (settings) => ({
          async deliver(alert) {
            try {
              await appendFile(`${baseDir}/${settings.path}`, `${alert.level}: ${alert.text}\n`);
              return { ok: true };
            } catch (err) {
              return { ok: false, error: String(err) }; // tried again later; add permanent: true to give up
            }
          },
        }));
      },
    },
  };
}
```

Then turn it on and use it:

```yaml [agento.yaml]
plugins: ["./file-channel.mjs"]
notify_router:
  enabled: true
  sinks:
    - { name: diary, type: file, path: alerts.txt }
  routes:
    info: [diary]
```

The same few lines can publish to MQTT, a message queue, SMS or a push service. A plugin runs with the agent's rights, so
use only code you trust.

## Keep the agent running

Reminders need a running agent. `agento chat` alone stops when you close it; a task that was due meanwhile runs at the next
start. Keep `agento run` going instead, and let the computer start it when you sign in:

- **macOS:** a file in `~/Library/LaunchAgents` with `RunAtLoad` and `KeepAlive`.
- **Linux:** a systemd user service with `Restart=always`, turned on with `systemctl --user enable --now`.
- **Windows:** a task in Task Scheduler that starts at sign-in.

Each should run `agento run --home <instance folder>` with full paths, as you: a service without your desktop session
cannot show desktop notifications. `agento chat` in a terminal then connects to it. While the computer sleeps, nothing runs;
for reminders at any hour, use [a server](server.md) and a chat bot.
