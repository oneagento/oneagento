// Live check of the gateway against a real provider. Not part of `npm run check`.
//   node --env-file=.env packages/llm/scripts/live-smoke.ts [model] [provider-type] [SECRET_NAME]
//   e.g. … live-smoke.ts baidu/ernie-5.5-flash-preview:free openrouter OPENROUTER_API_KEY
import { EnvSecretStore, SecretResolver } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import type { Message } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, Gateway } from '../src/index.ts';
import type { ProviderDescriptor } from '../src/index.ts';

const modelName = process.argv[2] ?? 'gpt-oss:20b';
const providerType = process.argv[3] ?? 'ollama-cloud';
const secretName = process.argv[4] ?? 'OLLAMA_API_KEY';
const config: Record<string, unknown> = {
  providers: [{ id: 'live', type: providerType, api_key: `\${secret:${secretName}}`, headers: {} }],
  models: [{ id: 'primary', provider: 'live', model: modelName, kind: 'chat', params: { temperature: 0 }, fallback: [] }],
  positions: { agent: 'primary' },
};
const providers = new Registry<ProviderDescriptor>('llm-provider');
for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'builtin');
const gateway = new Gateway({
  config: { get: <T,>(path: string) => config[path] as T },
  secrets: new SecretResolver([new EnvSecretStore()]),
  providers,
  clock: systemClock,
  onCall: (r) => console.log(`  [call] model=${r.modelId} attempt=${r.attempt} ${r.durationMs}ms usage=${JSON.stringify(r.usage ?? null)}${r.error ? ` error=${r.error.kind}` : ''}`),
});

let n = 0;
const msg = (role: Message['role'], parts: Message['parts'], meta: Message['meta'] = {}): Message => ({ id: `m${++n}`, sessionId: 'smoke', seq: n, role, parts, meta, createdAt: Date.now() });

console.log(`problems: ${JSON.stringify(gateway.problems())}`);

console.log('\n1) streamed text');
const s1 = gateway.stream({ model: { position: 'agent' }, messages: [msg('system_prompt', [{ type: 'text', text: 'Answer in one short sentence.' }]), msg('user', [{ type: 'text', text: 'What is the capital of Sri Lanka?' }])] });
let deltas = 0;
for await (const c of s1) if (c.type === 'text_delta') deltas++;
const r1 = await s1.result;
console.log(`  text: ${JSON.stringify(r1.text)}  deltas=${deltas} finish=${r1.finishReason}`);

console.log('\n2) tool call, then the answer using the tool result');
const tools = [{ name: 'get_weather', description: 'Get the current weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
const history: Message[] = [msg('user', [{ type: 'text', text: 'What is the weather in Colombo right now? Use the tool.' }])];
const r2 = await gateway.generate({ model: { position: 'agent' }, messages: history, tools });
console.log(`  tool calls: ${JSON.stringify(r2.toolCalls.map((c) => ({ name: c.name, args: c.args })))} finish=${r2.finishReason}`);
const call = r2.toolCalls[0];
if (!call) throw new Error('model did not call the tool');
history.push(msg('assistant', [...(r2.text ? [{ type: 'text' as const, text: r2.text }] : []), ...r2.toolCalls]));
history.push(msg('tool', [{ type: 'tool_result', callId: call.callId, name: call.name, status: 'ok', content: [{ type: 'text', text: '31°C, humid, light rain' }] }]));
history.push(msg('system_event', [{ type: 'text', text: 'Reply to the user in one sentence.' }], { eventKind: 'instruction' }));
const r3 = await gateway.generate({ model: { position: 'agent' }, messages: history, tools });
console.log(`  answer: ${JSON.stringify(r3.text)}`);

console.log('\n3) bad model name gives a typed error');
config.models = [{ id: 'primary', provider: 'live', model: 'no-such-model-xyz', kind: 'chat', params: {}, fallback: [] }];
const e = await gateway.generate({ model: { position: 'agent' }, messages: [msg('user', [{ type: 'text', text: 'hi' }])] }).catch((err: unknown) => err);
console.log(`  ${(e as { kind?: string }).kind}: ${(e as Error).message}`);
