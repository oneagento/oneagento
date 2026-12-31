import { describe, expect, it } from 'vitest';
import { emptyValueFor, withoutUnset } from '../app/src/lib/schemaValues.ts';
import type { SchemaNode } from '../app/src/lib/schemaValues.ts';

const base: SchemaNode = {
  type: 'object',
  required: ['id', 'sources', 'mode'],
  properties: {
    id: { type: 'string' },
    sources: { type: 'string' },
    mode: { type: 'string', enum: ['fast', 'exact'] },
    description: { type: 'string', default: '' },
    watch: { type: 'boolean', default: false },
    collection: { type: 'string' },
    limits: { type: 'object', default: {}, properties: { note: { type: 'string' }, size: { type: 'integer', default: 5 } } },
  },
};

describe('values of the settings form', () => {
  it('starts a new entry without the fields that may be left out', () => {
    expect(emptyValueFor(base)).toEqual({ id: '', sources: '', mode: 'fast', description: '', watch: false, limits: { size: 5 } });
  });

  it('does not send an optional field that was emptied again, and keeps empty texts that mean something', () => {
    expect(withoutUnset(base, { id: '', sources: 'docs', description: '', collection: '', limits: { note: '', size: 5 }, extra: '' }))
      .toEqual({ id: '', sources: 'docs', description: '', limits: { size: 5 }, extra: '' });
  });
});
