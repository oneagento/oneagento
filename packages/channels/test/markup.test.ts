import { describe, expect, it } from 'vitest';
import { answerWithin, chunkText, markdownToHtml } from '../src/markup.ts';
import { BUILTIN_COMMANDS, parseCommand } from '../src/commands.ts';
import { LinkCodes } from '../src/feature.ts';

describe('Markdown to Telegram HTML', () => {
  it('converts what models write and escapes the rest', () => {
    expect(markdownToHtml('**Bold**, *it*, _it_, ~~gone~~, `a<b>`, [docs](https://x.dev/a?b=1&c=2)')).toBe(
      '<b>Bold</b>, <i>it</i>, <i>it</i>, <s>gone</s>, <code>a&lt;b&gt;</code>, <a href="https://x.dev/a?b=1&amp;c=2">docs</a>',
    );
    expect(markdownToHtml('# Title\n- one\n- two & three')).toBe('<b>Title</b>\n• one\n• two &amp; three');
    expect(markdownToHtml('```ts\nconst a = 1 < 2;\n```\nafter')).toBe('<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>\nafter');
  });

  it('leaves snake_case, arithmetic and lone markers alone', () => {
    expect(markdownToHtml('run my_tool_name with 2*3*4 and a * b')).toBe('run my_tool_name with 2*3*4 and a * b');
    expect(markdownToHtml('<script>')).toBe('&lt;script&gt;');
  });
});

describe('chunking', () => {
  it('keeps short text whole and splits long text at line breaks, within the limit', () => {
    expect(chunkText('hi', 100)).toEqual(['hi']);
    const text = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const pieces = chunkText(text, 300);
    expect(pieces.length).toBeGreaterThan(4);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(300);
    expect(pieces.join('\n')).toBe(text);
  });

  it('closes a code block cut in two and reopens it in the next piece', () => {
    const code = ['```py', ...Array.from({ length: 30 }, (_, i) => `print(${i})`), '```'].join('\n');
    const pieces = chunkText(code, 120);
    expect(pieces.length).toBeGreaterThan(2);
    for (const p of pieces) {
      expect(p.startsWith('```')).toBe(true);
      expect(p.trimEnd().endsWith('```')).toBe(true);
      expect(p.length).toBeLessThanOrEqual(120);
    }
  });

  it('cuts a single very long line', () => {
    const pieces = chunkText('word '.repeat(100).trim(), 60);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(60);
    expect(pieces.join(' ')).toBe('word '.repeat(100).trim());
  });
});

describe('commands and link codes', () => {
  it('parses /cmd@bot args and leaves other text alone', () => {
    expect(parseCommand('/Link@agento_bot  abc123 ')).toEqual({ name: 'link', args: 'abc123' });
    expect(parseCommand('/new')).toEqual({ name: 'new', args: '' });
    expect(parseCommand('hello /new')).toBeUndefined();
    expect(BUILTIN_COMMANDS.map((c) => c.name)).toEqual(['new', 'cancel', 'link', 'continue', 'heartbeat', 'rebuild', 'approve', 'deny']);
  });

  // TST-0703
  it('a link code is 6 characters, single-use, case-insensitive and expires after 5 minutes (ENG-042..044)', () => {
    let now = 1_000_000;
    const codes = new LinkCodes(() => now);
    const { code, expiresAt } = codes.mint('alice');
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{6}$/);
    expect(expiresAt).toBe(now + 300_000);
    expect(codes.consume(` ${code.toLowerCase()} `)).toBe('alice');
    expect(codes.consume(code)).toBeUndefined();
    const late = codes.mint('bob');
    now += 300_001;
    expect(codes.consume(late.code)).toBeUndefined();
  });
});

describe('answerWithin', () => {
  it('says minutes, hours or days, whichever reads naturally', () => {
    const now = 1_000_000;
    expect(answerWithin(now + 5 * 60_000, now)).toBe('Answer within 5 min.');
    expect(answerWithin(now + 1440 * 60_000, now)).toBe('Answer within 24 h.');
    expect(answerWithin(now + 3 * 86_400_000, now)).toBe('Answer within 3 days.');
    expect(answerWithin(now - 1, now)).toBe('Answer within 1 min.');
  });
});
