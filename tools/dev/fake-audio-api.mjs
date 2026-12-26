#!/usr/bin/env node
// A stand-in for the OpenAI audio API on 127.0.0.1, for trying the audio plugin without a paid
// provider.
//
//   node tools/dev/fake-audio-api.mjs [port=18779] [log-file]
//
// - POST /v1/audio/speech  {model, input, voice?, response_format?}: real speech made with the
//   macOS `say` command (voice = a `say -v` name, e.g. Samantha), converted by ffmpeg to the
//   format asked for (mp3, wav, opus, aac, flac). Without `say`, a one-second tone.
// - POST /v1/audio/transcriptions (multipart: file, model, ...): answers
//   {"text": "(stand-in transcript of <name>, <n> bytes)"}, so the request can be checked.
// Every request needs an `Authorization: Bearer …` header. Requests are logged (never the header).
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import process from 'node:process';

const { Request } = globalThis;

const port = Number(process.argv[2] ?? 18779);
const logFile = process.argv[3];
const log = (line) => {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  if (logFile) appendFileSync(logFile, `${text}\n`);
};

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 60_000 }, (err, _out, stderr) => (err ? reject(new Error(`${cmd}: ${String(stderr).trim() || err.message}`)) : resolve()));
});

const CODECS = { mp3: ['-c:a', 'libmp3lame', '-f', 'mp3'], wav: ['-c:a', 'pcm_s16le', '-f', 'wav'], opus: ['-c:a', 'libopus', '-f', 'ogg'], aac: ['-c:a', 'aac', '-f', 'adts'], flac: ['-c:a', 'flac', '-f', 'flac'] };
const TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac' };

async function speak(text, voice, format) {
  const dir = await mkdtemp(join(tmpdir(), 'fake-audio-'));
  try {
    const out = join(dir, `out.${format}`);
    let source = join(dir, 'speech.aiff');
    try {
      await writeFile(join(dir, 'text.txt'), text);
      await run('say', [...(voice ? ['-v', voice] : []), '-o', source, '-f', join(dir, 'text.txt')]);
    } catch (err) {
      log(`say unavailable (${err.message}); using a tone`);
      source = 'sine=frequency=440:duration=1';
      await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', source, ...CODECS[format], out]);
      return readFile(out);
    }
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', source, '-ac', '1', '-ar', '24000', ...CODECS[format], out]);
    return readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const body = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  const raw = await body(req);
  if (!/^Bearer \S+/.test(req.headers.authorization ?? '')) return json(res, 401, { error: { message: 'missing Authorization: Bearer' } });
  try {
    if (req.method === 'POST' && path === '/v1/audio/speech') {
      const b = JSON.parse(raw.toString('utf8'));
      const format = b.response_format ?? 'mp3';
      log(`POST speech ${JSON.stringify({ ...b, input: `${String(b.input).slice(0, 80)}${String(b.input).length > 80 ? '…' : ''}` })}`);
      if (!CODECS[format]) return json(res, 400, { error: { message: `response_format '${format}' is not supported` } });
      if (!b.input) return json(res, 400, { error: { message: 'input is required' } });
      const audio = await speak(String(b.input), b.voice, format);
      res.writeHead(200, { 'content-type': TYPES[format], 'content-length': audio.byteLength });
      return res.end(audio);
    }
    if (req.method === 'POST' && path === '/v1/audio/transcriptions') {
      const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] ?? '' }, body: raw }).formData();
      const file = form.get('file');
      const fields = Object.fromEntries([...form.entries()].filter(([k]) => k !== 'file'));
      log(`POST transcriptions ${JSON.stringify({ ...fields, file: file ? `${file.name} (${file.type}, ${file.size} bytes)` : null })}`);
      if (!file) return json(res, 400, { error: { message: 'file is required' } });
      return json(res, 200, { text: `(stand-in transcript of ${file.name}, ${file.size} bytes)` });
    }
    json(res, 404, { error: { message: `no route ${req.method} ${path}` } });
  } catch (err) {
    log(`error: ${err.message}`);
    json(res, 500, { error: { message: err.message } });
  }
}).listen(port, '127.0.0.1', () => log(`fake audio API on http://127.0.0.1:${port}/v1`));
