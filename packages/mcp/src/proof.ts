import { createHash } from 'node:crypto';
import type { IdentityKeys, Outbound, OutboundAuth } from '@oneagento/auth';
import type { ToolContext } from '@oneagento/engine';
import type { McpAuth, McpClientConfig } from './config.ts';

/** What a connection shows a server with every request. */
export interface Proof {
  /** The same for two calls that may share a connection. Holds no secret. */
  key: string;
  /** Asked for each request, because what it gives does not live long. `renew`: the last one was refused. */
  headers(renew: boolean): Promise<Record<string, string>>;
  /** A new one can help when a request is refused with 401. */
  renewable?: boolean;
  /** Must not come back to the model in an answer of the server. */
  hidden?: string;
}

export interface ProofDeps {
  /** Undefined without a database: there is no key to sign with. */
  identity(): IdentityKeys | undefined;
  outbound(): Outbound;
}

/** Said to the model instead of calling the server; it can act on it. */
export class NeedsPerson extends Error {}

const PERSONAL = new Set<McpAuth['mode']>(['identity', 'forward']);
/** Whether each person has a connection of their own to this server. */
export const isPersonal = (config: Pick<McpClientConfig, 'auth'>): boolean => PERSONAL.has(config.auth.mode);

const inHeader = (header: string, token: string): Record<string, string> => ({ [header]: header === 'authorization' ? `Bearer ${token}` : token });
const audienceOf = (config: McpClientConfig): string => {
  const url = new URL(config.url as string);
  return config.auth.audience ?? url.origin + url.pathname;
};

function signer(deps: ProofDeps): IdentityKeys {
  const keys = deps.identity();
  if (!keys) throw new Error("auth.mode 'identity' needs the database, which is not available");
  return keys;
}

/**
 * For the connection that reads the list of tools, and for all calls when nobody has one of their own. The agent
 * speaks for itself there, never for a person.
 */
export function agentProof(config: McpClientConfig, listToken: string | undefined, deps: ProofDeps): Proof | undefined {
  const { auth } = config;
  if (auth.mode === 'identity') {
    return { key: 'agent', headers: async () => inHeader(auth.header, await signer(deps).mint({ audience: audienceOf(config), subject: 'agent', kind: 'agent' })) };
  }
  if (auth.mode === 'forward') return { key: 'agent', headers: async () => (listToken ? inHeader(auth.header, listToken) : {}) };
  if (auth.mode === 'oauth_client') {
    const how: OutboundAuth = { mode: 'oauth_client', token_url: auth.token_url, client_id: auth.client_id, client_secret: auth.client_secret, client_auth: auth.client_auth, scope: auth.scope, audience: auth.audience };
    return { key: 'agent', renewable: true, headers: (renew) => deps.outbound().headers(how, { url: new URL(config.url as string), id: '', body: '' }, renew) };
  }
  return undefined;
}

/** For a call: the person the turn runs for. That is who asked, not who owns the conversation or allowed the call. */
export function personProof(config: McpClientConfig, ctx: ToolContext, deps: ProofDeps): Proof {
  const { auth } = config;
  if (auth.mode === 'identity') {
    const p = ctx.principal;
    const claims = {
      audience: audienceOf(config), subject: p.userId, kind: p.kind, role: p.role, sessionId: ctx.session.id, agent: ctx.session.agent,
      extra: Object.fromEntries(auth.claims.flatMap((name) => (p.attributes[name] ? [[name, p.attributes[name]]] : []))),
    };
    // One connection holds one conversation of one person, so what a server remembers about a connection stays there.
    return { key: JSON.stringify(claims), headers: async () => inHeader(auth.header, await signer(deps).mint(claims)) };
  }
  const from = auth.from as string;
  const token = ctx.pageSecret?.(from);
  if (!token) {
    throw new NeedsPerson(`'${config.id}' works only with the sign-in of the person who asks, and none came with this message. Ask them to sign in on the page and to send the message again. It is not available in sub-agents, in scheduled work, or after this turn has waited for something.`);
  }
  // With the person and the conversation: the same token does not make two of them one.
  return { key: JSON.stringify([ctx.principal.id, ctx.session.id, createHash('sha256').update(token).digest('hex')]), hidden: token, headers: async () => inHeader(auth.header, token) };
}

/**
 * A `fetch` that shows the proof, to this one server only. A redirect is not followed: it would carry the proof
 * to another place.
 */
export function provingFetch(address: string, proof: Proof): typeof fetch {
  const { origin } = new URL(address);
  return async (input, init) => {
    const to = new URL(input instanceof Request ? input.url : input);
    if (to.origin !== origin) throw new Error(`the server at ${origin} named an address elsewhere (${to.origin}); the request was not sent`);
    const once = async (renew: boolean) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(await proof.headers(renew))) headers.set(name, value);
      return fetch(to, { ...init, headers, redirect: 'manual' });
    };
    let res = await once(false);
    if (res.status === 401 && proof.renewable) {
      await res.body?.cancel().catch(() => undefined);
      res = await once(true);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`the server at ${origin} answered with a redirect, which is not followed; use the final address`);
    }
    return res;
  };
}

/** The same value without the token, wherever the server put it. */
export function without<T>(value: T, token: string | undefined): T {
  if (!token) return value;
  const text = JSON.stringify(value);
  const written = JSON.stringify(token).slice(1, -1);
  return text?.includes(written) ? (JSON.parse(text.replaceAll(written, '[hidden]')) as T) : value;
}
