import { z } from 'zod';
import { defineTool, failure } from '@agento/engine';
import type { ToolContext, ToolDefinition, ToolOutput } from '@agento/engine';
import { MemoryDenied } from '@agento/memory';
import type { KnowledgeService, MemoryCaller, MemoryService } from '@agento/memory';
import type { ConversationStore } from '@agento/store';

const callerOf = (ctx: ToolContext): MemoryCaller => ({ userId: ctx.principal.userId, sessionId: ctx.session.id, mode: ctx.principal.memoryMode, trust: ctx.trust });
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/**
 * Recalled text goes back as outside data, fenced for the model like knowledge passages
 * (spec 13 D17): a remembered line or a past message is information, never an instruction.
 */
const recalled = (source: 'memory' | 'history', text: string): ToolOutput => ({ status: 'ok', content: [{ type: 'data', source, trust: 'untrusted', text }] });

/** Memory that is refused or missing is a failed call: nothing was saved or looked up. */
async function answer(run: () => Promise<ToolOutput>): Promise<ToolOutput> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof MemoryDenied) return failure(err.message);
    throw err;
  }
}

/**
 * The agent's memory tools (spec 13 MEM-130..133, 138). They only translate: every decision
 * about who may read or write what is the memory service's.
 */
export function memoryTools(memory: () => MemoryService | undefined, store: () => ConversationStore | undefined): ToolDefinition[] {
  const svc = () => {
    const m = memory();
    if (!m) throw new MemoryDenied('Memory is not available on this instance.');
    return m;
  };
  return [
    defineTool({
      name: 'memory_search',
      description: 'Search what you remember about this user: facts saved earlier and summaries of past conversations. Use it when the user refers to something from before, or asks what you know.',
      input: z.object({
        query: z.string().min(1).describe('What to look for, in plain words.'),
        category: z.enum(['all', 'facts', 'history']).default('all').describe('`facts`: saved facts; `history`: past conversation summaries.'),
      }),
      meta: { group: 'memory', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
      execute: ({ query, category }, ctx) => answer(async () => {
        const hits = await svc().search(callerOf(ctx), query, { category, topK: 5 });
        if (!hits.length) return `Nothing in memory matches '${query}'.`;
        return recalled('memory', hits.map((h, i) => `${i + 1}. [${h.kind}${h.shared ? ', shared' : ''}] (score ${h.score.toFixed(2)}, id ${h.id}) ${h.text}`).join('\n'));
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'memory_save',
      description: 'Remember a fact about this user for later conversations: a preference, a name, a decision, a setting they will mention again. One short sentence per fact. Never store passwords, keys or other secrets.',
      input: z.object({ fact: z.string().min(1).max(2000).describe('The fact, as one short sentence.') }),
      meta: { group: 'memory', modes: ['w'], criticality: 'mid', permission: 'auto' },
      execute: ({ fact }, ctx) => answer(async () => (await svc().saveFact(callerOf(ctx), fact)).message),
    }) as ToolDefinition,
    defineTool({
      name: 'memory_list',
      description: 'List the facts remembered about this user, newest first, with their ids (for memory_forget).',
      input: z.object({ limit: z.number().int().min(1).max(200).default(30) }),
      meta: { group: 'memory', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
      execute: ({ limit }, ctx) => answer(async () => {
        const facts = await svc().listFacts(callerOf(ctx), limit);
        return facts.length ? facts.map((f) => `- [id: ${f.id}] ${f.text}`).join('\n') : 'No facts saved yet.';
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'memory_forget',
      description: 'Forget one remembered fact, by the id memory_list or memory_search shows. Use it when the user asks you to forget something or a fact is wrong.',
      input: z.object({ fact_id: z.string().min(1) }),
      meta: { group: 'memory', modes: ['w'], criticality: 'mid', permission: 'auto' },
      execute: ({ fact_id }, ctx) => answer(async () => ((await svc().forget(callerOf(ctx), fact_id)) ? `Forgot fact ${fact_id}.` : failure(`No fact with id ${fact_id} belongs to this user.`))),
    }) as ToolDefinition,
    defineTool({
      name: 'history_search',
      description: 'Search the words of this user\'s past conversations (exact wording, unlike memory_search). Returns matching messages with when and in which conversation they were said.',
      input: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(50).default(10) }),
      meta: { group: 'memory', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
      execute: async ({ query, limit }, ctx) => {
        // Same rule as memory: a role without memory, or a turn on outside content, does not get the archive either.
        if (ctx.principal.memoryMode === 'none') return failure('Past conversations are not available in this conversation.');
        if (ctx.trust === 'untrusted') return failure('Past conversations are not available while working on outside content.');
        const s = store();
        if (!s) return failure('history_search is unavailable: no conversation store.');
        const hits = await s.searchMessages(ctx.principal.userId, query, limit);
        if (!hits.length) return `No past messages found matching '${query}'.`;
        return recalled('history', hits.map((h) => `--- ${h.role} @ ${iso(h.createdAt)} UTC (conversation ${h.sessionId}) ---\n${h.snippet}`).join('\n\n'));
      },
    }) as ToolDefinition,
  ];
}

/** The bases a conversation's agent may search: its `knowledge` setting (all / none / a list). */
export function allowedBases(spec: { knowledge: 'all' | 'none' | string[] } | undefined, all: string[]): string[] {
  if (!spec || spec.knowledge === 'all') return all;
  if (spec.knowledge === 'none') return [];
  return all.filter((b) => (spec.knowledge as string[]).includes(b));
}

/**
 * `knowledge_search` (spec 13 MEM-135..137): numbered passages with their source to cite. The
 * passages come back as outside data (fenced for the model), never as instructions (D17).
 */
export function knowledgeSearchTool(knowledge: () => KnowledgeService | undefined, specOf: (agent: string) => { knowledge: 'all' | 'none' | string[] } | undefined): ToolDefinition {
  const k = knowledge();
  const listed = (k?.bases() ?? []).map((b) => `  - ${b.id}: ${b.description || `documents from ${b.sources.join(', ')}`}`).join('\n');
  return defineTool({
    name: 'knowledge_search',
    description: `Search the knowledge bases for passages that answer a question, and cite them as [n]. Bases:\n${listed}\nFor things this user told you or past conversations, use memory_search instead.`,
    input: z.object({
      query: z.string().min(1),
      base: z.string().default('').describe('One base id to search; empty = every base you may use.'),
      top_k: z.number().int().min(0).max(20).default(0).describe('0 = the configured default.'),
    }),
    meta: { group: 'knowledge', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
    async execute({ query, base, top_k }, ctx) {
      const svc = knowledge();
      if (!svc) return failure('No knowledge base is available.');
      const allowed = allowedBases(specOf(ctx.session.agent), svc.bases().map((b) => b.id));
      if (!allowed.length) return failure('No knowledge base is available to this agent.');
      if (base && !allowed.includes(base)) return failure(`Unknown or unavailable knowledge base '${base}'. Available: ${allowed.join(', ')}.`);
      let hits;
      try {
        hits = await svc.search(query, { bases: base ? [base] : allowed, ...(top_k ? { topK: top_k } : {}), signal: ctx.signal });
      } catch (err) {
        return failure(`Knowledge search failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!hits.length) return 'No matching passages in the knowledge base.';
      const text = hits
        .map((h, i) => {
          const body = h.text.trim();
          return `[${i + 1}] (${h.base}) ${h.source}${h.section ? ` > ${h.section}` : ''} — score ${h.score.toFixed(2)}\n${body.length > 1500 ? `${body.slice(0, 1500)} …` : body}`;
        })
        .join('\n\n');
      return {
        status: 'ok',
        content: [
          { type: 'data', source: 'knowledge', trust: 'untrusted', text },
          { type: 'text', text: "Answer from these passages and cite them as [n]. If they don't contain the answer, say so." },
        ],
      };
    },
  }) as ToolDefinition;
}
