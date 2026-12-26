import { describe, expect, it } from 'vitest';
import { chunkId, chunkText, pythonJson } from '../src/index.ts';

describe('chunk ids match the Python version (spec 13 MEM-076)', () => {
  it('serializes like json.dumps(sort_keys=True) and hashes the same', () => {
    // Reference values produced by Python 3 json.dumps / hashlib.
    const record = ['kb', 'a.md', 0, 'Hello wörld "q" \\ \n tab\t 😀 \u007f', { user_id: 'u1', is_global: 'true' }];
    expect(pythonJson(record)).toBe('["kb", "a.md", 0, "Hello w\\u00f6rld \\"q\\" \\\\ \\n tab\\t \\ud83d\\ude00 \\u007f", {"is_global": "true", "user_id": "u1"}]');
    expect(pythonJson([1e-5, 0.1, 1.5e16, 123.25, 1e15 + 0.5, -2.5e-7, true, null])).toBe('[1e-05, 0.1, 1.5e+16, 123.25, 1000000000000000.5, -2.5e-07, true, null]');
    expect(chunkId('kb', { source: 'a.md', index: 0, text: 'Hello wörld "q" \\ \n tab\t 😀 \u007f' }, { user_id: 'u1', is_global: 'true', created_at: 'ignored' })).toBe('736b2e7a9f81fa7de850737af8423599');
  });

  it('gives two owners storing the same sentence separate records', () => {
    const c = { text: 'I like tea', source: '<inline>', index: 0 };
    expect(chunkId('facts', c, { user_id: 'a' })).not.toBe(chunkId('facts', c, { user_id: 'b' }));
    expect(chunkId('facts', c, { user_id: 'a', created_at: '1' })).toBe(chunkId('facts', c, { user_id: 'a', updated_at: '2' }));
  });
});

describe('chunker (spec 13 MEM-110)', () => {
  it('packs paragraphs up to the size and carries the overlap into the next chunk', () => {
    const text = ['alpha one', 'beta two', 'gamma three'].join('\n\n');
    expect(chunkText(text, { size: 20, overlap: 0, source: 'f.md' })).toEqual([
      { text: 'alpha one\n\nbeta two', source: 'f.md', index: 0 },
      { text: 'gamma three', source: 'f.md', index: 1 },
    ]);
    const withOverlap = chunkText(text, { size: 20, overlap: 3 });
    expect(withOverlap.map((c) => c.text)).toEqual(['alpha one\n\nbeta two', 'two\n\ngamma three']);
  });

  it('hard-splits a long paragraph by code points and refuses an overlap that would never end', () => {
    const long = '😀'.repeat(25);
    const chunks = chunkText(long, { size: 10, overlap: 2 });
    expect(chunks.map((c) => [...c.text].length)).toEqual([10, 10, 9]);
    expect(chunkText('   \n\n  ', { size: 10, overlap: 0 })).toEqual([]);
    expect(() => chunkText('x', { size: 10, overlap: 10 })).toThrow(/smaller than the chunk size/);
  });
});
