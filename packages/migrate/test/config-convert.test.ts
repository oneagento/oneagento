import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { convertPythonConfig, mergeRuntime, parsePythonDotenv, parsePythonYaml, readPythonConfig } from '../src/index.ts';
import { FAKE, writeRichConfig, writeShippedConfig } from './py-config-fixture.ts';

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const dir = (name: string) => mkdtempSync(join(tmpdir(), `agento-pycfg-${name}-`));
const convert = (root: string) => {
  const conv = convertPythonConfig(root);
  return { conv, doc: parse(conv.yaml) as Doc, notes: conv.notes.map((n) => `${n.level} ${n.key}: ${n.text}`).join('\n') };
};

describe('reading a Python config the way Python did (P8-02, ADR 0029)', () => {
  it('parses dotenv with Python rules: quotes stripped, no escapes, # kept inside a value', () => {
    const m = parsePythonDotenv('# c\nA=1\nB="two words"\nC=\'x\'\n D = has # hash \nE=\nbad line\n');
    expect([...m.entries()]).toEqual([['A', '1'], ['B', 'two words'], ['C', 'x'], ['D', 'has # hash'], ['E', '']]);
  });

  it('keeps chat ids too big for a JS number exact', () => {
    const raw = parsePythonYaml('channels:\n  telegram:\n    allowed_chat_ids: [-1001234567890123456789, 5]\n');
    expect((raw as Doc).channels.telegram.allowed_chat_ids).toEqual(['-1001234567890123456789', 5]);
  });

  it('merges the runtime overlay like runtime_overlay.merge_overlay', () => {
    const yaml = { a: { b: 1, c: 2 }, list: [{ id: 'x', v: 1 }], mcp_clients: [{ name: 'm', url: 'u' }] };
    const { merged, applied, dropped } = mergeRuntime(yaml, {
      field_overrides: [
        { path: 'a.b', value: 10, yaml_baseline: 1 }, // baseline still matches: applied
        { path: 'a.c', value: 20, yaml_baseline: 9 }, // config.yaml changed since: dropped
        { path: 'a.new', value: 'n' }, // a key config.yaml never had: applied
        { path: 'list[x].v', value: 5, yaml_baseline: 1 },
        { path: 'list[gone].v', value: 5 }, // no such item: dropped
      ],
      list_additions: { list: [{ id: 'y' }, { id: 'x' }] },
    }, { mcp_clients: [{ name: 'n', url: 'v' }], overrides: { mcp_clients: { m: { enabled: false }, ghost: { enabled: true } } } });
    expect(merged).toEqual({
      a: { b: 10, c: 2, new: 'n' },
      list: [{ id: 'x', v: 5 }, { id: 'y' }],
      mcp_clients: [{ name: 'm', url: 'u', enabled: false }, { name: 'n', url: 'v' }],
    });
    expect(applied).toEqual(['a.b', 'a.new', 'list[x].v', 'list[y]', 'mcp_clients[n]', 'mcp_clients[m] (override)']);
    expect(dropped).toEqual(['a.c (config.yaml changed since)', 'list[gone].v (no list item matches)', 'list[x] (now also in config.yaml)', 'mcp_clients[ghost] (override for a server that is gone)']);
    // reset_on_change: false keeps every override.
    expect(mergeRuntime({ runtime_overlay: { reset_on_change: false }, a: { c: 2 } }, { field_overrides: [{ path: 'a.c', value: 20, yaml_baseline: 9 }] }, {}).merged.a).toEqual({ c: 20 });
  });

  it('puts the profile under config.yaml and makes ./ paths absolute', () => {
    const root = dir('profile');
    writeFileSync(join(root, 'config.yaml'), 'profile: sandbox\nsecurity:\n  bind_host: 0.0.0.0\nskills:\n  skills_dirs: ["./mine"]\n');
    const py = readPythonConfig(root);
    expect(py.sources.profile).toBe('sandbox');
    expect((py.raw.security as Doc).bind_host).toBe('0.0.0.0'); // config.yaml wins
    expect((py.raw.command_tools as Doc).enabled).toBe(false); // from the profile
    expect((py.raw.file_ops_tools as Doc).confine_to).toEqual([join(root, 'workspace')]);
    expect((py.raw.skills as Doc).skills_dirs).toEqual([join(root, 'mine')]);
  });
});

describe('converting the shell and file tool settings', () => {
  // TST-0640
  it('takes one folder written without a list, and only the env modes Python had', () => {
    const root = dir('bare');
    writeFileSync(join(root, 'config.yaml'), 'file_ops_tools:\n  confine_to: ./files\ncommand_tools:\n  confine_to: ./files\n  env_mode: empty\n');
    const { doc } = convert(root);
    expect(doc.workspace.roots).toEqual([join(root, 'files')]);
    expect(doc.command_tools.env_mode).toBe('scoped');
  });
});

describe('converting the config Python ships', () => {
  const root = dir('shipped');
  writeShippedConfig(root);
  const { conv, doc, notes } = convert(root);

  it("writes Python's behaviour out where Node's defaults differ", () => {
    expect(doc.apiVersion).toBe('agento/v1');
    expect(doc.server).toMatchObject({ port: 14014, host: '0.0.0.0' });
    expect(doc.models.find((m: Doc) => m.id === 'primary')).toMatchObject({ provider: 'ollama', model: 'gpt-oss:120b-cloud', params: { temperature: 0 } });
    expect(doc.positions).toMatchObject({ agent: 'primary', summarizer: 'primary', embedding: 'default' });
    expect(doc.heartbeat).toMatchObject({ interval_seconds: 300, archive_days: 0 });
    expect(doc.retention).toEqual({ notifications_days: 0, schedules_days: 0 });
    expect(doc.media.link_ttl_seconds).toBe(86400);
    expect(doc.channels.telegram.session_scope).toBe('per_chat');
    expect(doc.a2a.server.name).toBe('OrchestratorAgent');
    expect(doc.agents.catalog.map((a: Doc) => a.id)).toEqual(['assistant']);
    expect(conv.files.get('agents/assistant.md')).toContain('You are an autonomous assistant');
  });

  it('never weakens a fail-closed default, and says what to do instead', () => {
    expect(doc.security?.accept_risks).toBeUndefined();
    expect(doc.network.p2p.require_signed).toBeUndefined();
    expect(doc.network.p2p.allow_plaintext).toBeUndefined();
    expect(notes).toMatch(/action channels.telegram.allowed_chat_ids: is "all"/);
    expect(notes).toMatch(/action channels.network.require_signed/);
    expect(notes).toMatch(/OPENROUTER_API_KEY/);
  });

  it('leaves model request capture off even though Python shipped debug: true (SEC-V05)', () => {
    expect(doc.llm?.debug_capture).toBeUndefined();
    expect(notes).toMatch(/action agent.debug: Python wrote every model request to disk; llm.debug_capture is left off/);
  });
});

describe('converting a long-used instance (profile, overlay, MCP file, secrets, sign-ins)', () => {
  const root = dir('rich');
  writeRichConfig(root);
  const { conv, doc, notes } = convert(root);

  it('folds in the overlay and the MCP file, and leaves out what Python dropped', () => {
    expect(conv.python.overlayDropped).toEqual(['agent.max_iterations (config.yaml changed since)']);
    expect(doc.models.map((m: Doc) => `${m.id}:${m.model}`)).toEqual(['smart:openai/gpt-oss-120b:free', 'fast:qwen3:8b', 'extra:meta/llama-free', 'default:nomic-embed-text']);
    expect(doc.models[0].params.temperature).toBe(0.2);
    expect(doc.heartbeat.interval_seconds).toBe(900);
    expect(doc.mcp.clients.map((c: Doc) => c.id)).toEqual(['notion', 'local_fs', 'weather']);
    expect(doc.mcp.clients[1]).toMatchObject({ transport: 'stdio', command: 'npx', env: { FS_TOKEN: '${secret:FS_TOKEN}' } });
    expect(doc.mcp.clients[1].enabled).toBeUndefined(); // the override switched it on
  });

  it('copies secrets by name, Python\'s secrets.env winning over a literal, and never the tunnel or admin token', () => {
    expect(doc.providers.find((p: Doc) => p.id === 'openrouter').api_key).toBe('${secret:OPENROUTER_API_KEY}');
    expect(conv.secrets.get('OPENROUTER_API_KEY')).toBe(FAKE.openrouter);
    expect(conv.secrets.get('TELEGRAM_BOT_TOKEN')).toBe(FAKE.telegram);
    expect(conv.secrets.get('AGENTO_PAIRING_SIGNING_SECRET')).toBe(FAKE.pairing);
    expect(conv.secrets.has('NGROK_AUTHTOKEN')).toBe(false);
    expect(conv.secrets.has('AGENTO_ADMIN_TOKEN')).toBe(false);
    expect(conv.adminToken).toBe(FAKE.admin);
    expect(conv.generatedSecrets).toEqual(['INBOUND_GITHUB_HOOKS_SECRET']);
    expect(conv.yaml).not.toContain(FAKE.literal);
    expect(conv.yaml).not.toContain(FAKE.openrouter);
  });

  it('names what still lies in the Python folder, and only what is there', () => {
    const old = dir('left');
    mkdirSync(join(old, 'mine'));
    mkdirSync(join(old, 'docs'));
    writeFileSync(join(old, 'config.yaml'), 'skills:\n  skills_dirs: ["./mine", "./gone", "/elsewhere"]\nknowledge:\n  bases:\n    - { id: shop, sources: ["./docs"] }\n');
    const said = convertPythonConfig(old).notes.filter((n) => n.key === 'paths');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ level: 'action', text: expect.stringContaining(`skills.skills_dirs[0] (${join(old, 'mine')})`) });
    expect(said[0]?.text).toContain(`(${join(old, 'docs')})`);
    expect(said[0]?.text).not.toMatch(/gone|elsewhere/);
    expect(notes).not.toContain('still point into the Python folder');
  });

  it('carries the MCP sign-in over', () => {
    expect(conv.oauth).toEqual([{ id: 'notion', record: {
      client: { client_id: 'client-fake', redirect_uris: ['http://localhost:8100/oauth/callback'] },
      tokens: { access_token: FAKE.notionAccess, token_type: 'Bearer', refresh_token: 'refresh-fake' },
      redirectUrl: 'http://localhost:8100/oauth/callback',
    } }]);
  });

  it('writes every agent with the shared prompt and budget, and the profile out as settings', () => {
    const byId = Object.fromEntries(doc.agents.catalog.map((a: Doc) => [a.id, a]));
    expect(Object.keys(byId).sort()).toEqual(['assistant', 'kb_reader', 'researcher']);
    for (const a of Object.values(byId) as Doc[]) expect(a).toMatchObject({ instruction_file: 'agents/assistant.md', budget: { max_steps: 30 } });
    expect(byId.researcher.tools).toEqual({ groups: ['memory', 'mcp:notion'], always: ['web_fetch'], exclude: ['run_command'] });
    expect(byId.kb_reader.tools).toEqual({ modes: ['r'], max_criticality: 'low' });
    expect(conv.files.get('agents/assistant.md')).toContain('You answer questions about the product.');
    expect(doc.auth.roles.visitor).toEqual({ scopes: ['chat', 'sessions:own'], agent: 'kb_reader', memory: 'read_only', rate_per_minute: 6 });
    expect(doc.auth.authenticators.map((a: Doc) => a.type)).toEqual(['operator_token', 'api_key', 'anonymous']);
    expect(doc.command_tools.enabled).toBe(false);
    expect(doc.identity.default_user_id).toBe('owner');
    expect(doc.profile).toBeUndefined();
  });

  it('keeps what Python never ran switched off', () => {
    expect(doc.channels.discord.enabled).toBe(false);
    expect(doc.channels.telegram).toMatchObject({ enabled: true, allowed_chat_ids: ['12345', '67890'] });
    expect(doc.notifications.enabled).toBe(false);
    expect(doc.notifications.sources[0]).toMatchObject({ name: 'github_hooks', type: 'webhook', secret: '${secret:INBOUND_GITHUB_HOOKS_SECRET}' });
    expect(doc.knowledge.bases[0]).toMatchObject({ id: 'docs', chunker: 'text', sources: [join(root, 'docs')] });
    expect(notes).toMatch(/POST \/api\/v2\/hooks\/github_hooks/);
  });
});

describe("secrets Python read from the environment (found on the owner's real instance)", () => {
  it('says so for a running bot and the admin token, and notes the old runtime_config.json', () => {
    const root = dir('env');
    writeFileSync(join(root, 'config.yaml'), 'channels:\n  telegram:\n    enabled: true\n    allowed_chat_ids: [1]\n  discord:\n    enabled: false\nidentity:\n  admin_token: "secret:AGENTO_ADMIN_TOKEN"\n');
    writeFileSync(join(root, 'secrets.env'), 'AGENTO_MEDIA_LINK_SECRET=media-fake-0008\n');
    writeFileSync(join(root, 'runtime_config.json'), '{}');
    const { conv, notes } = convert(root);
    expect(conv.adminToken).toBeUndefined();
    expect(conv.secrets.get('AGENTO_MEDIA_LINK_SECRET')).toBe('media-fake-0008');
    expect(notes).toMatch(/action channels.telegram.bot_token: TELEGRAM_BOT_TOKEN is not in Python's secrets.env/);
    expect(notes).not.toMatch(/DISCORD_BOT_TOKEN/); // the bot was off
    expect(notes).toMatch(/action identity.admin_token: AGENTO_ADMIN_TOKEN is not in Python's secrets.env/);
    expect(notes).toMatch(/info runtime_config.json: an old snapshot/);
  });
});

describe('older Python configs', () => {
  it('converts the pre-registry model block and a literal bot token', () => {
    const root = dir('legacy');
    writeFileSync(join(root, 'config.yaml'), [
      'model:',
      '  provider: openai',
      '  model_name: gpt-4o-mini',
      '  temperature: 0.7',
      'channels:',
      '  telegram:',
      '    enabled: true',
      `    bot_token: "${FAKE.telegram}"`,
      '    allowed_chat_ids: [1]',
      'google_tools:',
      '  token_file: ./google.json',
      'ui:',
      '  tui: true',
      '',
    ].join('\n'));
    const { conv, doc } = convert(root);
    expect(doc.providers).toEqual([expect.objectContaining({ id: 'openai', type: 'openai' })]);
    expect(doc.models[0]).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini', params: { temperature: 0.7 } });
    expect(doc.positions.agent).toBe(doc.models[0].id);
    expect(conv.secrets.get('TELEGRAM_BOT_TOKEN')).toBe(FAKE.telegram);
    expect(conv.yaml).not.toContain(FAKE.telegram);
    // Sections the converter does not read are reported, not dropped silently.
    expect(conv.notes).toContainEqual({ level: 'warn', key: 'google_tools', text: expect.stringContaining('token_file') });
    expect(conv.notes).toContainEqual({ level: 'info', key: 'ui', text: expect.stringContaining('@oneagento/tui') });
  });
});

describe('tool names Node renamed (spec 07 D8)', () => {
  it('rewrites glob_files_tool to glob_files in agent tool selectors', () => {
    const root = dir('rename');
    writeFileSync(join(root, 'config.yaml'), 'agent_catalog:\n  finder:\n    tools:\n      names: [read_file, glob_files_tool]\n      exclude: [glob_files_tool]\n');
    const { conv, doc, notes } = convert(root);
    const finder = doc.agents.catalog.find((a: Doc) => a.id === 'finder');
    expect(finder.tools.names).toEqual(['read_file', 'glob_files']);
    expect(finder.tools.exclude).toEqual(['glob_files']);
    expect(conv.toolNames).not.toContain('glob_files_tool');
    expect(notes).toContain("tool 'glob_files_tool' is called 'glob_files' in Node");
  });
});

describe('agents that extend others', () => {
  // Python joined tool lists along `extends`; a Node list replaces its parent's.
  // TST-0156 TST-0157
  it('writes out every tool list an agent had, from all its parents, `mcp` as groups', () => {
    const root = dir('extends');
    writeFileSync(join(root, 'config.yaml'), [
      'mcp_servers:', '  - {name: github, transport: http, url: "https://mcp.example.test/mcp"}',
      'agent_catalog:', '  base:', '    tools: {groups: [memory], max_criticality: low}', '  middle:', '    extends: base',
      '  leaf:', '    extends: middle', '    tools: {groups: [utility]}', '  coder:', '    extends: base', '    tools: {mcp: [github]}', '  loop:', '    extends: loop', '    tools: {groups: [utility]}', '',
    ].join('\n'));
    const { doc } = convert(root);
    const tools = (id: string) => doc.agents.catalog.find((a: Doc) => a.id === id)?.tools;
    expect(tools('middle')).toBeUndefined(); // inherits, in Node as in Python
    expect(tools('leaf')).toEqual({ groups: ['memory', 'utility'], max_criticality: 'low' });
    expect(tools('coder').groups[0]).toBe('memory');
    expect(tools('coder').groups[1]).toMatch(/github/);
    expect(tools('loop')).toEqual({ groups: ['utility'] });
  });
});

describe('one default user id (P8-04 spec 08 D-12)', () => {
  it("moves Python's engine.default_user_id to identity.default_user_id and keeps no engine copy", () => {
    const root = dir('default-user');
    writeFileSync(join(root, 'config.yaml'), 'engine:\n  default_user_id: alice\n');
    const { doc } = convert(root);
    expect(doc.identity?.default_user_id).toBe('alice');
    expect(doc.engine?.default_user_id).toBeUndefined();
    // identity.* wins when both are set; Python's own default stays Node's (owner).
    const both = dir('default-user-both');
    writeFileSync(join(both, 'config.yaml'), 'engine:\n  default_user_id: alice\nidentity:\n  default_user_id: bob\n');
    expect(convert(both).doc.identity?.default_user_id).toBe('bob');
    const shipped = dir('default-user-shipped');
    writeFileSync(join(shipped, 'config.yaml'), 'engine:\n  default_user_id: default_user\n');
    expect(convert(shipped).doc.identity?.default_user_id).toBeUndefined();
  });
});

describe('what Node has no counterpart for (ADR 0031, #79)', () => {
  it('names the tool_policy overrides and presets it leaves out, and says nothing when there are none', () => {
    const root = dir('tool-policy');
    writeFileSync(join(root, 'config.yaml'), 'tool_policy:\n  overrides:\n    - {group: filesystem, permission: approval_required}\n  presets:\n    readers: [read_file]\n');
    const { conv } = convert(root);
    expect(conv.notes).toContainEqual({ level: 'warn', key: 'tool_policy.overrides', text: expect.stringContaining('not carried over') });
    expect(conv.notes).toContainEqual({ level: 'warn', key: 'tool_policy.presets', text: expect.stringContaining('readers') });
    const bare = dir('tool-policy-empty');
    writeFileSync(join(bare, 'config.yaml'), 'tool_policy:\n  overrides: []\n  presets: {}\n');
    expect(convert(bare).conv.notes.filter((n) => n.key.startsWith('tool_policy'))).toEqual([]);
  });
});
