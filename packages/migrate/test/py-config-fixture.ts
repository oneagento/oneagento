import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Python AgentO instance folders for the config migration tests (P8-02). Secret values are made
 * up. `writeShippedConfig` is the config.yaml Python ships (copied from its repo at f1b176b);
 * `writeRichConfig` adds a profile, the runtime overlay, mcp_clients.json, secrets and an MCP
 * sign-in, the parts a long-used instance has.
 */

export const SHIPPED_CONFIG = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'python-config.yaml');

export function writeShippedConfig(dir: string): void {
  mkdirSync(dir, { recursive: true });
  copyFileSync(SHIPPED_CONFIG, join(dir, 'config.yaml'));
}

export const FAKE = {
  telegram: 'tg-fake-token-0001',
  openrouter: 'or-fake-key-0002',
  admin: 'admin-fake-token-0003',
  pairing: 'pairing-fake-secret-0004',
  ngrok: 'ngrok-fake-0005',
  literal: 'literal-fake-key-0006',
  notionAccess: 'notion-access-fake-0007',
} as const;

const RICH_YAML = `
profile: public_chatbot
runtime_overlay:
  reset_on_change: true
agent:
  name: "HelpDesk"
  description: "Answers questions about the product."
  system_prompt: |
    You answer questions about the product. Be brief.
  model_id: "smart"
  max_iterations: 30
agent_catalog:
  assistant: {}
  kb_reader:
    description: "Reads the knowledge base."
    model_id: "fast"
  researcher:
    tools:
      groups: [memory, notion]
      include: [web_fetch]
      exclude: [run_command]
  heartbeat:
    tools: {modes: [r], max_criticality: mid}
    escalate_to: assistant
models:
  registry:
    - id: "smart"
      provider: "openrouter"
      model_name: "openai/gpt-oss-120b:free"
      api_key: "${FAKE.literal}"
      temperature: 0.2
    - id: "fast"
      provider: "ollama"
      model_name: "qwen2.5:7b-instruct"
      base_url: "http://localhost:11434"
memory:
  enabled: true
  backend: rag
  rag:
    embedding:
      provider: "ollama"
      base_url: "http://localhost:11434"
      model_name: "nomic-embed-text"
    chunk_size: 800
    chunk_overlap: 100
knowledge:
  bases:
    - id: "Docs"
      description: "Product documentation"
      sources: ["./docs"]
      extensions: [".md"]
summarizer:
  model_id: "fast"
mcp_clients:
  - name: notion
    transport: http
    url: "https://mcp.notion.example/mcp"
    auth_mode: oauth
  - name: "local fs"
    command: "npx"
    args: ["-y", "fs-server"]
    env:
      FS_TOKEN: "secret:FS_TOKEN"
    enabled: false
channels:
  web:
    port: 8100
  telegram:
    enabled: true
    bot_token: "secret:TELEGRAM_BOT_TOKEN"
    allowed_chat_ids: [12345, "67890"]
  discord:
    enabled: true
    owner_ids: []
  network:
    enabled: false
identity:
  single_user_mode: true
  default_user_id: "owner"
  admin_token: "secret:AGENTO_ADMIN_TOKEN"
pairing:
  enabled: true
  signing_secret: "secret:AGENTO_PAIRING_SIGNING_SECRET"
notifications:
  enabled: true
  sources:
    - name: "GitHub Hooks"
      type: webhook
      path: /github
heartbeat:
  enabled: true
  interval_seconds: 600
`;

export function writeRichConfig(dir: string): void {
  mkdirSync(join(dir, 'oauth_tokens'), { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), RICH_YAML);
  writeFileSync(join(dir, 'runtime_overlay.json'), JSON.stringify({
    field_overrides: [
      // Changed at run time and still in force.
      { path: 'models.registry[fast].model_name', value: 'qwen3:8b', yaml_baseline: 'qwen2.5:7b-instruct' },
      { path: 'heartbeat.interval_seconds', value: 900, yaml_baseline: 600 },
      // config.yaml was edited afterwards, so Python dropped this one.
      { path: 'agent.max_iterations', value: 99, yaml_baseline: 20 },
    ],
    list_additions: {
      'models.registry': [{ id: 'extra', provider: 'openrouter', model_name: 'meta/llama-free' }],
    },
  }));
  writeFileSync(join(dir, 'mcp_clients.json'), JSON.stringify({
    mcp_clients: [{ name: 'weather', transport: 'sse', url: 'http://127.0.0.1:9100/sse' }],
    overrides: { mcp_clients: { 'local fs': { enabled: true } } },
  }));
  // Python's dotenv: quotes stripped, no escapes.
  writeFileSync(join(dir, 'secrets.env'), [
    `TELEGRAM_BOT_TOKEN=${FAKE.telegram}`,
    `OPENROUTER_API_KEY="${FAKE.openrouter}"`,
    `AGENTO_ADMIN_TOKEN=${FAKE.admin}`,
    `AGENTO_PAIRING_SIGNING_SECRET='${FAKE.pairing}'`,
    `NGROK_AUTHTOKEN=${FAKE.ngrok}`,
    'FS_TOKEN=fs fake # not a comment in a value',
    '',
  ].join('\n'));
  writeFileSync(join(dir, 'oauth_tokens', 'notion.json'), JSON.stringify({
    tokens: { access_token: FAKE.notionAccess, token_type: 'Bearer', refresh_token: 'refresh-fake' },
    client_info: { client_id: 'client-fake', redirect_uris: ['http://localhost:8100/oauth/callback'] },
  }));
}
