#!/usr/bin/env node
// A stand-in for OpenRouter's video API (POST /api/v1/videos, poll, download), for trying video
// generation without paying for it. Listens on 127.0.0.1 only. Each job reports in_progress for
// a few seconds, then completed; the video is a short clip made with ffmpeg (a plain MP4 header
// if ffmpeg is missing).
//
//   node tools/dev/fake-video-api.mjs [port=18778] [seconds-until-done=12] [log-file]
//
// Then, in agento.yaml:
//   providers: [{ id: localvid, type: openrouter, base_url: "http://127.0.0.1:18778/api/v1", api_key: "stand-in" }]
//   models: [{ id: vid, provider: localvid, model: stand-in-video, kind: video }]
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';

const port = Number(process.argv[2] ?? 18778);
const doneAfterMs = Number(process.argv[3] ?? 12) * 1000;
const logFile = process.argv[4];
const base = `http://127.0.0.1:${port}/api/v1`;

function makeClip() {
  try {
    const out = join(mkdtempSync(join(tmpdir(), 'fake-video-')), 'clip.mp4');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=12:duration=2', '-pix_fmt', 'yuv420p', out]);
    return readFileSync(out);
  } catch {
    return Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
  }
}
const clip = makeClip();
const jobs = new Map(); // id -> created at
let next = 1;

/** Request bodies are logged without pictures or videos. */
const shorten = (v) => (typeof v === 'string' ? (v.startsWith('data:') ? `[data url, ${v.length} chars]` : v) : Array.isArray(v) ? v.map(shorten) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x)])) : v);
const log = (line) => {
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
};
const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', base);
    if (!/^Bearer \S+/.test(req.headers.authorization ?? '')) return send(res, 401, { error: { message: 'missing key' } });
    if (req.method === 'POST' && url.pathname === '/api/v1/videos') {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { error: { message: 'body is not JSON' } });
      }
      if (!body.model || !body.prompt) return send(res, 400, { error: { message: 'model and prompt are required' } });
      const id = `vid_${next++}`;
      jobs.set(id, Date.now());
      log(`POST /videos ${JSON.stringify(shorten(body))} -> ${id}`);
      return send(res, 202, { id, polling_url: `${base}/videos/${id}`, status: 'pending' });
    }
    const m = url.pathname.match(/^\/api\/v1\/videos\/([^/]+)(\/content)?$/);
    if (req.method === 'GET' && m && jobs.has(m[1])) {
      const done = Date.now() - jobs.get(m[1]) >= doneAfterMs;
      if (m[2]) {
        log(`GET /videos/${m[1]}/content -> ${done ? `${clip.length} bytes` : '404'}`);
        return done ? send(res, 200, clip, 'video/mp4') : send(res, 404, { error: { message: 'not ready' } });
      }
      log(`GET /videos/${m[1]} -> ${done ? 'completed' : 'in_progress'}`);
      return send(res, 200, done
        ? { id: m[1], status: 'completed', unsigned_urls: [`${base}/videos/${m[1]}/content?index=0`] }
        : { id: m[1], status: 'in_progress', progress: Math.min(99, Math.round(((Date.now() - jobs.get(m[1])) / doneAfterMs) * 100)) });
    }
    send(res, 404, { error: { message: 'not found' } });
  });
}).listen(port, '127.0.0.1', () => log(`fake video API on ${base} (jobs finish after ${doneAfterMs / 1000} s; clip ${clip.length} bytes)`));
