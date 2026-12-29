import { createElement as h, useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Key } from 'ink';
import type { Message, Session } from '@oneagento/contracts';
import type { TuiClient } from './client.ts';
import type { ModalKind } from './commands.ts';
import type { LogLine } from './app.ts';
import type { ChatItem } from './state.ts';
import { THEME } from './theme.ts';

interface ModalProps {
  kind: ModalKind;
  arg?: string;
  client: TuiClient;
  logs: LogLine[];
  height: number;
  width: number;
  close(): void;
  print(item: ChatItem): void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const enc = encodeURIComponent;
const stamp = (ms: number) => new Date(ms).toLocaleString([], { hour12: false });

/** One-line editing for modal fields; undefined when the key is not editing. */
export function editLine(value: string, ch: string, key: Key): string | undefined {
  if (key.backspace || key.delete) return value.slice(0, -1);
  if (key.ctrl && ch === 'u') return '';
  if (key.ctrl || key.meta || key.escape || key.return || key.tab || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || !ch) return undefined;
  return value + ch.replace(/[\r\n]+/g, ' ');
}

/** A box of lines that scrolls with PageUp/PageDown. */
function Lines({ lines, offset, height, color }: { lines: string[]; offset: number; height: number; color?: string }): ReactNode {
  const start = Math.max(0, Math.min(offset, Math.max(0, lines.length - height)));
  return h(Box, { flexDirection: 'column', height, overflow: 'hidden' }, ...lines.slice(start, start + height).map((l, i) => h(Text, { key: i, wrap: 'truncate', ...(color ? { color } : {}) }, l || ' ')));
}

function Frame({ title, hint, children, height }: { title: string; hint: string; children?: ReactNode; height: number }): ReactNode {
  return h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: THEME.accent, paddingX: 1, height },
    h(Text, { color: THEME.accent, bold: true }, title),
    h(Box, { flexDirection: 'column', flexGrow: 1 }, children),
    h(Text, { color: THEME.dim, wrap: 'truncate' }, hint));
}

function Tabs({ names, active }: { names: string[]; active: number }): ReactNode {
  return h(Box, { gap: 2 }, ...names.map((n, i) => h(Text, { key: n, inverse: i === active, color: i === active ? THEME.accent : THEME.dim }, ` ${n} `)));
}

const HELP = [
  'Keys',
  '  Enter            send (or accept the highlighted / menu entry)',
  '  Shift+Enter      new line (also Alt+Enter, Ctrl+J; Shift+Enter needs a terminal that reports it)',
  '  Up / Down        earlier messages you typed; in the / menu: move',
  '  Tab              accept the / menu entry   Esc  close the menu, or stop the answer',
  '  PageUp/PageDown  scroll the chat',
  '  F2 / Ctrl+L      clear the chat log        F3  this help',
  '  F4               logs                      F5  your conversations',
  '  Ctrl+C           quit (also: quit, exit, q, /quit)',
  '',
  'Commands (type / to see them all)',
  '  /new [purpose]   a new conversation        /sessions  choose one (F5)',
  '  /model <id>      another model for this conversation; /models lists them',
  '  /theme <name>     other colours: dark, light, terminal or mono',
  '  /compact [focus] compact the conversation now, keeping what you name',
  '  /approve <id> once|session|deny|<instructions>',
  '  /heartbeat <note>, /config [section], /env, /mcp, /history, /logs, /cancel',
  '',
  'The conversation is saved after each step: quit and come back any time.',
  'Files the agent reads are limited by its workspace and approvals, not by this window.',
];

function Help({ close, height }: ModalProps): ReactNode {
  useInput((ch, key) => {
    if (key.escape || ch === 'q') close();
  });
  return h(Frame, { title: 'Help', hint: 'Esc, F3 or q closes', height }, h(Lines, { lines: HELP, offset: 0, height: height - 4 }));
}

function Logs({ client, logs, close, height }: ModalProps): ReactNode {
  const [tab, setTab] = useState(0);
  const [files, setFiles] = useState<{ name: string; size_bytes: number; modified_ts: number }[]>([]);
  const [index, setIndex] = useState(0);
  const [lines, setLines] = useState<string[] | undefined>();
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    client.get<{ files: { name: string; size_bytes: number; modified_ts: number }[] }>('/api/v2/logs/sessions').then((r) => setFiles(r.files), (err: unknown) => setError(message(err)));
  }, [client]);
  const captured = logs.map((l) => `${stamp(l.time)}  ${l.level === 'error' ? 'ERROR' : 'WARN '}  ${l.msg}${l.fields && Object.keys(l.fields).length ? `  ${JSON.stringify(l.fields)}` : ''}`);
  useInput((ch, key) => {
    if (key.escape) return lines ? setLines(undefined) : close();
    if (key.leftArrow || key.rightArrow || key.tab) {
      setTab((t) => (t + 1) % 2);
      setLines(undefined);
      return setOffset(0);
    }
    if (key.pageUp) return setOffset((o) => Math.max(0, o - (height - 6)));
    if (key.pageDown) return setOffset((o) => o + (height - 6));
    if (tab === 1 && !lines) {
      if (key.upArrow) return setIndex((i) => Math.max(0, i - 1));
      if (key.downArrow) return setIndex((i) => Math.min(files.length - 1, i + 1));
      if (key.return && files[index]) {
        const id = files[index].name.replace(/\.jsonl$/, '');
        client.get<{ logs: Record<string, unknown>[] }>(`/api/v2/logs/sessions/${enc(id)}?tail=200`).then(
          (r) => {
            setLines(r.logs.map(({ event, ...rest }) => `${String(event ?? '?').padEnd(18)} ${JSON.stringify(rest)}`));
            setOffset(Math.max(0, r.logs.length - (height - 6)));
          },
          (err: unknown) => setError(message(err)),
        );
      }
    }
    if (ch === 'q' && !lines) close();
  });
  const body = tab === 0
    ? h(Lines, { lines: captured.length ? captured : ['No warnings or errors since the app started.'], offset: offset || Math.max(0, captured.length - (height - 6)), height: height - 6, ...(captured.length ? {} : { color: THEME.dim }) })
    : lines
      ? h(Lines, { lines, offset, height: height - 6 })
      : h(Box, { flexDirection: 'column' }, ...(files.length ? files.slice(0, height - 6).map((f, i) => h(Text, { key: f.name, inverse: i === index, wrap: 'truncate' }, `${f.name}  ${Math.round(f.size_bytes / 1024)} KiB  ${stamp(f.modified_ts * 1000)}`)) : [h(Text, { key: 'none', color: THEME.dim }, error ?? 'No conversation logs (logging.sessions turns them on).')]));
  return h(Frame, { title: 'Logs', hint: '←/→ tab · ↑↓ choose · Enter open · PgUp/PgDn scroll · Esc back/close', height },
    h(Tabs, { names: ['Warnings & errors', 'Conversation logs'], active: tab }), body);
}

function History({ client, close, height, width }: ModalProps): ReactNode {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [index, setIndex] = useState(0);
  const [messages, setMessages] = useState<Message[] | undefined>();
  const [tab, setTab] = useState(0);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    client.get<{ sessions: Session[] }>('/api/v2/sessions?limit=100').then((r) => setSessions(r.sessions), (err: unknown) => setError(message(err)));
  }, [client]);
  const load = useCallback((s: Session | undefined) => {
    if (!s) return;
    client.get<{ messages: Message[] }>(`/api/v2/sessions/${enc(s.id)}/messages?limit=500`).then((r) => {
      setMessages(r.messages);
      setOffset(0);
    }, (err: unknown) => setError(message(err)));
  }, [client]);
  useInput((ch, key) => {
    if (key.escape) return messages ? setMessages(undefined) : close();
    if (messages) {
      if (key.leftArrow || key.rightArrow || key.tab) return setTab((t) => (t + 1) % 3);
      if (key.pageUp || key.upArrow) return setOffset((o) => Math.max(0, o - (key.pageUp ? height - 7 : 1)));
      if (key.pageDown || key.downArrow) return setOffset((o) => o + (key.pageDown ? height - 7 : 1));
      return;
    }
    if (key.upArrow) return setIndex((i) => Math.max(0, i - 1));
    if (key.downArrow) return setIndex((i) => Math.min(sessions.length - 1, i + 1));
    if (key.return) return load(sessions[index]);
    if (ch === 'q') close();
  });
  if (!messages) {
    const top = Math.max(0, index - (height - 6) + 1);
    return h(Frame, { title: 'History', hint: '↑↓ choose · Enter open · Esc close', height },
      ...(sessions.length ? sessions.slice(top, top + height - 5).map((s, i) => h(Text, { key: s.id, inverse: top + i === index, wrap: 'truncate' }, `${s.id}  ${s.kind.padEnd(9)} ${stamp(s.lastActiveAt)}  ${s.title ?? ''}`)) : [h(Text, { key: 'none', color: THEME.dim }, error ?? 'No conversations yet.')]));
  }
  const textOf = (m: Message) => m.parts.map((p) => {
    if (p.type === 'text') return p.text;
    if (p.type === 'media') return `[${p.kind}: ${p.filename ?? p.mediaId}]`;
    if (p.type === 'data') return `[data from ${p.source}] ${p.text ?? JSON.stringify(p.json)}`;
    if (p.type === 'tool_call') return `[tool call ${p.name}] ${JSON.stringify(p.args)}`;
    return `[tool result ${p.name}: ${p.status}]`;
  }).join(' ');
  let lines: string[];
  if (tab === 0) {
    lines = messages.flatMap((m) => [`${m.role}:`, ...textOf(m).slice(0, 2000).split('\n').map((l) => `  ${l}`), '']);
  } else if (tab === 1) {
    const counts = new Map<string, number>();
    let tin = 0;
    let tout = 0;
    for (const m of messages) {
      counts.set(m.role, (counts.get(m.role) ?? 0) + 1);
      const u = (m.meta as { usage?: { inputTokens?: number; outputTokens?: number } } | undefined)?.usage;
      tin += u?.inputTokens ?? 0;
      tout += u?.outputTokens ?? 0;
    }
    const max = Math.max(1, ...counts.values());
    lines = [`Messages: ${messages.length}`, '', ...[...counts].map(([r, n]) => `${r.padEnd(14)} ${String(n).padStart(5)}  ${'█'.repeat(Math.max(1, Math.round((n / max) * 40)))}`), '', `Tokens in: ${tin}   out: ${tout}   total: ${tin + tout}`];
  } else {
    lines = JSON.stringify(messages, null, 2).split('\n');
  }
  const roleColor = (l: string) => (l.startsWith('user:') ? THEME.user : l.startsWith('assistant:') ? THEME.accent : l.startsWith('tool:') ? THEME.ok : undefined);
  const start = Math.min(offset, Math.max(0, lines.length - (height - 7)));
  return h(Frame, { title: `History: ${sessions[index]?.title ?? sessions[index]?.id ?? ''}`, hint: '←/→ tab · ↑↓ PgUp/PgDn scroll · Esc back', height },
    h(Tabs, { names: ['Conversation', 'Stats', 'Raw'], active: tab }),
    h(Box, { flexDirection: 'column', height: height - 7, overflow: 'hidden', width: width - 4 },
      ...lines.slice(start, start + height - 7).map((l, i) => h(Text, { key: i, wrap: 'truncate', ...(tab === 0 && roleColor(l) ? { color: roleColor(l), bold: true } : {}) }, l || ' '))));
}

interface SecretRow { name: string; status: 'set' | 'missing'; detail: string }

function Env({ client, close, height }: ModalProps): ReactNode {
  const [rows, setRows] = useState<SecretRow[]>([]);
  const [index, setIndex] = useState(0);
  const [mode, setMode] = useState<{ kind: 'value' | 'name' | 'delete'; name: string; value: string } | undefined>();
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'error' } | undefined>();
  const reload = useCallback(() => {
    client.get<{ secrets: { name: string; store: string }[]; missing: { path: string; name: string }[] }>('/api/v2/secrets').then((r) => {
      const missing = r.missing.filter((m) => !r.secrets.some((s) => s.name === m.name));
      setRows([
        ...missing.map((m): SecretRow => ({ name: m.name, status: 'missing', detail: `needed by ${m.path}` })),
        ...r.secrets.map((s): SecretRow => ({ name: s.name, status: 'set', detail: `stored in ${s.store}` })),
      ]);
    }, (err: unknown) => setNote({ text: message(err), tone: 'error' }));
  }, [client]);
  useEffect(reload, [reload]);
  useInput((ch, key) => {
    if (mode) {
      if (key.escape) return setMode(undefined);
      if (mode.kind === 'delete') {
        if (ch === 'y') {
          client.call('DELETE', `/api/v2/secrets/${enc(mode.name)}`).then(() => {
            setNote({ text: `✓ ${mode.name} deleted.`, tone: 'ok' });
            reload();
          }, (err: unknown) => setNote({ text: message(err), tone: 'error' }));
        }
        return setMode(undefined);
      }
      if (key.return) {
        if (mode.kind === 'name') return mode.value.trim() ? setMode({ kind: 'value', name: mode.value.trim().toUpperCase(), value: '' }) : setNote({ text: 'Enter a name first.', tone: 'error' });
        if (!mode.value) return setNote({ text: 'Enter a value first.', tone: 'error' });
        const name = mode.name;
        client.call<{ reference: string }>('PUT', `/api/v2/secrets/${enc(name)}`, { value: mode.value }).then((r) => {
          setNote({ text: `✓ ${name} saved. Use it in the config as ${r.reference}.`, tone: 'ok' });
          reload();
        }, (err: unknown) => setNote({ text: message(err), tone: 'error' }));
        return setMode(undefined);
      }
      const next = editLine(mode.value, ch, key);
      if (next !== undefined) setMode({ ...mode, value: next });
      return;
    }
    if (key.escape || ch === 'q') return close();
    if (key.upArrow) return setIndex((i) => Math.max(0, i - 1));
    if (key.downArrow) return setIndex((i) => Math.min(rows.length - 1, i + 1));
    const row = rows[index];
    if ((key.return || ch === 's') && row) return setMode({ kind: 'value', name: row.name, value: '' });
    if (ch === 'd' && row?.status === 'set') return setMode({ kind: 'delete', name: row.name, value: '' });
    if (ch === 'n') return setMode({ kind: 'name', name: '', value: '' });
  });
  const row = rows[index];
  return h(Frame, { title: 'Secrets', hint: '↑↓ choose · Enter/s set or update · n new · d delete · Esc close — values are never shown', height },
    ...rows.slice(0, height - 9).map((r, i) => h(Text, { key: r.name, inverse: i === index }, h(Text, { color: r.status === 'missing' ? THEME.error : THEME.ok }, r.status.padEnd(8)), ` ${r.name}`)),
    rows.length ? null : h(Text, { color: THEME.dim }, 'No secrets stored, and none missing.'),
    h(Text, null, ' '),
    row ? h(Text, { color: THEME.dim }, `${row.name}: ${row.detail}${row.status === 'set' ? ' · value ********' : ''}`) : null,
    mode?.kind === 'value' ? h(Text, null, `New value for ${mode.name}: `, h(Text, { color: THEME.accent }, '•'.repeat(mode.value.length)), h(Text, { inverse: true }, ' ')) : null,
    mode?.kind === 'name' ? h(Text, null, 'Name: ', mode.value, h(Text, { inverse: true }, ' ')) : null,
    mode?.kind === 'delete' ? h(Text, { color: THEME.warn }, `Delete ${mode.name}? y to confirm, any other key to keep it.`) : null,
    note ? h(Text, { color: note.tone === 'ok' ? THEME.ok : THEME.error }, note.text) : null);
}

/** Parses the value typed after `path =`: JSON when it is JSON, else the text. */
export function parseValue(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return t;
  }
}

const impactColor = (impact: string) => ({ new_session: THEME.warn, restart: THEME.error })[impact] ?? THEME.ok;
const IMPACT_TEXT: Record<string, string> = { live: 'applies now', next_turn: 'applies from the next turn', new_session: 'applies to new conversations', restart: 'applies after a restart' };

function Config({ client, arg, close, height }: ModalProps): ReactNode {
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [index, setIndex] = useState(0);
  const [offset, setOffset] = useState(0);
  const [edit, setEdit] = useState<string | undefined>();
  const [note, setNote] = useState<{ text: string; color: string | undefined } | undefined>();
  const sections = Object.keys(values).sort();
  const reload = useCallback(() => {
    client.get<{ values: Record<string, unknown> }>('/api/v2/config').then((r) => setValues(r.values), (err: unknown) => setNote({ text: message(err), color: THEME.error }));
  }, [client]);
  useEffect(reload, [reload]);
  useEffect(() => {
    if (!arg || !sections.length) return;
    const i = sections.indexOf(arg);
    if (i >= 0) setIndex(i);
    else setNote({ text: `No section '${arg}'; showing ${sections[0] ?? ''}.`, color: THEME.warn });
    // Only when the sections first arrive.
  }, [arg, sections.length]);
  const section = sections[index];
  useInput((ch, key) => {
    if (edit !== undefined) {
      if (key.escape) return setEdit(undefined);
      if (key.return) {
        const m = /^\s*([\w.[\]-]+)\s*(?:=\s*([\s\S]*))?$/.exec(edit);
        if (!m?.[1]) return setNote({ text: 'Type: path = value   (or: path =   to reset it to the default)', color: THEME.error });
        const value = m[2]?.trim();
        const op = value ? { path: m[1], value: parseValue(value) } : { path: m[1], unset: true };
        client.call<{ applied: { path: string; impact: string }[]; rejected: { path: string; reason: string }[]; impact: string }>('PATCH', '/api/v2/config', { ops: [{ ...op, reason: 'agento tui' }] }).then((r) => {
          if (r.rejected.length) setNote({ text: r.rejected.map((x) => `${x.path}: ${x.reason}`).join('; '), color: THEME.error });
          else setNote({ text: `Saved. ${IMPACT_TEXT[r.impact] ?? r.impact}`, color: impactColor(r.impact) });
          reload();
        }, (err: unknown) => setNote({ text: message(err), color: THEME.error }));
        return setEdit(undefined);
      }
      const next = editLine(edit, ch, key);
      if (next !== undefined) setEdit(next);
      return;
    }
    if (key.escape || ch === 'q') return close();
    if (key.upArrow) {
      setOffset(0);
      return setIndex((i) => Math.max(0, i - 1));
    }
    if (key.downArrow) {
      setOffset(0);
      return setIndex((i) => Math.min(sections.length - 1, i + 1));
    }
    if (key.pageUp) return setOffset((o) => Math.max(0, o - (height - 8)));
    if (key.pageDown) return setOffset((o) => o + (height - 8));
    if ((ch === 'e' || key.return) && section) return setEdit(`${section}.`);
  });
  const lines = section ? JSON.stringify(values[section], null, 2).split('\n') : [];
  const top = Math.max(0, index - (height - 9));
  return h(Frame, { title: 'Settings', hint: '↑↓ section · PgUp/PgDn scroll · e change a value · Esc close — secrets show as *** or ${secret:NAME}', height },
    h(Box, { flexGrow: 1 },
      h(Box, { flexDirection: 'column', width: 26, overflow: 'hidden' }, ...sections.slice(top, top + height - 8).map((s, i) => h(Text, { key: s, inverse: top + i === index, wrap: 'truncate' }, s))),
      h(Box, { flexDirection: 'column', flexGrow: 1, paddingLeft: 2 }, h(Lines, { lines, offset, height: height - 8 }))),
    edit !== undefined ? h(Text, null, 'Change: ', h(Text, { color: THEME.accent }, edit), h(Text, { inverse: true }, ' '), h(Text, { color: THEME.dim }, '   (path = value; JSON values allowed; empty value resets)')) : null,
    note ? h(Text, { color: note.color, wrap: 'truncate' }, note.text) : null);
}

export function Modal(props: ModalProps): ReactNode {
  switch (props.kind) {
    case 'help':
      return h(Help, props);
    case 'logs':
      return h(Logs, props);
    case 'history':
      return h(History, props);
    case 'env':
      return h(Env, props);
    case 'config':
      return h(Config, props);
  }
}
