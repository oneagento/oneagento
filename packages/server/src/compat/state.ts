import { CONFIG } from '@oneagento/config';
import type { Principal, Session } from '@oneagento/contracts';
import { AGENTS, TOOLS, computeToolView } from '@oneagento/engine';
import type { ServiceContainer } from '@oneagento/kernel';

/** Web-app conversations are bound to the tab's channel id under this surface. */
export const WEB_SURFACE = 'web';

/** Which conversations have a v1 socket open, for `/engine/sessions`. Presence comes from the shared registry (`presence.ts`). */
export class CompatState {
  private readonly open = new Map<string, Map<string, { channelId: string; since: string; send(frame: unknown): void }>>();

  attach(sessionId: string, connectionId: string, entry: { channelId: string; send(frame: unknown): void }): void {
    let m = this.open.get(sessionId);
    if (!m) this.open.set(sessionId, (m = new Map()));
    m.set(connectionId, { ...entry, since: new Date().toISOString() });
  }

  detach(sessionId: string, connectionId: string): void {
    const m = this.open.get(sessionId);
    if (!m?.delete(connectionId)) return;
    if (m.size === 0) this.open.delete(sessionId);
  }

  liveSessions(): string[] {
    return [...this.open.keys()];
  }
}

export function modelOf(services: ServiceContainer, session: Pick<Session, 'modelOverride'> | undefined): string | null {
  return session?.modelOverride ?? services.get(CONFIG).get<string | undefined>('positions.agent') ?? null;
}

export function toolNames(services: ServiceContainer, principal: Principal, agent?: string): string[] {
  const agents = services.get(AGENTS);
  const spec = agents.get(agent ?? agents.defaultId);
  return [...computeToolView(services.get(TOOLS), { spec, trust: principal.trust, principal, sessionKind: 'chat' }).permitted.keys()];
}
