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
| `web_push` | In browsers, also when the page is closed. See [In the web app](#in-the-web-app) |
| type `webhook` | Any web address. `format: text` suits push services such as ntfy; `json` suits programs |
| type `redis` | Programs that read a Redis stream or channel. See [Other programs](#other-programs) |
| your own | See [below](#add-a-channel-of-your-own) |

A failed delivery is tried again later. `agento doctor` says which channels can work here. macOS shows them only
if notifications are allowed for *Script Editor* in System Settings.

## In the web app

Open the [web app](web-app.md), go to **Settings → Notifications** and press **Turn on notifications**. The browser asks once
whether it may show them. From then on it shows your alerts, also while the page is closed, and a click leads to the
conversation. **Send a test** shows whether it works.

- **The agent's setting:** if no alerts go to browsers yet, the button also adds `web_push` to `notify_router.routes`. A
  browser that may only chat cannot change that; then you do it.
- **Where it works:** on `https` addresses, and on the agent's own computer. On an iPhone or iPad, add the page to the home
  screen first and open it from there.
- **Twice on one computer:** with the `personal` profile the agent's computer shows alerts by itself (`desktop`). Turn them on
  in the browsers of your other devices, or take `desktop` out of the routes.
- **When it stops:** with **Turn off**, when you sign out, and when you take the browser's access back with
  `agento devices revoke`. The same place lists your other browsers.

While the app is open, new alerts also appear in it as cards. A conversation in a hidden tab, or behind another page of the app,
counts as not seen, so its reminders become alerts.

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

### Closed pages

Browsers can show alerts when your page is not open (Web Push). They reach the browser through its maker's push service, which
sees that something arrives but cannot read it. The computer or phone does not need to reach the agent for this; the agent
needs the internet. Send a level there:

```yaml [agento.yaml]
notify_router:
  enabled: true
  routes:
    info: [web_push]
    warning: [web_push]
    critical: [web_push]
  web_push:
    contact: "mailto:you@example.com" # for the push services, should something go wrong
```

Your page needs a service worker, `sw.js`, which shows what arrives:

```js [sw.js]
self.addEventListener('push', (event) => {
  const alert = event.data.json(); // id, level, text, source, createdAt, originSessionId
  event.waitUntil(self.registration.showNotification('OneAgento', { body: alert.text, tag: alert.id }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow('/'));
});
```

The page subscribes after a click. Browsers allow this only on `https` pages and on `localhost`; on an iPhone, the page must be
added to the home screen first.

```js
async function pushAlertsHere() {
  if ((await Notification.requestPermission()) !== 'granted') return;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const { publicKey } = await (await fetch(`${api}/api/v2/notifications/push`, { headers })).json();
  await navigator.serviceWorker.register('/sw.js');
  const worker = await navigator.serviceWorker.ready;
  const subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  await fetch(`${api}/api/v2/notifications/push`, { method: 'POST', headers, body: JSON.stringify(subscription) });
}
```

`GET /api/v2/notifications/push` lists your browsers, `POST /api/v2/notifications/push/<id>/test` sends one a test, and `DELETE
/api/v2/notifications/push/<id>` stops it. Browsers that unsubscribed are forgotten by themselves, and so are those whose device
or API key was revoked. Long alerts are cut to fit.

### What was missed

Get what was missed with `GET /api/v2/notifications?status=unread`, and mark it with `POST /api/v2/notifications/<id>/read`.
An app that shows a conversation counts as someone looking at it. When its window is hidden, unsubscribe from the
conversation, so that answers there become alerts again.

## Other programs

A `webhook` can prove that it came from you. For most programs use the `auth` block, see
[Prove to other systems that it is your agent](prove-identity.md). For another OneAgento, use `secret`:

```yaml [agento.yaml]
notify_router:
  enabled: true
  sinks:
    - { name: hub, type: webhook, url: "https://example.com/api/v2/hooks/alerts", secret: "${secret:HUB_SECRET}" }
  routes:
    critical: [hub]
```

The header `X-Agento-Signature` holds `sha256=` and the HMAC-SHA256 of the body, and `X-Agento-Delivery` the alert's id, which
stays the same when a delivery is tried again. A [webhook source](automation.md) of another OneAgento accepts exactly this.

With the plugin `@oneagento/bus-redis`, alerts can go to Redis, where any number of programs pick them up:

```yaml [agento.yaml]
plugins: ["@oneagento/bus-redis"]
redis: { url: "redis://127.0.0.1:6379" }
notify_router:
  enabled: true
  sinks:
    - { name: queue, type: redis, stream: alerts } # kept until read, the newest 10000 (max_length)
    - { name: live, type: redis, channel: alerts-now } # only for who listens now
  routes:
    info: [queue]
    critical: [queue, live]
```

Each entry of the stream has the fields `id` and `alert` (JSON).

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

The same few lines can publish to MQTT, another message queue, SMS or a push service. A plugin runs with the agent's rights, so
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
