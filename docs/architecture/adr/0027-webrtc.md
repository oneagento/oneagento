# ADR 0027 — WebRTC links between agents (P7-08)

Date: 2026-12-18 · Status: **Accepted**

## Context

Spec 14 §4.8 and NET-805…807 describe Python AgentO's direct WebRTC transport:
- an `AGENTO1:` connection code holds an SDP offer or answer;
- the codes travel either inside the signed P2P handshake, or pasted by the two operators (an invite);
- the WebRTC data channel then carries the same frames as the WebSocket.

ADR 0019 built P2P over WebSocket and left WebRTC for later, as an optional plugin, because it
needs a native module (decision D8). The owner moved it to Phase 7 on 2026-12-15.

## Decisions

1. **Plugin `@oneagento/network-webrtc`, on `node-datachannel`** (libdatachannel).
   - It ships prebuilt binaries as platform packages (macOS, Linux glibc and musl, Windows, Android; x64 and
     arm64). It has no install script and builds nothing.
   - The plugin provides `P2P_RTC`, a small interface (`RtcProvider` / `RtcConnection` / `RtcChannel`,
     `packages/p2p/src/rtc.ts`).
   - `@oneagento/p2p` holds everything else: codes, handshake, peers, routes, CLI. So it is tested with an
     in-memory WebRTC, and the plugin stays thin.
   - libdatachannel's threads keep the process alive until `cleanup()`. The plugin calls it when the last
     agent in the process stops (a count, since tests run several agents in one process).

2. **Same wire as Python.**
   - `AGENTO1:` + padded base64url of zlib JSON `{v, role, agent_id, nonce, sdp, type}`.
   - Decoding stops at 64 KiB.
   - Non-trickle: each SDP carries all its candidates.
   - The data channel is `agento`, and its frames are v1 frames.
   - The handshake's `webrtc_offer` and `webrtc_answer` are covered by Python's request and accept
     signatures (`sha256(webrtc_offer)` / `sha256(webrtc_answer)`).
   - Node's zlib output differs byte for byte from Python's (another zlib build). The JSON is the same,
     and each side decodes the other's codes; both directions were checked live.

3. **Signed codes (Node addition).**
   - Node adds `pubkey`, `signed_at` and `sig` to its codes; Python ignores unknown fields.
   - The signature is over `agento-webrtc/1|role|agent_id|sha256(nonce)|sha256(sdp)|type|signed_at`.
   - The SDP includes the DTLS fingerprint. So a signed invite and answer authenticate the DTLS
     connection itself: whoever relays the codes cannot put itself in the middle.
   - A code may be up to 10 minutes old (plus clock skew), since people relay it.
   - Unsigned codes (Python's):
     - are refused while `network.p2p.require_signed` is on (the default);
     - are never accepted for a contact that signs;
     - do not make the peer a contact. Its conversation is kept only in memory for the run.
   - A signed pasted peer becomes a contact with the address `webrtc`. Its conversation is kept, and its key
     is pinned. It is not redialled; a new code reconnects it.

4. **WebRTC is end to end; no E2E framing on top.**
   - DTLS runs between the two agents, and its fingerprints are authenticated by signatures (handshake, or
     signed codes). So the data channel does not use the ADR 0019 frame encryption.
   - Reusing the handshake's E2E keys on a second link would have repeated nonces; DTLS makes the extra
     layer unnecessary.
   - `encrypted` is true for every WebRTC link. An unsigned pasted link relies on the safety number, as in
     Python.
   - A **Python peer whose signed handshake carries a WebRTC offer is accepted without
     `allow_plaintext`**. The link is WebRTC only (no plaintext socket), and the contact is then pinned to
     encrypted links.
   - Python sent its own frames unencrypted over the tunnel; here it is end to end.

5. **Safety number (NET-710) from the SDPs as exchanged**, not from the library's copies.
   - The live Python test showed that libdatachannel keeps one of aiortc's three `a=fingerprint` lines in
     its parsed remote description. That gave different numbers on the two sides.
   - Using the code's SDP strings matches Python exactly. Those strings are also what the signatures cover.

6. **Fallback.**
   - Between Node agents the accepting side always leaves its E2E WebSocket ready as well. If ICE cannot get
     through (NAT), the dialler falls back to `ws-e2e`.
   - A Python peer leaves no socket when it answers by WebRTC. A failure there reports Python's
     NAT/TURN advice (NET-708).
   - A peer without WebRTC simply ignores the offer (TST-1066).

7. **Config `webrtc`** (plugin section, live):
   - `enabled`: default true;
   - `in_handshake`: default true;
   - `ice_servers`: default Python's two STUN servers;
   - `turn_url`, `turn_username`, `turn_credential` (a secret reference);
   - `connect_timeout_seconds`: 30.
   - STUN servers learn the agent's public address, and a WebRTC peer learns the other's addresses (that is
     how the link is made). `ice_servers: []` keeps to local addresses.
   - The TURN password goes to libdatachannel as an object, never inside a URL.

8. **Surfaces.**
   - Routes (`network:manage`), with Python's paths and fields, so the web app's Network page works unchanged:
     - `POST /api/v1/network/webrtc/invite`, `…/accept` and `…/complete`;
     - `GET …/webrtc/pending`, which lists invites without the nonce.
   - Status codes: 400 for a bad code, 503 when the plugin is not installed or off, 504 when the connection
     does not open.
   - `GET /api/v1/network/self` gains `webrtc`, and `transport` becomes `both` when WebRTC is on.
   - Peers show `transport: webrtc`.
   - CLI: `agento p2p invite | answer <code> | complete <code> | invites`.
   - Tools, while P2P and WebRTC are on: `create_p2p_invite` and `accept_p2p_invite` need approval;
     `complete_p2p_connection` does not, because the invite was approved. Their texts are Python's.

## Found and fixed during the live checks

- **Different safety numbers with Python:** fixed by decision 5.
- **A peer that is not a contact got a new conversation for every message.** `PeerConversations` recorded the
  conversation only on the contact row. Before this ADR every peer was a contact, so it never showed. It now
  keeps it in memory for such peers; a test fails without the fix.
- **An oversized offer (over 16 KiB, NET-511) could make a plaintext request look encrypted.** Such an offer is
  dropped before the security decision.

## Checks (2026-12-18)

- **Tests:**
  - codes: Python's fixtures, the size limit, signatures (`packages/p2p/test/codes.test.ts`);
  - protocol, with the in-memory WebRTC (`packages/cli/test/webrtc.test.ts`): pasted codes; refusals;
    unsigned codes; handshake; fallbacks; a signed Python request with an offer; the oversized offer; the
    sweep; tools; CLI;
  - two agents over real node-datachannel (`webrtc-native.test.ts`), with a model turn answered over the
    channel;
  - the plugin's own tests.
- **Live** (two Node agents as separate processes, `ice_servers: []`, a free OpenRouter model; T7.9):
  - pasted codes through the CLI, with matching safety numbers;
  - A's agent asked B over WebRTC with `send_p2p_message`; B's agent answered `42`, and A's agent ended with `/end`;
  - connect by URL used WebRTC;
  - after a restart the contacts reconnected over WebRTC by themselves.
- **Live with Python AgentO** (aiortc 1.15, `transport: webrtc`, run read-only through the ADR 0019 launcher):
  - a Node invite answered by Python, and a Python invite answered by Node;
  - matching safety numbers once decision 5 was in;
  - a conversation (`8`, `/end`) over the link.
  - Signalled WebRTC with Python needs public https addresses (a tunnel), so it is covered by a test only.

## Consequences

- Two agents can connect without any public address: two people relay two codes. With a public address, the
  handshake gives a direct link and keeps the WebSocket as the fallback.
- Python peers get an end-to-end encrypted link with Node, which plaintext WebSocket could not give.
- The native module is only in the plugin. The core install, and the slim server image, are unchanged.
- **Known limitation (#64, found in the G7 sweep):** on macOS, libdatachannel's connection checks do not complete
  while every CPU core is busy, even when the other work runs at the lowest priority. Measured on an 8-core Mac
  with one host candidate: 29 ms idle, 102 ms with 7 busy processes, failed after 39.5 s with 10. Connecting by
  URL then falls back to the WebSocket; pasted codes fail with the timeout text. The tests that use the real
  library run in their own step of `npm test`, for the same reason. The cause is not yet known.
