import { hasScope } from '@oneagento/contracts';
import type { Principal } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { ApprovalChoice, DeliveryTarget } from './types.ts';

/** What a command may do to the chat it was typed in. */
export interface ChatControl {
  /** The conversation this chat is bound to for this speaker, if any. */
  current(): Promise<string | undefined>;
  /** Starts a fresh conversation and binds the chat to it. */
  startNew(): Promise<string>;
  /** Binds the chat to an existing conversation of the speaker. */
  bindTo(sessionId: string): Promise<void>;
  cancel(sessionId: string): Promise<boolean>;
}

/** Services commands use; each is optional, and a command whose service is missing says so. */
export interface CommandServices {
  redeemLinkCode?(code: string, channelType: string, platformRef: string): Promise<string | undefined>;
  continueAlert?(id: string, principal: Principal): Promise<{ sessionId: string; alreadyActioned: boolean }>;
  heartbeatNote?(text: string, principal: Principal, source: string): Promise<void>;
  resolveApproval?(approvalId: string, decision: ApprovalChoice, principal: Principal): Promise<void>;
  /** Whether this sender now speaks as the user their account was linked to: only an auth chain entry with `per_user` asks for links. */
  linksApply(channelType: string, platformRef: string, userId: string): Promise<boolean>;
}

export interface CommandContext {
  channelType: string;
  principal: Principal;
  target: DeliveryTarget;
  senderId: string;
  args: string;
  chat: ChatControl;
  services: CommandServices;
}

export interface ChatCommand {
  name: string;
  aliases?: string[];
  summary: string;
  /** Scopes the speaker needs; checked before the command runs (spec 10 note 4). */
  scopes?: string[];
  /** The one argument it takes, for platforms with a command menu (Discord). */
  arg?: { name: string; description: string };
  run(ctx: CommandContext): Promise<string>;
}

const unavailable = (what: string) => `${what} is not available on this instance.`;

const approvalCommand = (name: string, decision: ApprovalChoice): ChatCommand => ({
  name,
  arg: { name: 'approval_id', description: 'The id shown with the request' },
  summary: decision === 'deny' ? 'Deny a tool call waiting for approval' : 'Approve a tool call waiting for approval, once',
  scopes: ['chat:send'],
  async run({ args, principal, services }) {
    const id = args.trim();
    if (!id) return `Usage: /${name} <approval id>`;
    if (!services.resolveApproval) return unavailable('Approval');
    try {
      await services.resolveApproval(id, decision, principal);
      return decision === 'deny' ? '⛔ Denied.' : '✅ Approved.';
    } catch (err) {
      return describeError(err);
    }
  },
});

/** The commands every chat channel understands (architecture 08 §4, ADR 0015 §7). */
export const BUILTIN_COMMANDS: ChatCommand[] = [
  {
    name: 'new',
    summary: 'Start a new conversation',
    scopes: ['chat:send'],
    async run({ chat }) {
      await chat.startNew();
      return 'Started a new conversation.';
    },
  },
  {
    name: 'cancel',
    aliases: ['stop'],
    summary: 'Stop the answer being written',
    scopes: ['chat:send'],
    async run({ chat }) {
      const id = await chat.current();
      return id && (await chat.cancel(id)) ? 'Stopping.' : 'Nothing is running.';
    },
  },
  {
    name: 'link',
    arg: { name: 'code', description: 'The code from the web app (Settings → link a chat account)' },
    summary: 'Link this account to yours, with a code from the web app',
    async run({ args, channelType, senderId, services }) {
      const code = args.trim();
      if (!code) return 'Usage: /link <code>';
      if (!services.redeemLinkCode) return unavailable('Linking');
      const userId = await services.redeemLinkCode(code, channelType, senderId);
      if (!userId) return 'That link code is invalid, already used, or expired.';
      return (await services.linksApply(channelType, senderId, userId))
        ? '✓ This chat is now linked to your account.'
        : '✓ Linked. It takes effect once auth.authenticators has a channel_allowlist entry with per_user: true for you on this channel; until then an allowed chat speaks as the owner.';
    },
  },
  {
    name: 'continue',
    arg: { name: 'notification_id', description: 'The id at the end of the alert' },
    summary: 'Deal with an alert: continue in its incident conversation',
    scopes: ['chat:send', 'notifications:read'],
    async run({ args, principal, chat, services }) {
      const id = args.trim();
      if (!id) return 'Usage: /continue <notification_id>';
      if (!services.continueAlert) return unavailable('Alerts');
      try {
        const r = await services.continueAlert(id, principal);
        await chat.bindTo(r.sessionId);
        return r.alreadyActioned ? `Already actioned — resuming incident session ${r.sessionId}.` : 'Opening the incident; the agent is on it.';
      } catch (err) {
        return describeError(err);
      }
    },
  },
  {
    name: 'heartbeat',
    arg: { name: 'note', description: 'What the next check-in should look at' },
    summary: 'Leave a note for the next heartbeat check-in',
    scopes: ['scheduler:write'],
    async run({ args, principal, channelType, services }) {
      const text = args.trim();
      if (!text) return 'Usage: /heartbeat <note>';
      if (!services.heartbeatNote) return unavailable('The heartbeat');
      await services.heartbeatNote(text, principal, channelType);
      return '✓ Noted — heartbeat will see this on its next check-in.';
    },
  },
  {
    name: 'rebuild',
    aliases: ['refresh'],
    summary: 'Apply the latest settings',
    async run({ chat }) {
      // Settings apply live in this version; there is nothing to rebuild (spec 10 CH-035 wording kept where it fits).
      return (await chat.current()) ? '✓ Your next message uses the latest settings.' : 'No active session to rebuild yet — send a message first.';
    },
  },
  approvalCommand('approve', 'approve_once'),
  approvalCommand('deny', 'deny'),
];

export interface ParsedCommand {
  name: string;
  args: string;
}

/** `/name@bot args` → name and args; undefined when the text is not a command. */
export function parseCommand(text: string): ParsedCommand | undefined {
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: (m[1] ?? '').toLowerCase(), args: m[2] ?? '' } : undefined;
}

/** Finds and runs commands; unknown ones are left for the agent. */
export class CommandRouter {
  private readonly byName = new Map<string, ChatCommand>();
  readonly commands: ChatCommand[];

  constructor(commands: ChatCommand[] = BUILTIN_COMMANDS) {
    this.commands = commands;
    for (const c of commands) for (const n of [c.name, ...(c.aliases ?? [])]) this.byName.set(n, c);
  }

  find(name: string): ChatCommand | undefined {
    return name === 'help' || name === 'start' ? this.help : this.byName.get(name);
  }

  private readonly help: ChatCommand = {
    name: 'help',
    summary: 'List the commands',
    run: async ({ principal }) =>
      [
        'Send a message to talk to the agent. Commands:',
        ...this.commands.filter((c) => (c.scopes ?? []).every((s) => hasScope(principal, s))).map((c) => `/${c.name} — ${c.summary}`),
      ].join('\n'),
  };

  /** Runs a command for this speaker; refuses one their role does not allow. */
  async run(command: ChatCommand, ctx: CommandContext): Promise<string> {
    const missing = (command.scopes ?? []).filter((s) => !hasScope(ctx.principal, s));
    if (missing.length) return `You may not use /${command.name} (it needs ${missing.join(', ')}).`;
    return command.run(ctx);
  }
}
