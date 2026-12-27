// Live check of embeddings + hybrid search against a real instance folder:
//   node --env-file=.env packages/cli/scripts/live-rag.ts <instance folder>
// Stores a few notes in a scratch collection, searches by meaning and by words, then removes it.
import { createApp } from '../src/app.ts';
import { RAG } from '@oneagento/memory';

const root = process.argv[2];
if (!root) throw new Error('usage: live-rag.ts <instance folder>');
const app = await createApp({ root, mode: 'desktop', env: process.env, listen: false, logSink: () => undefined });
await app.check();
const rag = app.kernel.services.get(RAG);
const c = 'live_rag_check';
try {
  await rag.store.drop(c);
  const notes = [
    'The production database listens on port 5433.',
    'Deployments happen every Thursday afternoon.',
    'Our office cat is called Miso and likes the sunny window.',
    'The CI pipeline runs unit tests before every merge.',
    'Invoices are sent to the finance team at the end of each month.',
  ];
  for (const n of notes) await rag.ingestText(c, n);
  console.log('status', JSON.stringify(await rag.status(c)));
  for (const q of ['which weekday do we ship releases?', 'pet', 'port 5433', 'billing']) {
    const hits = await rag.search(c, q, { topK: 2 });
    console.log(`\n${q}`);
    for (const h of hits) console.log(`  ${h.score.toFixed(4)} (vec ${h.vectorScore}, text ${h.textScore})  ${h.text}`);
  }
} finally {
  await rag.store.drop(c);
  await app.stop();
}
