import type { TuiClient } from './client.ts';
import type { ChatItem } from './state.ts';
import { THEME_NAMES, isTheme } from './theme.ts';
import type { ThemeName } from './theme.ts';

export type ModalKind = 'help' | 'logs' | 'history' | 'env' | 'config';

/** What a slash command may do to the app. */
export interface Controller {
  client: TuiClient;
  sessionId(): string | undefined;
  running(): boolean;
  print(item: ChatItem): void;
  open(modal: ModalKind, arg?: string): void;
  toggleSessions(): void;
  setTheme(name: ThemeName): void;
  /** Leaves the current conversation; the next message starts a new one (titled `purpose`). */
  newSession(purpose?: string): void;
  clear(): void;
  quit(): void;
  /** Sends text as a message to the current conversation. */
  submit(text: string): Promise<void>;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  /** What the argument is; such commands fill `/name ` in the menu instead of running. */
  args?: string;
  /** Whether the argument is required. */
  required?: boolean;
  summary: string;
  run(c: Controller, args: string): Promise<void> | void;
}

const ok = (text: string): ChatItem => ({ k: 'info', tone: 'ok', text });
const bad = (text: string): ChatItem => ({ k: 'info', tone: 'error', text });
const plain = (text: string): ChatItem => ({ k: 'info', tone: 'plain', text });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const enc = encodeURIComponent;

interface Model { id: string; kind?: string; provider?: string; model?: string }

/** The slash commands (spec 01 CLI-205, against this agent's API). */
export const COMMANDS: SlashCommand[] = [
  { name: 'help', summary: 'Keys and commands', run: (c) => c.open('help') },
  { name: 'new', args: 'purpose', summary: 'Start a new conversation (the next message starts it)', run: (c, a) => c.newSession(a.trim() || undefined) },
  { name: 'sessions', summary: 'Show or hide your conversations (F5)', run: (c) => c.toggleSessions() },
  {
    name: 'theme', args: THEME_NAMES.join(' | '), required: true, summary: 'Other colours, until you quit (`agento tui --theme` or AGENTO_TUI_THEME to start with them)',
    run(c, a) {
      const name = a.trim();
      if (!isTheme(name)) return c.print(bad(`No theme '${name}'. There are: ${THEME_NAMES.join(', ')}.`));
      c.setTheme(name);
      c.print(ok(`Theme: ${name}.`));
    },
  },
  { name: 'history', summary: 'Browse stored conversations: messages, stats, raw', run: (c) => c.open('history') },
  {
    name: 'stop', aliases: ['cancel'], summary: 'Stop the answer being written (Esc)',
    async run(c) {
      const id = c.sessionId();
      c.print(id && (await c.client.cancel(id)) ? plain('Stopping…') : plain('Nothing is running.'));
    },
  },
  {
    name: 'model', args: 'model id', required: true, summary: 'Use another model for this conversation (`/model default` goes back)',
    async run(c, a) {
      const id = c.sessionId();
      if (!id) return c.print(bad('No conversation yet: send a message first, then switch its model.'));
      const want = a.trim();
      try {
        await c.client.call('PUT', `/api/v2/sessions/${enc(id)}/model`, { modelId: want === 'default' ? null : want });
      } catch (err) {
        c.print(bad(message(err)));
      }
    },
  },
  {
    name: 'models', summary: 'The configured models and which one each job uses',
    async run(c) {
      const [{ items }, { positions }] = await Promise.all([c.client.get<{ items: Model[] }>('/api/v2/registries/models'), c.client.get<{ positions: Record<string, string> }>('/api/v2/registries/positions')]);
      const used = (id: string) => Object.entries(positions).filter(([, m]) => m === id).map(([p]) => p);
      c.print(plain(items.length ? ['Models:', ...items.map((m) => `  ${m.id}  ${m.kind ?? 'chat'}  ${m.provider ?? ''}/${m.model ?? ''}${used(m.id).length ? `  ← ${used(m.id).join(', ')}` : ''}`)].join('\n') : 'No models are configured.'));
    },
  },
  {
    name: 'compact', args: 'focus', summary: 'Compact the conversation now (optional: what the summary must keep)',
    async run(c, a) {
      const id = c.sessionId();
      if (!id) return c.print(bad('No conversation yet.'));
      if (c.running()) c.print(plain('Compaction queued — it runs when the current turn finishes.'));
      try {
        const r = await c.client.call<{ status: string; reason?: string; tokensBefore?: number; tokensAfter?: number; messagesRemoved?: number }>('POST', `/api/v2/sessions/${enc(id)}/compact`, a.trim() ? { instructions: a.trim() } : {});
        if (r.status === 'completed') c.print(ok(`✓ Compacted ${r.messagesRemoved ?? 0} message(s); ~${Math.round(r.tokensBefore ?? 0)} → ~${Math.round(r.tokensAfter ?? 0)} tokens.`));
        else c.print(plain(`Compaction ${r.status}${r.reason ? `: ${r.reason}` : ''}.`));
      } catch (err) {
        c.print(bad(message(err)));
      }
    },
  },
  {
    name: 'rebuild', aliases: ['refresh'], summary: 'Apply the latest settings to this conversation',
    run: (c) => c.print(c.sessionId() ? ok('✓ Settings apply live: your next message uses the latest ones.') : bad('No active session to rebuild yet — send a message first.')),
  },
  {
    name: 'approve', args: 'id once|session|deny|instructions', required: true, summary: 'Answer a tool call waiting for approval',
    async run(c, a) {
      const [id, ...rest] = a.trim().split(/\s+/);
      const answer = rest.join(' ');
      if (!id || !answer) return c.print(plain('Usage: /approve <id> once|session|deny|<instructions>'));
      const decision = answer === 'once' ? 'approve_once' : answer === 'session' ? 'approve_session' : 'deny';
      try {
        await c.client.approve(id, decision);
        c.print(ok(`✓ Approval ${id} resolved: ${decision === 'deny' && answer !== 'deny' ? 'denied, with your instructions' : decision.replace('_', ' ')}`));
        // Python passed other text to the tool as instructions; here the call is refused and the text is your next message.
        if (decision === 'deny' && answer !== 'deny') await c.submit(answer);
      } catch (err) {
        c.print(bad(message(err)));
      }
    },
  },
  {
    name: 'heartbeat', args: 'note', required: true, summary: 'Leave a note for the next heartbeat check-in',
    async run(c, a) {
      if (!a.trim()) return c.print(plain('Usage: /heartbeat <note>'));
      try {
        await c.client.call('POST', '/api/v2/heartbeat/notes', { text: a.trim() });
        c.print(ok('✓ Noted — heartbeat will see this on its next check-in.'));
      } catch (err) {
        c.print(bad(message(err)));
      }
    },
  },
  {
    name: 'mcp', summary: 'MCP servers and workers: state and tools',
    async run(c) {
      const { clients } = await c.client.get<{ clients: { id: string; kind: string; enabled: boolean; state: string; tools: string[] }[] }>('/api/v2/mcp/clients');
      c.print(plain(clients.length ? ['MCP servers:', ...clients.map((m) => `  ${m.kind === 'worker' ? '[Worker]' : '[MCP]'} ${m.id}  ${m.enabled ? m.state : 'disabled'}  ${m.tools.length} tool(s)`)].join('\n') + '\nTurn one on or off with /config mcp_clients.' : 'No MCP servers are configured (/config mcp_clients).'));
    },
  },
  { name: 'config', args: 'section', summary: 'View and change settings (e.g. /config agents)', run: (c, a) => c.open('config', a.trim() || undefined) },
  { name: 'env', summary: 'Secrets: which are set or missing; set or delete them', run: (c) => c.open('env') },
  { name: 'logs', summary: 'Warnings and errors, conversation logs (F4)', run: (c) => c.open('logs') },
  { name: 'clear', summary: 'Clear the chat log (F2)', run: (c) => c.clear() },
  { name: 'quit', aliases: ['exit'], summary: 'Quit (Ctrl+C)', run: (c) => c.quit() },
];

export function findCommand(name: string): SlashCommand | undefined {
  const n = name.toLowerCase();
  return COMMANDS.find((c) => c.name === n || c.aliases?.includes(n));
}

/** Runs typed `/text`; unknown commands say so (CLI-203). */
export async function runSlash(c: Controller, text: string): Promise<void> {
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim());
  const command = m ? findCommand(m[1] ?? '') : undefined;
  if (!m || !command) {
    c.print(bad(`Unknown command: ${m ? `/${m[1] ?? ''}` : text}. Try /help.`));
    return;
  }
  try {
    await command.run(c, m[2] ?? '');
  } catch (err) {
    c.print(bad(`/${command.name}: ${message(err)}`));
  }
}

export interface MenuEntry {
  label: string;
  /** What accepting it puts in the input; undefined runs `run` instead. */
  fill?: string;
  run?: string;
}

export interface PendingApproval { approvalId: string; tool: string }

/**
 * The slash menu (CLI-204): open while the input is `/` or `/word` (no space), listing commands
 * whose name starts with the word; `/approve <prefix>` lists matching pending approvals.
 */
export function menuFor(input: string, approvals: readonly PendingApproval[] = []): MenuEntry[] {
  const a = /^\/approve (\S*)$/i.exec(input);
  if (a) {
    const prefix = a[1] ?? '';
    return approvals.filter((p) => p.approvalId.startsWith(prefix)).map((p) => ({ label: `${p.approvalId} · ${p.tool}`, fill: `/approve ${p.approvalId} ` }));
  }
  const m = /^\/(\w*)$/.exec(input);
  if (!m) return [];
  const word = (m[1] ?? '').toLowerCase();
  return COMMANDS.filter((c) => c.name.startsWith(word)).map((c) => ({
    label: `/${c.name}${c.args ? ` <${c.args}>` : ''} — ${c.summary}`,
    ...(c.args ? { fill: `/${c.name} ` } : { run: `/${c.name}` }),
  }));
}
