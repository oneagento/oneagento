import { EXIT, usage, withApp, withLines } from './cli-io.ts';
import type { Io } from './cli-io.ts';
import { pathsFor, readIfExists } from './instance.ts';
import type { RunMode } from './instance.ts';
import { api, baseUrl, readServerInfo } from './remote.ts';

/** `agento a2a token …` (NET-219). Works whether or not the agent is running (same database). */
type Json = Record<string, unknown>;

/** `agento p2p …` (ADR 0019): P2P lives in the running agent, so this talks to it over its API. */
export async function p2pCommand(root: string, io: Io, sub: string | undefined, rest: string[], json: boolean, always: boolean): Promise<number> {
  const help = 'p2p self | p2p connect <url> | p2p pending | p2p accept|reject <request_id> | p2p peers | p2p disconnect|forget <peer_id> | p2p held | p2p send <held_id> [--always] | p2p drop <held_id> | p2p invite | p2p answer|complete <code> | p2p invites';
  const [arg] = rest;
  const needsArg = ['connect', 'accept', 'reject', 'disconnect', 'forget', 'send', 'drop', 'answer', 'complete'];
  if (!['self', 'pending', 'peers', 'held', 'invite', 'invites', ...needsArg].includes(sub ?? '') || (needsArg.includes(sub ?? '') && !arg)) return usage(io, help);
  const paths = pathsFor(root);
  const running = readServerInfo(paths);
  if (!running) {
    io.err('agento: P2P runs inside the agent: start it with `agento run` (and set network.p2p.enabled: true).');
    return EXIT.usage;
  }
  const call = <T>(method: string, path: string, body?: unknown) => api<T>(baseUrl(running), readIfExists(paths.adminTokenFile)?.trim() ?? '', method, path, body);
  const enc = encodeURIComponent;
  const show = (v: unknown, text: () => string) => io.out(json ? JSON.stringify(v, null, 2) : text());
  try {
    switch (sub) {
      case 'self': {
        const r = await call<Json>('GET', '/api/v1/network/self');
        show(r, () => (r.network_enabled
          ? `Agent ${String(r.agent_id)}\nP2P address: ${r.public_url ? String(r.public_url) : '(none yet: set network.p2p.public_url to your tunnel or proxy address)'}\nOther agents connect with: agento p2p connect ${r.public_url ? String(r.public_url) : '<this address>'}`
          : 'P2P is off: set network.p2p.enabled: true and network.p2p.public_url.'));
        return EXIT.ok;
      }
      case 'connect': {
        io.out(`Asking ${arg} to connect; waiting for its operator to accept…`);
        const r = await call<Json>('POST', '/api/v1/network/connect', { url: arg });
        show(r, () => `Connected to ${String(r.peer_id)}${r.encrypted ? ', end-to-end encrypted' : ' (not end-to-end encrypted)'}.${r.safety_number ? `\nSafety number: ${String(r.safety_number)} — check it with the other operator.` : ''}`);
        return EXIT.ok;
      }
      case 'pending': {
        const r = await call<{ pending: Json[] }>('GET', '/api/v1/network/pending');
        show(r, () => (r.pending.length === 0 ? 'No connection requests waiting.'
          : r.pending.map((p) => `${String(p.request_id)}  ${String(p.peer_id)}  ${String(p.peer_url)}  ${p.signed ? 'signed' : 'UNSIGNED'}, ${p.encrypted ? 'end-to-end encrypted' : 'PLAINTEXT'}`).join('\n')));
        return EXIT.ok;
      }
      case 'accept': {
        const r = await call<Json>('POST', `/api/v1/network/pending/${enc(arg as string)}/accept`);
        show(r, () => `Accepted ${String(r.peer_id)} (${r.transport === 'webrtc' ? 'direct WebRTC link, encrypted' : r.transport === 'ws-e2e' ? 'end-to-end encrypted' : 'not end-to-end encrypted'}); it connects now. \`agento p2p peers\` shows the safety number.`);
        return EXIT.ok;
      }
      case 'reject': {
        const r = await call<Json>('POST', `/api/v1/network/pending/${enc(arg as string)}/reject`);
        show(r, () => `Rejected ${arg}.`);
        return EXIT.ok;
      }
      case 'peers': {
        const r = await call<{ peers: Json[] }>('GET', '/api/v1/network/peers');
        show(r, () => (r.peers.length === 0 ? 'No agents connected.'
          : r.peers.map((p) => `${String(p.peer_id)}  ${p.transport === 'webrtc' ? `WebRTC${p.url === 'webrtc' ? '' : ` (${String(p.url)})`}` : String(p.url)}  ${p.encrypted ? 'end-to-end encrypted' : 'NOT end-to-end encrypted'}${p.safety_number ? `  safety number ${String(p.safety_number)}` : ''}${p.session_id ? `  conversation ${String(p.session_id)}` : ''}`).join('\n')));
        return EXIT.ok;
      }
      case 'disconnect': {
        const r = await call<Json>('DELETE', `/api/v1/network/peers/${enc(arg as string)}`);
        show(r, () => `Disconnected ${arg}. (A known contact may connect again; this side does not redial it.)`);
        return EXIT.ok;
      }
      case 'forget': {
        const r = await call<Json>('DELETE', `/api/v1/network/contacts/${enc(arg as string)}`);
        show(r, () => `Forgot ${arg}. It must ask again, and be accepted, to reconnect.`);
        return EXIT.ok;
      }
      case 'held': {
        const r = await call<{ held: Json[] }>('GET', '/api/v1/network/held');
        show(r, () => (r.held.length === 0 ? 'Nothing is held.'
          : r.held.map((h) => (h.kind === 'reply'
            ? `${String(h.held_id)}  reply to ${String(h.peer_id)}:\n${String(h.text).split('\n').map((l) => `    ${l}`).join('\n')}`
            : `${String(h.held_id)}  ${String(h.peer_id)} asks to run '${String(h.text)}' with ${JSON.stringify(h.args ?? {})}`)).join('\n\n')));
        return EXIT.ok;
      }
      case 'send': {
        const r = await call<Json>('POST', `/api/v1/network/held/${enc(arg as string)}/send`, { always });
        show(r, () => (r.outcome === 'sent' ? `Sent to ${String(r.peer_id)}.${always ? ' Its replies are no longer held until the agent restarts.' : ''}` : `Allowed; the agent is told and decides (with ${String(r.peer_id)}'s limited trust).`));
        return EXIT.ok;
      }
      case 'invite': {
        const r = await call<Json>('POST', '/api/v1/network/webrtc/invite');
        show(r, () => `Send this connection code to the other agent's operator over a channel you trust (valid 10 minutes):\n\n${String(r.invite_code)}\n\nThey run \`agento p2p answer <code>\` and send you the answer; then run \`agento p2p complete <answer>\`.`);
        return EXIT.ok;
      }
      case 'answer': {
        const r = await call<Json>('POST', '/api/v1/network/webrtc/accept', { invite_code: arg });
        show(r, () => `Answer for ${String(r.peer_id)} — send it back to whoever gave you the code:\n\n${String(r.answer_code)}\n\nThe link opens when they complete it; \`agento p2p peers\` then shows the safety number to compare.`);
        return EXIT.ok;
      }
      case 'complete': {
        const r = await call<Json>('POST', '/api/v1/network/webrtc/complete', { answer_code: arg });
        show(r, () => `Connected to ${String(r.peer_id)} over WebRTC.\nSafety number: ${String(r.safety_number)} — check it with the other operator before trusting the link.`);
        return EXIT.ok;
      }
      case 'invites': {
        const r = await call<{ pending: Json[] }>('GET', '/api/v1/network/webrtc/pending');
        show(r, () => (r.pending.length === 0 ? 'No invites waiting for an answer.' : r.pending.map((p) => `${String(p.request_id)}  made ${String(p.created_at)}, valid until ${String(p.expires_at)}`).join('\n')));
        return EXIT.ok;
      }
      default: {
        const r = await call<Json>('DELETE', `/api/v1/network/held/${enc(arg as string)}`);
        show(r, () => `Dropped ${arg}.`);
        return EXIT.ok;
      }
    }
  } catch (err) {
    io.err(`agento: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.usage;
  }
}

export async function a2aCommand(root: string, mode: RunMode, io: Io, sub: string | undefined, rest: string[], json: boolean, status?: string): Promise<number> {
  const [action, arg, extra] = rest;
  if (sub === 'connections') return a2aConnections(root, mode, io, action, arg, json, status);
  if (sub === 'peers') return a2aPeers(root, mode, io, action, arg, json, extra);
  const help = 'a2a token issue <name> | a2a token list | a2a token revoke <key_id> | a2a connections … | a2a peers …';
  if (sub !== 'token' || !['issue', 'list', 'revoke'].includes(action ?? '')) return usage(io, help);
  if (action !== 'list' && !arg) return usage(io, help);
  const { issueToken, listTokens, revokeToken, A2aTokenError, serverSettings } = await import('@agento/a2a');
  return withApp(root, mode, io, async (app) => {
    const services = app.kernel.services;
    const off = !serverSettings(app.config).enabled;
    if (action === 'list') {
      const tokens = await listTokens(services);
      if (json) io.out(JSON.stringify(tokens, null, 2));
      else if (tokens.length === 0) io.out('No A2A tokens.');
      else for (const t of tokens) io.out(`${t.keyId}  ${t.name}  (role ${t.role}, made ${new Date(t.createdAt).toISOString().slice(0, 10)}${t.lastUsedAt ? `, last used ${new Date(t.lastUsedAt).toISOString().slice(0, 16).replace('T', ' ')}` : ''})`);
      return EXIT.ok;
    }
    if (action === 'revoke') {
      if (!(await revokeToken(services, arg as string))) {
        io.err(`agento: no live A2A token '${arg}'`);
        return EXIT.usage;
      }
      io.out(`Revoked ${arg}.`);
      return EXIT.ok;
    }
    try {
      const t = await issueToken(services, arg as string);
      if (json) io.out(JSON.stringify(t, null, 2));
      else {
        io.out(`A2A token for '${t.name}' (key ${t.keyId}, role ${t.role}). It is shown only now:\n\n  ${t.token}\n\nThe other agent sends it as "Authorization: Bearer <token>" to /a2a.`);
        if (off) io.out('Note: A2A is off; set a2a.server.enabled: true so other agents can call.');
      }
      return EXIT.ok;
    } catch (err) {
      if (err instanceof A2aTokenError) {
        io.err(`agento: ${err.message}`);
        return EXIT.usage;
      }
      throw err;
    }
  });
}

/** The agent's base address from its token endpoint, for the `peers add` hint. */
const baseOfToken = (endpoint: string | undefined): string => (endpoint ?? '<its address>').replace(/\/oauth\/token$/, '');
const day = (ms: number | null) => (ms === null ? '' : new Date(ms).toISOString().slice(0, 16).replace('T', ' '));

/** `agento a2a connections …` (NET-220): agents that asked to call this one. */
async function a2aConnections(root: string, mode: RunMode, io: Io, action: string | undefined, arg: string | undefined, json: boolean, status?: string): Promise<number> {
  const help = 'a2a connections list [--status pending|approved|rejected|revoked] | a2a connections approve|reject|revoke <client_id>';
  if (!['list', 'approve', 'reject', 'revoke'].includes(action ?? '') || (action !== 'list' && !arg)) return usage(io, help);
  if (status && !['pending', 'approved', 'rejected', 'revoked'].includes(status)) return usage(io, help);
  const { A2A_CLIENTS, A2A_OAUTH, serverSettings } = await import('@agento/a2a');
  return withApp(root, mode, io, async (app) => {
    const services = app.kernel.services;
    const store = services.get(A2A_CLIENTS);
    if (action === 'list') {
      const clients = await store.list(status);
      if (json) io.out(JSON.stringify(clients, null, 2));
      else if (clients.length === 0) io.out('No connections found.');
      else {
        for (const c of clients) io.out(`${c.clientId}  ${c.status.padEnd(8)}  ${c.name}${c.agentCardUrl ? `  ${c.agentCardUrl}` : ''}${c.agentPubkey ? '  (signed)' : ''}  asked ${day(c.createdAt)}${c.lastTokenAt ? `, last token ${day(c.lastTokenAt)}` : ''}`);
      }
      if (!serverSettings(app.config).enabled && !json) io.out('Note: A2A is off (a2a.server.enabled), so agents cannot connect now.');
      return EXIT.ok;
    }
    if (action === 'reject' || action === 'revoke') {
      const ok = action === 'reject' ? await store.reject(arg as string) : await store.revoke(arg as string);
      if (!ok) {
        io.err(`agento: no ${action === 'reject' ? 'pending' : 'pending or approved'} connection '${arg}'`);
        return EXIT.usage;
      }
      io.out(`${action === 'reject' ? 'Rejected' : 'Revoked'} ${arg}.`);
      return EXIT.ok;
    }
    const oauth = services.get(A2A_OAUTH);
    const r = await oauth.approve(arg as string);
    if (!r) {
      io.err(`agento: no pending connection '${arg}'`);
      return EXIT.usage;
    }
    await Promise.allSettled([...oauth.background]);
    if (json) {
      io.out(JSON.stringify(r, null, 2));
      return EXIT.ok;
    }
    io.out(`Approved ${r.client.name} (${r.client.clientId}).`);
    if (r.delivered) io.out(`Its secret was sent to ${r.client.agentCardUrl ?? 'the agent'}.${r.connectingBack ? ' This agent also asked to connect to it in turn (see `agento a2a peers list`).' : ''}`);
    else io.out(`The secret was not sent: ${r.note ?? ''}\n\nPass these to the other agent's operator yourself. The secret is shown only now:\n\n  client_id:      ${r.client.clientId}\n  client_secret:  ${r.secret ?? ''}\n  token endpoint: ${r.tokenEndpoint ?? ''}\n\nAn OneAgento operator stores them with \`agento a2a peers add ${baseOfToken(r.tokenEndpoint)} ${r.client.clientId}\` and pastes the secret.`);
    return EXIT.ok;
  });
}

/** `agento a2a peers …`: agents this one registered with (we are their OAuth client). */
async function a2aPeers(root: string, mode: RunMode, io: Io, action: string | undefined, arg: string | undefined, json: boolean, clientId?: string): Promise<number> {
  const help = 'a2a peers list | a2a peers connect <url> | a2a peers add <url> <client_id> | a2a peers forget <url>';
  if (!['list', 'connect', 'add', 'forget'].includes(action ?? '') || (action !== 'list' && !arg) || (action === 'add' && !clientId)) return usage(io, help);
  const { A2A_CLIENTS, A2A_OAUTH, A2aConnectError, baseOf } = await import('@agento/a2a');
  return withApp(root, mode, io, async (app) => {
    const services = app.kernel.services;
    const store = services.get(A2A_CLIENTS);
    if (action === 'list') {
      const peers = (await store.listCredentials()).map(({ clientSecret: _secret, ...p }) => p);
      if (json) io.out(JSON.stringify(peers, null, 2));
      else if (peers.length === 0) io.out('No peers.');
      else for (const p of peers) io.out(`${p.targetUrl}  ${p.status.padEnd(8)}  client ${p.clientId}  since ${day(p.createdAt)}`);
      return EXIT.ok;
    }
    if (action === 'add') {
      // The secret is read from stdin, never the command line (shell history, process list).
      const target = baseOf(arg as string);
      if (!/^https?:\/\//i.test(target)) return usage(io, help);
      if (!io.lines && process.stdin.isTTY) io.out('Paste the client secret and press Enter:');
      const secret = String((await withLines(io, (lines) => lines.next())).value ?? '').trim();
      if (!secret) {
        io.err('agento: no client secret given on stdin');
        return EXIT.usage;
      }
      await store.putCredential({ targetUrl: target, clientId: clientId as string, clientSecret: secret, status: 'approved' });
      io.out(`Stored credentials for ${target} (client ${clientId}); this agent can call it now.`);
      return EXIT.ok;
    }
    if (action === 'forget') {
      if (!(await store.deleteCredential(baseOf(arg as string)))) {
        io.err(`agento: no credentials for '${arg}'`);
        return EXIT.usage;
      }
      io.out(`Forgot ${arg}.`);
      return EXIT.ok;
    }
    try {
      const c = await services.get(A2A_OAUTH).connect(arg as string);
      if (json) io.out(JSON.stringify({ targetUrl: c.targetUrl, clientId: c.clientId, status: c.status }, null, 2));
      else if (c.status === 'approved') io.out(`${c.targetUrl} approved at once (client ${c.clientId}); this agent can call it now.`);
      else io.out(`Asked ${c.targetUrl} to connect (client ${c.clientId}). Its operator must approve; it then sends the credentials to this agent, which must be running and reachable at its a2a.server.public_url.`);
      return EXIT.ok;
    } catch (err) {
      if (err instanceof A2aConnectError || (err instanceof Error && err.name === 'EgressError')) {
        io.err(`agento: ${err.message}`);
        return EXIT.usage;
      }
      throw err;
    }
  });
}

