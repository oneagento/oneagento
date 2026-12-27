import { z } from 'zod';
import { ToolSelector } from '@oneagento/contracts';
import type { Session } from '@oneagento/contracts';
import { AGENTS, HUB, TOOLS, computeToolView } from '@oneagento/engine';
import type { ServiceContainer } from '@oneagento/kernel';
import { CONVERSATIONS } from '@oneagento/store';
import type { RouteModule } from '../http.ts';
import { SessionTool, ToolInfo } from '../schemas.ts';

export function sessionTools(services: ServiceContainer, session: Session) {
  const agents = services.get(AGENTS);
  const registry = services.get(TOOLS);
  const spec = agents.get(session.agent);
  const all = computeToolView(registry, { spec, trust: 'trusted', sessionKind: session.kind });
  const on = computeToolView(registry, { spec, trust: 'trusted', sessionKind: session.kind, sessionId: session.id, sessionSelector: session.toolSelector });
  return [...all.permitted.values()].map((t) => ({
    name: t.name, description: t.description, group: t.meta.group, source: t.source, modes: t.meta.modes, criticality: t.meta.criticality,
    permission: t.meta.permission, enabled: on.permitted.has(t.name),
  }));
}

/** Applies `enable`/`disable` names to a selector's exclude list. */
export function toggled(selector: ToolSelector | undefined, change: { enable?: string[]; disable?: string[] }): ToolSelector {
  const exclude = new Set(selector?.exclude ?? []);
  for (const n of change.disable ?? []) exclude.add(n);
  for (const n of change.enable ?? []) exclude.delete(n);
  const { exclude: _old, ...rest } = selector ?? {};
  return exclude.size ? { ...rest, exclude: [...exclude].sort() } : rest;
}

/** Changes a conversation's tool selector through its actor, and waits until it is stored. */
export async function setSessionTools(services: ServiceContainer, sessionId: string, selector: ToolSelector): Promise<Session | undefined> {
  const hub = services.get(HUB);
  await hub.submit(sessionId, { t: 'set_tools', selector });
  await hub.idle(sessionId);
  return services.get(CONVERSATIONS).getSession(sessionId);
}

export const toolRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/tools', scope: 'config:read', summary: 'Every tool this instance knows, with its source and policy', response: z.object({ tools: z.array(ToolInfo.extend({ parameters: z.unknown().optional() })) }),
    handler: () => ({
      tools: services.get(TOOLS).list().map((t) => ({ name: t.name, description: t.description, source: t.source, ...t.meta, parameters: t.parameters })),
    }),
  });
  router.add({
    method: 'GET', path: '/api/v2/sessions/:sessionId/tools', scope: 'sessions:own', session: true, summary: "The conversation's tools and whether each is switched on", response: z.object({ selector: ToolSelector.nullable(), tools: z.array(SessionTool) }),
    handler: ({ session }) => ({ selector: session.toolSelector ?? null, tools: sessionTools(services, session) }),
  });
  router.add({
    method: 'PATCH', path: '/api/v2/sessions/:sessionId/tools', scope: 'sessions:tools', session: true,
    summary: 'Switch tools off or on for this conversation only (or replace its whole selector)', response: z.object({ selector: ToolSelector.nullable(), tools: z.array(SessionTool) }),
    body: z.object({ enable: z.array(z.string().max(200)).max(500).optional(), disable: z.array(z.string().max(200)).max(500).optional(), selector: ToolSelector.optional() }),
    handler: async ({ session, body }) => {
      const selector = body.selector ?? toggled(session.toolSelector, body);
      const updated = (await setSessionTools(services, session.id, selector)) ?? session;
      return { selector: updated.toolSelector ?? null, tools: sessionTools(services, updated) };
    },
  });
};
