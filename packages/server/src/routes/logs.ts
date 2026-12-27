import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { LOGS } from '@oneagento/kernel';
import type { LogRecord } from '@oneagento/kernel';
import { HttpProblem, notFound } from '../http.ts';
import type { RouteModule } from '../http.ts';
import { LogFile, LogRecord as LogRecordSchema } from '../schemas.ts';

const ORDER = { debug: 10, info: 20, warn: 30, error: 40 } as const;

export function recentLogs(records: LogRecord[], q: { limit: number; level?: keyof typeof ORDER; contains?: string }): LogRecord[] {
  const min = q.level ? ORDER[q.level] : 0;
  const needle = q.contains?.toLowerCase();
  return records.filter((r) => ORDER[r.level] >= min && (!needle || JSON.stringify(r).toLowerCase().includes(needle))).slice(-q.limit);
}

export function listLogFiles(dir: string | undefined, ext: string): { name: string; size_bytes: number; modified_ts: number }[] {
  if (!dir) return [];
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(ext))
      .map((name) => {
        const st = statSync(join(dir, name));
        return { name, size_bytes: st.size, modified_ts: st.mtimeMs / 1000 };
      })
      .sort((a, b) => b.modified_ts - a.modified_ts);
  } catch {
    return [];
  }
}

/** The last `tail` lines of a conversation's log, parsed. Lines that are not JSON are kept as `raw`. */
export function sessionLog(dir: string | undefined, id: string, tail: number, event?: string): Record<string, unknown>[] {
  if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) throw new HttpProblem(400, 'Bad Request', 'invalid session id', { code: 'invalid' });
  const name = listLogFiles(dir, '.jsonl').find((f) => f.name === `${id}.jsonl` || f.name.endsWith(`${id}.jsonl`))?.name;
  if (!dir || !name) throw notFound('no log for that conversation');
  const lines = readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean);
  const parsed = lines.map((l) => {
    try {
      return JSON.parse(l) as Record<string, unknown>;
    } catch {
      return { raw: l, type: 'PARSE_ERROR' };
    }
  });
  const wanted = event?.toLowerCase();
  return parsed.filter((p) => !wanted || String(p.type ?? p.event ?? '').toLowerCase() === wanted).slice(-tail);
}

export const logRoutes: RouteModule = (router, services) => {
  router.add({
    method: 'GET', path: '/api/v2/logs', scope: 'logs:read', summary: 'Recent log lines kept in memory (secrets masked)', response: z.object({ logs: z.array(LogRecordSchema) }),
    query: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200), level: z.enum(['debug', 'info', 'warn', 'error']).optional(), contains: z.string().optional() }),
    handler: ({ query }) => ({ logs: recentLogs(services.get(LOGS).recent(), query) }),
  });
  router.add({
    method: 'GET', path: '/api/v2/logs/sessions', scope: 'logs:read', summary: 'Conversation log files, newest first', response: z.object({ files: z.array(LogFile) }),
    handler: () => ({ files: listLogFiles(services.get(LOGS).sessionsDir, '.jsonl') }),
  });
  router.add({
    method: 'GET', path: '/api/v2/logs/sessions/:id', scope: 'logs:read', summary: "The last lines of one conversation's log", errors: [404],
    response: z.object({ session_id: z.string(), logs: z.array(z.record(z.string(), z.unknown())) }),
    query: z.object({ tail: z.coerce.number().int().min(1).max(5000).default(200), event: z.string().optional() }),
    handler: ({ params, query }) => ({ session_id: params.id, logs: sessionLog(services.get(LOGS).sessionsDir, params.id ?? '', query.tail, query.event) }),
  });
};
