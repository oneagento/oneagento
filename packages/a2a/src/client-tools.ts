import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AgentCard as CardCodec, SendMessageRequest, taskStateToJSON } from '@a2a-js/sdk';
import type { AgentCard, Artifact, Message, StreamResponse, Task } from '@a2a-js/sdk';
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory } from '@a2a-js/sdk/client';
import type { ConfigService, SecretResolver } from '@oneagento/config';
import { defineTool } from '@oneagento/engine';
import type { ToolDefinition, ToolOutput } from '@oneagento/engine';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import { EgressError, egressGuard } from '@oneagento/tools-core';
import type { EgressGuard } from '@oneagento/tools-core';
import { CARD_PATH } from './card.ts';
import type { A2aClientStore } from './clients.ts';
import { clientSettings, serverSettings } from './config.ts';
import { A2aConnectError, baseOf } from './oauth.ts';
import type { A2aOAuth } from './oauth.ts';

/** A cached token is used while it has more than this long left (NET-305). */
const TOKEN_MARGIN_MS = 300_000;
const TOKEN_TIMEOUT_MS = 15_000;
const A2A_VERSION = '1.0';

export interface A2aClientDeps {
  config: ConfigService;
  secrets: () => SecretResolver;
  store: () => A2aClientStore;
  oauth: () => A2aOAuth;
  logger: Logger;
  now: () => number;
}

type Outcome = { token?: string; problem?: string };

const trim = (url: string): string => url.replace(/\/+$/, '');

/** NET-302: the url as the tools use it, or why it cannot be used. */
export function cleanUrl(raw: string): { url: string } | { error: string } {
  const url = trim(raw.trim());
  if (!/^https?:\/\//i.test(url)) return { error: `Error: url must start with http:// or https://, got '${url}'.` };
  return { url };
}

/**
 * The token URL a card offers for the client-credentials flow (NET-304). Read from the card as
 * sent: A2A 1.0 (`oauth2SecurityScheme.flows.clientCredentials`), the same in snake_case (how
 * Python's a2a-sdk writes its card), or 0.3 (`type: oauth2`).
 */
export function tokenUrlOf(raw: unknown): string | undefined {
  const pick = (o: unknown, ...keys: string[]): unknown => {
    if (!o || typeof o !== 'object') return undefined;
    for (const k of keys) if (k in o) return (o as Record<string, unknown>)[k];
    return undefined;
  };
  const schemes = pick(raw, 'securitySchemes', 'security_schemes');
  if (!schemes || typeof schemes !== 'object') return undefined;
  for (const scheme of Object.values(schemes as Record<string, unknown>)) {
    const oauth = pick(scheme, 'oauth2SecurityScheme', 'oauth2_security_scheme') ?? (pick(scheme, 'type') === 'oauth2' ? scheme : undefined);
    const flow = pick(pick(oauth, 'flows'), 'clientCredentials', 'client_credentials');
    const url = pick(flow, 'tokenUrl', 'token_url');
    if (typeof url === 'string' && url) return url;
  }
  return undefined;
}

/**
 * The static token for a url from `a2a.client.auth` (NET-304): the longest `base_url` that
 * the url starts with, on a path boundary, so `https://a.example` never matches
 * `https://a.example.evil.net`.
 */
export function staticTokenFor(auth: { base_url: string; token: string }[], url: string): { base: string; ref: string } | undefined {
  let best: { base: string; ref: string } | undefined;
  for (const entry of auth) {
    const base = trim(entry.base_url.trim());
    if (!base) continue;
    const matches = url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);
    if (matches && (!best || base.length > best.base.length)) best = { base, ref: entry.token };
  }
  return best;
}

const textOf = (parts: { content?: { $case: string; value: unknown } }[] | undefined): string =>
  (parts ?? []).map((p) => (p.content?.$case === 'text' ? String(p.content.value) : '')).join('');

const FINISHED = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']);

/**
 * Collects a reply from the events of one call. The answer is the task's artifacts (or a
 * direct message); progress updates are not part of it. A status message counts only when the
 * task ends without artifacts, e.g. a failure or a question back.
 */
export class ReplyCollector {
  private readonly artifacts = new Map<string, string>();
  private readonly messages: string[] = [];
  private statusText = '';
  state = '';
  contextId = '';

  add(event: StreamResponse | Message | Task): void {
    const payload = 'payload' in event ? event.payload : 'messageId' in event ? { $case: 'message' as const, value: event } : { $case: 'task' as const, value: event as Task };
    if (!payload) return;
    switch (payload.$case) {
      case 'message':
        this.contextId ||= payload.value.contextId;
        this.messages.push(textOf(payload.value.parts));
        break;
      case 'task':
        this.contextId = payload.value.contextId || this.contextId;
        for (const a of payload.value.artifacts) this.artifact(a, false);
        this.status(payload.value.status);
        break;
      case 'statusUpdate':
        this.contextId = payload.value.contextId || this.contextId;
        this.status(payload.value.status);
        break;
      case 'artifactUpdate':
        this.contextId = payload.value.contextId || this.contextId;
        if (payload.value.artifact) this.artifact(payload.value.artifact, payload.value.append);
        break;
    }
  }

  private artifact(a: Artifact, append: boolean): void {
    const prior = append ? (this.artifacts.get(a.artifactId) ?? '') : '';
    this.artifacts.set(a.artifactId, prior + textOf(a.parts));
  }

  private status(status: Task['status']): void {
    if (!status) return;
    this.state = taskStateToJSON(status.state);
    if (FINISHED.has(this.state)) this.statusText = textOf(status.message?.parts);
  }

  /** The other agent ended the task without doing it. */
  get failed(): boolean {
    return this.state === 'TASK_STATE_FAILED' || this.state === 'TASK_STATE_REJECTED';
  }

  text(): string {
    const answer = [...this.artifacts.values(), ...this.messages].join('').trim();
    if (answer) return answer;
    const fallback = this.statusText.trim();
    if (!fallback) return '(agent returned an empty response)';
    if (this.failed) return `The agent could not complete the request: ${fallback}`;
    return fallback;
  }
}

/**
 * The calling side of A2A (spec 14 §4.4, ADR 0018 §8): reads cards, gets tokens with the
 * credentials `A2aOAuth.connect` stored, registers where it has none, and sends messages
 * through the SDK client. Every request passes the egress guard; tokens go only to the
 * agent's own origin and never follow a redirect.
 */
export class A2aClientTools {
  private readonly d: A2aClientDeps;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  /** The remote conversation each of our conversations has with an agent. */
  private readonly contexts = new Map<string, string>();

  constructor(deps: A2aClientDeps) {
    this.d = deps;
  }

  private guard(redirects = true): EgressGuard {
    return egressGuard(this.d.config, redirects ? {} : { maxRedirects: 0 });
  }

  /** Whether a person must be asked before the agent at `url` is contacted. */
  asks(url: string): boolean {
    return this.guard().asks(url);
  }

  private timeoutMs(): number {
    return clientSettings(this.d.config).timeout_seconds * 1000;
  }

  /** NET-303: the card as sent, unauthenticated. */
  async card(url: string, signal?: AbortSignal, approved = true): Promise<unknown> {
    const res = await this.guard().fetch(`${url}${CARD_PATH}`, {
      headers: { accept: 'application/json', 'A2A-Version': A2A_VERSION },
      signal: AbortSignal.any([AbortSignal.timeout(this.timeoutMs()), ...(signal ? [signal] : [])]),
    }, { approved });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const raw: unknown = await res.json().catch(() => undefined);
    if (!raw || typeof raw !== 'object') throw new Error('the agent card is not JSON');
    return raw;
  }

  /** NET-303: what the agent says it is and can do. */
  async discover(rawUrl: string, signal?: AbortSignal, approved = false): Promise<ToolOutput> {
    const clean = cleanUrl(rawUrl);
    if ('error' in clean) return fail(clean.error);
    const { url } = clean;
    let card: AgentCard;
    try {
      card = toCard(await this.card(url, signal, approved));
    } catch (err) {
      return fail(errorText(err, `Error fetching agent card from ${url}: `), `GET ${url}${CARD_PATH}`);
    }
    const skills = card.skills.map((s) => `  - ${s.name} (${s.id}): ${s.description || 'no description'}`).join('\n');
    return {
      content: [
        `Agent   : ${card.name} v${card.version}`,
        `URL     : ${url}`,
        `Protocol: ${card.capabilities?.streaming ? 'streaming' : 'non-streaming'}`,
        `Input   : ${card.defaultInputModes.join(', ')}`,
        `Output  : ${card.defaultOutputModes.join(', ')}`,
        `Skills  :\n${skills || '  (none listed)'}`,
        `Description: ${card.description || '(none)'}`,
      ].join('\n'),
      ledger: [{ kind: 'network_call', detail: `GET ${url}${CARD_PATH}` }],
    };
  }

  /**
   * NET-305/306: a token for an agent that uses OAuth. Without stored credentials this
   * registers (signed when our A2A server is on) and, unless the agent approves at once,
   * reports that the operator there must approve.
   */
  async oauthToken(url: string, tokenUrl: string): Promise<Outcome> {
    const target = baseOf(url);
    const cached = this.tokens.get(target);
    if (cached && cached.expiresAt - this.d.now() > TOKEN_MARGIN_MS) return { token: cached.token };
    let token: URL;
    try {
      token = new URL(tokenUrl, `${target}/`);
    } catch {
      return { problem: `Error: the agent card at ${url} names an invalid token URL.` };
    }
    // The client secret goes only to the agent it belongs to.
    if (token.origin !== new URL(target).origin) return { problem: `Error: the agent card at ${url} sends tokens to another site (${token.origin}); refused.` };

    let credential = await this.d.store().getCredential(target);
    if (!credential) {
      try {
        credential = await this.d.oauth().connect(target);
      } catch (err) {
        return { problem: `Error: could not register with ${target}: ${err instanceof A2aConnectError ? err.message : describeError(err)}` };
      }
    }
    if (credential.status !== 'approved' || !credential.clientSecret) {
      // With our A2A server off the other side cannot send the secret back once it approves (spec 14 D7).
      const handBack = serverSettings(this.d.config).enabled
        ? 'Once approved there, the credentials arrive here by themselves.'
        : 'Our A2A server is off, so they cannot send the credentials back: once approved, get the client secret from their operator and run `agento a2a peers add ' + target + ' ' + credential.clientId + '` (secret on stdin).';
      return { problem: `Connection to ${url} is pending approval by its operator (client id ${credential.clientId}). ${handBack} \`agento a2a peers list\` shows the status; a static token in a2a.client.auth for this address is used instead when set.` };
    }
    const basic = Buffer.from(`${credential.clientId}:${credential.clientSecret}`).toString('base64');
    try {
      const res = await this.guard(false).fetch(token.toString(), {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => undefined)) as { access_token?: unknown; expires_in?: unknown } | undefined;
      if (res.status === 401) return { problem: `Error: ${target} no longer accepts our credentials (the connection may have been revoked there). Run \`agento a2a peers forget ${target}\` and connect again.` };
      if (res.status !== 200 || typeof body?.access_token !== 'string' || !body.access_token) return { problem: `Error: ${target} did not issue a token (HTTP ${res.status}).` };
      const ttl = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
      this.tokens.set(target, { token: body.access_token, expiresAt: this.d.now() + ttl * 1000 });
      return { token: body.access_token };
    } catch (err) {
      return { problem: errorText(err, `Error: could not get a token from ${target}: `) };
    }
  }

  /** NET-304: the static token configured for a url, read at call time. */
  staticToken(url: string): Outcome {
    const match = staticTokenFor(clientSettings(this.d.config).auth, url);
    if (!match) return {};
    const r = this.d.secrets().resolve(match.ref);
    if (r && !r.ok) return { problem: `Error: a2a.client.auth for ${match.base} names the secret '${r.name}', which is not set.` };
    return r?.ok ? { token: r.value } : {};
  }

  /** NET-304: sends one message and returns the agent's reply. */
  async call(input: { url: string; message: string; streaming: boolean; new_conversation: boolean; sessionId: string; signal?: AbortSignal; traceparent?: string }): Promise<ToolOutput> {
    const clean = cleanUrl(input.url);
    if ('error' in clean) return fail(clean.error);
    const { url } = clean;
    if (!input.message.trim()) return fail('Error: message must not be empty.');
    const ledger = `A2A message to ${url}`;

    let raw: unknown;
    let card: AgentCard;
    try {
      raw = await this.card(url, input.signal);
      card = toCard(raw);
    } catch (err) {
      return fail(errorText(err, `Error fetching agent card from ${url}: `), `GET ${url}${CARD_PATH}`);
    }
    // A static token the operator set for this address wins, even when the card offers OAuth (spec 14 D6).
    const fixed = this.staticToken(url);
    const tokenUrl = fixed.token || fixed.problem ? undefined : tokenUrlOf(raw);
    const auth = tokenUrl ? await this.oauthToken(url, tokenUrl) : fixed;
    if (auth.problem) return fail(auth.problem, ledger);

    const wire = { token: auth.token, status: 0 };
    const fetchImpl = this.authorizedFetch(wire);
    const options = ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl, legacyCompat: { enabled: true } }), new RestTransportFactory({ fetchImpl, legacyCompat: { enabled: true } })],
      clientConfig: { acceptedOutputModes: ['text/plain', 'text/markdown', 'application/json'] },
    });
    let client;
    try {
      client = await new ClientFactory(options).createFromAgentCard(card);
    } catch (err) {
      return fail(`Error creating A2A client for ${url}: ${describeError(err)}`, ledger);
    }

    const key = `${input.sessionId}\n${baseOf(url)}`;
    if (input.new_conversation) this.contexts.delete(key);
    const contextId = this.contexts.get(key);
    // The trace goes along in the message metadata, so a remote agent that traces can join it.
    const request = SendMessageRequest.fromJSON({ message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: input.message }], ...(contextId ? { contextId } : {}), ...(input.traceparent ? { metadata: { traceparent: input.traceparent } } : {}) } });
    const signal = AbortSignal.any([AbortSignal.timeout(this.timeoutMs()), ...(input.signal ? [input.signal] : [])]);
    for (let attempt = 0; ; attempt++) {
      const reply = new ReplyCollector();
      try {
        if (input.streaming && card.capabilities?.streaming) {
          for await (const event of client.sendMessageStream(request, { signal })) reply.add(event);
        } else {
          reply.add(await client.sendMessage(request, { signal }));
        }
        if (reply.contextId) this.contexts.set(key, reply.contextId);
        return { status: reply.failed ? 'error' : 'ok', content: reply.text(), ledger: [{ kind: 'network_call', detail: ledger }] };
      } catch (err) {
        this.tokens.delete(baseOf(url));
        // A cached token refused (revoked, or the agent changed its key): one more try with a
        // fresh one. A 401 means the message was not taken, so it is not sent twice.
        if (tokenUrl && wire.status === 401 && attempt === 0) {
          const again = await this.oauthToken(url, tokenUrl);
          if (again.problem) return fail(again.problem, ledger);
          wire.token = again.token;
          continue;
        }
        return fail(errorText(err, `Error calling agent at ${url}: `), ledger);
      }
    }
  }

  /** Our session ended: forget which remote conversations it had. */
  forgetSession(sessionId: string): void {
    for (const key of this.contexts.keys()) if (key.startsWith(`${sessionId}\n`)) this.contexts.delete(key);
  }

  /** The SDK's fetch: through the egress guard, no redirects, our bearer token if any; notes the last status. */
  private authorizedFetch(wire: { token?: string; status: number }): typeof fetch {
    const guard = this.guard(false);
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
      if (wire.token) headers.set('authorization', `Bearer ${wire.token}`);
      try {
        const res = await guard.fetch(url, { ...init, headers });
        wire.status = res.status;
        return res;
      } catch (err) {
        if (err instanceof EgressError && err.message.startsWith('too many redirects')) throw new EgressError(`${url} redirected the request; redirects are not followed when a token is sent`);
        throw err;
      }
    }) as typeof fetch;
  }
}

function toCard(raw: unknown): AgentCard {
  const card = new DefaultAgentCardResolver({ legacyCompat: { enabled: true } }).normalizeAgentCard(raw);
  // A card that is not in the proto shape the resolver recognises is parsed here.
  return Array.isArray((card as Partial<AgentCard>).skills) && Array.isArray((card as Partial<AgentCard>).defaultInputModes) ? card : CardCodec.fromJSON(raw);
}

function errorText(err: unknown, prefix: string): string {
  const e = err as Error;
  if (e?.name === 'EgressError') return `Error: ${e.message}`;
  if (e?.name === 'TimeoutError') return `${prefix}timed out`;
  return `${prefix}${e?.cause instanceof Error ? e.cause.message : describeError(err)}`;
}

function fail(content: string, detail?: string): ToolOutput {
  return { status: 'error', content, ...(detail ? { ledger: [{ kind: 'network_call' as const, detail, ok: false }] } : {}) };
}

/** NET-301: `a2a_discover_agent` and `a2a_call_agent`. */
export function a2aClientTools(tools: () => A2aClientTools, timeoutSeconds = 60): ToolDefinition[] {
  const discover = defineTool({
    name: 'a2a_discover_agent',
    description:
      "Fetch an A2A agent's public card from its base URL and summarise what it can do: name, version, skills, input/output modes and streaming. Use it before a2a_call_agent to check the agent is reachable.",
    input: z.object({ url: z.string().describe('Base URL of the A2A agent, e.g. "https://agent.example.com". Must start with http:// or https://.') }),
    meta: { group: 'a2a', modes: ['r', 'net'], criticality: 'mid', permission: 'approval_required', idempotent: true },
    approvalPolicy: ({ url }) => (tools().asks(url) ? 'ask' : 'skip'),
    execute: ({ url }, ctx) => tools().discover(url, ctx.signal, ctx.approved === true),
  });
  const call = defineTool({
    name: 'a2a_call_agent',
    description:
      'Send a text message to a remote A2A agent and return its reply. Follow-up calls to the same agent from this conversation continue the same remote conversation unless new_conversation is true. Use a2a_discover_agent first if unsure the agent is reachable.',
    input: z.object({
      url: z.string().describe('Base URL of the A2A agent (http:// or https://).'),
      message: z.string().describe('The task or question to send.'),
      streaming: z.boolean().default(false).describe('Ask for a streamed reply (only if the agent supports streaming).'),
      new_conversation: z.boolean().default(false).describe('Start a new conversation with the agent instead of continuing the last one.'),
    }),
    meta: { group: 'a2a', modes: ['w', 'net'], criticality: 'high', permission: 'approval_required' },
    // The approver sees where the message goes and all of it: it leaves this machine.
    preview: ({ url, message }) => ({ to: url, message }),
    // The card, a token and the call each have their own limit; this only catches a hang.
    timeoutMs: (timeoutSeconds * 2 + 30) * 1000,
    execute: ({ url, message, streaming, new_conversation }, ctx) => tools().call({ url, message, streaming, new_conversation, sessionId: ctx.session.id, signal: ctx.signal, ...(ctx.traceparent ? { traceparent: ctx.traceparent } : {}) }),
  });
  return [discover, call];
}
