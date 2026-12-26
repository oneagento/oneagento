# Load, soak and shutdown tests (P8-05)

They run a real `agento run --mode server` process in a temp folder, against a fake model with a known
speed. No key is needed and nothing leaves the machine. *Overhead* is the time to the answer minus the time
the model itself took: what OneAgento adds.

```sh
node tools/load/run.mjs                               # all scenarios, about 15 s
node tools/load/run.mjs chat --conversations 100      # many conversations at once
node tools/load/run.mjs fanout --sockets 200          # many sockets on one conversation: every event, once, in order
node tools/load/run.mjs mixed                         # tool calls, and approvals answered over the API
node tools/load/shutdown.mjs                          # SIGTERM with 60 turns running, then a new start: nothing lost, nothing answered twice
node tools/load/shutdown.mjs --kill --rounds 8        # SIGKILL, again and again while it catches up
node tools/load/soak.mjs --minutes 35                 # does memory keep growing?
```

Each prints JSON and exits 1 when something is wrong (`problems`). `run.mjs --check` adds loose limits for CI.
`LOAD_PROF=<folder>` writes a CPU profile of the server there.

`tools/soak` is a different test: schedules and heartbeat through hours of random kills.

## Results

Apple M1 (8 cores, 16 GB), Node 24.18, SQLite, 2026-12-25, with an editor and a browser open. The driver and the
fake model share the machine with the server.

| Conversations at once | Messages per second | Overhead p50 / p95 | Heap after |
|---|---|---|---|
| 1 | 4.5 (the model's own speed) | 20 / 34 ms | |
| 10 | 36 | 65 / 133 ms | |
| 100 | 182 | 313 / 430 ms | 60 MB |
| 400 | 215 | 1.2 / 1.9 s | 64 MB |

- **One process tops out at about 200 messages a second.** Beyond that, answers wait, and with hundreds of new
  connections in one instant macOS drops some (its limit is 128 waiting connections).
- About 30 % of the time goes to the database, 11 % to the per-conversation log files. Nothing stands out.
- 200 sockets on one conversation: the last one is 3 ms behind the first.
- An approval request can be answered 54 ms (p50) after the message, while 30 others do the same.
- A stop with 60 turns running takes 0.1 to 0.2 s.
- **Memory: no leak.** 35 minutes, 73,136 messages in 24,382 conversations (half of them erased), 6,101 sockets:
  the heap after a collection went from 57.4 MB (minute 2) to 58.2 MB (the end).
- Erasing a conversation takes 8 ms, with 78,000 messages stored as with none (114 ms before migration 0029).

The first long run also found that calls failing together tripped the circuit breaker (4 of the 73,136 messages
failed for it); they count as one failure now.
