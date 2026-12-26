import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Validator } from '@seriousme/openapi-schema-validator';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { API_DOCUMENT, ASYNC_API_DOCUMENT, apiDocumentYaml, asyncApiDocumentYaml } from '../src/api-document.ts';
import { CLIENT_SCHEMA, clientSchemaTs } from '../scripts/client-schema.ts';

const committed = () => readFileSync(fileURLToPath(new URL(`../../../${API_DOCUMENT}`, import.meta.url)), 'utf8');

describe('API document', () => {
  // TST-0760 TST-0761
  it('is generated from the routes, valid OpenAPI 3.1, and up to date in docs/', async () => {
    const generated = await apiDocumentYaml();
    const result = await new Validator().validate(parse(generated));
    expect(result.errors ?? [], 'OpenAPI validation errors').toEqual([]);
    expect(result.valid).toBe(true);
    expect(generated === committed(), `${API_DOCUMENT} is out of date: run \`npm run openapi\``).toBe(true);
  });

  // #19: the WebSocket protocol, generated from the same frame schemas the server enforces.
  it('has an AsyncAPI document for the live channel, up to date in docs/', async () => {
    const yaml = await asyncApiDocumentYaml();
    expect(yaml === readFileSync(fileURLToPath(new URL(`../../../${ASYNC_API_DOCUMENT}`, import.meta.url)), 'utf8'), `${ASYNC_API_DOCUMENT} is out of date: run \`npm run openapi\``).toBe(true);
    const doc = parse(yaml) as { asyncapi: string; channels: { live: { address: string; messages: Record<string, { $ref: string }> } }; components: { messages: Record<string, { payload: unknown }> }; operations: Record<string, { messages: { $ref: string }[] }> };
    expect(doc.asyncapi).toBe('3.0.0');
    const { Ajv } = await import('ajv');
    const specs = (await import('@asyncapi/specs')).default as { schemas: Record<string, object> };
    // The bundle carries its own copy of the draft-07 meta-schema.
    const validate = new Ajv({ strict: false, allErrors: true, meta: false, validateSchema: false, logger: false }).compile(specs.schemas['3.0.0'] as object);
    expect(validate(doc), JSON.stringify(validate.errors?.slice(0, 5))).toBe(true);
    expect(doc.channels.live.address).toBe('/api/v2/ws');
    const names = Object.keys(doc.components.messages);
    for (const t of ['auth', 'subscribe', 'message', 'approve', 'cancel', 'flow', 'ack']) expect(names).toContain(`client_${t}`);
    for (const t of ['ready', 'snapshot', 'event', 'error']) expect(names).toContain(`server_${t}`);
    // Every reference points at something that exists.
    for (const op of Object.values(doc.operations)) for (const m of op.messages) expect(doc.channels.live.messages[m.$ref.split('/').pop() as string], m.$ref).toBeDefined();
  });

  // #19: the typed client's types come from the same document.
  it('keeps the typed client in step with the API document', async () => {
    const current = readFileSync(fileURLToPath(new URL(`../../../${CLIENT_SCHEMA}`, import.meta.url)), 'utf8');
    expect(current === (await clientSchemaTs(await apiDocumentYaml())), `${CLIENT_SCHEMA} is out of date: run \`npm run openapi\``).toBe(true);
  });

  it('states the answer of every documented operation', async () => {
    const doc = parse(await apiDocumentYaml()) as { paths: Record<string, Record<string, { responses: Record<string, { content?: unknown }> }>> };
    const silent: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        const [status, success] = Object.entries(op.responses).find(([code]) => code.startsWith('2')) ?? [];
        if (status !== '204' && !success?.content) silent.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(silent, 'operations whose route declares neither `response` nor `produces`').toEqual([]);
  });
});
