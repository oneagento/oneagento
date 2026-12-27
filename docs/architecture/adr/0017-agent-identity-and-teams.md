# ADR 0017 — Agent identity and teams (P6-04)

Date: 2026-12-11 · Status: **Accepted** (within the freedom granted in ADR 0001; decision D-KEY)

## Context

Spec 14 §4.5 (NET-401…NET-414) describes Python AgentO's agent identity:
- one Ed25519 key per instance, with an agent id derived from it;
- signed P2P handshake messages and safety numbers;
- team rosters, signed by a team admin, listing agents that may connect without a prompt;
- three CLI helpers.

P2P (P6-06) and A2A (P6-05) both need this identity, and a Node agent must interoperate with a
Python one byte for byte.

## Decisions

1. **Package.** `@oneagento/network` (layer 2, the slot reserved for it) holds `AgentIdentity`,
   the signed-message builders, `checkSigned`, safety numbers, the JWK form, rosters and the
   team directory. It uses `node:crypto` only (Ed25519 is built in), and imports nothing
   above config/kernel, so the later A2A and P2P plugins sit on top of it.
2. **One key (D-KEY).**
   - The key lives in `state/agent_key.pem`: PKCS#8 PEM, mode 0600, created with
     exclusive-create so two processes never write different keys.
   - The `network` plugin makes it at the first start. One-shot commands (`doctor`) only
     report whether it exists.
   - A file holding a non-Ed25519 key is an error, never replaced.
3. **Encodings are Python's** (NET-402…NET-407): base64url without padding (padding accepted
   on input); agent id = first 26 characters of lower-case base32(sha256(raw public key)); the
   request and accept messages, the 300 s freshness window and `checkSigned`'s reasons in order;
   the 25-digit safety number.
4. **Canonical roster JSON** (NET-408). `pythonJson` writes what Python's
   `json.dumps(sort_keys=True, separators=(",", ":"))` writes:
   - keys sorted by code point;
   - every non-ASCII character as `\uXXXX`, with surrogate pairs for emoji and other astral
     characters;
   - floats in Python's `repr` form (`1e-05`, `1.5e+16`).

   One limit: JavaScript cannot tell an integer of 1e16 or more from a float. Such numbers are
   written as floats, so keep versions and counts below that.
5. **Rosters are read and written as YAML 1.1**, as Python's `yaml.safe_load` reads them.
   Under YAML 1.2, `no`, `on` and unquoted dates are strings to Node but booleans and dates to
   Python, so the two sides would sign different values. `agento team sign` quotes
   `issued_at`, and the team directory parses with the 1.1 schema.
6. **Teams config is `network.teams`** (`{name, admin_pubkeys, roster}`, operator-changeable,
   live). Python kept it under `channels.network.teams`, but the P2P channel that used it is a
   plugin here (P6-06), while the identity is not. Rosters are read again when the file
   changes. A missing or badly signed roster is a warning, and that team then has no members
   (NET-411).
7. **CLI** as subcommands, matching the rest of this CLI:
   - `agento identity` for Python's `--identity`;
   - `agento team keygen <file>` for `--team-keygen`;
   - `agento team sign <roster.yaml> --key <admin.pem>` for `--team-sign`.

   The printed text is Python's. The team commands work on the files named and need no
   instance.

## Verified

Fixtures made by Python's `core/auth/agent_identity.py` are in `packages/network/test/fixtures`.
Node reads that key, makes identical signatures, rebuilds the same messages, payload and safety
number, and verifies the Python-signed roster. In the other direction, Python verified a
Node-signed roster file (including a member named `'no'`) and a Node signature, and loaded a
Node key file.

## Not done here

- Using membership to accept teammates without a prompt, and the `teammate` peer principal
  (TST-1059/1060): these come with the P2P handshake (P6-06).
- JWKS publication and A2A tokens (TST-1020/1025): P6-05.
- Importing Python's two key locations into `state/agent_key.pem`: P8 import (D-MIG).

## Addendum (P8-04): roster freshness and timestamps

- **Timestamps stay strings (spec 14 D23).** Rosters are still read as YAML 1.1, but without the
  timestamp type. An unquoted `issued_at` is therefore the text the admin signed. Before, it was
  read as a date and written back in another form, so the signature failed.
- **Expiry (ISS-025).** A roster may carry `expires_at`; `agento team sign --valid-days <n>`
  writes it. After that time the roster gives no members, even while its file stays the same.
  When present, `expires_at` is part of the signed payload. Python leaves it out, so Python
  agents cannot verify a roster that has it. A roster without it is signed exactly as Python
  signs it.
- **Versions only go up (ISS-025).** The highest version seen and its hash are kept per team in
  `state/team_rosters.json` (0600), so a restart keeps them. Two kinds of roster are refused:
  - an older version, such as a removed member replaying the roster that still listed them;
  - a different roster under a version already seen.
- **Replay cache (ISS-025).** A signed P2P request or accept that was already taken is refused
  while it would still pass the five-minute freshness check.
- **One key path (SEC-V31, spec 09 D18).** `InstancePaths.agentKeyFile` and `a2aTokenKeyFile`
  come from the features' own helpers, `agentKeyPath` and `tokenKeyPath`.
