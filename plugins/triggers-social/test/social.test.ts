import { beforeEach, describe, expect, it } from 'vitest';
import { systemClock } from '@oneagento/contracts';
import type { Logger } from '@oneagento/kernel';

type LogRecordFields = Record<string, unknown>;
import { silentLogger } from '@oneagento/kernel';
import type { SourceContext, SourceDef } from '@oneagento/triggers';
import { MAX_BUFFERED, MAX_SEEN, Offline, RateLimited, WatchHub, instagramSource, redditSource, socialSource, twitterSource, watchSource, youtubeSource } from '../src/index.ts';
import type { SocialItem } from '../src/index.ts';

let now = 1_700_000_000_000;
let saved: unknown;
let secrets: Record<string, string>;
let logs: { level: string; msg: string; fields?: LogRecordFields }[];
let calls: { url: string; init: RequestInit }[];
let routes: [RegExp, (url: string, init: RequestInit) => Response | Promise<Response>][];

const logger: Logger = {
  ...silentLogger,
  info: (msg: string, fields?: LogRecordFields) => void logs.push({ level: 'info', msg, ...(fields ? { fields } : {}) }),
  warn: (msg: string, fields?: LogRecordFields) => void logs.push({ level: 'warn', msg, ...(fields ? { fields } : {}) }),
};

function ctx(withState = true): SourceContext {
  return {
    baseDir: '.',
    interpolate: (v) => {
      const missing: string[] = [];
      const value = v.replace(/\$\{secret:([A-Z0-9_]+)\}/g, (_m, name: string) => {
        if (secrets[name] === undefined) missing.push(name);
        return secrets[name] ?? '';
      });
      return { value, missing };
    },
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ url, init });
      const route = routes.find(([re]) => re.test(url));
      if (!route) throw new TypeError('fetch failed', { cause: new Error(`ECONNREFUSED ${url}`) });
      return route[1](url, init);
    }) as typeof fetch,
    logger,
    clock: { ...systemClock, now: () => now },
    ...(withState ? { state: { load: async () => saved, save: async (v: unknown) => void (saved = structuredClone(v)) } } : {}),
  };
}

function def(type: string, settings: Record<string, unknown>, name = 'feed'): SourceDef {
  return { name, type, enabled: true, pollIntervalMs: 60_000, settings, instructions: 'x', runAs: { userId: 'owner', role: 'operator' }, triggerOn: ['added'], maxEventsPerHour: 60 };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const added = (events: { change: { added: unknown[] } }[]) => events.flatMap((e) => e.change.added) as SocialItem[];

beforeEach(() => {
  now = 1_700_000_000_000;
  saved = undefined;
  secrets = {};
  logs = [];
  calls = [];
  routes = [];
});

describe('the social base (NTF-030–035)', () => {
  let items: SocialItem[];
  let fail: Error | undefined;
  const make = (settings: Record<string, unknown> = {}, withState = true) => socialSource(def('test', settings), ctx(withState), {
    fetch: async () => {
      if (fail) throw fail;
      return items;
    },
  });
  beforeEach(() => {
    items = [{ id: 'a', text: 'old one' }];
    fail = undefined;
  });

  it('takes a snapshot at start and reports only news, once, as one event per poll', async () => {
    const s = make();
    await s.start();
    expect(await s.poll()).toEqual([]);
    items = [{ id: 'c', text: 'third' }, { id: 'b', text: 'second' }, { id: 'a', text: 'old one' }];
    const events = await s.poll();
    expect(events).toEqual([{ source: 'feed', event: 'feed_event', change: { added: [{ id: 'c', text: 'third' }, { id: 'b', text: 'second' }], removed: [], changed: {} } }]);
    expect(await s.poll()).toEqual([]);
  });

  it('keywords filter what is reported without marking the rest seen', async () => {
    const s = make({ keywords: ['Outage'] });
    await s.start();
    items = [{ id: 'b', title: 'all fine' }, { id: 'c', title: 'an OUTAGE in eu' }];
    expect(added(await s.poll()).map((i) => i.id)).toEqual(['c']);
    expect(await s.poll()).toEqual([]);
    expect((saved as { seen: string[] }).seen).toEqual(['a', 'c']);
  });

  it('remembers what it saw across a restart (#28) and reports what came meanwhile', async () => {
    const first = make();
    await first.start();
    await first.stop();
    items = [{ id: 'b', text: 'while stopped' }, { id: 'a', text: 'old one' }];
    const second = make();
    await second.start();
    expect(added(await second.poll()).map((i) => i.id)).toEqual(['b']);
  });

  it('keeps at most 5,000 ids, forgetting the oldest consistently (D-4)', async () => {
    saved = { seen: Array.from({ length: MAX_SEEN }, (_v, i) => `old${i}`) };
    const s = make();
    await s.start();
    items = [{ id: 'new1' }, { id: 'new2' }];
    expect(added(await s.poll())).toHaveLength(2);
    const seen = (saved as { seen: string[] }).seen;
    expect(seen).toHaveLength(MAX_SEEN);
    expect(seen[0]).toBe('old2');
    expect(seen.slice(-2)).toEqual(['new1', 'new2']);
    // The forgotten ids would count as news again; the kept ones do not.
    items = [{ id: 'old1' }, { id: 'old2' }];
    expect(added(await s.poll()).map((i) => i.id)).toEqual(['old1']);
  });

  it('waits out a rate limit, and an offline platform for 30 s, logging the outage once', async () => {
    const s = make();
    await s.start();
    fail = new RateLimited(120);
    expect(await s.poll()).toEqual([]);
    fail = undefined;
    items = [{ id: 'b' }];
    now += 119_000;
    expect(await s.poll()).toEqual([]);
    expect(calls).toEqual([]);
    now += 2_000;
    expect(added(await s.poll()).map((i) => i.id)).toEqual(['b']);

    fail = new Offline('ECONNREFUSED');
    await s.poll();
    now += 31_000;
    await s.poll();
    expect(logs.filter((l) => l.msg.includes('offline'))).toHaveLength(1);
    fail = undefined;
    items = [{ id: 'c' }];
    now += 31_000;
    expect(added(await s.poll()).map((i) => i.id)).toEqual(['c']);
    expect(logs.some((l) => l.msg === 'social source is back online')).toBe(true);
  });

  it('a platform that is down at start is snapshotted at the first poll that reaches it', async () => {
    fail = new Offline('down');
    const s = make();
    await s.start();
    fail = undefined;
    items = [{ id: 'a' }, { id: 'b' }];
    now += 31_000;
    expect(await s.poll()).toEqual([]);
    items = [{ id: 'c' }, ...items];
    expect(added(await s.poll()).map((i) => i.id)).toEqual(['c']);
  });

  it('any other failure at start fails the start with its message', async () => {
    fail = new Error('HTTP 401 — invalid token');
    await expect(make().start()).rejects.toThrow('invalid token');
  });
});

describe('reddit', () => {
  beforeEach(() => {
    secrets = { REDDIT_CLIENT_ID: 'cid', REDDIT_CLIENT_SECRET: 'csecret' };
    routes.push([/access_token$/, () => json({ access_token: 'tok', expires_in: 3600 })]);
  });

  it('signs in as the app without a user and reports new posts', async () => {
    let posts = [{ kind: 't3', data: { name: 't3_1', title: 'Old', subreddit: 'node', author: 'a', permalink: '/r/node/1', selftext: '', created_utc: 1 } }];
    routes.push([/\/r\/node\/new/, () => json({ data: { children: posts } })]);
    const s = redditSource(def('reddit', { subreddits: ['node'] }), ctx());
    await s.start();
    const token = calls[0];
    expect(String(token?.init.body)).toBe('grant_type=client_credentials');
    expect(new Headers(token?.init.headers).get('authorization')).toBe(`Basic ${Buffer.from('cid:csecret').toString('base64')}`);
    posts = [{ kind: 't3', data: { name: 't3_2', title: 'Node 26 is out', subreddit: 'node', author: 'b', permalink: '/r/node/2', selftext: 'details', created_utc: 2 } }, ...posts];
    const [post] = added(await s.poll());
    expect(post).toMatchObject({ id: 't3_2', type: 'post', title: 'Node 26 is out', author: 'u/b', url: 'https://www.reddit.com/r/node/2' });
    expect(new Headers(calls.at(-1)?.init.headers).get('authorization')).toBe('Bearer tok');
    expect(calls.filter((c) => c.url.endsWith('access_token'))).toHaveLength(1);
  });

  it('with a username and password, also reads the unread inbox (never marking it read)', async () => {
    secrets = { ...secrets, REDDIT_USERNAME: 'me', REDDIT_PASSWORD: 'pw' };
    let unread: unknown[] = [];
    routes.push([/\/message\/unread/, () => json({ data: { children: unread } })]);
    const s = redditSource(def('reddit', {}), ctx());
    await s.start();
    expect(String(calls[0]?.init.body)).toBe('grant_type=password&username=me&password=pw');
    unread = [{ kind: 't4', data: { name: 't4_9', subject: 'hello', body: 'are you there?', author: 'c', created_utc: 3 } }];
    expect(added(await s.poll())).toMatchObject([{ id: 't4_9', type: 'inbox', subject: 'hello', text: 'are you there?' }]);
    expect(calls.every((c) => !c.url.includes('read_message'))).toBe(true);
  });

  it('names what is missing', () => {
    secrets = {};
    expect(() => redditSource(def('reddit', { subreddits: ['node'] }), ctx())).toThrow("source 'feed' (reddit): client_id uses secret(s) that are not set: REDDIT_CLIENT_ID (agento secrets set REDDIT_CLIENT_ID <value>)");
    secrets = { REDDIT_CLIENT_ID: 'cid', REDDIT_CLIENT_SECRET: 'csecret' };
    expect(() => redditSource(def('reddit', {}), ctx())).toThrow('has nothing to watch');
    expect(() => redditSource(def('reddit', { subreddits: ['r/node'] }), ctx())).toThrow("source 'feed' (reddit): subreddits.0: a subreddit name without r/");
  });

  it('HTTP 429 opens a 60 s window', async () => {
    routes.push([/\/r\/node\/new/, () => json({ data: { children: [] } })]);
    const s = redditSource(def('reddit', { subreddits: ['node'] }), ctx());
    await s.start();
    routes.unshift([/\/r\/node\/new/, () => new Response('slow down', { status: 429 })]);
    await s.poll();
    const n = calls.length;
    now += 59_000;
    await s.poll();
    expect(calls.length).toBe(n);
    expect(logs.find((l) => l.msg === 'social source is rate limited')?.fields).toMatchObject({ seconds: 60 });
  });
});

describe('youtube', () => {
  const feed = (ids: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Test Channel</title>
 ${ids.map((id) => `<entry>
  <id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId>
  <title>Video ${id} &amp; more</title>
  <author><name>Test Channel</name></author>
  <published>2026-12-17T10:00:00+00:00</published>
  <media:group><media:thumbnail url="https://i.ytimg.com/vi/${id}/hqdefault.jpg" width="480" height="360"/><media:description>About ${id}</media:description></media:group>
 </entry>`).join('\n')}
</feed>`;
  const CHANNEL = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';

  it('reads the channel\'s public feed, no key, and reports new videos', async () => {
    let ids = ['v1'];
    routes.push([/feeds\/videos\.xml/, () => new Response(feed(ids), { headers: { 'content-type': 'application/atom+xml' } })]);
    const s = youtubeSource(def('youtube', { channel_ids: [CHANNEL] }), ctx());
    await s.start();
    expect(calls[0]?.url).toBe(`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`);
    ids = ['v2', 'v1'];
    expect(added(await s.poll())).toEqual([{
      id: 'v2', type: 'video', channel_id: CHANNEL, channel: 'Test Channel', title: 'Video v2 & more', description: 'About v2',
      url: 'https://www.youtube.com/watch?v=v2', thumbnail: 'https://i.ytimg.com/vi/v2/hqdefault.jpg', timestamp: '2026-12-17T10:00:00+00:00',
    }]);
  });

  it('wants channel ids, not names, and says when one does not exist', async () => {
    expect(() => youtubeSource(def('youtube', { channel_ids: ['@somebody'] }), ctx())).toThrow('a channel id (UC…, 24 characters)');
    routes.push([/feeds/, () => new Response('', { status: 404 })]);
    await expect(youtubeSource(def('youtube', { channel_ids: [CHANNEL] }), ctx()).start()).rejects.toThrow(`YouTube has no channel '${CHANNEL}'`);
  });
});

describe('twitter (X)', () => {
  beforeEach(() => {
    secrets = { TWITTER_BEARER_TOKEN: 'bearer' };
    routes.push([/\/2\/users\/by\/username\/agento/, () => json({ data: { id: '42', username: 'agento' } })]);
  });

  it('looks the user up once and reports new mentions with their authors', async () => {
    let tweets: unknown[] = [];
    routes.push([/\/2\/users\/42\/mentions/, () => json({ data: tweets, includes: { users: [{ id: '7', username: 'fan' }] } })]);
    const s = twitterSource(def('twitter', { username: '@agento' }), ctx());
    await s.start();
    tweets = [{ id: '100', text: '@agento hello', author_id: '7', created_at: '2026-12-17T10:00:00Z' }];
    expect(added(await s.poll())).toEqual([{ id: '100', author: '@fan', text: '@agento hello', url: 'https://x.com/fan/status/100', timestamp: '2026-12-17T10:00:00Z' }]);
    expect(calls.every((c) => new Headers(c.init.headers).get('authorization') === 'Bearer bearer')).toBe(true);
    expect(calls.filter((c) => c.url.includes('/by/username/'))).toHaveLength(1);
  });

  it('waits until X\'s reset time after a 429', async () => {
    routes.push([/\/2\/tweets\/search\/recent/, () => json({ meta: { result_count: 0 } })]);
    const s = twitterSource(def('twitter', { query: 'agento -is:retweet' }), ctx());
    await s.start();
    expect(calls[0]?.url).toContain('query=agento%20-is%3Aretweet&max_results=10');
    routes.unshift([/search\/recent/, () => new Response('{}', { status: 429, headers: { 'x-rate-limit-reset': String(now / 1000 + 300) } })]);
    await s.poll();
    expect(logs.find((l) => l.msg === 'social source is rate limited')?.fields).toMatchObject({ seconds: 300 });
  });

  it('says what it needs', async () => {
    expect(() => twitterSource(def('twitter', {}), ctx())).toThrow('needs username (whose mentions) or query (a search)');
    routes.unshift([/\/by\/username\/nobody/, () => json({ errors: [{ detail: 'Could not find user with username: [nobody].' }] })]);
    await expect(twitterSource(def('twitter', { username: 'nobody' }), ctx()).start()).rejects.toThrow("X has no user 'nobody': Could not find user");
  });
});

describe('instagram and facebook pages', () => {
  beforeEach(() => {
    secrets = { META_ACCESS_TOKEN: 'meta-token' };
  });

  it('sends the token in the Authorization header, never the address (D-5)', async () => {
    let media: unknown[] = [];
    routes.push([/\/v21\.0\/1784\/media/, () => json({ data: media })]);
    routes.push([/\/v21\.0\/555\/posts/, () => json({ data: [] })]);
    const s = instagramSource(def('instagram', { ig_user_id: '1784', page_id: '555' }), ctx());
    await s.start();
    media = [{ id: 'm1', caption: 'new drop', media_type: 'IMAGE', permalink: 'https://instagram.com/p/1', timestamp: '2026-12-17T10:00:00+0000' }];
    expect(added(await s.poll())).toEqual([{ id: 'm1', type: 'instagram_media', media_type: 'IMAGE', caption: 'new drop', url: 'https://instagram.com/p/1', timestamp: '2026-12-17T10:00:00+0000' }]);
    expect(calls.every((c) => !c.url.includes('meta-token') && new Headers(c.init.headers).get('authorization') === 'Bearer meta-token')).toBe(true);
  });

  it('a Graph rate-limit error opens a window; other errors fail with Meta\'s words', async () => {
    routes.push([/\/posts/, () => json({ data: [] })]);
    const s = instagramSource(def('instagram', { page_id: '555' }), ctx());
    await s.start();
    routes.unshift([/\/posts/, () => json({ error: { message: 'Application request limit reached', code: 4 } }, 400)]);
    await s.poll();
    expect(logs.find((l) => l.msg === 'social source is rate limited')?.fields).toMatchObject({ seconds: 3600 });
    routes.unshift([/\/999\/posts/, () => json({ error: { message: 'Invalid OAuth access token', code: 190 } }, 400)]);
    await expect(instagramSource(def('instagram', { page_id: '999' }), ctx(false)).start()).rejects.toThrow('Invalid OAuth access token');
  });
});

describe('telegram and discord chats through the running bot (D-24)', () => {
  it('watches the listed chats while it runs and drains them as one event per poll', async () => {
    const hub = new WatchHub('telegram');
    const watcher = hub.watcher();
    const s = watchSource(hub, () => undefined)(def('telegram', { chat_ids: [-1001234, '555'], keywords: ['order'] }, 'shop'), ctx());
    expect(watcher.watches('-1001234')).toBe(false);
    await s.start();
    expect(watcher.watches('-1001234')).toBe(true);
    expect(watcher.watches('777')).toBe(false);
    const m = (id: string, text: string) => ({ channel: 'telegram', updateId: id, chatId: '-1001234', senderId: '9', senderName: 'Ann', isGroup: true, text, files: [], at: now });
    watcher.take(m('u1', 'new order #12'));
    watcher.take(m('u2', 'good morning'));
    watcher.take(m('u1', 'new order #12'));
    const events = await s.poll();
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('shop_event');
    expect(added(events)).toEqual([{ id: 'u1', type: 'message', channel: 'telegram', chat_id: '-1001234', author: 'Ann', author_id: '9', is_group: true, text: 'new order #12', timestamp: new Date(now).toISOString() }]);
    expect(await s.poll()).toEqual([]);
    expect(hub.chats()).toEqual(new Map([['-1001234', ['shop']], ['555', ['shop']]]));
    await s.stop();
    expect(watcher.watches('-1001234')).toBe(false);
  });

  it('keeps at most 500 waiting messages, and says when the bot is off', async () => {
    const hub = new WatchHub('discord');
    const s = watchSource(hub, () => 'the discord bot is off')(def('discord', { channel_ids: ['123'] }), ctx());
    await s.start();
    expect(logs.some((l) => l.msg.includes('reads messages through the discord bot, which is not running: the discord bot is off'))).toBe(true);
    for (let i = 0; i < MAX_BUFFERED + 5; i++) hub.watcher().take({ channel: 'discord', updateId: `m${i}`, chatId: '123', senderId: '1', isGroup: true, text: `n${i}`, files: [], at: now });
    const got = added(await s.poll());
    expect(got).toHaveLength(MAX_BUFFERED);
    expect(got[0]?.id).toBe('m5');
    expect(() => watchSource(hub, () => undefined)(def('discord', {}), ctx())).toThrow('list at least one id in channel_ids');
  });
});
