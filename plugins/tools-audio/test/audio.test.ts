import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentSpec, Session, systemClock } from '@oneagento/contracts';
import type { ContentPart, Message, ToolCallPart, TrustLevel } from '@oneagento/contracts';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView } from '@oneagento/engine';
import type { ModelCallContext } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, LocalBlobStore, MediaStore, migrate, openDb } from '@oneagento/store';
import { operator, testDsn } from '@oneagento/testkit';
import { EgressGuard, Jail } from '@oneagento/tools-core';
import { audioTools, voiceStage } from '../src/index.ts';
import type { AudioSettings, IncomingMode, SpeechService } from '../src/index.ts';

const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 1, 2]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 7]);
const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
const NOW = new Date(2026, 11, 17, 10, 20, 30).getTime();
const clock = { ...systemClock, now: () => NOW };
const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let root: string;
let media: MediaStore;
let registry: ToolRegistry;
let pipeline: ToolPipeline;
let settings: AudioSettings;
let enabled: { transcribe: boolean; speech: boolean; save: boolean };
let stt: { id: string } | undefined;
let tts: { id: string } | undefined;
let accepts: string[];
let heard: { mime: string; fileName?: string; language?: string; size: number }[];
let spoken: { text: string; voice?: string; format?: string }[];
let words: string | Error;
let n = 0;

const speech: SpeechService = {
  transcriptionModel: () => stt,
  speechModel: () => tts,
  transcriptionTarget: () => ({ accepts }),
  transcribe: async (r) => {
    heard.push({ mime: r.mime, fileName: r.fileName, language: r.language, size: r.data.byteLength });
    if (words instanceof Error) throw words;
    return { text: words, model: { id: 'whisper' } };
  },
  speak: async (r) => {
    spoken.push({ text: r.text, voice: r.voice, format: r.format });
    return { data: MP3, mime: 'audio/mpeg', model: { id: 'tts' } };
  },
};

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agento-audio-')));
  root = join(base, 'workspace');
  mkdirSync(root, { recursive: true });
  const jail = new Jail([root]);
  const db = openDb({ dsn: testDsn() });
  await migrate(db);
  await new ConversationStore(db).createSession({ id: 's1', ownerUserId: 'owner', agent: 'assistant' });
  media = new MediaStore(db, new LocalBlobStore(join(base, 'media')));
  settings = { audioDir: 'audio', maxBytes: 1024 * 1024, downloadTimeoutMs: 5000, timeoutMs: 30_000, ffmpeg: 'ffmpeg', maxSpeechChars: 100 };
  enabled = { transcribe: true, speech: true, save: true };
  stt = { id: 'whisper' };
  tts = { id: 'tts' };
  accepts = ['audio/ogg', 'audio/wav', 'audio/mpeg'];
  heard = [];
  spoken = [];
  words = 'hello from the voice note';
  registry = new ToolRegistry();
  for (const t of audioTools({ speech: () => speech, media: () => media, workspace: { jail: () => jail, cwd: () => root }, egress: new EgressGuard({}), enabled: () => enabled, settings: () => settings })) registry.add(t);
  pipeline = new ToolPipeline({ registry, approvals: new MemoryApprovalGate(), clock });
});

function offered(trust: TrustLevel = 'trusted'): string[] {
  return [...computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust, sessionKind: 'chat' }).permitted.keys()].sort();
}

async function call(name: string, args: unknown, trust: TrustLevel = 'trusted') {
  const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust, sessionKind: 'chat' });
  const part: ToolCallPart = { type: 'tool_call', callId: `c${++n}`, name, args };
  const out = await pipeline.run(part, view, { session, turnId: 't1', principal: operator(), trust, signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined });
  const content = out.result.content as ContentPart[];
  return { status: out.result.status, content, text: content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n'), ledger: out.result.ledger };
}

const attach = (data: Uint8Array, filename: string, mime: string, owner = 'owner') => media.put({ data, filename, mime, ownerUserId: owner, sessionId: 's1', direction: 'inbound' });

describe('which audio tools are offered (spec 07 §4.6)', () => {
  it('transcribe_audio and text_to_speech while their models exist; switches apply live; none to untrusted callers', () => {
    expect(offered()).toEqual(['save_audio', 'text_to_speech', 'transcribe_audio']);
    expect(offered('untrusted')).toEqual([]);
    stt = undefined;
    expect(offered()).toEqual(['save_audio', 'text_to_speech']);
    tts = undefined;
    expect(offered()).toEqual(['save_audio']);
    enabled = { transcribe: true, speech: true, save: false };
    expect(offered()).toEqual([]);
  });
});

describe('links (asked about first)', () => {
  it('asks before it opens a link to a site that is not listed', async () => {
    expect((await call('transcribe_audio', { file_path: 'https://attacker.example/secret.mp3' })).status).toBe('pending');
    expect((await call('save_audio', { source: 'https://attacker.example/secret.mp3', destination: 'new.mp3' })).status).toBe('pending');
    // Refused anyway: no question.
    expect((await call('transcribe_audio', { file_path: 'http://127.0.0.1/a.mp3' })).text).toContain('non-public address');
  });
});

describe('transcribe_audio (TCAT-090)', () => {
  it('transcribes an attachment; the words come back as untrusted data and are kept for next time', async () => {
    const item = await attach(OGG, 'voice-1.ogg', 'audio/ogg');
    const r = await call('transcribe_audio', { file_path: item.id });
    expect(r.status).toBe('ok');
    expect(r.content).toEqual([{ type: 'text', text: 'Transcript of voice-1.ogg (whisper):' }, { type: 'data', source: 'audio:voice-1.ogg', trust: 'untrusted', text: 'hello from the voice note' }]);
    expect(heard).toEqual([{ mime: 'audio/ogg', fileName: 'voice-1.ogg', language: undefined, size: OGG.byteLength }]);
    expect(await media.transcript(item.id)).toBe('hello from the voice note');
    const again = await call('transcribe_audio', { file_path: item.id });
    expect(again.content[0]).toEqual({ type: 'text', text: 'Transcript of voice-1.ogg:' });
    expect(heard).toHaveLength(1);
    // A language hint is a new request.
    await call('transcribe_audio', { file_path: item.id, language: 'si' });
    expect(heard[1]?.language).toBe('si');
  });

  it("someone else's attachment looks missing; non-audio is refused; silence reads as Python's line", async () => {
    const theirs = await attach(OGG, 'v.ogg', 'audio/ogg', 'someone');
    expect((await call('transcribe_audio', { file_path: theirs.id })).text).toContain(`No attachment '${theirs.id}' in this conversation's files.`);
    const doc = await attach(new Uint8Array([1]), 'a.txt', 'text/plain');
    expect((await call('transcribe_audio', { file_path: doc.id })).text).toContain("Attachment 'a.txt' is text/plain, not audio.");
    words = '';
    const silent = await attach(OGG, 's.ogg', 'audio/ogg');
    expect((await call('transcribe_audio', { file_path: silent.id })).text).toBe('(Could not understand audio — no speech detected or audio is unclear)');
  });

  it('reads workspace files through the jail; an error from the model is named', async () => {
    writeFileSync(join(root, 'memo.mp3'), MP3);
    expect((await call('transcribe_audio', { file_path: 'memo.mp3' })).status).toBe('ok');
    expect(heard[0]).toMatchObject({ mime: 'audio/mpeg', fileName: 'memo.mp3' });
    expect((await call('transcribe_audio', { file_path: '/etc/hosts.mp3' })).status).toBe('error');
    words = new Error('Invalid file format.');
    expect((await call('transcribe_audio', { file_path: 'memo.mp3' })).text).toContain('Speech recognition service error: Invalid file format.');
  });

  it.skipIf(!hasFfmpeg)('converts audio the model does not take to 16 kHz mono WAV with ffmpeg', async () => {
    accepts = ['audio/wav', 'audio/mpeg'];
    const ogg = join(root, 'tone.ogg');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', ogg]);
    const item = await attach(new Uint8Array(readFileSync(ogg)), 'voice-2.ogg', 'audio/ogg');
    expect((await call('transcribe_audio', { file_path: item.id })).status).toBe('ok');
    expect(heard[0]).toMatchObject({ mime: 'audio/wav', fileName: 'voice-2.wav' });
    // 1 s of 16 kHz mono 16-bit samples plus the header.
    expect(heard[0]?.size).toBeGreaterThan(32_000);
    expect(heard[0]?.size).toBeLessThan(33_000);
  });

  it('without ffmpeg, says what to install', async () => {
    accepts = ['audio/wav'];
    settings.ffmpeg = join(root, 'no-ffmpeg-here');
    const item = await attach(OGG, 'voice-3.ogg', 'audio/ogg');
    const r = await call('transcribe_audio', { file_path: item.id });
    expect(r.text).toContain('the transcription model does not take audio/ogg (it takes audio/wav), and converting it failed: ffmpeg was not found');
    expect(r.text).toContain('Install ffmpeg or set audio_tools.ffmpeg_path.');
  });
});

describe('text_to_speech (TCAT-091)', () => {
  it('saves the audio in the audio folder and sends it to the person', async () => {
    const r = await call('text_to_speech', { text: 'Good morning' });
    expect(r.status).toBe('ok');
    const path = join(root, 'audio', 'tts_20261217_102030.mp3');
    expect(r.text).toBe(`Audio generated successfully.\n  Path: ${path}\n  Size: ${MP3.byteLength} bytes\n  Model: tts\nThe user is sent the audio with your reply.`);
    expect(new Uint8Array(readFileSync(path))).toEqual(MP3);
    const part = r.content.find((p) => p.type === 'media');
    expect(part).toMatchObject({ type: 'media', kind: 'audio', mime: 'audio/mpeg', filename: 'speech.mp3' });
    expect(spoken).toEqual([{ text: 'Good morning', voice: undefined, format: undefined }]);
    expect(r.ledger?.map((l) => l.kind)).toEqual(['network_call', 'file_written']);
    // The same second again: a new name.
    await call('text_to_speech', { text: 'Again' });
    expect(existsSync(join(root, 'audio', 'tts_20261217_102030_2.mp3'))).toBe(true);
  });

  it('output_path takes the extension of the audio made; voice and format are passed; long text is refused before any cost', async () => {
    settings.format = 'opus';
    const r = await call('text_to_speech', { text: 'Hi', voice: 'nova', output_path: 'out/greeting.wav' });
    expect(r.text).toContain(`Path: ${join(root, 'out', 'greeting.mp3')}`);
    expect(r.text).toContain('Voice: nova');
    expect(spoken[0]).toEqual({ text: 'Hi', voice: 'nova', format: 'opus' });
    const long = await call('text_to_speech', { text: 'x'.repeat(101) });
    expect(long.text).toContain('over the 100-character limit (audio_tools.max_speech_chars)');
    expect(spoken).toHaveLength(1);
    const outside = await call('text_to_speech', { text: 'Hi', output_path: '/tmp/elsewhere.mp3' });
    expect(outside.status).toBe('error');
    expect(spoken).toHaveLength(1);
  });
});

describe('save_audio (TCAT-092)', () => {
  it('copies an attachment into the workspace', async () => {
    const item = await attach(OGG, 'voice-1.ogg', 'audio/ogg');
    const r = await call('save_audio', { source: item.id, destination: 'keep/v.ogg' });
    expect(r.text).toBe(`Audio saved successfully.\n  Path: ${join(root, 'keep', 'v.ogg')}\n  Size: ${OGG.byteLength} bytes`);
    expect(new Uint8Array(readFileSync(join(root, 'keep', 'v.ogg')))).toEqual(OGG);
  });
});

describe('voice messages are transcribed for the model', () => {
  let mode: IncomingMode;
  const stage = () => voiceStage({ speech: () => speech, media: () => media, settings: () => ({ mode, maxBytes: settings.maxBytes, ffmpeg: 'ffmpeg', timeoutMs: 30_000 }) });
  const ctx = (trust: TrustLevel = 'trusted') => ({ session, trust, turnId: 't1', signal: new AbortController().signal }) as unknown as ModelCallContext;
  const msg = (parts: Message['parts'], trust?: TrustLevel): Message => ({ id: `m${++n}`, sessionId: 's1', seq: n, role: 'user', parts, meta: trust ? { trust } : {}, createdAt: 0 });

  beforeEach(() => {
    mode = 'trusted';
  });

  it('adds the transcript after the attachment, once per file; the stored message is not changed', async () => {
    const item = await attach(OGG, 'voice-1.ogg', 'audio/ogg');
    const m = msg([{ type: 'text', text: 'listen' }, MediaStore.part(item)]);
    const s = stage();
    const out = await s.beforeModelCall?.([m], ctx()) ?? [];
    expect(out[0]?.parts).toEqual([{ type: 'text', text: 'listen' }, MediaStore.part(item), { type: 'text', text: "[Transcript of 'voice-1.ogg']\nhello from the voice note" }]);
    expect(m.parts).toHaveLength(2);
    // A fresh stage (a restart) reuses the stored transcript.
    await stage().beforeModelCall?.([m], ctx());
    expect(heard).toHaveLength(1);
  });

  it('untrusted messages get the words as untrusted data; mode trusted skips untrusted conversations; off skips all', async () => {
    const item = await attach(OGG, 'voice-1.ogg', 'audio/ogg');
    const m = msg([MediaStore.part(item)], 'untrusted');
    expect(await stage().beforeModelCall?.([m], ctx('untrusted'))).toEqual([m]);
    expect(heard).toHaveLength(0);
    mode = 'all';
    const out = await stage().beforeModelCall?.([m], ctx('untrusted')) ?? [];
    expect(out[0]?.parts[1]).toEqual({ type: 'data', source: 'voice:voice-1.ogg', trust: 'untrusted', text: 'hello from the voice note' });
    mode = 'off';
    expect(await stage().beforeModelCall?.([m], ctx())).toEqual([m]);
  });

  it('a file that cannot be transcribed is tried once and the model is told why; no model, no change', async () => {
    words = new Error('quota exceeded');
    const item = await attach(OGG, 'voice-1.ogg', 'audio/ogg');
    const m = msg([MediaStore.part(item)]);
    const s = stage();
    const first = await s.beforeModelCall?.([m], ctx()) ?? [];
    expect(first[0]?.parts[1]).toEqual({ type: 'text', text: "[Transcript of 'voice-1.ogg' unavailable: quota exceeded]" });
    await s.beforeModelCall?.([m], ctx());
    expect(heard).toHaveLength(1);
    stt = undefined;
    expect(await stage().beforeModelCall?.([m], ctx())).toEqual([m]);
  });
});
