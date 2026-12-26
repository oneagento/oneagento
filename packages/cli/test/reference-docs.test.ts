import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REFERENCE_DIR, referencePages, settingsPage, text } from '../scripts/reference-docs.ts';

describe('the generated reference pages', () => {
  it('are up to date with the code', async () => {
    for (const [name, markdown] of Object.entries(await referencePages())) {
      const file = `${REFERENCE_DIR}/${name}`;
      expect(markdown === readFileSync(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), 'utf8'), `${file} is out of date: run \`npm run docs:reference\``).toBe(true);
    }
  });

  it('every setting says what it does', async () => {
    expect((await settingsPage()).missing).toEqual([]);
  });

  it('text that looks like markup stays text, and code stays code', () => {
    expect(text('offer <id>__x and *_KEY, not `<id>` & {{x}}')).toBe('offer &lt;id&gt;__x and \\*_KEY, not `<id>` &amp; &#123;&#123;x}}');
  });
});
