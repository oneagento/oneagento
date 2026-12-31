# Use the web app

A web app for your agent: chat, approvals, scheduled tasks, logs and settings in a browser. It is a plugin. Without it, an
agent has no web pages.

## Turn it on

```sh
agento plugin add @oneagento/web
```

Restart the agent and open its address, by default <http://127.0.0.1:14014>. With the `personal` profile that is all: the agent
trusts its own page on the computer it runs on.

## Sign in another browser

Everywhere else the app asks for a one-time code. Make one on the computer of the agent:

```sh
agento pair --admin
```

It prints a code that works once, for 5 minutes, and, if this computer has to sign in too, a link with the code in it. Enter
the code in the app. The browser gets access of its own and never sees your admin token.

- **What it may do:** with `--admin` everything, like you. Without it only chatting and its own conversations; the pages for
  settings, tools and logs stay empty.
- **Who is signed in:** `agento devices list`.
- **Take it back:** **Sign out** in the app under **Settings → Connection**, or `agento devices revoke <id>`. It ends at once,
  also for a page that is open.

The first `agento pair` turns pairing on (`pairing.enabled`). A browser stays signed in until you revoke it;
`pairing.device_token_ttl_days` sets a limit. In Docker, run it as `docker exec agento agento pair --admin`.

**With an account instead of a code:** once [a login provider](sign-in.md#sign-in-with-google-github-or-your-company) is set up, the app
shows its button, for example **Sign in with Google**.

## Get reminders and alerts

Press **Turn on notifications** under **Settings → Notifications**. See [Get notified](notifications.md#in-the-web-app).

## Stop an answer

While the agent works, the button next to the message box stops it; so does Escape. What it had written stays, marked as
stopped. If it was waiting for your permission, the step is not run.

You can write the next message meanwhile. It is answered once the current answer is over, or, with
[`engine.mid_turn: inject`](../reference/settings.md), the agent takes it into account while it works.

## Files and documents

The app shows files the agent sends you, but it cannot upload any yet, neither into a chat nor for the agent to search. To let
the agent answer from your documents, put them into a folder on its computer: see
[Answer from your documents](knowledge.md#add-documents).

## Give access to others

For a program or for somebody else, an [API key](clients.md) can allow exactly what they need. The app takes one under **Use a
token instead**.

The pages load nothing from other sites. A picture address the agent writes is shown as a link, because loading it would tell
that site something about your conversation.

## Reach it from another device

By default only the computer of the agent can open the app. To use it from your phone at home, give the agent the network
address of its computer (here `192.168.1.20`) and restart it:

```yaml [agento.yaml]
server:
  host: 0.0.0.0
  allowed_hosts: ["192.168.1.20"]
```

Then open `http://192.168.1.20:14014/ui/` on the phone and enter a code from `agento pair`. If it does not open, the firewall
of the computer may be blocking incoming connections for `node`.

- **Do this only in a network you trust.** It is plain HTTP: others in the same network could read along. For anything else put
  HTTPS in front, see [Run it on a server](server.md).
- **No notifications there.** Browsers allow them only over HTTPS, or on the computer itself.
- **The address can change.** Give the computer a fixed one in your router, or change both places.
- `agento doctor` then warns that requests from the computer itself are still trusted without a sign-in. That is fine as long
  as no tunnel or proxy runs on it.

The [public listener](server.md) for tunnels never serves the web app.

## Host the pages on a site of your own

The same pages also work on any web host, for example to use one address for several agents. Build them from the source with
`npm ci && npm run web:build` and publish the folder `plugins/web/pages`. Then allow that site in each agent:

```yaml [agento.yaml]
server:
  cors_allow_origins: ["https://chat.example.com"]
```

In the app, enter the agent's address and a code from `agento pair --admin` under **Settings → Connection**. Your browser talks
to the agent directly; the web host sees neither your messages nor the access. Three things to know:

- **Browsers guard your own computer.** Chrome asks whether the site may reach devices on your local network. Safari can refuse
  a secure page that calls `http://localhost`. If it does, use the plugin.
- **You trust whoever can change that site.** A changed page could use the access of that browser until you revoke it. Allow only a
  site you control, never `"*"`.
- **Versions can drift apart.** The plugin always fits the agent it came with; a hosted page may be newer or older.

## Use another web app

Any program can use the same API: see [Write a client](clients.md). A plugin can serve its own pages the way this one does,
by adding routes.
