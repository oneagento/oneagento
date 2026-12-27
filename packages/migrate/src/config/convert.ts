import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { Document, isMap, isScalar, isSeq } from 'yaml';
import type { Pair } from 'yaml';
import { ConvertCtx, str } from './ctx.ts';
import type { ConfigNote } from './ctx.ts';
import { mapAgents } from './map-agents.ts';
import { mapModels } from './map-models.ts';
import { mapMcpClients, mapRuntime } from './map-runtime.ts';
import { mapCompaction, mapMemory, mapTools } from './map-tools.ts';
import { isDict, oauthFileName, readOAuthTokens, readPythonConfig } from './pyconfig.ts';
import type { Dict, PythonConfig } from './pyconfig.ts';

/**
 * `agento migrate config` (ADR 0029): a Python AgentO configuration → one Node
 * agento.yaml, plus the prompt file, the secrets, the admin token and the MCP sign-ins. Pure:
 * nothing is written here; the CLI validates and writes.
 */

export interface OAuthImport {
  /** Node mcp.clients id. */
  id: string;
  record: { client?: unknown; tokens?: unknown; redirectUrl?: string };
}

export interface ConfigConversion {
  python: Pick<PythonConfig, 'root' | 'sources' | 'overlayApplied' | 'overlayDropped' | 'problems'>;
  doc: Dict;
  yaml: string;
  /** Files for the Node instance (relative path → text): the system prompt. */
  files: Map<string, string>;
  /** Python secrets.env entries to store in Node's (name → value). Never printed. */
  secrets: Map<string, string>;
  /** Names the converted config refers to that Python's secrets.env does not have. */
  missingSecrets: string[];
  /** Secrets made up by the conversion (not Python's); an instance that already has one keeps it. */
  generatedSecrets: string[];
  /** Python's admin token, for Node's state/admin-token (old web and phone apps keep working). Never printed. */
  adminToken?: string;
  oauth: OAuthImport[];
  plugins: string[];
  notes: ConfigNote[];
  toolNames: string[];
}

/** Python secrets Node has no use for. */
const NOT_COPIED = new Set(['AGENTO_ADMIN_TOKEN', 'AGENTO_AUTH_TOKEN', 'NGROK_AUTHTOKEN']);

/** Top-level order of the written file, with the comment above each section. */
const SECTIONS: [string, string][] = [
  ['plugins', 'Optional plugins: Python had these tools on.'],
  ['server', 'From channels.web.port and security.* (bind_host, cors_allow_origins).'],
  ['providers', 'From models.registry, embedding_models, image_gen_models and video_gen_models (one list in Node).'],
  ['models', ''],
  ['positions', 'From agent.model_id, summarizer.model_id, memory.rag.embedding_model and the *_gen_tools model ids.'],
  ['llm', 'From models.window, resilience and agent.debug.'],
  ['agents', "From agent and agent_catalog. Python applied agent.* to every session, so it is on every agent; the prompt is in agents/assistant.md."],
  ['engine', ''],
  ['compaction', 'From summarizer and the summarizer_override blocks. Node summarizes at a share of the model window.'],
  ['memory', 'From memory (rag settings included).'],
  ['knowledge', 'From knowledge and memory.rag.watch. chunker: text keeps the chunks Python made.'],
  ['skills', ''],
  ['tools', ''],
  ['workspace', 'From file_ops_tools.confine_to and command_tools.confine_to (one list in Node).'],
  ['egress', ''],
  ['file_ops_tools', ''],
  ['command_tools', ''],
  ['send_file_tool', ''],
  ['image_tools', ''],
  ['audio_tools', ''],
  ['desktop_tools', 'Screenshot, record, play and speak moved here from image_tools and audio_tools.'],
  ['image_gen_tools', ''],
  ['video_gen_tools', ''],
  ['sub_agents', ''],
  ['channels', 'Python answered per chat; session_scope: per_chat keeps that.'],
  ['mcp', 'From channels.mcp / mcp_server, mcp_clients (config.yaml and mcp_clients.json) and worker_agents.'],
  ['a2a', 'From channels.a2a, a2a_tool and agent.name (the name remote agents know).'],
  ['network', 'From channels.network.'],
  ['webrtc', ''],
  ['auth', ''],
  ['identity', ''],
  ['pairing', ''],
  ['media', 'From media.url_token_ttl_seconds.'],
  ['heartbeat', 'archive_days: 0, because Python never deleted the heartbeat history.'],
  ['notify_router', ''],
  ['notifications', 'Python never ran these sources, so they arrive switched off.'],
  ['scheduler', ''],
  ['retention', 'Python never pruned notifications or finished schedules.'],
];

/** Python's top-level sections the mappers read; any other one is reported as left out. */
const READ_SECTIONS = new Set([
  'a2a_tool', 'agent', 'agent_catalog', 'audio_tools', 'auth', 'channels', 'command_tools', 'desktop_tools',
  'embedding_models', 'engine', 'file_ops_tools', 'heartbeat', 'identity', 'image_gen_models', 'image_gen_tools', 'image_tools',
  'knowledge', 'mcp_clients', 'mcp_server', 'media', 'memory', 'model', 'models', 'notifications', 'notify_router', 'pairing',
  'profile', 'resilience', 'runtime_overlay', 'scheduler', 'security', 'send_file_tool', 'skills', 'sub_agents', 'summarizer',
  'tool_policy', 'tools', 'video_gen_models', 'video_gen_tools', 'worker_agents',
]);

/** Where the document names something that exists inside `root`: `key (path)`. */
function pathsInto(root: string, node: unknown, key = ''): string[] {
  if (typeof node === 'string') return (node === root || node.startsWith(root + sep)) && existsSync(node) ? [`${key} (${node})`] : [];
  if (Array.isArray(node)) return node.flatMap((v: unknown, i) => pathsInto(root, v, `${key}[${isDict(v) && typeof v.id === 'string' ? v.id : i}]`));
  return isDict(node) ? Object.entries(node).flatMap(([k, v]) => pathsInto(root, v, key ? `${key}.${k}` : k)) : [];
}

export function convertPythonConfig(rootDir: string): ConfigConversion {
  const py = readPythonConfig(rootDir);
  const ctx = new ConvertCtx(py.raw, py.root, new Set(py.secrets.keys()));
  mapMcpClients(ctx);
  mapModels(ctx);
  mapMemory(ctx);
  mapAgents(ctx);
  mapCompaction(ctx);
  mapTools(ctx);
  mapRuntime(ctx);
  const left = pathsInto(py.root, ctx.out);
  if (left.length) ctx.note('action', 'paths', `these settings still point into the Python folder: ${left.join(', ')}. That works while the folder is there. Before you delete it, or when the agent runs in a container, copy them into this instance's folder and change the paths`);
  if (ctx.plugins.size) ctx.out.plugins = [...ctx.plugins].sort();

  // Secrets: every Python entry Node can use, the literals config.yaml still held, and what is missing.
  const secrets = new Map<string, string>();
  for (const [k, v] of py.secrets) if (!NOT_COPIED.has(k) && v) secrets.set(k, v);
  for (const [k, v] of ctx.literalSecrets) secrets.set(k, v);
  const missingSecrets = [...ctx.copySecrets].filter((n) => !secrets.has(n)).sort();
  for (const n of missingSecrets) ctx.note('action', 'secrets.env', `the config refers to ${n}, which Python's secrets.env does not have (perhaps only your shell environment did): \`agento secrets set ${n} <value>\``);

  const adminRef = ctx.get<unknown>('identity.admin_token', undefined);
  const adminName = typeof adminRef === 'string' && adminRef.startsWith('secret:') ? adminRef.slice(7) : 'AGENTO_ADMIN_TOKEN';
  const adminToken = typeof adminRef === 'string' && adminRef && !adminRef.startsWith('secret:') ? adminRef : py.secrets.get(adminName);

  const tokens = readOAuthTokens(py.root);
  const oauth: OAuthImport[] = [];
  for (const [pyName, { id }] of ctx.mcpIds) {
    const client = ((ctx.out.mcp as Dict | undefined)?.clients as Dict[] | undefined)?.find((c) => c.id === id);
    const file = tokens.get(oauthFileName(pyName));
    if (!file) continue;
    if (!isDict(client?.auth) || client.auth.mode !== 'oauth') continue;
    const info = isDict(file.client_info) ? file.client_info : undefined;
    const redirect = info && Array.isArray(info.redirect_uris) ? str(info.redirect_uris[0]) : '';
    oauth.push({ id, record: { ...(info ? { client: info } : {}), ...(isDict(file.tokens) ? { tokens: file.tokens } : {}), ...(redirect ? { redirectUrl: redirect } : {}) } });
  }
  if (!adminToken) {
    ctx.note('action', 'identity.admin_token', `${adminName} is not in Python's secrets.env (Python read your environment first, so it probably came from there). This instance keeps its own admin token; to keep the web and phone apps signed in, put Python's token in state/admin-token`);
  }
  // Python's pre-August-2026 full snapshot; Python itself stopped reading it (runtime_overlay.json replaced it).
  if (existsSync(join(py.root, 'runtime_config.json'))) {
    ctx.note('info', 'runtime_config.json', "an old snapshot from before Python's config redesign; Python no longer reads it, so it is left out");
  }
  for (const key of Object.keys(ctx.raw)) {
    if (READ_SECTIONS.has(key)) continue;
    const info: Record<string, string> = {
      node: 'metadata only in Python; Node has no equivalent',
      chat_history: 'the legacy sessions.db is read by `agento migrate import`; nothing to configure',
      ui: "Node's terminal app is the @oneagento/tui plugin (`agento tui`)",
    };
    if (key in info) ctx.note('info', key, info[key] ?? '');
    else ctx.note('warn', key, key === 'google_tools' ? 'Node has no Google tools yet; their token_file sign-in is not carried over' : 'not converted (unknown to this converter)');
  }
  for (const n of py.problems) ctx.note('warn', 'files', n);
  if (py.sources.profileFrom === 'missing') ctx.note('warn', 'profile', `profile '${py.sources.profile}' was not found (Python loaded without it too)`);
  if (py.sources.profile) ctx.note('info', 'profile', `the '${py.sources.profile}' profile is written out as settings (Node's profile of that name differs)`);

  return {
    python: { root: py.root, sources: py.sources, overlayApplied: py.overlayApplied, overlayDropped: py.overlayDropped, problems: py.problems },
    doc: ctx.out,
    yaml: toYaml(ctx.out, py.root),
    files: ctx.files,
    secrets,
    missingSecrets,
    generatedSecrets: [...ctx.generatedSecrets].sort(),
    ...(adminToken ? { adminToken } : {}),
    oauth,
    plugins: [...ctx.plugins].sort(),
    notes: ctx.notes,
    toolNames: [...ctx.toolNames].sort(),
  };
}

/** The Node document as agento.yaml, sections in a fixed order, each with where it came from. */
export function toYaml(doc: Dict, from: string): string {
  const ordered: Dict = {};
  for (const k of ['apiVersion', 'kind']) ordered[k] = doc[k];
  for (const [k] of SECTIONS) if (doc[k] !== undefined) ordered[k] = doc[k];
  for (const [k, v] of Object.entries(doc)) if (!(k in ordered)) ordered[k] = v;
  const d = new Document(ordered);
  d.commentBefore = ` agento.yaml, converted from the Python AgentO instance at ${from}\n by \`agento migrate config\`. Secrets are references; their values are in secrets.env.\n \`agento validate\` checks it; \`agento config show --source\` shows where each value comes from.`;
  if (isMap(d.contents)) {
    for (const pair of d.contents.items as Pair[]) {
      const key = isScalar(pair.key) ? String(pair.key.value) : '';
      const comment = SECTIONS.find(([k]) => k === key)?.[1];
      if (comment && isScalar(pair.key)) pair.key.commentBefore = ` ${comment}`;
      if (isSeq(pair.value) || isMap(pair.value)) pair.value.spaceBefore = false;
      if (isScalar(pair.key) && key !== 'apiVersion' && key !== 'kind') pair.key.spaceBefore = true;
    }
  }
  return d.toString({ lineWidth: 0 });
}
