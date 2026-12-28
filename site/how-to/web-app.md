# Use the web app

A web app for your agent: chat, approvals, scheduled tasks, logs and settings in a browser. It is a plugin. Without it, an
agent has no web pages.

## Turn it on

```sh
agento plugin add @oneagento/web
```

Restart the agent and open its address, by default <http://127.0.0.1:14014>. The app asks for a token once:

- **Yours:** the admin token, in the file `state/admin-token` of the instance folder. It gives full control of the agent, and
  the browser remembers it, so enter it only on a computer you trust.
- **For somebody else:** an [API key](clients.md) that allows only what they need.

The pages load nothing from other sites. A picture address the agent writes is shown as a link, because loading it would tell
that site something about your conversation.

## Reach it from another device

The app is served where the API is, so the same rules apply: read [Run it on a server](server.md) before you open the agent to
a network. The [public listener](server.md) for tunnels never serves the web app.

## Host the pages on a site of your own

The same pages also work on any web host, for example to use one address for several agents. Build them from the source with
`npm ci && npm run web:build` and publish the folder `plugins/web/pages`. Then allow that site in each agent:

```yaml [agento.yaml]
server:
  cors_allow_origins: ["https://chat.example.com"]
```

In the app, enter the agent's address and the token under **Settings → Connection**. Your browser talks to the agent directly;
the web host sees neither your messages nor the token. Three things to know:

- **Browsers guard your own computer.** Chrome asks whether the site may reach devices on your local network. Safari can refuse
  a secure page that calls `http://localhost`. If it does, use the plugin.
- **You trust whoever can change that site.** A changed page could read the token in the browser. Allow only a site you
  control, never `"*"`.
- **Versions can drift apart.** The plugin always fits the agent it came with; a hosted page may be newer or older.

## Use another web app

Any program can use the same API: see [Write a client](clients.md). A plugin can serve its own pages the way this one does,
by adding routes.
