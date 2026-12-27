// Checks embedding models live: node --env-file=.env packages/cli/scripts/embed-check.ts <provider-type> <KEY_ENV> <model>...
import { MemorySecretStore, SecretResolver } from '@oneagento/config';
import { systemClock } from '@oneagento/contracts';
import { Registry } from '@oneagento/kernel';
import { BUILTIN_PROVIDERS, Gateway } from '@oneagento/llm';
import type { ProviderDescriptor } from '@oneagento/llm';

const [type, keyEnv, ...names] = process.argv.slice(2);
if (!type || !keyEnv || !names.length) throw new Error('usage: embed-check.ts <type> <KEY_ENV> <model>...');
const providers = new Registry<ProviderDescriptor>('llm-provider');
for (const d of BUILTIN_PROVIDERS) providers.add(d.type, d, 'check');
const config: Record<string, unknown> = {
  providers: [{ id: 'p', type, api_key: `\${secret:${keyEnv}}`, headers: {} }],
  models: names.map((m, i) => ({ id: `e${i}`, provider: 'p', model: m, kind: 'embedding', params: {}, fallback: [] })),
};
const gw = new Gateway({ config: { get: <T,>(p: string) => config[p] as T }, secrets: new SecretResolver([new MemorySecretStore({ [keyEnv]: process.env[keyEnv] ?? '' })]), providers, clock: systemClock });
const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0) / (Math.hypot(...a) * Math.hypot(...b));
for (const [i, name] of names.entries()) {
  const t = Date.now();
  try {
    const r = await gw.embed({ model: { id: `e${i}` }, texts: ['Deployments happen every Thursday.', 'Which weekday do we ship releases?', 'Our office cat likes the window.'], purpose: 'document' });
    const [a, b, c] = r.vectors as [number[], number[], number[]];
    console.log(`${name}: dims ${r.identity.dims}, ${Date.now() - t} ms, related ${cos(a, b).toFixed(3)} vs unrelated ${cos(c, b).toFixed(3)}`);
  } catch (err) {
    console.log(`${name}: FAILED ${err instanceof Error ? err.message : String(err)}`);
  }
}
