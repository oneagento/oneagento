#!/usr/bin/env node
// A stand-in for YouTube's public channel feeds on 127.0.0.1, for trying the social youtube
// source without waiting for a real channel to post.
//
//   node tools/dev/fake-youtube-feed.mjs [port=18780]
//
// - GET  /feeds/videos.xml?channel_id=UC…  the channel's videos, newest first, as YouTube's Atom
//   feed. Every channel starts with one video.
// - POST /add?channel_id=UC…&title=…        publishes a new video on that channel.
// Requests are logged.
import { createServer } from 'node:http';
import { URL } from 'node:url';
import process from 'node:process';

const port = Number(process.argv[2] ?? 18780);
const channels = new Map();
let n = 0;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const videosOf = (id) => {
  if (!channels.has(id)) channels.set(id, [{ id: `vid${String(++n).padStart(8, '0')}`, title: 'Channel trailer', at: new Date(Date.now() - 86_400_000).toISOString() }]);
  return channels.get(id);
};
const feed = (id) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Stand-in channel</title>
${videosOf(id).map((v) => ` <entry>
  <id>yt:video:${v.id}</id>
  <yt:videoId>${v.id}</yt:videoId>
  <yt:channelId>${id}</yt:channelId>
  <title>${esc(v.title)}</title>
  <author><name>Stand-in channel</name></author>
  <published>${v.at}</published>
  <media:group><media:title>${esc(v.title)}</media:title><media:description>${esc(v.title)} (stand-in video)</media:description></media:group>
 </entry>`).join('\n')}
</feed>
`;

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  const channel = url.searchParams.get('channel_id') ?? '';
  console.log(`${new Date().toISOString()} ${req.method} ${url.pathname}${url.search}`);
  if (req.method === 'GET' && url.pathname === '/feeds/videos.xml' && channel) {
    res.writeHead(200, { 'content-type': 'application/atom+xml; charset=UTF-8' }).end(feed(channel));
  } else if (req.method === 'POST' && url.pathname === '/add' && channel) {
    const video = { id: `vid${String(++n).padStart(8, '0')}`, title: url.searchParams.get('title') ?? `Video ${n}`, at: new Date().toISOString() };
    videosOf(channel).unshift(video);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(video));
  } else res.writeHead(404).end();
}).listen(port, '127.0.0.1', () => console.log(`stand-in YouTube feeds on http://127.0.0.1:${port}/feeds/videos.xml`));
