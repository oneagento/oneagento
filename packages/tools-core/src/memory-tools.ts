import { z } from 'zod';
import { defineTool, failure } from '@oneagento/engine';
import type { ToolContext, ToolDefinition, ToolOutput } from '@oneagento/engine';
import { MemoryDenied } from '@oneagento/memory';
import type { KnowledgeNotice, KnowledgeService, MemoryCaller, MemoryService } from '@oneagento/memory';
import type { ConversationStore } from '@oneagento/store';

const callerOf = (ctx: ToolContext): MemoryCaller => ({ userId: ctx.principal.userId, sessionId: ctx.session.id, mode: ctx.principal.memoryMode, trust: ctx.trust });
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/**
 * Recalled text goes back as outside data, fenced for the model like knowledge passages
 * (spec 13 D17): a remembered line or a past message is information, never an instruction.
 */
const recalled = (source: 'memory' | 'history', text: string) => ({ status: 'ok', content: [{ type: 'data', source, trust: 'untrusted', text }] }) satisfies ToolOutput;

/** Said when a search that should go by meaning went by words, so that "nothing found" is not believed too soon. */
const WORDS_ONLY = 'Searching by meaning does not work at the moment, so this was found by matching words only. If it does not answer the question, search again with other words that may have been used (also in another language).';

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
export function memoryTools(
  memory: () => MemoryService | undefined, store: () => ConversationStore | undefined,
  /** The background task of this conversation that a text names, if any. */
  taskNamed: (sessionId: string, text: string) => { id: string; running: boolean } | undefined = () => undefined,
): ToolDefinition[] {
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
        let wordsOnly = false;
        const hits = await svc().search(callerOf(ctx), query, { category, topK: 5, onWordsOnly: () => (wordsOnly = true) });
        if (!hits.length) return `Nothing in memory matches '${query}'.${wordsOnly ? ` ${WORDS_ONLY}` : ''}`;
        const found = recalled('memory', hits.map((h, i) => `${i + 1}. [${h.kind}${h.shared ? ', shared' : ''}] (score ${h.score.toFixed(2)}, id ${h.id}) ${h.text}`).join('\n'));
        return wordsOnly ? { status: 'ok', content: [...found.content, { type: 'text', text: WORDS_ONLY }] } : found;
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'memory_save',
      description:
        'Remember something about this user. keep "always": a lasting fact for all later conversations (a preference, a name, a decision, a setting they will mention again). ' +
        'keep "this_conversation": what matters only here (how to answer in this conversation, what it works towards); it is given to you with each message here and goes with the conversation. ' +
        'One short sentence each. Not for errands: what to do when a running command ends belongs to that command, what to do at a certain time to a schedule. Never store passwords, keys or other secrets.',
      input: z.object({
        fact: z.string().min(1).max(2000).describe('What to remember, as one short sentence.'),
        keep: z.enum(['always', 'this_conversation']).describe('"always" only if it will still be true and useful in a different conversation next month.'),
      }),
      meta: { group: 'memory', modes: ['w'], criticality: 'mid', permission: 'auto' },
      approvalPolicy: ({ fact, keep }, ctx) => (keep === 'always' && memory()?.askFirst && !taskNamed(ctx.session.id, fact) ? 'ask' : 'skip'),
      execute: ({ fact, keep }, ctx) => answer(async () => {
        const task = taskNamed(ctx.session.id, fact);
        if (task) {
          return failure(task.running
            ? `Not saved: this is about the task ${task.id}, and would stay in memory after it has ended. Call when_command_done with task_id "${task.id}" and what to do then; you are given it back when the task ends.`
            : `Not saved: this is about the task ${task.id}, which has ended. If something is still to be done, do it now.`);
        }
        return (await (keep === 'always' ? svc().saveFact(callerOf(ctx), fact) : svc().saveNote(callerOf(ctx), fact))).message;
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'memory_list',
      description: 'List what is remembered: the facts about this user, newest first, and the notes of this conversation, with their ids (for memory_forget).',
      input: z.object({ limit: z.number().int().min(1).max(200).default(30) }),
      meta: { group: 'memory', modes: ['r'], criticality: 'low', permission: 'auto', idempotent: true },
      execute: ({ limit }, ctx) => answer(async () => {
        const facts = await svc().listFacts(callerOf(ctx), limit);
        const notes = await svc().listNotes(callerOf(ctx));
        const lines = (hits: typeof facts) => hits.map((f) => `- [id: ${f.id}] ${f.text}`).join('\n');
        const kept = facts.length ? lines(facts) : 'No facts saved yet.';
        return notes.length ? `${kept}\n\nOnly for this conversation:\n${lines(notes)}` : kept;
      }),
    }) as ToolDefinition,
    defineTool({
      name: 'memory_forget',
      description: 'Forget one remembered fact or note, by the id memory_list or memory_search shows. Use it when the user asks you to forget something or a fact is wrong.',
      input: z.object({ fact_id: z.string().min(1) }),
      meta: { group: 'memory', modes: ['w'], criticality: 'mid', permission: 'auto' },
      execute: ({ fact_id }, ctx) => answer(async () => ((await svc().forget(callerOf(ctx), fact_id)) ? `Forgot fact ${fact_id}.` : failure(`No fact with id ${fact_id} belongs to this user.`))),
    }) as ToolDefinition,
    defineTool({
      name: 'history_search',
      description: 'Search the words of this user\'s past conversations (exact wording, unlike memory_search). They are all stored, so this also finds what was never saved as a fact. Returns matching messages with when and in which conversation they were said.',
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

/** What the agent has to know about a search that may have missed something. No error texts: the reader may be a visitor. */
function noticeText(notices: readonly KnowledgeNotice[]): string {
  const of = (kind: KnowledgeNotice['kind']) => notices.filter((n) => n.kind === kind).map((n) => `'${n.base}'`).join(', ');
  const lines: string[] = [];
  if (of('failed')) lines.push(`Could not be searched because of a technical problem: ${of('failed')}.`);
  if (of('indexing')) lines.push(`Some documents are still being read in: ${of('indexing')}. They can be found in a while.`);
  if (of('unread')) lines.push(`Some documents could not be read in: ${of('unread')}.`);
  if (lines.length) lines.push('If the passages do not answer the question, say that not everything could be searched, not that the documents do not cover it.');
  if (of('words_only')) lines.push(WORDS_ONLY);
  return lines.join(' ');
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
      let found;
      try {
        found = await svc.find(query, { bases: base ? [base] : allowed, ...(top_k ? { topK: top_k } : {}), signal: ctx.signal });
      } catch (err) {
        return failure(`Knowledge search failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const { hits, notices } = found;
      const notice = noticeText(notices);
      if (!hits.length) {
        if (notices.some((n) => n.kind === 'failed')) return failure(`No passages found. ${notice}`);
        return `No matching passages in the knowledge base.${notice ? ` ${notice}` : ''}`;
      }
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
          ...(notice ? [{ type: 'text' as const, text: notice }] : []),
        ],
      };
    },
  }) as ToolDefinition;
}
