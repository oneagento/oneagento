import { stringify } from 'yaml';

type Json = Record<string, unknown>;

const comment = (text: string, indent: string) => text.split('\n').map((l) => `${indent}# ${l}`.trimEnd()).join('\n');

function unwrap(schema: Json): Json {
  // Optional / nullable wrappers come out as anyOf with null.
  const any = (schema.anyOf ?? schema.oneOf) as Json[] | undefined;
  if (any) {
    const real = any.filter((s) => s.type !== 'null');
    if (real.length === 1) return { ...real[0], ...(schema.description ? { description: schema.description } : {}), ...('default' in schema ? { default: schema.default } : {}) };
  }
  return schema;
}

function typeHint(schema: Json): string {
  if (schema.enum) return (schema.enum as unknown[]).map(String).join(' | ');
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const t = schema.type;
  if (t === 'array') return `list of ${typeHint(unwrap((schema.items ?? {}) as Json))}`;
  if (t === 'object' && schema.additionalProperties && typeof schema.additionalProperties === 'object') return 'map';
  return typeof t === 'string' ? t : 'value';
}

function render(key: string, schema: Json, indent: string, out: string[]): void {
  const s = unwrap(schema);
  if (s.description) out.push(comment(String(s.description), indent));
  const props = s.properties as Record<string, Json> | undefined;
  if (s.type === 'object' && props && Object.keys(props).length) {
    out.push(`${indent}${key}:`);
    for (const [k, v] of Object.entries(props)) render(k, v, `${indent}  `, out);
    return;
  }
  if ('default' in s) {
    const value = stringify({ [key]: s.default }, { lineWidth: 0 }).trimEnd().split('\n');
    out.push(...value.map((l) => `${indent}${l}`));
  } else out.push(`${indent}# ${key}: <${typeHint(s)}>`);
  // A list of objects: what one item takes, as comments (spec 03 D22: agent entries, models, …).
  const item = s.type === 'array' ? unwrap((s.items ?? {}) as Json) : undefined;
  const fields = item?.properties as Record<string, Json> | undefined;
  if (item?.type === 'object' && fields && Object.keys(fields).length) {
    const sub: string[] = [];
    for (const [k, v] of Object.entries(fields)) render(k, v, '', sub);
    out.push(`${indent}# each item of ${key}:`, ...sub.map((l) => `${indent}#   ${l}`));
  }
}

/**
 * Every setting this instance knows, with its default and what it does, as commented YAML
 * (`config.reference.yaml`). Generated from the same schemas that validate the config, so it
 * cannot list a setting that does not exist.
 */
export function referenceYaml(schemas: Record<string, Record<string, unknown>>): string {
  const out = [
    '# config.reference.yaml — every setting with its default. Generated; do not edit.',
    '# Copy what you need into agento.yaml. `agento config explain <path>` says more about one setting.',
    '',
  ];
  for (const key of Object.keys(schemas).sort()) {
    render(key, schemas[key] as Json, '', out);
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}
