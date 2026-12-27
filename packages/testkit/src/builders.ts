import { Message, Principal } from '@oneagento/contracts';
import type { Part } from '@oneagento/contracts';

let counter = 0;
const nextId = (prefix: string) => `${prefix}_${++counter}`;

export function resetIds(): void {
  counter = 0;
}

export function userMessage(text: string, over: Partial<Message> = {}): Message {
  return Message.parse({
    id: nextId('msg'), sessionId: 's1', seq: 0, role: 'user', parts: [{ type: 'text', text }], createdAt: 0,
    author: { kind: 'human' }, ...over,
  });
}

export function systemEvent(eventKind: string, text: string, over: Partial<Message> = {}): Message {
  return Message.parse({
    id: nextId('msg'), sessionId: 's1', seq: 0, role: 'system_event', parts: [{ type: 'text', text }], createdAt: 0,
    author: { kind: 'engine' }, meta: { eventKind }, ...over,
  });
}

export function assistantMessage(parts: Part[], over: Partial<Message> = {}): Message {
  return Message.parse({ id: nextId('msg'), sessionId: 's1', seq: 0, role: 'assistant', parts, createdAt: 0, author: { kind: 'agent' }, ...over });
}

export function toolMessage(callId: string, name: string, text: string, status: 'ok' | 'error' = 'ok', over: Partial<Message> = {}): Message {
  return Message.parse({
    id: nextId('msg'), sessionId: 's1', seq: 0, role: 'tool', createdAt: 0, author: { kind: 'engine' },
    parts: [{ type: 'tool_result', callId, name, status, content: [{ type: 'text', text }] }], ...over,
  });
}

export function operator(over: Partial<Principal> = {}): Principal {
  return Principal.parse({
    id: 'op', kind: 'operator', userId: 'owner', role: 'operator', scopes: ['*'], trust: 'trusted', memoryMode: 'private', ...over,
  });
}

export function visitor(over: Partial<Principal> = {}): Principal {
  return Principal.parse({
    id: 'v1', kind: 'visitor', userId: 'visitor-1', role: 'visitor', scopes: ['chat:send', 'sessions:own'], trust: 'untrusted',
    memoryMode: 'none', ...over,
  });
}
