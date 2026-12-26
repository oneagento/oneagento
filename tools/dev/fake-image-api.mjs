#!/usr/bin/env node
// A stand-in for an OpenAI-style image API, for trying generate_image without spending money
// (by hand). POST /v1/images/generations answers {data:[{b64_json}]} with a
// 256x256 PNG of an orange disc on a blue background, whatever the prompt.
// Usage: node tools/dev/fake-image-api.mjs [port=18777] [log file]  (listens on 127.0.0.1 only)
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';
import { appendFileSync } from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
function png(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) {
    const i = y * (w * 3 + 1) + 1 + x * 3; const d = Math.hypot(x - w / 2, y - h / 2);
    const [r, g, b] = d < w / 4 ? [255, 140, 0] : [135, 206, 235]; raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const port = Number(process.argv[2] ?? 18777);
const log = process.argv[3];
createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    const line = `${req.method} ${req.url} auth=${req.headers.authorization ? 'yes' : 'no'} ${body}`;
    if (log) appendFileSync(log, `${line}\n`);
    else console.log(line);
    if (req.method !== 'POST' || req.url !== '/v1/images/generations') { res.writeHead(404); res.end('{"error":{"message":"not found"}}'); return; }
    const { n = 1 } = JSON.parse(body || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ created: Date.now(), data: Array.from({ length: n }, () => ({ b64_json: png(256, 256).toString('base64') })) }));
  });
}).listen(port, '127.0.0.1', () => console.log(`fake image API on http://127.0.0.1:${port}/v1`));
