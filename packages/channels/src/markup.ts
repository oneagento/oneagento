/** Text formatting shared by chat channels: Markdown in, the platform's markup out. */

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const HOLD = '\u0000';

/** Inline Markdown (one line) to Telegram's HTML subset; anything it does not know stays as text. */
function inlineHtml(line: string): string {
  const codes: string[] = [];
  let s = line.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `${HOLD}${codes.length - 1}${HOLD}`;
  });
  s = escapeHtml(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => `<a href="${url.replace(/"/g, '&quot;')}">${label}</a>`);
  s = s.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<b>$1</b>').replace(/__(?=\S)([^\n]*?\S)__/g, '<b>$1</b>');
  s = s.replace(/~~(?=\S)([^\n]*?\S)~~/g, '<s>$1</s>');
  // Single * or _ only as emphasis around words, so snake_case and 2*3*4 stay as they are.
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1<i>$2</i>').replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1<i>$2</i>');
  return s.replace(new RegExp(`${HOLD}(\\d+)${HOLD}`, 'g'), (_m, i: string) => codes[Number(i)] ?? '');
}

/**
 * Markdown as models write it, to Telegram's HTML: fenced code, inline code, bold, italic,
 * strikethrough, links, headings (bold) and bullets (•). Everything else is escaped text.
 */
export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  const fence = /```([\w+#.-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  for (let m = fence.exec(markdown); m; m = fence.exec(markdown)) {
    out.push(blockHtml(markdown.slice(last, m.index)));
    const lang = m[1] ?? '';
    const code = escapeHtml((m[2] ?? '').replace(/\n$/, ''));
    out.push(lang ? `<pre><code class="language-${escapeHtml(lang)}">${code}</code></pre>` : `<pre>${code}</pre>`);
    last = fence.lastIndex;
  }
  out.push(blockHtml(markdown.slice(last)));
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

function blockHtml(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) return `<b>${inlineHtml(heading[1] ?? '')}</b>`;
      const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
      if (bullet) return `${bullet[1] ?? ''}• ${inlineHtml(bullet[2] ?? '')}`;
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return '';
      return inlineHtml(line);
    })
    .join('\n');
}

/**
 * Splits text into pieces of at most `max` characters, at blank lines, then lines, then
 * spaces. A code fence cut in two is closed at the end of one piece and reopened in the next.
 */
export function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return text ? [text] : [];
  const pieces: string[] = [];
  let current = '';
  let open: string | undefined; // the fence line, while inside a code block
  const reserve = 8; // room for a closing fence
  const flush = () => {
    if (!current.trim()) return;
    pieces.push(open !== undefined ? `${current.replace(/\n$/, '')}\n\`\`\`` : current.replace(/\n+$/, ''));
    current = open !== undefined ? `${open}\n` : '';
  };
  for (const raw of text.split('\n')) {
    let line = raw;
    while (line.length > max - reserve - (open?.length ?? 0) - 1) {
      // One line longer than a piece: cut at the last space that fits.
      const room = Math.max(1, max - reserve - (open?.length ?? 0) - 1 - current.length);
      const cut = line.lastIndexOf(' ', room) > room / 2 ? line.lastIndexOf(' ', room) : room;
      current += line.slice(0, cut);
      flush();
      line = line.slice(cut).replace(/^ /, '');
    }
    if (current.length + line.length + 1 > max - reserve) flush();
    current += `${line}\n`;
    if (/^\s*```/.test(line)) open = open === undefined ? line.trim() : undefined;
  }
  if (current.trim()) pieces.push(current.replace(/\n+$/, ''));
  return pieces;
}

/** "Answer within 24 h." for an approval that expires at `expiresAt` (minutes under 2 h, then hours, then days). */
export function answerWithin(expiresAt: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000));
  if (minutes < 120) return `Answer within ${minutes} min.`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `Answer within ${hours} h.` : `Answer within ${Math.round(hours / 24)} days.`;
}
