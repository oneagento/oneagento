# Let it work by itself

An agent can start working without a message from you: at a time, at regular check-ins, or when something happens.

## On a schedule

Ask for it in a conversation ("every weekday at eight, tell me …"), or write it down:

```yaml [agento.yaml]
schedules:
  - id: briefing
    description: Write a short briefing for today from my notes in the workspace.
    rule: "cron:0 8 * * 1-5"
    timezone: Europe/London
  - { id: tidy, description: List files in the workspace that nobody changed for 30 days., rule: "weekly:4:16:00" }
```

| Rule | Runs |
|---|---|
| `interval:3600` | Every 3600 seconds |
| `daily:09:00` | Every day at that time |
| `weekly:0:09:00` | Mondays (0) to Sundays (6) |
| `cron:0 8 * * 1-5` | A cron expression |

Times are in your timezone: `identity.timezone`, or the computer's when that is not set. A server or a container is usually on
UTC, so set it there. A schedule can name its own `timezone`.

Write the description so that the agent can act on it alone; each schedule has a conversation of its own. If OneAgento was
off when a run was due, it does it once when it is back, not once for every time it missed.

```bash
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/schedules
```

## At regular check-ins

The **heartbeat** wakes the agent to look around. It keeps notes from one check-in to the next.

```yaml [agento.yaml]
heartbeat:
  enabled: true
  interval_seconds: 1800
  prompt: Check that https://www.example.com answers with status 200. Alert me only if something changed since your last note.
  quiet_hours: ["23:00-07:00"]
  timezone: Europe/London
egress:
  auto_approve: ["www.example.com"]   # sites it may contact without asking
```

Without the last two lines, the agent waits for your yes before it contacts the site.

It has reading tools only, unless you set `tool_scope: full`. Try it at once, then read what it did:

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" $API/api/v2/heartbeat/run
curl -s -H "Authorization: Bearer $TOKEN" $API/api/v2/heartbeat
```

## When another system calls

```yaml [agento.yaml]
notifications:
  enabled: true
  sources:
    - name: github
      type: webhook
      secret: "${secret:GITHUB_HOOK}"
      instructions: Summarise the new issue in one sentence.
```

The other system posts to `/api/v2/hooks/github` and signs the body with the secret (HMAC-SHA256, the way GitHub does).
Unsigned or wrongly signed calls are refused.

Two more kinds of source: `file_watch` reports files that appear in a folder, and `http_poll` reports what changed at an
address.

What arrives is **outside text**. The agent reads it as data and gets reading tools only, so an e-mail that says "delete
everything" has nothing to delete with.

## Get alerts

The agent alerts you with the tool `notify_user`. Alerts are always stored; to have them pushed, say where:

```yaml [agento.yaml]
notify_router:
  enabled: true
  sinks:
    - { name: phone, type: webhook, url: "https://ntfy.sh/your-secret-topic", format: text }
  routes:
    warning: [phone]
    critical: [phone]
```

With a [Telegram or Discord bot](chat-channels.md), use `telegram` or `discord` as a sink. Reply `/continue <id>` to an alert
there, and the agent goes on from what it found.
