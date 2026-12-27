import type { ContentPart, ToolMeta } from '@oneagento/contracts';
import type { McpClientConfig } from './config.ts';
import { applyPack } from './policy-packs.ts';
import type { PolicyPack } from './policy-packs.ts';

/** What a server says about a tool. Hints, not guarantees: the MCP spec says so too. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * Turns a server's hints into the engine's tool policy. Defaults follow the MCP spec: a
 * tool is assumed to write, to be destructive and to reach the outside world unless it says
 * otherwise. For an untrusted server, anything that is not read-only needs approval, and even
 * read-only tools are rated above `low` so untrusted callers do not get them by default.
 *
 * Precedence, lowest first: the server's annotations, the client's policy pack (reviewed
 * rules for a well-known server), then the client's own per-tool `tools` overrides.
 */
export function classify(client: Pick<McpClientConfig, 'id' | 'kind' | 'trust' | 'tools'>, name: string, a: ToolAnnotations = {}, pack?: PolicyPack): ToolMeta {
  // A tool that calls itself both read-only and destructive is taken at its more dangerous word.
  const readOnly = a.readOnlyHint === true && a.destructiveHint !== true;
  const destructive = !readOnly && a.destructiveHint !== false;
  const openWorld = a.openWorldHint !== false;
  const reviewed = client.trust === 'reviewed';
  const modes: ToolMeta['modes'] = [readOnly ? 'r' : 'w'];
  if (openWorld) modes.push('net');
  const base: ToolMeta = {
    group: `${client.kind}:${client.id}`,
    modes,
    criticality: readOnly ? (reviewed ? 'low' : 'mid') : destructive ? 'high' : 'mid',
    permission: readOnly || reviewed ? 'auto' : 'approval_required',
    core: false,
    idempotent: a.idempotentHint === true || readOnly,
  };
  const packed = { ...base, ...applyPack(pack, name) };
  const override = client.tools[name];
  return override ? { ...packed, ...override } : packed;
}

export interface McpContent {
  type: string;
  text?: string;
  /** Base64, for `image` and `audio`. */
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; blob?: string; mimeType?: string };
}

/** What the model reads for one item; `files.ts` replaces items it could store with a line naming the attachment. */
function describe(c: McpContent): string {
  switch (c.type) {
    case 'text':
      return c.text ?? '';
    case 'image':
    case 'audio':
      return `[${c.type} (${c.mimeType ?? 'unknown type'}) returned by the tool; not shown]`;
    case 'resource':
      return c.resource?.text ?? `[resource ${c.resource?.uri ?? ''} (${c.resource?.mimeType ?? 'binary'}); not shown]`;
    case 'resource_link':
      return `[link: ${c.name ? `${c.name} ` : ''}${c.uri ?? ''}]`;
    default:
      return `[${c.type} content; not shown]`;
  }
}

/** Maps an MCP tool result to the engine's outcome. Output from an untrusted server is marked as outside data. */
export function toOutcome(client: Pick<McpClientConfig, 'id' | 'kind' | 'trust'>, result: { content?: unknown; structuredContent?: unknown; isError?: boolean }): { status: 'ok' | 'error'; content: ContentPart[] } {
  const items = Array.isArray(result.content) ? (result.content as McpContent[]) : [];
  let text = items.map(describe).filter(Boolean).join('\n');
  if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent, null, 2);
  const status = result.isError ? 'error' : 'ok';
  if (!text) return { status, content: [] };
  const content: ContentPart[] = client.trust === 'reviewed' ? [{ type: 'text', text }] : [{ type: 'data', source: `${client.kind}:${client.id}`, trust: 'untrusted', text }];
  return { status, content };
}
