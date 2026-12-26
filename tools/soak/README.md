# Real-process soak (G5)

Runs a real `server_bot` instance and kills it with SIGKILL at random, then checks that no
scheduled run, heartbeat check-in or note was lost or run twice. It needs no API key: a local
stub model answers every call with "Done.". The same checks also run in simulated time on
every `npm run check` (`packages/triggers/test/soak.test.ts`).

## Setup

```sh
export SOAK_DIR=/some/empty/folder
AGENTO_HOME=$SOAK_DIR/.agento node packages/cli/bin/agento.mjs init --profile server_bot
cat >> $SOAK_DIR/.agento/agento.yaml <<'EOF'
server:
  port: 14191
identity:
  admin_token: soak-admin-token
providers:
  - {id: stub, type: openai-compatible, base_url: "http://127.0.0.1:14190/v1"}
models:
  - {id: main, provider: stub, model: stub-model, context_window: 32000}
positions:
  agent: main
scheduler:
  poll_interval_seconds: 5
heartbeat:
  enabled: true
  interval_seconds: 60
  timeout_seconds: 120
schedules:
  - {id: every-2min, description: "Check the queue depth", rule: "interval:120"}
  - {id: cron-3min, description: "Rotate the temp files", rule: "cron:*/3 * * * *"}
  - {id: every-5min, description: "Check the backups", rule: "interval:300"}
EOF
PORT=14190 node tools/soak/stub-model.mjs &
```

## Run

```sh
SOAK_MINUTES=4320 node tools/soak/driver.mjs   # 72 h; default 150 min
node tools/soak/check.mjs                      # exit 0 = nothing lost or doubled
```

While it runs, the driver does three things:
- Every 15–60 s it adds a one-time schedule due within 20–400 s.
- Every 30–150 s it leaves a heartbeat note.
- Every 3–10 min it kills the server, waits up to 45 s, and starts it again.

At the end it runs 10 minutes without kills (`SOAK_DRAIN_S`), then stops the server cleanly.
`driver.json`, `driver.log` and `server.log` are written to `SOAK_DIR`.

`check.mjs` reports problems for each of these:
- An occurrence due before the end with no inbox entry (lost). While the machine slept, the
  catch-up rule below applies instead.
- One shown twice in its conversation, or a run at a time not on its schedule.
- Jobs left pending, leased or dead.
- A check-in that finished twice, or that was cut off by a restart and also finished.
- A check-in conversation left behind.
- A note no finished check-in saw.

It also lists the log's warnings and errors.

The intervals are at least 2 minutes and a kill's downtime is under a minute, so a restart
alone never makes a series miss two occurrences.

**Sleep.** If the machine sleeps, every process freezes. The driver notices the clock jump
(more than 5 s between its 1 s ticks) and records it in `driver.json` as `pauses`. Inside a
pause, the checker applies the catch-up rule to a repeating schedule: `catch_up: latest` folds
the missed occurrences into one run per wake. So each stretch of occurrences due while asleep
needs at least one run, and at most one per wake. One-time tasks must always run. If the run
ends asleep, only work due before that sleep is checked.

For a run recorded before the driver tracked pauses, pass them as a JSON file of `{from, to}`
(ms), e.g. built from `pmset -g log` on macOS: `SOAK_PAUSES=pauses.json node tools/soak/check.mjs`.

To avoid sleep, run on mains power with the lid open, or under `caffeinate -i`.
