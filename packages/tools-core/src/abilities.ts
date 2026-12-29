import { CONFIG } from '@oneagento/config';
import type { Ability } from '@oneagento/engine';
import type { ServiceContainer } from '@oneagento/kernel';
import { KNOWLEDGE, MEMORY } from '@oneagento/memory';
import { allowedBases } from './memory-tools.ts';

const byMeaning = (s: ServiceContainer) => Boolean(s.get(CONFIG).get<Record<string, string> | undefined>('positions')?.embedding ?? (s.get(CONFIG).get<{ kind?: string }[] | undefined>('models') ?? []).find((m) => m.kind === 'embedding'));
const search = (s: ServiceContainer) => (byMeaning(s) ? 'It is searched by meaning and by words.' : 'It is searched by words only; a model with kind: embedding (under models) adds searching by meaning.');

/** How the agent remembers, for the person who asks: what is kept, for how long, and what this conversation may do. */
export function memoryAbility(s: ServiceContainer): Ability {
  return {
    title: 'Memory', about: 'you remember people from one conversation to the next.', component: 'plugin:memory', tools: ['memory_search', 'memory_save', 'history_search'],
    setup: 'set memory.enabled: true.',
    state: ({ principal, spec }) => {
      const config = s.get(CONFIG);
      if (!s.has(MEMORY) || !config.get<boolean>('memory.enabled')) return { on: false, always: 'Long-term memory is off: you know nothing from other conversations.', detail: 'Only this conversation is known to you; it is stored and can be continued, also after a restart.' };
      const mode = principal.memoryMode;
      if (mode === 'none') return { on: true, always: 'You may not use long-term memory in this conversation.', detail: 'This conversation may not use it (the agent\'s memory.mode or the role of the person).' };
      const days = config.get<number | undefined>('retention.conversation_days') ?? 0;
      const kept = config.get<{ save_summary: boolean; extract_facts: boolean } | undefined>('memory.from_summaries');
      const has = (group: string) => !spec.tools?.groups || spec.tools.groups.includes(group);
      return {
        on: true,
        ...(has('memory') ? { always: `Your memory: nothing is lost when a conversation ends. ${mode === 'read_only' ? '' : 'Facts saved with memory_save are there in all later conversations, for as long as nobody has them forgotten. '}All past conversations are stored too${days > 0 ? ` for ${days} days` : ''}, and history_search finds what was said in them, also what was not saved as a fact.` } : {}),
        detail: [
          mode === 'read_only' ? 'Here you may look things up, but save nothing.' : 'What you save with memory_save and keep "always" is kept for ALL later conversations, also after a restart, until somebody has it forgotten (memory_forget). With "this_conversation" it is kept for this one only and goes with it.',
          'Saved facts that fit are given to you with each message, and memory_search finds the others.',
          ...(kept?.save_summary || kept?.extract_facts ? [`When a long conversation is shortened, ${[...(kept.save_summary ? ['its summary'] : []), ...(kept.extract_facts ? ['lasting facts from it'] : [])].join(' and ')} are kept too.`] : []),
          `Past conversations are stored${days > 0 ? ` for ${days} days after their last use` : ' until they are deleted'}, and history_search finds what was said in them.`,
          'Everything is in the database of this instance, separate for each person.',
          search(s),
        ].join(' '),
      };
    },
  };
}

export function knowledgeAbility(s: ServiceContainer): Ability {
  return {
    title: 'Documents', about: 'you search folders of documents and answer from them, with the source.', component: 'plugin:memory', tools: ['knowledge_search'],
    state: ({ spec }) => {
      const all = s.tryGet(KNOWLEDGE)?.bases() ?? [];
      const mine = new Set(allowedBases(spec, all.map((b) => b.id)));
      const bases = all.filter((b) => mine.has(b.id));
      return bases.length ? { on: true, detail: `You may search: ${bases.map((b) => (b.description ? `${b.id} (${b.description})` : b.id)).join('; ')}. ${search(s)}` } : { on: false };
    },
    setup: 'put text or Markdown files into a folder, and set knowledge: { bases: [{ id: handbook, description: <what is in it>, sources: [knowledge/handbook], watch: true }] }. PDF and Word files have to be converted to text first.',
  };
}
