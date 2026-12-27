import { randomBytes } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { isDict } from './pyconfig.ts';
import type { Dict } from './pyconfig.ts';
import { bool, clamp, num, str, strList, v2Secret } from './ctx.ts';
import type { ConvertCtx } from './ctx.ts';

/**
 * Server, channels, auth, pairing, media, heartbeat, notifications, scheduler, retries,
 * retention, MCP, A2A and P2P (ADR 0029 decisions 5, 8 and 9). Where Node deliberately fails
 * closed (open chat bots, unsigned peers, MCP trust) the safer Node default is kept and the
 * report says what to change.
 */

const PY_HEARTBEAT_PROMPT =
  'Routine check-in. Review pending tasks, scheduled jobs due soon, and any state needing attention. Only act or notify if something actually needs it -- otherwise respond with "nothing to do".';
const NODE_AUTHENTICATORS = new Set(['operator_token', 'device_token', 'local', 'api_key', 'anonymous', 'visitor', 'channel_allowlist', 'jwt']);

const ids = (v: unknown): string[] => strList(v).map((x) => x.trim()).filter(Boolean);

function mapServer(ctx: ConvertCtx): void {
  ctx.set('server.port', Math.trunc(num(ctx.get('channels.web.port', 8000), 8000)));
  ctx.set('server.host', str(ctx.get('security.bind_host', '127.0.0.1')) || '127.0.0.1');
  ctx.set('server.cors_allow_origins', ctx.has('security.cors_allow_origins') ? strList(ctx.get('security.cors_allow_origins', [])) : ['http://localhost:8000', 'http://127.0.0.1:8000']);
  if (ctx.get('channels.web.enabled', true) === false) ctx.note('warn', 'channels.web.enabled', 'Node always serves its API; keep server.host at 127.0.0.1 if nothing else should reach it');
  if (ctx.get('channels.cli.enabled', true) !== false && ctx.has('channels.cli')) ctx.note('info', 'channels.cli', 'Node has no built-in terminal channel: `agento chat` and `agento tui` connect to the running agent');
  const env = str(ctx.get('security.mcp_subprocess_env_mode', ''));
  if (env) ctx.set('mcp.env_mode', ['scoped', 'inherit', 'empty'].includes(env) ? env : 'scoped');
  if (env === 'inherit') ctx.note('info', 'security.mcp_subprocess_env_mode', "with inherit, Python also passed its secrets.env values to MCP servers; Node passes only the process environment (use env: with ${secret:NAME})");
  for (const k of ['redact_secrets_in_logs', 'max_concurrent_sessions']) if (ctx.has(`security.${k}`)) ctx.note('info', `security.${k}`, 'no Node equivalent; not carried over');
}

function mapMcpServer(ctx: ConvertCtx): void {
  const pick = <T>(k: string, d: T) => (ctx.has(`channels.mcp.${k}`) ? ctx.get(`channels.mcp.${k}`, d) : ctx.get(`mcp_server.${k}`, d));
  const enabled = pick('enabled', true) !== false;
  ctx.set('mcp.server.enabled', enabled);
  ctx.set('mcp.server.name', str(pick('name', 'agent-orchestrator')) || 'agent-orchestrator');
  const progress = str(pick('default_progress', 'summary'));
  if (['none', 'summary', 'full'].includes(progress)) ctx.set('mcp.server.default_progress', progress);
  if (enabled) {
    ctx.note('action', 'channels.mcp.port', `MCP clients now connect to http://<server>:<server.port>/mcp (Python served MCP on its own port ${num(pick('port', 9000), 9000)}), with a token: Python let local clients in without one`);
  }
}

/** A fixed-name secret field: omitted when Node finds the default name by itself. */
function namedSecret(ctx: ConvertCtx, value: unknown, name: string, out: string, needed = false): void {
  // The default name: Node finds it by itself, so only the value is copied (when Python had one).
  if (value === undefined || value === null || value === '' || value === `secret:${name}`) {
    if (ctx.secretNames.has(name)) ctx.copySecrets.add(name);
    // Python read the environment before secrets.env, so a running bot's token may have lived only there.
    else if (needed) ctx.note('action', out, `${name} is not in Python's secrets.env (Python read your environment first, so it probably came from there). Node reads the environment too, or store it: \`agento secrets set ${name} <value>\``);
    return;
  }
  const ref = ctx.secret(value, name);
  if (ref && ref !== `\${secret:${name}}`) ctx.set(out, ref);
}

function mapChannels(ctx: ConvertCtx): void {
  const tg = ctx.dict('channels.telegram');
  if (Object.keys(tg).length) {
    const on = bool(tg.enabled, false);
    ctx.set('channels.telegram.enabled', on);
    namedSecret(ctx, tg.bot_token, 'TELEGRAM_BOT_TOKEN', 'channels.telegram.bot_token', on);
    const chats = ids(tg.allowed_chat_ids);
    if (chats.length) ctx.set('channels.telegram.allowed_chat_ids', chats);
    if (tg.poll_interval_seconds !== undefined) ctx.set('channels.telegram.poll_interval_seconds', clamp(num(tg.poll_interval_seconds, 1), 0.1, 60));
    ctx.set('channels.telegram.session_scope', 'per_chat');
    if (on && chats.some((c) => c.toLowerCase() === 'all')) {
      ctx.note('action', 'channels.telegram.allowed_chat_ids', 'is "all": anyone who finds the bot speaks as you. Node will not start such a bot until you either list the chat ids, or accept the risk with security.accept_risks: [telegram_open_as_owner]');
    }
  }
  const dc = ctx.dict('channels.discord');
  if (Object.keys(dc).length) {
    const owners0 = ids(dc.owner_ids);
    // Python did not start a bot with no owners; Node would start it and answer nobody.
    const on = bool(dc.enabled, false) && owners0.length > 0;
    ctx.set('channels.discord.enabled', on);
    if (bool(dc.enabled, false) && !owners0.length) ctx.note('info', 'channels.discord.enabled', 'owner_ids was empty, so Python never started this bot; it stays off. List the owner ids, then switch it on');
    namedSecret(ctx, dc.bot_token, 'DISCORD_BOT_TOKEN', 'channels.discord.bot_token', on);
    const owners = ids(dc.owner_ids);
    const guilds = ids(dc.guild_ids).filter((g) => g.toLowerCase() !== 'all');
    if (owners.length) ctx.set('channels.discord.owner_ids', owners);
    if (guilds.length) ctx.set('channels.discord.guild_ids', guilds);
    ctx.set('channels.discord.session_scope', 'per_chat');
    if (on && owners.some((c) => c.toLowerCase() === 'all')) {
      ctx.note('action', 'channels.discord.owner_ids', 'is "all": Node will not start this bot until you list the owner ids or accept the risk with security.accept_risks: [discord_open_as_owner]');
    }
  }
}

function mapNetwork(ctx: ConvertCtx): void {
  const n = ctx.dict('channels.network');
  if (!Object.keys(n).length) return;
  const on = bool(n.enabled, false);
  ctx.set('network.p2p.enabled', on);
  if (!on) return;
  if (str(n.ngrok_authtoken) || ctx.secretNames.has('NGROK_AUTHTOKEN')) {
    ctx.note('action', 'channels.network.ngrok_authtoken', 'Node does not open an ngrok tunnel itself: run your own tunnel to the server and set network.p2p.public_url (or media.public_base_url)');
  }
  const transport = ['ngrok', 'webrtc', 'both'].includes(str(n.transport)) ? str(n.transport) : 'both';
  if (transport !== 'ngrok') {
    ctx.plugins.add('@oneagento/network-webrtc');
    const webrtc: Dict = { enabled: true };
    if (Array.isArray(n.ice_servers)) {
      const stun = strList(n.ice_servers).filter((s) => /^stuns?:/.test(s));
      if (stun.length < strList(n.ice_servers).length) ctx.note('warn', 'channels.network.ice_servers', 'only stun: servers go in ice_servers in Node; TURN goes in webrtc.turn_url');
      webrtc.ice_servers = stun;
    }
    if (str(n.turn_url)) webrtc.turn_url = str(n.turn_url);
    if (str(n.turn_username)) webrtc.turn_username = str(n.turn_username);
    const turn = ctx.secret(n.turn_credential, 'TURN_PASSWORD', 'TURN_PASSWORD');
    if (turn && str(n.turn_url)) webrtc.turn_credential = turn;
    ctx.set('webrtc', webrtc);
  }
  if (n.require_signed !== true) {
    ctx.note('action', 'channels.network.require_signed', 'Python accepted unsigned, plaintext peers; Node refuses them by default. To keep talking to Python agents set network.p2p.allow_plaintext: true and network.p2p.require_signed: false (weaker)');
  }
  const teams: Dict[] = [];
  for (const [i, t] of (Array.isArray(n.teams) ? n.teams : []).entries()) {
    if (!isDict(t) || !str(t.name)) continue;
    const keys = strList(t.admin_pubkeys).filter((k) => /^[A-Za-z0-9_-]{43}$/.test(k));
    if (!keys.length) {
      ctx.note('warn', `channels.network.teams[${i}]`, `team '${str(t.name)}' has no valid admin key; not carried over`);
      continue;
    }
    const roster = str(t.roster);
    teams.push({ name: str(t.name), admin_pubkeys: keys, ...(roster ? { roster: isAbsolute(roster) ? roster : resolve(ctx.root, roster) } : {}) });
  }
  if (teams.length) ctx.set('network.teams', teams);
}

function mapA2a(ctx: ConvertCtx): void {
  const a = ctx.dict('channels.a2a');
  if (Object.keys(a).length) {
    const out: Dict = { enabled: bool(a.enabled, false) };
    if (str(a.public_url)) out.public_url = str(a.public_url);
    if (['summary', 'none'].includes(str(a.progress))) out.progress = str(a.progress);
    if (str(a.provider_organization) || str(a.provider_url)) out.provider = { organization: str(a.provider_organization), url: str(a.provider_url) };
    for (const k of ['documentation_url', 'icon_url', 'role']) if (str(a[k])) out[k] = str(a[k]);
    for (const k of ['auto_approve', 'auto_connect_back']) if (typeof a[k] === 'boolean') out[k] = a[k];
    if (Array.isArray(a.skills) && a.skills.length) out.skills = a.skills.filter(isDict);
    for (const [k, v] of Object.entries(out)) ctx.set(`a2a.server.${k}`, v);
    if (out.enabled) ctx.note('info', 'channels.a2a.role', "Node's a2a_agent role is untrusted (Python's was trusted): remote agents' requests are treated as outside data, and they cannot have workspace files read to them unless the agent's trust.untrusted_tools names file_ops");
  }
  const t = ctx.dict('a2a_tool');
  if (Object.keys(t).length) {
    if (typeof t.enabled === 'boolean') ctx.set('a2a.client.enabled', t.enabled);
    if (t.timeout_seconds !== undefined) ctx.set('a2a.client.timeout_seconds', clamp(num(t.timeout_seconds, 60), 1, 3600));
    const auth: Dict[] = [];
    for (const [base, v] of Object.entries(isDict(t.auth) ? t.auth : {})) {
      if (typeof v === 'string' && v.startsWith('secret:')) {
        auth.push({ base_url: base.replace(/\/+$/, ''), token: v2Secret(v) });
        ctx.copySecrets.add(v.slice(7));
      } else ctx.note('warn', `a2a_tool.auth.${base}`, 'a literal token (Python ignored it too); not carried over');
    }
    if (auth.length) ctx.set('a2a.client.auth', auth);
  }
}

function mapAuth(ctx: ConvertCtx): void {
  const a2aOn = ctx.get('channels.a2a.enabled', false) === true;
  const raw = ctx.get<unknown>('auth.authenticators', undefined);
  let chain: Dict[] | undefined;
  if (Array.isArray(raw)) {
    chain = [];
    for (const [i, e] of raw.entries()) {
      if (!isDict(e)) continue;
      const type = str(e.type);
      if (type === 'a2a_jwt') continue; // Node's /a2a signs callers in by itself.
      if (!NODE_AUTHENTICATORS.has(type)) {
        ctx.note('warn', `auth.authenticators[${i}]`, `type '${type}' does not exist in Node; left out`);
        continue;
      }
      const out: Dict = {};
      for (const [k, v] of Object.entries(e)) {
        if (k === 'options' && isDict(v)) Object.assign(out, v);
        else out[k] = k === 'ids' ? ids(v) : v2Secret(v);
      }
      chain.push(out);
    }
  }
  if (a2aOn) {
    // Python added api_key to the chain when A2A was on (CFG-077), which made API keys work everywhere.
    const base = chain ?? [{ type: 'operator_token', role: 'operator' }, { type: 'device_token', role: 'device', admin_role: 'operator' }];
    if (!base.some((e) => e.type === 'api_key')) {
      base.push({ type: 'api_key' });
      chain = base;
    }
  }
  if (chain) ctx.set('auth.authenticators', chain);
  const roles = ctx.dict('auth.roles');
  if (Object.keys(roles).length) {
    const out: Dict = {};
    for (const [name, r] of Object.entries(roles)) {
      if (!isDict(r)) continue;
      const role: Dict = {};
      if (r.scopes !== undefined) role.scopes = strList(r.scopes);
      if (str(r.agent)) role.agent = ctx.agentIds.get(str(r.agent)) ?? str(r.agent);
      if (['private', 'shared', 'read_only', 'none'].includes(str(r.memory))) role.memory = str(r.memory);
      if (r.rate_per_minute !== undefined) role.rate_per_minute = Math.max(0, Math.trunc(num(r.rate_per_minute, 0)));
      out[name] = role;
    }
    ctx.set('auth.roles', out);
  }

  const userId = str(ctx.get('identity.default_user_id', '')) || str(ctx.get('engine.default_user_id', ''));
  // Python's default user becomes Node's (owner) in the data import; only a chosen id is kept.
  if (userId && userId !== 'default_user') ctx.set('identity.default_user_id', userId);
  if (ctx.get('identity.single_user_mode', true) === false) ctx.note('info', 'identity.single_user_mode', 'Node has no such switch: each authenticator decides who the user is');
  if (str(ctx.get('engine.auth_token', '')) || ctx.secretNames.has('AGENTO_AUTH_TOKEN')) ctx.note('info', 'engine.auth_token', 'the legacy pairing token is not used by Node; not carried over');

  const p = ctx.dict('pairing');
  if (Object.keys(p).length) {
    if (typeof p.enabled === 'boolean') ctx.set('pairing.enabled', p.enabled);
    if (p.pairing_code_ttl_seconds !== undefined) ctx.set('pairing.code_ttl_seconds', clamp(Math.trunc(num(p.pairing_code_ttl_seconds, 300)), 30, 3600));
    if (p.device_token_ttl_days !== undefined) ctx.set('pairing.device_token_ttl_days', Math.max(0, Math.trunc(num(p.device_token_ttl_days, 0))));
  }
  // Paired phones keep working only with the same signing secret.
  namedSecret(ctx, p.signing_secret, 'AGENTO_PAIRING_SIGNING_SECRET', 'pairing.signing_secret');

  const m = ctx.dict('media');
  ctx.set('media.link_ttl_seconds', clamp(Math.trunc(num(m.url_token_ttl_seconds, 86400)), 60, 7 * 86400));
  if (str(m.public_base_url)) ctx.set('media.public_base_url', str(m.public_base_url));
}

function mapTriggers(ctx: ConvertCtx): void {
  const h = ctx.dict('heartbeat');
  if (typeof h.enabled === 'boolean') ctx.set('heartbeat.enabled', h.enabled);
  const interval = Math.trunc(num(h.interval_seconds, 300));
  if (interval < 60) ctx.note('warn', 'heartbeat.interval_seconds', `${interval} s is below Node's minimum; set to 60`);
  ctx.set('heartbeat.interval_seconds', Math.max(60, interval));
  ctx.set('heartbeat.prompt', str(h.prompt) || PY_HEARTBEAT_PROMPT);
  const quiet = strList(h.quiet_hours).filter((q) => /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(q.trim()));
  if (quiet.length) {
    ctx.set('heartbeat.quiet_hours', quiet);
    // Python read them in UTC; Node's default is the person's own timezone.
    ctx.set('heartbeat.timezone', 'UTC');
  }
  if (quiet.length < strList(h.quiet_hours).length) ctx.note('warn', 'heartbeat.quiet_hours', 'entries not in HH:MM-HH:MM form are left out');
  if (h.tool_scope !== undefined) ctx.set('heartbeat.tool_scope', str(h.tool_scope) === 'full' ? 'full' : 'restricted');
  if (str(h.notify_channel)) ctx.set('heartbeat.notify_channel', str(h.notify_channel));
  // Python never deleted the heartbeat archive (ADR 0028).
  ctx.set('heartbeat.archive_days', 0);

  const nr = ctx.get<unknown>('notify_router', undefined);
  if (isDict(nr)) {
    const out: Dict = {};
    if (typeof nr.enabled === 'boolean') out.enabled = nr.enabled;
    if (str(nr.telegram_chat_id)) out.telegram_chat_id = str(nr.telegram_chat_id);
    if (str(nr.discord_channel_id)) out.discord_channel_id = str(nr.discord_channel_id);
    if (isDict(nr.routes)) {
      const routes: Dict = {};
      for (const level of ['info', 'warning', 'critical']) if (Array.isArray(nr.routes[level])) routes[level] = strList(nr.routes[level]);
      const other = Object.keys(nr.routes).filter((k) => !['info', 'warning', 'critical'].includes(k));
      if (other.length) ctx.note('info', 'notify_router.routes', `levels ${other.join(', ')} do not exist in Node; left out`);
      out.routes = routes;
    }
    ctx.set('notify_router', out);
  } else if (str(h.notify_channel).startsWith('tg-')) {
    // CFG-074: Python built this router from the legacy heartbeat setting.
    ctx.set('notify_router', { enabled: true, telegram_chat_id: str(h.notify_channel).slice(3), routes: { info: ['telegram'], warning: ['telegram'], critical: ['telegram'] } });
  }

  const s = ctx.dict('scheduler');
  if (typeof s.enabled === 'boolean') ctx.set('scheduler.enabled', s.enabled);
  if (s.poll_interval_seconds !== undefined) ctx.set('scheduler.poll_interval_seconds', clamp(num(s.poll_interval_seconds, 15), 1, 3600));

  const r = ctx.dict('resilience');
  if (typeof r.enabled === 'boolean') ctx.set('llm.retry.enabled', r.enabled);
  if (r.max_attempts !== undefined) ctx.set('llm.retry.max_attempts', clamp(Math.trunc(num(r.max_attempts, 3)), 1, 10));
  ctx.set('llm.retry.backoff_seconds', Array.isArray(r.backoff_seconds) ? r.backoff_seconds.map((x) => Math.max(0, num(x, 2))) : [2, 5, 15]);
  // Python handed it to the provider client as its timeout: Node's llm.timeout_seconds is that wait.
  if (r.request_timeout_seconds !== undefined) {
    const seconds = num(r.request_timeout_seconds, 0);
    if (seconds > 0) ctx.set('llm.timeout_seconds', seconds);
    else ctx.note('warn', 'resilience.request_timeout_seconds', `'${String(r.request_timeout_seconds)}' is not a positive number of seconds; llm.timeout_seconds keeps its default`);
  }
  if (r.provider_max_retries !== undefined) ctx.note('info', 'resilience.provider_max_retries', 'no Node equivalent; not carried over');

  // Python never pruned notifications or finished schedules.
  ctx.set('retention.notifications_days', 0);
  ctx.set('retention.schedules_days', 0);

  mapSources(ctx);
}

/** Inbound sources. Python's section never started any (ADR 0011 §1), so they arrive switched off. */
function mapSources(ctx: ConvertCtx): void {
  const n = ctx.dict('notifications');
  const sources = Array.isArray(n.sources) ? n.sources.filter(isDict) : [];
  if (!sources.length && n.enabled === undefined) return;
  ctx.set('notifications.enabled', false);
  if (n.enabled === true) ctx.note('action', 'notifications.enabled', 'Python never ran these sources; in Node they start agent turns. Review them, then set notifications.enabled: true');
  const out: Dict[] = [];
  const names = new Set<string>();
  for (const [i, s] of sources.entries()) {
    const key = `notifications.sources[${i}]`;
    const type = str(s.type, 'file_watch').toLowerCase();
    let name = str(s.name, 'default').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+/, '') || 'source';
    for (let j = 2; names.has(name); j++) name = `${name}-${j}`;
    names.add(name);
    const src: Dict = { name, type, enabled: s.enabled !== false, poll_interval: Math.max(5, num(s.poll_interval, 15)) };
    if (type === 'file_watch') src.watch_path = str(s.watch_path) ? (isAbsolute(str(s.watch_path)) ? str(s.watch_path) : resolve(ctx.root, str(s.watch_path))) : resolve(ctx.root, 'inbox');
    if (type === 'http_poll') {
      src.url = str(s.url);
      if (isDict(s.headers)) src.headers = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, str(v2Secret(v))]));
    }
    if (type === 'webhook') {
      const secretName = `INBOUND_${name.toUpperCase().replace(/-/g, '_')}_SECRET`;
      if (!ctx.secretNames.has(secretName)) {
        ctx.literalSecrets.set(secretName, randomBytes(32).toString('hex'));
        ctx.generatedSecrets.add(secretName);
      }
      src.secret = `\${secret:${secretName}}`;
      ctx.note('action', key, `webhook '${name}' now arrives at POST /api/v2/hooks/${name} on the server and must be signed (HMAC-SHA256 with the ${secretName} secret); update its senders`);
    }
    const social = ['reddit', 'twitter', 'instagram', 'youtube', 'discord', 'telegram', 'facebook'].includes(type);
    if (social) {
      ctx.plugins.add('@oneagento/triggers-social');
      for (const k of ['keywords', 'subreddits']) if (Array.isArray(s[k])) src[k] = strList(s[k]);
      if (s.max_results !== undefined) src.max_results = type === 'youtube' ? Math.min(15, num(s.max_results, 10)) : num(s.max_results, 10);
      if (type === 'youtube' || type === 'discord') {
        const ch = ids(s.channel_ids);
        if (ch.length) src.channel_ids = ch;
        else {
          src.enabled = false;
          ctx.note('warn', key, `${type} source '${name}' needs channel_ids in Node; switched off`);
        }
      }
      if (type === 'telegram') {
        src.enabled = false;
        ctx.note('warn', key, `telegram source '${name}' needs chat_ids in Node (read through the agent's own bot); switched off`);
      }
      if (type === 'twitter' && !str(s.username) && !str(s.query)) {
        src.enabled = false;
        ctx.note('warn', key, `twitter source '${name}' needs a username or query in Node; switched off`);
      }
      if (type === 'twitter') for (const k of ['username', 'query']) if (str(s[k])) src[k] = str(s[k]);
      if (type === 'instagram') {
        if (ctx.secretNames.has('META_PAGE_ID')) src.page_id = '${secret:META_PAGE_ID}';
        if (ctx.secretNames.has('META_IG_USER_ID')) src.ig_user_id = '${secret:META_IG_USER_ID}';
      }
    }
    out.push(src);
  }
  if (out.length) ctx.set('notifications.sources', out);
}

function mapMcpClients(ctx: ConvertCtx): void {
  const clients: Dict[] = [];
  const taken = new Set<string>();
  const idFor = (name: string) => {
    let id = name.replace(/[^A-Za-z0-9_-]+/g, '_') || 'server';
    for (let i = 2; taken.has(id); i++) id = `${id}-${i}`;
    taken.add(id);
    return id;
  };
  for (const [section, kind] of [['mcp_clients', 'mcp'], ['worker_agents', 'worker']] as const) {
    for (const e of ctx.get<unknown[]>(section, [])) {
      if (!isDict(e) || !str(e.name)) continue;
      const key = `${section}[${str(e.name)}]`;
      let transport = str(e.transport, 'stdio');
      if (!['stdio', 'http', 'sse'].includes(transport)) transport = str(e.url) ? 'http' : 'stdio';
      if (kind === 'worker') transport = 'stdio';
      if (transport === 'stdio' && !str(e.command)) {
        ctx.note('warn', key, 'a stdio server without a command; not carried over');
        continue;
      }
      if (transport !== 'stdio' && !str(e.url)) {
        ctx.note('warn', key, `a ${transport} server without a url; not carried over`);
        continue;
      }
      const id = idFor(str(e.name));
      ctx.mcpIds.set(str(e.name), { id, kind });
      if (id !== str(e.name)) ctx.note('info', key, `id is '${id}' (letters, digits, _ and - only)`);
      const c: Dict = { id, ...(kind === 'worker' ? { kind } : {}), transport };
      if (transport === 'stdio') {
        c.command = str(e.command);
        if (Array.isArray(e.args) && e.args.length) c.args = strList(e.args);
      } else c.url = str(e.url);
      for (const k of ['env', 'headers'] as const) {
        if (isDict(e[k]) && Object.keys(e[k]).length) {
          c[k] = Object.fromEntries(Object.entries(e[k]).map(([name, v]) => {
            if (typeof v === 'string' && v.startsWith('secret:')) ctx.copySecrets.add(v.slice(7));
            return [name, str(v2Secret(v))];
          }));
        }
      }
      if (e.enabled === false) c.enabled = false;
      if (str(e.description)) c.description = str(e.description);
      if (Array.isArray(e.disabled_tools) && e.disabled_tools.length) c.disabled_tools = strList(e.disabled_tools);
      if (str(e.auth_mode) === 'oauth') {
        if (transport === 'stdio') ctx.note('warn', key, 'OAuth sign-in needs an http or sse server; left out');
        else {
          const auth: Dict = { mode: 'oauth' };
          if (str(e.oauth_client_id)) auth.client_id = str(e.oauth_client_id);
          const secret = ctx.secret(e.oauth_client_secret, `MCP_${id.toUpperCase().replace(/-/g, '_')}_CLIENT_SECRET`);
          if (secret) auth.client_secret = secret;
          c.auth = auth;
        }
      }
      clients.push(c);
    }
  }
  if (clients.length) {
    ctx.set('mcp.clients', clients);
    ctx.note('info', 'mcp_clients', `Node treats MCP servers as untrusted: their tools that change things ask for approval. Set trust: reviewed on the ones you vouch for (${clients.map((c) => c.id).join(', ')})`);
  }
}

export function mapRuntime(ctx: ConvertCtx): void {
  mapServer(ctx);
  mapMcpServer(ctx);
  mapChannels(ctx);
  mapNetwork(ctx);
  mapA2a(ctx);
  mapAuth(ctx);
  mapTriggers(ctx);
}

export { mapMcpClients };
