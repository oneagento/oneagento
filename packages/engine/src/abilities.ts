import { z } from 'zod';
import { hasScope } from '@oneagento/contracts';
import type { AgentSpec, Principal, Session } from '@oneagento/contracts';
import { describeError, registryKind } from '@oneagento/kernel';
import type { ComponentReport, RegistryEntry } from '@oneagento/kernel';
import { defineTool, failure } from './tools.ts';
import type { ToolDefinition } from './tools.ts';

/** Whether an ability is on, for the person and the agent that ask, and what there is to say about it. */
export interface AbilityState {
  on: boolean;
  detail?: string;
  /** One or two sentences the agent is told in every turn, for what models get wrong about themselves (memory). */
  always?: string;
}

/** Who asks, where, and with which agent. */
export interface AbilityView {
  session: Session;
  principal: Principal;
  spec: AgentSpec;
}

/**
 * Something this agent can do, also when it is switched off: what it is, whether it is on, and how the owner turns it on.
 * The agent reads it with `about_myself`, so that it neither denies nor invents an ability. Every part of OneAgento
 * describes itself, plugins too: `ctx.register(ABILITIES, 'my-plugin', { title, about, state, setup })`.
 */
export interface Ability {
  title: string;
  /** What it does for people, in a sentence or two. */
  about: string;
  state(view: AbilityView): Promise<AbilityState> | AbilityState;
  /** How the owner turns it on; told while it is off or has a problem. */
  setup?: string;
  /** Its tools. When it is on and this conversation has none of them, that is told too. */
  tools?: readonly string[];
  /** For running it, not for using it: told by `about_myself`, but left out of the list in every turn. */
  technical?: boolean;
  /** The diagnostics component that knows its problems. Default: the plugin that registered it. */
  component?: string;
}

export const ABILITIES = registryKind<Ability>('ability');

export const ABOUT_MYSELF = 'about_myself';

/** It names what is set up and what is broken, so it is for those who may see that anyway (`agento doctor`, `/health`). */
const SCOPE = 'diagnostics:read';

export interface AboutDeps {
  abilities(): readonly RegistryEntry<Ability>[];
  components(): readonly ComponentReport[];
  specOf(agent: string): AgentSpec;
  modelOf(spec: AgentSpec): string | undefined;
  /** The settings file, for the steps. */
  settingsFile?: string;
}

async function stateOf(a: Ability, view: AbilityView): Promise<AbilityState> {
  try {
    return await a.state(view);
  } catch (err) {
    return { on: false, detail: `Its state is unknown (${describeError(err)}).` };
  }
}

const inOrder = (entries: readonly RegistryEntry<Ability>[]) => [...entries].sort((x, y) => x.value.title.localeCompare(y.value.title));

/**
 * What the model is told about itself in every turn, for those who may know it. Small models do not look things up about
 * themselves, they guess: so the facts they get wrong are simply there.
 */
export async function abilitiesInBrief(entries: readonly RegistryEntry<Ability>[], view: AbilityView): Promise<string[]> {
  const out: string[] = [];
  const off: string[] = [];
  for (const { value: a } of inOrder(entries)) {
    const state = await stateOf(a, view);
    if (state.always) out.push(state.always);
    if (!state.on && !a.technical) off.push(a.title);
  }
  if (off.length) out.push(`You could also have these, but they are switched off or not connected: ${off.join('; ')}. Asked for one of them, say that it is possible once the owner sets it up, and give the steps from ${ABOUT_MYSELF}.`);
  return out;
}

/** `about_myself`: what this agent can do, what is available but off with the steps to turn it on, and how it remembers. */
export function aboutMyselfTool(deps: AboutDeps): ToolDefinition {
  return defineTool({
    name: ABOUT_MYSELF,
    description: 'Look up your own abilities: what is on, what you could do once the owner turns it on and the exact steps, what is broken, and how your memory works. Use it when you are asked what you can do or how you work, and before you say that something is not possible.',
    input: z.object({}),
    meta: { group: 'utility', modes: ['r'], criticality: 'low', permission: 'auto', core: true, idempotent: true },
    when: (_spec, view) => view.trust !== 'untrusted' && (!view.principal || hasScope(view.principal, SCOPE)),
    execute: async (_args, ctx) => {
      if (!hasScope(ctx.principal, SCOPE)) return failure('How this agent is set up is only for its owner.');
      const spec = deps.specOf(ctx.session.agent);
      const components = new Map(deps.components().map((c) => [c.component, c]));
      const on: string[] = [];
      const off: string[] = [];
      for (const { value: a, owner } of inOrder(deps.abilities())) {
        const state = await stateOf(a, { session: ctx.session, principal: ctx.principal, spec });
        const c = components.get(a.component ?? `plugin:${owner}`);
        const trouble = state.on && c && (c.status === 'failed' || c.status === 'degraded') ? `PROBLEM: ${c.summary}${c.fix ? `. Fix: ${c.fix.hint}` : ''}` : undefined;
        const missing = state.on && a.tools?.length && ctx.tools && !a.tools.some((t) => ctx.tools?.has(t)) ? 'It is on, but this conversation does not have its tools: the agent\'s `tools` setting or the rights of the person leave them out.' : undefined;
        const line = [`- ${a.title}: ${a.about}`, state.detail, trouble, missing, ...(a.setup && (!state.on || trouble) ? [`${state.on ? 'Setup' : 'To turn it on'}: ${a.setup}`] : [])].filter(Boolean).join(' ');
        (state.on ? on : off).push(line);
      }
      const model = deps.modelOf(spec);
      return [
        `You are the agent '${spec.id}' of a OneAgento instance${model ? `, answering with the model '${model}'` : ''}.`,
        '', '## On', ...(on.length ? on : ['- nothing beyond talking']),
        '', '## Available, but off', ...(off.length ? off : ['- nothing']),
        '',
        `Steps are for the owner, not for you: settings are in ${deps.settingsFile ?? 'agento.yaml'}, where a.b.c means c inside b inside a; commands run in a terminal, and the agent has to be restarted afterwards. Keys never belong in this chat. \`agento doctor\` checks the result.`,
        'Something that is in neither list may still come from an MCP server, a skill or a plugin. Do not promise more than this says.',
      ].join('\n');
    },
  }) as ToolDefinition;
}
