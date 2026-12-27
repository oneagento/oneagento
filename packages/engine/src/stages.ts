import type { AgentSpec, Message, ModelRef, Principal, Session, ToolSchema, ToolSelector, TrustLevel } from '@oneagento/contracts';
import { registryKind } from '@oneagento/kernel';
import type { RegistryEntry } from '@oneagento/kernel';

/** What a stage knows about the model call about to be made. */
export interface ModelCallContext {
  session: Session;
  spec: AgentSpec;
  model: ModelRef;
  /** The system prompt for this call (already in `messages`, first). */
  system: Message;
  tools: readonly ToolSchema[];
  principal: Principal;
  trust: TrustLevel;
  turnId: string;
  signal: AbortSignal;
}

export interface AfterTurnContext {
  session: Session;
  spec: AgentSpec;
  model: ModelRef;
  status: 'ok' | 'suspended';
  /** Who the turn ran for. */
  principal: Principal;
  trust: TrustLevel;
}

/**
 * A step in every turn (architecture 01 "pipeline(middleware)"). Stages run in `order`
 * (lower first; compaction is 100, the default is 500):
 *
 * - `beforeModelCall` may rewrite the messages sent to the model for this one call; the stored
 *   conversation is never changed. Compaction runs first because it may replace the window, so
 *   a stage that adds something should use an order above 100.
 * - `toolSelector` may narrow (never widen) the tools of the next model call.
 * - `afterTurn` runs after a turn that ended normally (answered, or waiting on a tool), inside
 *   the session's actor, after people were told the turn is done.
 *
 * Plugins add stages with `ctx.register(TURN_STAGES, name, stage)`. A stage that throws is
 * logged and skipped: it can never fail a turn.
 */
export interface TurnStage {
  order?: number;
  beforeModelCall?(messages: Message[], ctx: ModelCallContext): Promise<Message[]> | Message[];
  /**
   * Narrows the tools for the next model call (an active skill's `allowed-tools`).
   * `messages` are the stored ones since the latest user message. Undefined = no narrowing.
   */
  toolSelector?(ctx: { session: Session; spec: AgentSpec; messages: readonly Message[] }): Promise<ToolSelector | undefined> | ToolSelector | undefined;
  afterTurn?(ctx: AfterTurnContext): Promise<void> | void;
}

export const TURN_STAGES = registryKind<TurnStage>('turn-stage');

/**
 * Text a plugin adds to the system prompt of conversations on its surface (spec 04 RT-402),
 * e.g. how agent-to-agent conversations end. Same text on every call, so prompt caching holds.
 * Plugins add one with `ctx.register(PROMPT_SECTIONS, name, { surface, text })`.
 */
export interface PromptSection {
  surface: string;
  text: string;
}

export const PROMPT_SECTIONS = registryKind<PromptSection>('prompt-section');

/** The sections for a session's surface, in name order (stable). */
export function promptSectionsFor(entries: readonly RegistryEntry<PromptSection>[], surface: string | undefined): string[] {
  if (!surface) return [];
  return entries.filter((e) => e.value.surface === surface).sort((a, b) => a.name.localeCompare(b.name)).map((e) => e.value.text);
}

export interface NamedStage extends TurnStage {
  name: string;
}

/** Registry entries in run order (by `order`, then name, so the order is stable). */
export function orderStages(entries: readonly RegistryEntry<TurnStage>[]): NamedStage[] {
  return entries
    .map((e) => ({ ...e.value, name: e.name }))
    .sort((a, b) => (a.order ?? 500) - (b.order ?? 500) || a.name.localeCompare(b.name));
}
