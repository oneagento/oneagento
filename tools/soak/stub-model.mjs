// A local OpenAI-compatible model for the soak: answers every chat call "Done.", streamed or not.
import { createServer } from 'node:http';
let calls = 0;
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (!req.url.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return; }
    calls++;
    const r = JSON.parse(body || '{}');
    const id = `cmpl-${calls}`;
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    if (r.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (o) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: r.model, ...o })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage });
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, object: 'chat.completion', created: 0, model: r.model, choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }], usage }));
    }
  });
}).listen(Number(process.env.PORT ?? 14190), '127.0.0.1');
