# Run it on a server

## With Docker

```bash
git clone https://github.com/oneagento/oneagento.git
cd oneagento
docker build -t agento:dev .
docker run -d --name agento --restart unless-stopped \
  -p 127.0.0.1:14014:14014 -v agento-data:/data \
  -e OPENROUTER_API_KEY agento:dev
```

Everything the agent keeps is in the volume `agento-data`. Put your `agento.yaml` there:

```bash
docker cp agento.yaml agento:/data/agento.yaml
docker restart agento
docker logs agento
docker exec agento agento doctor
```

Talk to it, make a one-time code that signs in a browser or phone, and read the admin token for your own scripts:

```bash
docker exec -it agento agento chat
docker exec agento agento pair --admin
docker exec agento cat /data/state/admin-token
```

`deploy/compose.yaml` in the repository does the same with Docker Compose. Next to it are three complete setups. Each file
says at the top what to fill in, and starts with `docker compose up -d --build` in its folder:

| Folder | What you get |
|---|---|
| `deploy/ollama` | A private agent with its model on the same machine |
| `deploy/website` | A chatbot for a website, with HTTPS from Caddy |
| `deploy/postgres` | A server bot that keeps its data in Postgres |

The image above is the core. For plugins, build the full one. It has every plugin a server can use, and ffmpeg:

```bash
docker build -t agento:dev-full --target full .
```

You still choose which plugins run, under `plugins:` in `agento.yaml`.

The agent needs no privileges and writes only to `/data` and `/tmp`, so you can take the rest away:

```bash
docker run -d --name agento --read-only --tmpfs /tmp --cap-drop ALL \
  --security-opt no-new-privileges -p 127.0.0.1:14014:14014 -v agento-data:/data agento:dev
```

- **A folder of your own instead of a volume** must belong to user 1000: `chown -R 1000 <folder>`.
- **One container per volume.** A second one on the same data refuses to start. To run several, see
  [Run several copies](#run-several-copies).

## Change settings in a container

Keep `agento.yaml` outside, for example in git, and mount it. The image stays the same everywhere, only the files differ:

```yaml [compose.yaml]
services:
  agento:
    image: agento:dev
    environment:
      OPENROUTER_API_KEY: "${OPENROUTER_API_KEY}"
    volumes:
      - agento-data:/data                          # conversations, keys, changes made while it runs
      - ./agento.yaml:/data/agento.yaml:ro
      - ./agents:/data/agents:ro
volumes:
  agento-data:
```

| You want to change | Do this |
|---|---|
| The file | Edit it, then `docker compose restart agento`. This always works |
| The file, without a stop | Edit it, then `docker exec agento agento config reload`. See below |
| One setting, now | `docker exec agento agento config set logging.level debug`, or the web app. It is kept in the database, so it is still there after a restart |
| What differs between test and production | Environment variables, as [below](#settings-and-secrets-from-outside) |

`config reload` makes the running agent read its files again. It says what is different now and what needs a restart. A file with a
mistake in the YAML, or a missing one, changes nothing: the settings from before stay in use, and `agento doctor` says so. The signal
`SIGHUP` does the same for an agent that runs as a service (`docker kill -s HUP agento`, `systemctl reload` with
`ExecReload=kill -HUP $MAINPID`).

- **A single mounted file can stay the old one.** Many editors, and `git pull`, write a new file and put it in place of the old. The container goes
  on seeing the old one, or none, until a restart. So if `config reload` sees no change or says that the file is missing, restart.
- **Nobody should change settings while it runs?** `locks: ["**"]` in the file. A reload still works, because it only reads what you wrote.
- **Check before you deploy:** `agento validate --strict` fails on any mistake.

In Kubernetes, put the file in a ConfigMap and the keys in a Secret, and restart with `kubectl rollout restart` after a change:

```yaml [deployment.yaml]
containers:
  - name: agento
    image: agento:dev
    envFrom: [{ secretRef: { name: agento-keys } }]
    volumeMounts:
      - { name: data, mountPath: /data }
      - { name: settings, mountPath: /data/agento.yaml, subPath: agento.yaml }
volumes:
  - { name: data, persistentVolumeClaim: { claimName: agento-data } }
  - { name: settings, configMap: { name: agento-settings } }
```

## Without Docker

```bash
agento init --home /srv/agento --profile server_bot
agento run --home /srv/agento --mode server
```

Let systemd or another supervisor start it. A stop takes a few seconds: running answers are saved, and continue after the
start.

## Settings and secrets from outside

Every setting can come from the environment. Write the path in capitals with two underscores between the parts:

```bash
AGENTO__PROFILE=public_chatbot
AGENTO__LOGGING__LEVEL=debug
AGENTO__MODELS__main__MODEL=qwen3:32b
OPENROUTER_API_KEY_FILE=/run/secrets/openrouter
```

The third line names a list entry by its id. The last one reads a secret from a file, as Docker secrets do. A misspelt
variable is named by `agento doctor`.

## Put HTTPS in front

OneAgento speaks plain HTTP. Let a proxy such as Caddy or nginx add HTTPS and pass requests on, including WebSockets. Then
say which name and which proxy to accept (`deploy/website` has a working example with Caddy):

```yaml [agento.yaml]
server:
  allowed_hosts: ["agent.example.com"]
  trusted_proxies: ["127.0.0.1"]
```

Is the agent published under a path, such as `https://api.example.com/support/1.0`? See [Run it behind an API gateway](api-gateway.md).

Should only other systems reach it, and not your own API? Open the second, public port and send the proxy there. It
carries webhooks and agent-to-agent traffic, nothing else:

```yaml [agento.yaml]
server:
  public: { enabled: true, port: 14015 }
```

## Watch it

| Address | Answers |
|---|---|
| `/health/live` | The process runs |
| `/health/ready` | It can take requests |
| `/health` | Each part, with what is wrong and how to fix it |
| `/metrics` | Numbers for Prometheus: answers, tokens, waiting messages (needs the admin token) |

For traces of each answer, add the plugin `@oneagento/otel` (in Docker, it is in the full image). For JSON logs, set `logging.format: json`.

## Use Postgres

One process with SQLite is enough for most agents. For Postgres 14 or newer:

```bash
agento secrets set PG_PASSWORD
```

```yaml [agento.yaml]
storage:
  dsn: "postgres://agento:${secret:PG_PASSWORD}@db.internal:5432/agento"
```

Tables are made at the first start. With the extension pgvector, search by meaning happens inside the database.

### Several agents in one database

Give each agent a name of its own with `prefix`:

```yaml [agento.yaml]
storage:
  dsn: "postgres://agento:${secret:PG_PASSWORD}@db.internal:5432/agento"
  prefix: shop
```

Its tables are then `shop.messages`, `shop.sessions` and so on, in a Postgres schema called `shop`. The next agent takes `prefix: salon`, and
neither sees anything of the other. The same name also separates them in Redis.

- **Without a prefix, two agents on one database mix.** They count as copies of one agent, and share conversations, users and changed
  settings. `agento doctor` shows where the tables are: `Postgres, tables in 'shop'`.
- **A new prefix starts empty.** The tables from before stay where they were. To take them along, stop the agent and rename the schema
  before the first start with the new name: `ALTER SCHEMA shop RENAME TO store`.
- **The database user may not create schemas?** An administrator makes it once: `CREATE SCHEMA shop AUTHORIZATION agento`. With a user of its
  own for each agent, Postgres itself keeps them apart.
- **Back up one agent:** `pg_dump --schema=shop agento`.

## Run several copies

Copies share the work when they use the same Postgres database, the same `storage.prefix` if there is one, the same Redis, and the same media folder. In Docker, use
the full image, and give each copy a `/data` of its own:

```yaml [agento.yaml]
storage:
  dsn: "postgres://agento:${secret:PG_PASSWORD}@db.internal:5432/agento"
  media_dir: /shared/media
plugins: ["@oneagento/bus-redis"]
redis: { url: "redis://redis.internal:6379", prefix: my-agent }
```

A setting changed while they run, in the web app or with `agento config set`, reaches all copies within about two seconds. This needs only
Postgres, not Redis. Three things stay with each copy:

- **Files:** after an edit of `agento.yaml`, give every copy the new file, and restart them or run `agento config reload` on each.
- **Keys:** a key typed in the web app is stored only on the copy that got it, and the others report it as not set. Give keys to all copies as
  environment variables, as [below](#settings-and-secrets-from-outside).
- **A setting that differs on purpose:** where the file or environment of a copy says something else, that copy keeps its own value, and its log
  says so.

Each conversation runs on one copy at a time. Bots, schedules and check-ins run on one copy, and another takes over within
seconds if it stops.
