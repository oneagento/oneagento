import { randomBytes } from 'node:crypto';
import { token } from './services.ts';

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/** One timed operation: a turn, a model call, a tool call. */
export interface Span {
  /** W3C trace context (`00-<trace>-<span>-01`) to hand to the next hop: MCP `_meta`, A2A message metadata. */
  readonly traceparent: string;
  set(attributes: SpanAttributes): void;
  /** Ends the span; an error marks it failed. */
  end(error?: unknown): void;
}

/**
 * Where spans go. Names and attributes follow the OpenTelemetry GenAI
 * conventions (`invoke_agent`, `chat <model>`, `execute_tool <name>`; `gen_ai.*`), so an OTel
 * exporter plugin only has to map them. Provide one as the `TRACER` service; without one,
 * nothing is recorded but trace ids still flow, so a remote agent or MCP server can join the trace.
 */
export interface Tracer {
  startSpan(name: string, opts?: { attributes?: SpanAttributes; parent?: string }): Span;
}

export const TRACER = token<Tracer>('tracer');

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** A new span id in the parent's trace (or a new trace). */
export function childTraceparent(parent?: string): string {
  const trace = (parent && TRACEPARENT.exec(parent)?.[1]) || randomBytes(16).toString('hex');
  return `00-${trace}-${randomBytes(8).toString('hex')}-01`;
}

/** The default: records nothing, keeps trace ids flowing. */
export const NOOP_TRACER: Tracer = {
  startSpan: (_name, opts) => ({ traceparent: childTraceparent(opts?.parent), set: () => undefined, end: () => undefined }),
};
