import { LlmError } from '@oneagento/contracts';
import type { ChatChunk, ChatRequest, ChatResult, ChatStream, LlmErrorKind, LlmGateway, ToolCallPart } from '@oneagento/contracts';

/** One scripted model response. Steps are consumed in order, one per model call. */
export type ScriptStep =
  | { text: string; chunkSize?: number }
  | { toolCalls: { name: string; args: unknown; callId?: string }[]; text?: string }
  | { error: LlmErrorKind; message?: string; retryAfterMs?: number; limitTokens?: number; afterText?: string }
  | ((request: ChatRequest, callIndex: number) => ScriptStep);

export interface FakeLlmOptions {
  modelId?: string;
  /** Tokens are estimated as characters / 4, like the engine's fallback estimator. */
  usage?: (request: ChatRequest, text: string) => { inputTokens: number; outputTokens: number };
}

function chunksOf(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function estimate(request: ChatRequest, text: string) {
  const input = request.messages.reduce((n, m) => n + JSON.stringify(m.parts).length, 0);
  return { inputTokens: Math.ceil(input / 4), outputTokens: Math.ceil(text.length / 4) };
}

/**
 * Deterministic LlmGateway for tests. Records every request so tests can assert on the
 * exact messages and tools the model was shown.
 */
export class FakeLlm implements LlmGateway {
  readonly requests: ChatRequest[] = [];
  private readonly script: ScriptStep[];
  private readonly options: FakeLlmOptions;
  private nextCallId = 1;

  constructor(script: ScriptStep[] = [], options: FakeLlmOptions = {}) {
    this.script = [...script];
    this.options = options;
  }

  push(...steps: ScriptStep[]): this {
    this.script.push(...steps);
    return this;
  }

  get remaining(): number {
    return this.script.length;
  }

  stream(request: ChatRequest): ChatStream {
    const callIndex = this.requests.length;
    this.requests.push({ ...request, messages: [...request.messages], tools: request.tools ? [...request.tools] : undefined });
    let step = this.script.shift();
    while (typeof step === 'function') step = step(request, callIndex);
    const resolved = step;

    let resolve!: (r: ChatResult) => void;
    let reject!: (e: unknown) => void;
    const result = new Promise<ChatResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    result.catch(() => undefined); // callers may consume only the iterator

    const options = this.options;
    const newCallId = () => `call_${this.nextCallId++}`;
    async function* run(): AsyncGenerator<ChatChunk> {
      try {
        if (request.signal?.aborted) throw new LlmError('cancelled', 'aborted before start');
        if (!resolved) throw new LlmError('unknown', `FakeLlm script exhausted at call ${callIndex}`);

        if ('error' in resolved) {
          if (resolved.afterText) yield { type: 'text_delta', text: resolved.afterText };
          throw new LlmError(resolved.error, resolved.message ?? `scripted ${resolved.error}`, {
            retryAfterMs: resolved.retryAfterMs,
            limitTokens: resolved.limitTokens,
            producedOutput: Boolean(resolved.afterText),
            provider: 'fake',
          });
        }

        const text = resolved.text ?? '';
        for (const piece of chunksOf(text, 'chunkSize' in resolved && resolved.chunkSize ? resolved.chunkSize : 8)) {
          if (request.signal?.aborted) throw new LlmError('cancelled', 'aborted mid-stream', { producedOutput: true });
          yield { type: 'text_delta', text: piece };
        }

        const toolCalls: ToolCallPart[] = [];
        if ('toolCalls' in resolved) {
          for (const c of resolved.toolCalls) {
            const call: ToolCallPart = { type: 'tool_call', callId: c.callId ?? newCallId(), name: c.name, args: c.args };
            toolCalls.push(call);
            yield { type: 'tool_call', call };
          }
        }

        const usage = (options.usage ?? estimate)(request, text);
        resolve({
          text,
          toolCalls,
          usage,
          model: { id: options.modelId ?? 'fake-model', provider: 'fake' },
          finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        });
      } catch (err) {
        reject(err);
        throw err;
      }
    }

    const iterator = run();
    return { result, [Symbol.asyncIterator]: () => iterator };
  }

  async generate(request: ChatRequest): Promise<ChatResult> {
    const s = this.stream(request);
    for await (const _chunk of s) {
      // drain
    }
    return s.result;
  }
}
