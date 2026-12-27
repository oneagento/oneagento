import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature, SchemaRegistry } from '@oneagento/config';
import { hasScope } from '@oneagento/contracts';
import { ABILITIES, AGENTS, TOOLS, TURN_STAGES } from '@oneagento/engine';
import { token } from '@oneagento/kernel';
import type { ServiceContainer } from '@oneagento/kernel';
import { HTTP_ROUTES, HttpProblem } from '@oneagento/server';
import type { Router } from '@oneagento/server';
import { SELF_CONFIG_TOOLS, selfConfigTools } from './self-config.ts';
import { SkillLibrary, loadSkillTool, skillsStage } from './skills.ts';

export const SKILLS = token<SkillLibrary>('skills');

export function registerSkillsSchema(registry: SchemaRegistry): void {
  registry.section(
    'skills',
    z
      .object({
        enabled: z.boolean().default(true).meta(meta({ description: 'Offer the skills found in skills_dirs (load_skill, and their list in the system prompt).' })),
        skills_dirs: z.array(z.string()).default(['skills', '.agents/skills']).meta(meta({ description: 'Folders of skills (each skill a subfolder with SKILL.md); relative paths start at the instance folder.' })),
        always_inject: z.array(z.string()).default([]).meta(meta({ description: 'Skills whose full text is always in the system prompt.' })),
        prompt_skill_trigger: z.boolean().default(true).meta(meta({ description: 's/<skill> in a message loads that skill for the model. Turn off where messages come from other programs.' })),
        self_config_enabled: z.boolean().default(false).meta(meta({ mutableBy: 'operator', description: 'Let the agent change a few of its own settings (models, MCP servers); each change asks first unless listed below.' })),
        self_config_always_allow: z.array(z.enum(SELF_CONFIG_TOOLS)).default([]).meta(meta({ mutableBy: 'operator', description: 'Self-config tools that do not ask first.' })),
        self_config_secrets: z.array(z.string()).default([]).meta(meta({ mutableBy: 'operator', description: 'Secret names an MCP server added by the agent (add_mcp_client_live) may reference as ${secret:NAME}. Names starting AGENTO_ are always refused.' })),
      })
      .prefault({})
      .meta(meta({ impact: 'live', mutableBy: 'operator' })),
    'skills',
  );
}

interface SkillsConfig {
  enabled: boolean;
  skills_dirs: string[];
  always_inject: string[];
  prompt_skill_trigger: boolean;
  self_config_enabled: boolean;
  self_config_always_allow: string[];
}

/** v1 routes the web app uses: the Skills settings panel and the chat's "add self-config tools". */
export function skillsV1Routes(router: Router, services: ServiceContainer, selfConfigSessions: Set<string>): void {
  const view = () => services.get(CONFIG).get<SkillsConfig>('skills');
  router.add({ method: 'GET', path: '/config/skills', scope: 'config:read', summary: 'v1: skills and self-configuration settings', handler: view });
  router.add({
    method: 'PATCH', path: '/config/skills', scope: 'config:write:skills', summary: 'v1: change skills and self-configuration settings',
    body: z.object({
      enabled: z.boolean().optional(), skills_dirs: z.array(z.string()).optional(), always_inject: z.array(z.string()).optional(), prompt_skill_trigger: z.boolean().optional(),
      self_config_enabled: z.boolean().optional(), self_config_always_allow: z.array(z.string()).optional(),
    }),
    handler: ({ principal, body }) => {
      const ops = Object.entries(body).filter(([, v]) => v !== undefined).map(([k, value]) => ({ path: `skills.${k}`, value }));
      if (!ops.length) throw new HttpProblem(422, 'Unprocessable Content', 'nothing to change', { code: 'invalid' });
      const r = services.get(CONFIG).patch(ops, { kind: 'operator', id: principal.id, via: 'api' });
      if (r.rejected.length) throw new HttpProblem(422, 'Unprocessable Content', r.rejected.map((x) => `${x.path}: ${x.reason}`).join('; '), { code: 'rejected' });
      return { ok: true, change_impact: 'safe', config: view() };
    },
  });
  router.add({
    method: 'POST', path: '/engine/sessions/:sessionId/tools/self-config', scope: 'config:write', session: true,
    summary: 'v1: offer the self-config tools in this conversation only (until restart)',
    handler: ({ session, principal }) => {
      if (!hasScope(principal, 'config:write')) throw new HttpProblem(403, 'Forbidden', "this credential does not allow 'config:write'", { code: 'forbidden' });
      const already = services.get(CONFIG).get<boolean>('skills.self_config_enabled') || selfConfigSessions.has(session.id);
      selfConfigSessions.add(session.id);
      return { ok: true, session_id: session.id, tools_added: already ? [] : [...SELF_CONFIG_TOOLS] };
    },
  });
}

/**
 * Skills (spec 06 §4.12) and self-configuration (spec 07 §4.8). Skills are folders under the
 * instance (D-SKILLS-ROOT), watched for edits; self-config tools change settings through
 * ConfigService as the agent, with approval, within each setting's `mutableBy`.
 */
export function skillsFeature(options: { baseDir?: string } = {}): Feature {
  return {
    name: 'skills',
    schema: registerSkillsSchema,
    plugin: {
      name: 'skills',
      requires: ['engine', 'server'],
      setup(ctx) {
        const s = ctx.services;
        const selfConfigSessions = new Set<string>();
        s.provide(SKILLS, (c) => new SkillLibrary({
          baseDir: options.baseDir ?? process.cwd(), logger: ctx.logger,
          settings: () => {
            const k = c.get(CONFIG).get<SkillsConfig>('skills');
            return { enabled: k.enabled, dirs: k.skills_dirs, alwaysInject: k.always_inject, promptTrigger: k.prompt_skill_trigger };
          },
        }));
        ctx.register(ABILITIES, 'skills', {
          title: 'Skills', about: 'written instructions for a kind of work, which you load when they fit.',
          state: () => { const names = s.tryGet(SKILLS)?.all().map((x) => x.name) ?? []; return { on: names.length > 0, ...(names.length ? { detail: `Installed: ${names.join(', ')}.` } : {}) }; },
          setup: 'put a folder skills/<name>/SKILL.md, with name and description at its top, next to the settings file. No restart is needed.',
        });
        ctx.register(ABILITIES, 'self-config', {
          title: 'Changing your own settings', about: 'you switch models, turn tools on or add MCP servers when the owner asks, and ask for a yes each time.',
          state: ({ session }) => ({ on: s.get(CONFIG).get<boolean>('skills.self_config_enabled') || selfConfigSessions.has(session.id) }),
          setup: 'set skills.self_config_enabled: true. Text from outside could then try to talk you into a change, which is why it is off.',
        });
        ctx.register(TURN_STAGES, 'skills', skillsStage(() => s.tryGet(SKILLS)));
        ctx.register(HTTP_ROUTES, 'skills-compat-v1', (router, c) => {
          if (c.get(CONFIG).get<boolean>('server.compat_v1') === false) return;
          skillsV1Routes(router, c, selfConfigSessions);
        });
        ctx.onStart(async () => {
          const config = s.get(CONFIG);
          const registry = s.get(TOOLS);
          const library = s.get(SKILLS);
          for (const t of selfConfigTools({ config: () => config, sessions: selfConfigSessions })) registry.add(t, { source: 'builtin:self_config', priority: 25 });
          // load_skill exists while there is a skill to load.
          const syncTool = () => {
            registry.removeSource('builtin:skills');
            if (library.all().length) registry.add(loadSkillTool(() => s.tryGet(SKILLS), (id) => s.get(AGENTS).get(id)), { source: 'builtin:skills', priority: 15 });
            const n = library.all().length;
            const missing = library.current().alwaysInject.filter((name) => !library.all().some((x) => x.name === name));
            if (missing.length) ctx.diagnostics.degraded(`skills.always_inject names skills that do not exist: ${missing.join(', ')}`);
            else ctx.diagnostics.ok(n ? `${n} skill(s): ${library.all().map((x) => x.name).join(', ')}` : 'no skills found');
          };
          const rescan = async () => {
            await library.reload();
            library.watch(syncTool);
            syncTool();
          };
          await rescan().catch((err: unknown) => ctx.diagnostics.degraded(`skills could not be read: ${String(err)}`));
          config.subscribe('skills', () => void rescan().catch(() => undefined));
        });
        ctx.onStop(() => {
          s.tryGet(SKILLS)?.unwatch();
        });
      },
    },
  };
}
