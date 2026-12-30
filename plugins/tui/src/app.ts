import type { EventEmitter } from 'node:events';
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Box, Text, useApp, useInput, useStdin, useWindowSize } from 'ink';
import type { EngineEvent, Message, Session } from '@oneagento/contracts';
import type { TuiClient } from './client.ts';
import { menuFor, runSlash } from './commands.ts';
import type { Controller, MenuEntry, ModalKind, PendingApproval } from './commands.ts';
import { Modal } from './modals.ts';
import { addItem, applyEvent, emptyStatus, replay } from './state.ts';
import type { ChatItem, ChatState } from './state.ts';
import { THEME, applyTheme } from './theme.ts';
import type { ThemeName } from './theme.ts';

export interface AppInfo {
  version: string;
  /** Where the agent's folder is, when known. */
  instance?: string;
  /** Shown in the header: `agento tui` or the address connected to. */
  where: string;
}

/** A captured warning or error (CLI-208). */
export interface LogLine { level: 'warn' | 'error'; msg: string; time: number; fields?: Record<string, unknown> }

interface Extras { agent?: string; model?: string; tools?: number; mcp: string[]; alerts: number; schedules: number; workers: string[] }

const RULE = '─'.repeat(56);
export const HINT = 'Enter submit · Shift+Enter or Alt+Enter newline · / commands';

/** F1–F5 in the forms terminals send them (xterm, VT100, Linux console, kitty). */
export function functionKey(chunk: string): number | undefined {
  if (!chunk.startsWith('\u001B')) return undefined;
  const rest = chunk.slice(1);
  let m = /^(?:O|\[(?:1;\d+(?::\d+)?)?)([PQRS])$/.exec(rest);
  if (m) return 'PQRS'.indexOf(m[1] ?? '') + 1;
  m = /^\[(1[1-5])(?:;\d+(?::\d+)?)?~$/.exec(rest);
  if (m) return Number(m[1]) - 10;
  m = /^\[\[([A-E])$/.exec(rest);
  if (m) return 'ABCDE'.indexOf(m[1] ?? '') + 1;
  return undefined;
}

function banner(info: AppInfo, extras: Extras, sessionId?: string): ChatItem {
  return {
    k: 'banner',
    lines: [
      '═'.repeat(56),
      `OneAgento ${info.version}${extras.agent ? ` · agent ${extras.agent}` : ''}`,
      `Model   : ${extras.model ?? '(none configured)'}`,
      ...(extras.workers.length ? [`Workers : ${extras.workers.join(', ')}`] : []),
      `Tools   : ${extras.tools ?? '…'}`,
      ...(sessionId ? [`Session : ${sessionId}`] : []),
      RULE,
      'Type your goal and press Enter to submit.',
      'F3 for help · F2 to clear log · Ctrl+C to quit',
    ],
  };
}

function ItemView({ item, width }: { item: ChatItem; width: number }): ReactNode {
  const rule = h(Text, { color: THEME.dim }, '─'.repeat(Math.max(10, Math.min(width - 2, 56))));
  switch (item.k) {
    case 'banner':
      return h(Box, { flexDirection: 'column' }, ...item.lines.map((l, i) => h(Text, { key: i, color: i === 1 ? THEME.accent : THEME.dim, bold: i === 1 }, l)));
    case 'user':
      return h(Box, { flexDirection: 'column', marginTop: 1 }, h(Text, { color: THEME.user, bold: true }, '▶ You'), h(Text, null, item.text), rule);
    case 'assistant':
      return h(Box, { flexDirection: 'column', marginTop: 1 }, h(Text, { color: THEME.accent, bold: true }, `◆ Agent${item.streaming ? ' …' : ''}`), h(Text, null, item.text), item.streaming ? null : rule);
    case 'tool_call':
      return h(Box, { flexDirection: 'column' }, h(Text, { color: THEME.warn }, `⚙ Tool Call ${item.name}`), item.preview ? h(Text, { color: THEME.dim }, `  ${item.preview}`) : null);
    case 'tool_result':
      return h(Box, { flexDirection: 'column' },
        h(Text, { color: item.ok ? THEME.ok : THEME.error }, `${item.ok ? '✓' : '✗'} Tool Result ${item.name}`),
        item.text ? h(Text, { color: THEME.dim }, item.text.split('\n').map((l) => `  ${l}`).join('\n')) : null,
        ...item.files.map((f, i) => h(Text, { key: i, color: THEME.accent }, `  ${f}`)));
    case 'approval':
      if (item.connect) {
        return h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: THEME.warn, paddingX: 1 },
          h(Text, { color: THEME.warn, bold: true }, `⚠ Account needed  ${item.tool} works with your own ${item.connect} account`),
          h(Text, null, item.preview),
          h(Text, { color: THEME.dim }, `Connect it in the web app: Settings, My accounts. This step then runs by itself.`),
          h(Text, { color: THEME.dim }, `/approve ${item.id} deny      not now`));
      }
      return h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: THEME.warn, paddingX: 1 },
        h(Text, { color: THEME.warn, bold: true }, `⚠ Approval needed  tool=${item.tool}${item.risk ? `  risk=${item.risk}` : ''}`),
        h(Text, null, item.preview),
        h(Text, { color: THEME.dim }, `/approve ${item.id} once      allow this call`),
        h(Text, { color: THEME.dim }, `/approve ${item.id} session   allow it for this conversation`),
        h(Text, { color: THEME.dim }, `/approve ${item.id} deny      refuse`),
        h(Text, { color: THEME.dim }, `/approve ${item.id} <text>    refuse, and tell the agent what to do instead`));
    case 'error':
      return h(Box, { flexDirection: 'column' }, h(Text, { color: THEME.error, bold: true }, `✗ Error ${item.text}`), ...(item.lines ?? []).map((l, i) => h(Text, { key: i, color: THEME.error }, `  • ${l}`)));
    case 'system':
      return h(Text, { color: THEME.dim, italic: true }, item.text);
    case 'info':
      return h(Text, { color: item.tone === 'ok' ? THEME.ok : item.tone === 'warn' ? THEME.warn : item.tone === 'error' ? THEME.error : undefined }, item.text);
  }
}

function InputBox({ value, cursor, focused }: { value: string; cursor: number; focused: boolean }): ReactNode {
  const before = value.slice(0, cursor);
  const at = value.slice(cursor, cursor + 1);
  const after = value.slice(cursor + 1);
  const lines = value.split('\n').length;
  return h(Box, { borderStyle: 'round', borderColor: focused ? THEME.accent : THEME.dim, paddingX: 1, height: Math.min(7, lines) + 2, overflow: 'hidden' },
    value ? h(Text, null, before, h(Text, { inverse: focused }, at === '\n' ? ' \n' : at || ' '), after) : h(Text, { color: THEME.dim }, focused ? h(Text, { inverse: true }, ' ') : null, ' Type a message, or / for commands'));
}

function Sidebar({ status, extras, logs, sessionId }: { status: ChatState['status']; extras: Extras; logs: LogLine[]; sessionId?: string }): ReactNode {
  const warns = logs.filter((l) => l.level === 'warn').length;
  const errors = logs.filter((l) => l.level === 'error').length;
  const row = (label: string, value: string, color?: string) => h(Text, { key: label }, h(Text, { color: THEME.dim }, `${label.padEnd(10)}`), h(Text, { ...(color ? { color } : {}) }, value));
  return h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: THEME.dim, paddingX: 1, width: 34, flexShrink: 0 },
    h(Text, { color: status.running ? THEME.warn : THEME.ok, bold: true }, status.running ? '⟳ RUNNING' : '● IDLE'),
    h(Text, { color: THEME.accent, bold: true }, 'OneAgento'),
    row('Model', status.modelOverride ?? extras.model ?? '—'),
    row('Session', sessionId ? sessionId.slice(-12) : 'new'),
    row('Turns', String(status.turns)),
    row('Tokens', String(status.tokens)),
    ...Object.entries(status.usage).map(([m, u]) => h(Text, { key: `u:${m}`, color: THEME.dim }, `  ${m.slice(0, 14)} ↑${u.in} ↓${u.out}`)),
    row('Workers', extras.workers.length ? extras.workers.join(', ') : 'none'),
    row('MCP', extras.mcp.length ? extras.mcp.join(', ') : 'none'),
    row('Alerts', String(extras.alerts)),
    row('Schedules', String(extras.schedules)),
    row('Logs', errors ? `✗ ${errors} error(s)` : warns ? `⚠ ${warns} warning(s)` : 'none', errors ? THEME.error : warns ? THEME.warn : undefined),
    warns || errors ? h(Text, { color: THEME.dim }, '(F4 to view)') : null);
}

function SessionPanel({ sessions, active, index, focused, total }: { sessions: Session[]; active?: string; index: number; focused: boolean; total: number }): ReactNode {
  return h(Box, { flexDirection: 'column', width: 30, borderStyle: 'round', borderColor: focused ? THEME.accent : THEME.dim, paddingX: 1, overflow: 'hidden' },
    h(Text, { bold: true }, 'Conversations'),
    ...sessions.slice(Math.max(0, index - 15), Math.max(0, index - 15) + 30).map((s) => {
      const i = sessions.indexOf(s);
      return h(Text, { key: s.id, inverse: focused && i === index, color: s.id === active ? THEME.accent : undefined, wrap: 'truncate' }, `${s.state === 'running' ? 'LIVE' : ' ·  '} ${s.title ?? s.id.slice(-10)}${s.modelOverride ? ` [${s.modelOverride}]` : ''}`);
    }),
    h(Text, { color: THEME.dim }, `${sessions.length} of ${total} conversation(s)`),
    h(Text, { color: THEME.dim }, focused ? '↑↓ choose · Enter open · Esc back' : 'F5 to choose'));
}

export interface TuiProps {
  client: TuiClient;
  info: AppInfo;
  /** Seconds between refreshes of the sidebar counts and captured logs (tests: 0 = off). */
  refreshSeconds?: number;
  onExit?: () => void;
}

export function App({ client, info, refreshSeconds = 5, onExit }: TuiProps): ReactNode {
  const { exit } = useApp();
  const size = useWindowSize();
  const columns = size.columns || 100;
  const rows = size.rows || 30;
  const [chat, setChat] = useState<ChatState>({ items: [], status: emptyStatus() });
  const [extras, setExtras] = useState<Extras>({ mcp: [], alerts: 0, schedules: 0, workers: [] });
  // The input lives in a ref: keys can arrive faster than React renders, and each must see the last.
  const editRef = useRef({ value: '', cursor: 0, menuIndex: 0, menuClosed: false });
  const [edit, setEditState] = useState(editRef.current);
  const update = (fn: (e: typeof editRef.current) => Partial<typeof editRef.current>) => {
    const prev = editRef.current;
    const next = { ...prev, ...fn(prev) };
    if (next.value !== prev.value) {
      next.menuIndex = 0;
      next.menuClosed = false;
    }
    editRef.current = next;
    setEditState(next);
  };
  const input = edit.value;
  const cursor = edit.cursor;
  const [, redraw] = useState(0);
  const [modal, setModal] = useState<{ kind: ModalKind; arg?: string } | undefined>();
  const [panel, setPanel] = useState<{ shown: boolean; focused: boolean; index: number }>({ shown: false, focused: false, index: 0 });
  const [sessions, setSessions] = useState<Session[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [scroll, setScroll] = useState(0);
  const [clock, setClock] = useState(() => new Date());
  const [lost, setLost] = useState<string | undefined>();

  const sessionRef = useRef<string | undefined>(undefined);
  const purposeRef = useRef<string | undefined>(undefined);
  const early = useRef<EngineEvent[] | undefined>(undefined);
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const history = useRef<string[]>([]);
  const historyAt = useRef(-1);
  const lastLog = useRef(Date.now());

  const print = useCallback((item: ChatItem) => setChat((c) => addItem(c, item)), []);
  const quit = useCallback(() => {
    onExit?.();
    exit();
  }, [exit, onExit]);

  const refreshApprovals = useCallback(async () => {
    const id = sessionRef.current;
    if (!id) return setApprovals([]);
    try {
      const { approvals: list } = await client.get<{ approvals: PendingApproval[] }>(`/api/v2/approvals?sessionId=${encodeURIComponent(id)}`);
      setApprovals(list);
    } catch {
      // the menu just lists nothing
    }
  }, [client]);

  const refreshSessions = useCallback(async () => {
    try {
      const { sessions: list } = await client.get<{ sessions: Session[] }>('/api/v2/sessions?limit=100');
      setSessions(list.filter((s) => s.kind === 'chat' || s.kind === 'incident' || s.kind === 'trigger'));
    } catch {
      // keep the last list
    }
  }, [client]);

  // Events: only the active conversation's; a new conversation's are held until its id is known.
  useEffect(() => {
    const off = client.onEvent((e) => {
      if (early.current && !sessionRef.current) {
        early.current.push(e);
        return;
      }
      if (e.sessionId !== sessionRef.current) return;
      setChat((c) => applyEvent(c, e));
      if (e.type === 'approval.requested' || e.type === 'approval.resolved') void refreshApprovals();
    });
    const offClose = client.onClose((reason) => setLost(reason));
    return () => {
      off();
      offClose();
    };
  }, [client, refreshApprovals]);

  // First look: the banner with the model and tools (CLI-202).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Only what is read here: the timer below fills in the counts, often sooner.
      const next: Partial<Extras> = {};
      try {
        const [{ positions }, { items }, { tools }] = await Promise.all([
          client.get<{ positions: Record<string, string> }>('/api/v2/registries/positions'),
          client.get<{ items: { id: string; provider?: string; model?: string }[] }>('/api/v2/registries/models'),
          client.get<{ tools: unknown[] }>('/api/v2/tools'),
        ]);
        const id = positions.agent ?? items[0]?.id;
        const m = items.find((x) => x.id === id);
        if (id) next.model = m ? `${m.id} (${m.provider ?? '?'}/${m.model ?? '?'})` : id;
        next.tools = tools.length;
        const { items: agents } = await client.get<{ items: { id: string }[] }>('/api/v2/registries/agents').catch(() => ({ items: [] as { id: string }[] }));
        if (agents[0]) next.agent = agents[0].id;
      } catch (err) {
        if (!cancelled) print({ k: 'info', tone: 'warn', text: `Could not read the agent's setup: ${err instanceof Error ? err.message : String(err)}` });
      }
      if (cancelled) return;
      setExtras((x) => ({ ...x, ...next }));
      setChat((c) => ({ ...c, items: [banner(info, { mcp: [], alerts: 0, schedules: 0, workers: [], ...next }), ...c.items] }));
    })();
    void refreshSessions();
    return () => {
      cancelled = true;
    };
  }, [client, info, print, refreshSessions]);

  // Sidebar counts and captured warnings/errors (CLI-207, CLI-208), on a timer.
  useEffect(() => {
    const tick = async () => {
      setClock(new Date());
      try {
        const [mcp, alerts, schedules, recent] = await Promise.all([
          client.get<{ clients: { id: string; kind: string; enabled: boolean }[] }>('/api/v2/mcp/clients').catch(() => ({ clients: [] })),
          client.get<{ notifications: unknown[] }>('/api/v2/notifications?status=unread&limit=100').catch(() => ({ notifications: [] })),
          client.get<{ schedules: { status?: string }[] }>('/api/v2/schedules').catch(() => ({ schedules: [] })),
          client.get<{ logs: { level: string; msg: string; time: number; [k: string]: unknown }[] }>('/api/v2/logs?level=warn&limit=200').catch(() => ({ logs: [] })),
        ]);
        setExtras((x) => ({
          ...x,
          mcp: mcp.clients.filter((c) => c.kind !== 'worker' && c.enabled).map((c) => c.id),
          workers: mcp.clients.filter((c) => c.kind === 'worker' && c.enabled).map((c) => c.id),
          alerts: alerts.notifications.length,
          schedules: schedules.schedules.filter((s) => s.status !== 'paused' && s.status !== 'completed').length,
        }));
        const fresh = recent.logs.filter((l) => l.time > lastLog.current && (l.level === 'warn' || l.level === 'error'));
        if (fresh.length) {
          lastLog.current = Math.max(...fresh.map((l) => l.time));
          setLogs((old) => [...old, ...fresh.map(({ level, msg, time, ...fields }) => ({ level: level as LogLine['level'], msg, time, fields }))].slice(-1000));
        }
      } catch {
        // the next tick tries again
      }
    };
    void tick();
    if (!refreshSeconds) return;
    const clockTimer = setInterval(() => setClock(new Date()), 1000);
    const timer = setInterval(() => void tick(), refreshSeconds * 1000);
    return () => {
      clearInterval(clockTimer);
      clearInterval(timer);
    };
  }, [client, refreshSeconds]);

  const switchTo = useCallback(async (id: string | undefined) => {
    const old = sessionRef.current;
    if (old && old !== id) await client.unsubscribe(old).catch(() => undefined);
    sessionRef.current = id;
    setScroll(0);
    if (!id) {
      setChat((c) => ({ items: c.items.filter((i) => i.k === 'banner'), status: emptyStatus() }));
      return;
    }
    try {
      const [view, { messages }] = await Promise.all([
        client.get<Session & { busy?: boolean }>(`/api/v2/sessions/${encodeURIComponent(id)}`),
        client.get<{ messages: Message[] }>(`/api/v2/sessions/${encodeURIComponent(id)}/messages?limit=100`),
      ]);
      await client.subscribe(id);
      setChat((c) => ({
        items: [...c.items.filter((i) => i.k === 'banner'), { k: 'system', text: `[switched to ${view.title ?? id}]` }, ...replay(messages)],
        status: { ...emptyStatus(), sessionId: id, running: Boolean(view.busy) || view.state === 'running', ...(view.modelOverride ? { modelOverride: view.modelOverride } : {}) },
      }));
      void refreshApprovals();
    } catch (err) {
      print({ k: 'info', tone: 'error', text: `Could not switch to ${id}: ${err instanceof Error ? err.message : String(err)} (not yours, or gone).` });
    }
  }, [client, print, refreshApprovals]);

  const submit = useCallback(async (text: string) => {
    print({ k: 'user', text });
    setChat((c) => ({ ...c, status: { ...c.status, running: true } }));
    const known = sessionRef.current;
    if (!known) early.current = [];
    try {
      const { sessionId } = await client.send(text, known);
      if (!known) {
        sessionRef.current = sessionId;
        setChat((c) => ({ ...c, status: { ...c.status, sessionId } }));
        const purpose = purposeRef.current;
        purposeRef.current = undefined;
        if (purpose) void client.call('PATCH', `/api/v2/sessions/${encodeURIComponent(sessionId)}`, { title: purpose }).catch(() => undefined);
        void refreshSessions();
      }
    } catch (err) {
      print({ k: 'error', text: err instanceof Error ? err.message : String(err) });
      setChat((c) => ({ ...c, status: { ...c.status, running: false } }));
    } finally {
      const held = early.current ?? [];
      early.current = undefined;
      const id = sessionRef.current;
      if (held.length) setChat((c) => held.filter((e) => e.sessionId === id).reduce(applyEvent, c));
    }
  }, [client, print, refreshSessions]);

  const controller: Controller = useMemo(() => ({
    client,
    sessionId: () => sessionRef.current,
    running: () => chatRef.current.status.running,
    print,
    open: (kind, arg) => setModal({ kind, ...(arg ? { arg } : {}) }),
    setTheme: (name: ThemeName) => {
      applyTheme(name);
      redraw((n) => n + 1);
    },
    toggleSessions: () => {
      void refreshSessions();
      setPanel((p) => ({ shown: !p.shown, focused: !p.shown, index: 0 }));
    },
    newSession: (purpose) => {
      purposeRef.current = purpose;
      void switchTo(undefined);
      print({ k: 'info', tone: 'ok', text: `✓ New conversation${purpose ? ` "${purpose}"` : ''}: your next message starts it.` });
    },
    clear: () => setChat((c) => ({ ...c, items: [banner(info, extras, sessionRef.current)] })),
    quit,
    submit,
  }), [client, print, refreshSessions, switchTo, info, extras, quit, submit]);

  const menuOf = (e: typeof editRef.current): MenuEntry[] => (modal || panel.focused || e.menuClosed ? [] : menuFor(e.value, approvals));
  const menu = menuOf(edit);
  const menuIndex = edit.menuIndex;
  useEffect(() => {
    if (/^\/approve /i.test(input)) void refreshApprovals();
  }, [input, refreshApprovals]);

  const setText = (v: string, at = v.length) => update(() => ({ value: v, cursor: at }));
  const insert = (s: string) => update((e) => ({ value: e.value.slice(0, e.cursor) + s + e.value.slice(e.cursor), cursor: e.cursor + s.length }));

  const route = (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    history.current = [...history.current.filter((x) => x !== raw), raw].slice(-100);
    historyAt.current = -1;
    setScroll(0);
    if (/^(quit|exit|q)$/i.test(text)) return quit();
    if (text.startsWith('/')) return void runSlash(controller, text);
    void submit(raw.replace(/\s+$/, ''));
  };

  const accept = (entry: MenuEntry) => {
    if (entry.fill) return setText(entry.fill);
    setText('');
    if (entry.run) void runSlash(controller, entry.run);
  };

  const fkey = (n: number) => {
    if (n === 2) controller.clear();
    else if (n === 3) setModal((m) => (m?.kind === 'help' ? undefined : { kind: 'help' }));
    else if (n === 4) setModal((m) => (m?.kind === 'logs' ? undefined : { kind: 'logs' }));
    else if (n === 5) controller.toggleSessions();
  };
  const fkeyRef = useRef(fkey);
  fkeyRef.current = fkey;
  const newlineRef = useRef(() => insert('\n'));
  newlineRef.current = () => insert('\n');
  const modalRef = useRef(modal);
  modalRef.current = modal;

  // Function keys and Ctrl+J: Ink reports neither, so they are read from its input stream.
  const stdin = useStdin() as unknown as { internal_eventEmitter?: EventEmitter };
  useEffect(() => {
    const emitter = stdin.internal_eventEmitter;
    if (!emitter) return;
    const onInput = (chunk: string) => {
      const n = functionKey(chunk);
      if (n !== undefined) fkeyRef.current(n);
      else if (chunk === '\n' && !modalRef.current) newlineRef.current();
    };
    emitter.on('input', onInput);
    return () => void emitter.off('input', onInput);
  }, [stdin]);

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') return quit();
    if (modal) return; // the modal reads the keys
    if (panel.focused) {
      if (key.escape) return setPanel((p) => ({ ...p, focused: false }));
      if (key.upArrow) return setPanel((p) => ({ ...p, index: Math.max(0, p.index - 1) }));
      if (key.downArrow) return setPanel((p) => ({ ...p, index: Math.min(sessions.length - 1, p.index + 1) }));
      if (key.return) {
        const s = sessions[panel.index];
        setPanel((p) => ({ ...p, focused: false }));
        if (s) void switchTo(s.id);
      }
      return;
    }
    if (key.ctrl && ch === 'l') return controller.clear();
    const e = editRef.current;
    const live = menuOf(e);
    if (live.length) {
      if (key.upArrow) return update((x) => ({ menuIndex: (x.menuIndex - 1 + live.length) % live.length }));
      if (key.downArrow) return update((x) => ({ menuIndex: (x.menuIndex + 1) % live.length }));
      if (key.escape) return update(() => ({ menuClosed: true }));
      const entry = live[Math.min(e.menuIndex, live.length - 1)];
      if ((key.tab || (key.return && !key.shift && !key.meta)) && entry) return accept(entry);
    }
    if (key.return && (key.shift || key.meta)) return insert('\n');
    if (key.return) {
      setText('');
      return route(e.value);
    }
    if (key.pageUp) return setScroll((s) => Math.min(chat.items.length - 1, s + 5));
    if (key.pageDown) return setScroll((s) => Math.max(0, s - 5));
    if (key.upArrow && !e.value.includes('\n')) {
      const list = history.current;
      if (!list.length) return;
      const at = historyAt.current === -1 ? list.length - 1 : Math.max(0, historyAt.current - 1);
      historyAt.current = at;
      return setText(list[at] ?? '');
    }
    if (key.downArrow && !e.value.includes('\n')) {
      const list = history.current;
      if (historyAt.current === -1) return;
      const at = historyAt.current + 1;
      historyAt.current = at >= list.length ? -1 : at;
      return setText(at >= list.length ? '' : (list[at] ?? ''));
    }
    if (key.leftArrow) return update((x) => ({ cursor: Math.max(0, x.cursor - 1) }));
    if (key.rightArrow) return update((x) => ({ cursor: Math.min(x.value.length, x.cursor + 1) }));
    if (key.home || (key.ctrl && ch === 'a')) return update(() => ({ cursor: 0 }));
    if (key.end || (key.ctrl && ch === 'e')) return update((x) => ({ cursor: x.value.length }));
    if (key.backspace || key.delete) {
      return update((x) => (x.cursor === 0 ? {} : { value: x.value.slice(0, x.cursor - 1) + x.value.slice(x.cursor), cursor: x.cursor - 1 }));
    }
    if (key.ctrl && ch === 'u') return setText('');
    if (key.escape && (chat.status.running || approvals.length)) return route('/stop');
    if (key.escape || key.tab || key.ctrl || !ch) return;
    // The one-key approval bar: with the input empty, y / s / n answer the newest request.
    const waiting = approvals.at(-1);
    if (waiting && !e.value && (ch === 'y' || ch === 's' || ch === 'n')) return route(`/approve ${waiting.approvalId} ${ch === 'y' ? 'once' : ch === 's' ? 'session' : 'deny'}`);
    // Text and Enter can arrive as one chunk (fast typing; a terminal that sends lines): one
    // carriage return at the end is Enter. Text with several lines (a paste) stays in the box.
    if (ch.length > 1 && ch.endsWith('\r') && !ch.slice(0, -1).includes('\r')) {
      insert(ch.slice(0, -1));
      const v = editRef.current.value;
      setText('');
      return route(v);
    }
    insert(ch.replace(/\r\n?/g, '\n'));
  });

  const subtitle = lost ? `✗ ${lost}` : logs.some((l) => l.level === 'error' && l.time > Date.now() - 60_000) ? '⚠ Error  (F4 for logs)' : chat.status.running ? '⟳ RUNNING' : '● IDLE';
  const shown = scroll ? chat.items.slice(0, chat.items.length - scroll) : chat.items;
  const bodyHeight = Math.max(8, rows - 4);

  return h(Box, { flexDirection: 'column', height: rows, width: columns },
    h(Box, { justifyContent: 'space-between', paddingX: 1 },
      h(Text, { color: THEME.accent, bold: true }, `OneAgento  ${info.where}`),
      h(Text, { color: lost ? THEME.error : chat.status.running ? THEME.warn : THEME.ok }, subtitle),
      h(Text, { color: THEME.dim }, clock.toLocaleTimeString([], { hour12: false }))),
    modal
      ? h(Modal, { kind: modal.kind, ...(modal.arg ? { arg: modal.arg } : {}), client, logs, height: bodyHeight, width: columns, close: () => setModal(undefined), print })
      : h(Box, { flexGrow: 1, height: bodyHeight },
        panel.shown ? h(SessionPanel, { sessions, ...(sessionRef.current ? { active: sessionRef.current } : {}), index: panel.index, focused: panel.focused, total: sessions.length }) : null,
        h(Box, { flexDirection: 'column', flexGrow: 3 },
          h(Box, { flexDirection: 'column', flexGrow: 1, justifyContent: 'flex-end', overflow: 'hidden', paddingX: 1 },
            ...shown.map((item, i) => h(Box, { key: i, flexShrink: 0, flexDirection: 'column' }, h(ItemView, { item, width: columns - 36 }))),
            scroll ? h(Text, { color: THEME.dim }, `… ${scroll} newer item(s) below (PageDown)`) : null),
          menu.length ? h(Box, { flexDirection: 'column', borderStyle: 'single', borderColor: THEME.dim, paddingX: 1 },
            ...menu.slice(0, 10).map((m, i) => h(Text, { key: m.label, inverse: i === Math.min(menuIndex, menu.length - 1), wrap: 'truncate' }, m.label))) : null,
          h(InputBox, { value: input, cursor, focused: !panel.focused }),
          // In the hint's place, so the layout keeps its height: the one-key approval bar.
          approvals.length && !input
            ? h(Text, { color: THEME.warn, wrap: 'truncate' }, ` ⚠ ${approvals.at(-1)?.tool} waits for approval:  y once · s session · n deny · /approve ${approvals.at(-1)?.approvalId} <instructions>`)
            : h(Text, { color: THEME.dim }, ` ${HINT}`)),
        columns >= 90 ? h(Sidebar, { status: chat.status, extras, logs, ...(sessionRef.current ? { sessionId: sessionRef.current } : {}) }) : null),
    h(Text, { color: THEME.dim, wrap: 'truncate' }, ' F2 clear · F3 help · F4 logs · F5 conversations · PgUp/PgDn scroll · Ctrl+C quit'));
}
