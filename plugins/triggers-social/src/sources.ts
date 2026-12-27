import { z } from 'zod';
import type { PolledSource, SourceContext, SourceDef } from '@oneagento/triggers';
import { RateLimited, call, cut, jsonOf, secretValue, settingsOf, socialSource } from './social.ts';
import type { SocialItem } from './social.ts';

const common = {
  keywords: z.array(z.string()).default([]),
  max_results: z.number().int().min(1).max(100).default(10),
};

// ── Reddit (NTF-041) ─────────────────────────────────────────────────────────

const RedditSettings = z.looseObject({
  ...common,
  subreddits: z.array(z.string().regex(/^[A-Za-z0-9_]{2,21}$/, 'a subreddit name without r/')).default([]),
  include_inbox: z.boolean().default(true),
  client_id: z.string().default('${secret:REDDIT_CLIENT_ID}'),
  client_secret: z.string().default('${secret:REDDIT_CLIENT_SECRET}'),
  username: z.string().default('${secret:REDDIT_USERNAME}'),
  password: z.string().default('${secret:REDDIT_PASSWORD}'),
  api_base: z.string().url().default('https://oauth.reddit.com'),
  token_url: z.string().url().default('https://www.reddit.com/api/v1/access_token'),
});

interface RedditThing { kind: string; data: Record<string, unknown> }

/**
 * New posts in `subreddits` and, signed in as a user, unread inbox messages (never marked read).
 * A Reddit "script" app: client id and secret are required; without a username and password it
 * signs in as the app alone (posts only). Python needed all four.
 */
export function redditSource(def: SourceDef, ctx: SourceContext): PolledSource {
  const s = settingsOf(def, RedditSettings);
  const id = secretValue(ctx, def, 'client_id', s.client_id, true) ?? '';
  const secret = secretValue(ctx, def, 'client_secret', s.client_secret, true) ?? '';
  const user = secretValue(ctx, def, 'username', s.username, false);
  const pass = user ? secretValue(ctx, def, 'password', s.password, false) : undefined;
  if (!s.subreddits.length && !(s.include_inbox && user && pass)) throw new Error(`source '${def.name}' (reddit) has nothing to watch: list subreddits, or set username and password for the inbox`);
  const agent = `agento/1.0${user ? ` (by u/${user})` : ''}`;
  let token: { value: string; until: number } | undefined;

  const signIn = async (): Promise<string> => {
    if (token && token.until > ctx.clock.now()) return token.value;
    const body = new URLSearchParams(user && pass ? { grant_type: 'password', username: user, password: pass } : { grant_type: 'client_credentials' });
    const res = await call(ctx, s.token_url, { method: 'POST', body, headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'user-agent': agent, 'content-type': 'application/x-www-form-urlencoded' } });
    const j = await jsonOf<{ access_token?: string; expires_in?: number; error?: string }>(res, 'Reddit sign-in');
    if (!j.access_token) throw new Error(`Reddit sign-in failed: ${j.error ?? 'no access token'}`);
    token = { value: j.access_token, until: ctx.clock.now() + Math.max(60, (j.expires_in ?? 3600) - 60) * 1000 };
    return token.value;
  };
  const get = async (path: string): Promise<RedditThing[]> => {
    const res = await call(ctx, `${s.api_base}${path}`, { headers: { authorization: `Bearer ${await signIn()}`, 'user-agent': agent }, rateLimitS: 60 });
    if (res.status === 401) token = undefined;
    const j = await jsonOf<{ data?: { children?: RedditThing[] } }>(res, `Reddit ${path.split('?')[0]}`);
    return j.data?.children ?? [];
  };
  const author = (d: Record<string, unknown>) => (d.author ? `u/${String(d.author)}` : 'u/[deleted]');

  return socialSource(def, ctx, {
    start: async () => void (await signIn()),
    async fetch() {
      const out: SocialItem[] = [];
      for (const sub of s.subreddits) {
        for (const { data: d } of await get(`/r/${sub}/new?limit=${s.max_results}&raw_json=1`)) {
          out.push({
            id: String(d.name ?? d.id), type: 'post', subreddit: String(d.subreddit ?? sub), author: author(d), title: String(d.title ?? ''),
            text: cut(d.selftext, 500), url: `https://www.reddit.com${String(d.permalink ?? '')}`, score: d.score, timestamp: d.created_utc,
          });
        }
      }
      if (s.include_inbox && user && pass) {
        for (const { data: d } of await get('/message/unread?limit=25&raw_json=1')) {
          out.push({ id: String(d.name ?? d.id), type: 'inbox', author: author(d), subject: String(d.subject ?? ''), text: cut(d.body, 500), url: d.context ? `https://www.reddit.com${String(d.context)}` : undefined, timestamp: d.created_utc });
        }
      }
      return out;
    },
  });
}

// ── YouTube (NTF-044) ────────────────────────────────────────────────────────

const YoutubeSettings = z.looseObject({
  ...common,
  max_results: z.number().int().min(1).max(15).default(5),
  channel_ids: z.array(z.string().regex(/^UC[A-Za-z0-9_-]{22}$/, 'a channel id (UC…, 24 characters)')).default([]).refine((ids) => ids.length > 0, 'list at least one channel id'),
  feed_base: z.string().url().default('https://www.youtube.com/feeds/videos.xml'),
});

const tag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decodeXml(m[1] ?? '') : '';
};
const attr = (xml: string, name: string, a: string) => new RegExp(`<${name}\\b[^>]*\\s${a}="([^"]*)"`).exec(xml)?.[1];
function decodeXml(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&').trim();
}

/**
 * New videos of `channel_ids`, from each channel's public feed. Python used the Data API search
 * (an API key, 100 quota units a call); the feed needs no key and costs nothing.
 */
export function youtubeSource(def: SourceDef, ctx: SourceContext): PolledSource {
  const s = settingsOf(def, YoutubeSettings);
  return socialSource(def, ctx, {
    async fetch() {
      const out: SocialItem[] = [];
      for (const channel of s.channel_ids) {
        const res = await call(ctx, `${s.feed_base}?channel_id=${channel}`, { rateLimitS: 3600 });
        const xml = await res.text();
        if (res.status === 404) throw new Error(`YouTube has no channel '${channel}'`);
        if (!res.ok) throw new Error(`YouTube feed for ${channel}: HTTP ${res.status}`);
        const name = tag(xml.split('<entry>')[0] ?? '', 'title');
        for (const entry of xml.split('<entry>').slice(1, 1 + s.max_results)) {
          const video = tag(entry, 'yt:videoId');
          if (!video) continue;
          out.push({
            id: video, type: 'video', channel_id: channel, channel: tag(entry, 'name') || name, title: tag(entry, 'title'), description: cut(tag(entry, 'media:description'), 300),
            url: `https://www.youtube.com/watch?v=${video}`, thumbnail: attr(entry, 'media:thumbnail', 'url'), timestamp: tag(entry, 'published'),
          });
        }
      }
      return out;
    },
  });
}

// ── X / Twitter (NTF-040) ────────────────────────────────────────────────────

const TwitterSettings = z.looseObject({
  ...common,
  bearer_token: z.string().default('${secret:TWITTER_BEARER_TOKEN}'),
  username: z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/, 'an X username').optional(),
  query: z.string().min(1).max(512).optional(),
  api_base: z.string().url().default('https://api.x.com'),
});

interface Tweets { data?: { id: string; text: string; author_id?: string; created_at?: string }[]; includes?: { users?: { id: string; username: string }[] }; errors?: { detail?: string }[] }

/**
 * Posts mentioning `username`, or matching a recent-search `query`, with an app bearer token.
 * Python asked for "me", which an app token cannot answer, so it never reported anything.
 */
export function twitterSource(def: SourceDef, ctx: SourceContext): PolledSource {
  const s = settingsOf(def, TwitterSettings);
  const bearer = secretValue(ctx, def, 'bearer_token', s.bearer_token, true) ?? '';
  if (!s.username && !s.query) throw new Error(`source '${def.name}' (twitter) needs username (whose mentions) or query (a search)`);
  const max = Math.min(100, Math.max(s.query ? 10 : 5, s.max_results));
  const headers = { authorization: `Bearer ${bearer}` };
  // X says when the window ends (epoch seconds), not how long to wait.
  const resetIn = (res: Response) => {
    const reset = Number(res.headers.get('x-rate-limit-reset') ?? '');
    return Number.isFinite(reset) && reset > 0 ? Math.max(1, Math.round(reset - ctx.clock.now() / 1000)) : undefined;
  };
  const get = async <T,>(path: string): Promise<T> => {
    const res = await call(ctx, `${s.api_base}${path}`, { headers, rateLimitS: 900, retryAfter: resetIn });
    return jsonOf<T>(res, `X ${path.split('?')[0]}`);
  };
  let userId: string | undefined;
  const fields = 'tweet.fields=created_at,author_id&expansions=author_id&user.fields=username';
  return socialSource(def, ctx, {
    async start() {
      if (!s.username) return;
      const name = s.username.replace(/^@/, '');
      const j = await get<{ data?: { id: string }; errors?: { detail?: string }[] }>(`/2/users/by/username/${name}`);
      if (!j.data?.id) throw new Error(`X has no user '${name}'${j.errors?.[0]?.detail ? `: ${j.errors[0].detail}` : ''}`);
      userId = j.data.id;
    },
    async fetch() {
      const j = s.query
        ? await get<Tweets>(`/2/tweets/search/recent?query=${encodeURIComponent(s.query)}&max_results=${max}&${fields}`)
        : await get<Tweets>(`/2/users/${userId ?? ''}/mentions?max_results=${max}&${fields}`);
      const users = new Map((j.includes?.users ?? []).map((u) => [u.id, u.username]));
      return (j.data ?? []).map((t) => {
        const who = users.get(t.author_id ?? '') ?? 'i';
        return { id: t.id, author: `@${who}`, text: t.text, url: `https://x.com/${who}/status/${t.id}`, timestamp: t.created_at };
      });
    },
  });
}

// ── Instagram and Facebook pages (NTF-045) ───────────────────────────────────

const MetaSettings = z.looseObject({
  ...common,
  access_token: z.string().default('${secret:META_ACCESS_TOKEN}'),
  ig_user_id: z.string().default(''),
  page_id: z.string().default(''),
  graph_version: z.string().regex(/^v\d+\.\d+$/).default('v21.0'),
  api_base: z.string().url().default('https://graph.facebook.com'),
});

/** Meta's rate-limit error codes (application, user, page, custom). */
const META_LIMITS = new Set([4, 17, 32, 613]);

/**
 * New Instagram media and Facebook page posts through the Graph API. The token goes in the
 * Authorization header (Python put it in the URL, where logs and proxies keep it; D-5), and a
 * rate limit on one target is no longer swallowed.
 */
export function instagramSource(def: SourceDef, ctx: SourceContext): PolledSource {
  const s = settingsOf(def, MetaSettings);
  const token = secretValue(ctx, def, 'access_token', s.access_token, true) ?? '';
  const ig = secretValue(ctx, def, 'ig_user_id', s.ig_user_id, false);
  const page = secretValue(ctx, def, 'page_id', s.page_id, false);
  if (!ig && !page) throw new Error(`source '${def.name}' (instagram) needs ig_user_id and/or page_id`);
  const get = async (path: string): Promise<Record<string, unknown>[]> => {
    const res = await call(ctx, `${s.api_base}/${s.graph_version}${path}`, { headers: { authorization: `Bearer ${token}` }, rateLimitS: 3600 });
    const text = await res.text();
    let j: { data?: Record<string, unknown>[]; error?: { message?: string; code?: number } };
    try {
      j = JSON.parse(text) as typeof j;
    } catch {
      throw new Error(`Meta ${path.split('?')[0]}: HTTP ${res.status}`);
    }
    if (j.error) {
      if (j.error.code !== undefined && META_LIMITS.has(j.error.code)) throw new RateLimited(3600, j.error.message);
      throw new Error(`Meta ${path.split('?')[0]}: ${j.error.message ?? `HTTP ${res.status}`}`);
    }
    if (!res.ok) throw new Error(`Meta ${path.split('?')[0]}: HTTP ${res.status}`);
    return j.data ?? [];
  };
  return socialSource(def, ctx, {
    async fetch() {
      const out: SocialItem[] = [];
      if (ig) {
        for (const m of await get(`/${ig}/media?fields=id,caption,media_type,permalink,timestamp&limit=${s.max_results}`)) {
          out.push({ id: String(m.id), type: 'instagram_media', media_type: m.media_type, caption: cut(m.caption, 300), url: m.permalink, timestamp: m.timestamp });
        }
      }
      if (page) {
        for (const p of await get(`/${page}/posts?fields=id,message,permalink_url,created_time&limit=${s.max_results}`)) {
          out.push({ id: String(p.id), type: 'facebook_post', text: cut(p.message, 300), url: p.permalink_url, timestamp: p.created_time });
        }
      }
      return out;
    },
  });
}
