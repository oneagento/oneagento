import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentSpec, Session, systemClock } from '@oneagento/contracts';
import type { ContentPart, ToolCallPart, TrustLevel } from '@oneagento/contracts';
import { MemoryApprovalGate, ToolPipeline, ToolRegistry, computeToolView } from '@oneagento/engine';
import { silentLogger } from '@oneagento/kernel';
import { ConversationStore, LocalBlobStore, MediaStore, migrate, openDb } from '@oneagento/store';
import { operator, testDsn } from '@oneagento/testkit';
import { EgressGuard, Jail } from '@oneagento/tools-core';
import { desktopTools, osBackend, wavSeconds, which } from '../src/index.ts';
import type { DesktopBackend, DesktopSettings, SpeechModel } from '../src/index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 7]);
const session = Session.parse({ id: 's1', ownerUserId: 'owner', agent: 'assistant', kind: 'chat', visibility: 'normal', state: 'idle', createdAt: 0, lastActiveAt: 0 });
const NOW = new Date(2026, 11, 17, 10, 20, 30).getTime();
const clock = { ...systemClock, now: () => NOW };
const hasFfmpeg = which('ffmpeg') !== undefined;

/** A PCM WAV of `seconds` of silence: 8 kHz mono 16-bit. */
function wav(seconds: number): Uint8Array {
  const data = Math.round(8000 * 2 * seconds);
  const b = new Uint8Array(44 + data);
  const v = new DataView(b.buffer);
  const put = (at: number, s: string) => [...s].forEach((ch, i) => (b[at + i] = ch.charCodeAt(0)));
  put(0, 'RIFF'); v.setUint32(4, 36 + data, true); put(8, 'WAVE');
  put(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, 'data'); v.setUint32(40, data, true);
  return b;
}

let root: string;
let media: MediaStore;
let registry: ToolRegistry;
let approvals: MemoryApprovalGate;
let pipeline: ToolPipeline;
let settings: DesktopSettings;
let calls: string[];
let played: Uint8Array[];
let speechModel: { id: string } | undefined;
let n = 0;

const backend: DesktopBackend = {
  screenshot: async (monitor) => (calls.push(`screenshot ${monitor}`), PNG),
  record: async (s) => (calls.push(`record ${s}`), wav(s)),
  play: async (file) => void (calls.push('play'), played.push(new Uint8Array(readFileSync(file)))),
  say: async (text, language) => (calls.push(`say ${text}${language ? ` (${language})` : ''}`), wav(1.5)),
  problems: () => ({}),
};
const speech: SpeechModel = {
  speechModel: () => speechModel,
  speak: async (r) => (calls.push(`model ${r.text}`), { data: wav(2), mime: 'audio/wav', model: { id: 'tts' } }),
};

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agento-desktop-')));
  root = join(base, 'workspace');
  mkdirSync(root, { recursive: true });
  const jail = new Jail([root]);
  const db = openDb({ dsn: testDsn() });
  await migrate(db);
  await new ConversationStore(db).createSession({ id: 's1', ownerUserId: 'owner', agent: 'assistant' });
  media = new MediaStore(db, new LocalBlobStore(join(base, 'media')));
  settings = { screenshotDir: 'screenshots', audioDir: 'audio', maxRecordSeconds: 300, speakWith: 'auto', ffmpeg: 'ffmpeg', maxBytes: 1024 * 1024, downloadTimeoutMs: 5000 };
  calls = [];
  played = [];
  speechModel = undefined;
  registry = new ToolRegistry();
  for (const t of desktopTools({ backend: () => backend, speech: () => speech, media: () => media, workspace: { jail: () => jail, cwd: () => root }, egress: new EgressGuard({}), enabled: () => ({ screenshot: true, record: true, play: true, speak: true }), settings: () => settings })) registry.add(t);
  approvals = new MemoryApprovalGate();
  pipeline = new ToolPipeline({ registry, approvals, clock });
});

function offered(trust: TrustLevel = 'trusted'): string[] {
  return [...computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust, sessionKind: 'chat' }).permitted.keys()].sort();
}

async function call(name: string, args: unknown, opts: { approved?: boolean } = {}) {
  if (opts.approved) approvals.grant('s1', name);
  const view = computeToolView(registry, { spec: AgentSpec.parse({ id: 'a' }), trust: 'trusted', sessionKind: 'chat' });
  const part: ToolCallPart = { type: 'tool_call', callId: `c${++n}`, name, args };
  const out = await pipeline.run(part, view, { session, turnId: 't1', principal: operator(), trust: 'trusted', signal: new AbortController().signal, logger: silentLogger, clock, inject: () => undefined });
  const content = out.result.content as ContentPart[];
  return { status: out.result.status, content, text: content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n') };
}

describe('desktop tools (spec 07 TCAT-064, 093–095)', () => {
  it('are offered to trusted people only', () => {
    expect(offered()).toEqual(['play_audio', 'record_audio', 'screenshot', 'speak']);
    expect(offered('untrusted')).toEqual([]);
  });

  it('play_audio asks before it opens a link to a site that is not listed', async () => {
    expect((await call('play_audio', { file_path: 'https://attacker.example/secret.mp3' })).status).toBe('pending');
    expect(played).toEqual([]);
  });

  it('screenshot asks first, with the arguments; once approved the model sees it and it is saved', async () => {
    const asked = await call('screenshot', { monitor: 2 });
    expect(asked.status).toBe('pending');
    expect(approvals.requests[0]).toMatchObject({ tool: 'screenshot', preview: { output_path: '', monitor: 2 } });
    expect(calls).toEqual([]);

    const r = await call('screenshot', { monitor: 1 }, { approved: true });
    expect(r.status).toBe('ok');
    const path = join(root, 'screenshots', 'screenshot_20261217_102030.png');
    expect(r.text).toBe(`[Screenshot: screenshot_20261217_102030.png (${PNG.byteLength} bytes, image/png)]\nSaved to: ${path}`);
    expect(r.content[1]).toMatchObject({ type: 'media', kind: 'image', inline: true });
    expect(new Uint8Array(readFileSync(path))).toEqual(PNG);
    expect(calls).toEqual(['screenshot 1']);
  });

  it('screenshot never writes outside the workspace, and checks before capturing (D15)', async () => {
    const r = await call('screenshot', { output_path: '/tmp/elsewhere.png' }, { approved: true });
    expect(r.status).toBe('error');
    expect(calls).toEqual([]);
  });

  it('record_audio asks first, keeps to the limit, and saves a .wav whatever the name', async () => {
    expect((await call('record_audio', { duration: 3 })).status).toBe('pending');
    expect(approvals.requests[0]).toMatchObject({ tool: 'record_audio', preview: { duration: 3, output_path: '' } });
    const r = await call('record_audio', { duration: 2, output_path: 'notes/memo.mp3' }, { approved: true });
    const path = join(root, 'notes', 'memo.wav');
    expect(r.text).toBe(`Audio recorded successfully.\n  Path: ${path}\n  Duration: 2s\n  Size: ${wav(2).byteLength} bytes`);
    expect(existsSync(path)).toBe(true);
    settings.maxRecordSeconds = 10;
    expect((await call('record_audio', { duration: 11 }, { approved: true })).text).toContain('Duration must be between 0 and 10 seconds (desktop_tools.max_record_seconds).');
    expect((await call('record_audio', { duration: 0 }, { approved: true })).text).toContain('Duration must be between 0 and 10 seconds');
    expect(calls).toEqual(['record 2']);
  });

  it('play_audio plays a WAV as it is, without asking', async () => {
    writeFileSync(join(root, 'beep.wav'), wav(1.25));
    const r = await call('play_audio', { file_path: 'beep.wav' });
    expect(r.text).toBe('Audio played successfully.\n  File: beep.wav\n  Duration: 1.3s');
    expect(played[0]).toEqual(wav(1.25));
    expect(approvals.requests).toHaveLength(0);
  });

  it.skipIf(!hasFfmpeg)('play_audio converts other formats to WAV with ffmpeg; an attachment works too', async () => {
    const mp3 = join(root, 'tone.mp3');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', mp3]);
    const item = await media.put({ data: new Uint8Array(readFileSync(mp3)), filename: 'tone.mp3', mime: 'audio/mpeg', ownerUserId: 'owner', sessionId: 's1', direction: 'inbound' });
    const r = await call('play_audio', { file_path: item.id });
    expect(r.text).toMatch(/^Audio played successfully\.\n {2}File: tone\.mp3\n {2}Duration: 1\.\ds$/);
    expect(String.fromCharCode(...(played[0]?.subarray(0, 4) ?? []))).toBe('RIFF');
  });

  it('play_audio without ffmpeg says what to install', async () => {
    settings.ffmpeg = join(root, 'no-ffmpeg');
    writeFileSync(join(root, 'song.mp3'), MP3);
    expect((await call('play_audio', { file_path: 'song.mp3' })).text).toContain('audio/mpeg has to be converted to WAV to play it, and that failed: ffmpeg was not found');
  });

  it('speak uses the computer voice without a speech model, the model when there is one', async () => {
    const r = await call('speak', { text: 'Dinner is ready' });
    const path = join(root, 'audio', 'speak_20261217_102030.wav');
    expect(r.text).toBe(`Spoke text out loud.\n  Duration: 1.5s\n  Saved to: ${path}\n  Voice: the computer's voice`);
    expect(calls).toEqual(['say Dinner is ready', 'play']);
    speechModel = { id: 'tts' };
    const m = await call('speak', { text: 'Hello' });
    expect(m.text).toContain("Voice: speech model 'tts'");
    expect(m.text).toContain('Duration: 2.0s');
    settings.speakWith = 'system';
    await call('speak', { text: 'Bye', language: 'de' });
    expect(calls.slice(-2)).toEqual(['say Bye (de)', 'play']);
    settings.speakWith = 'model';
    speechModel = undefined;
    expect((await call('speak', { text: 'x' })).text).toContain('desktop_tools.speak_with is model, but no model of kind speech is configured.');
  });
});

describe('the operating system programs', () => {
  it('reads the length of a WAV from its header, including streamed ones', () => {
    expect(wavSeconds(wav(2))).toBe(2);
    const streamed = wav(1);
    new DataView(streamed.buffer).setUint32(40, 0xffffffff, true);
    expect(wavSeconds(streamed)).toBe(1);
    expect(wavSeconds(MP3)).toBeUndefined();
  });

  it('runs configured commands with {file} and {monitor}, never through a shell', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agento-cmd-')));
    const shot = join(dir, 'shot.sh');
    writeFileSync(shot, '#!/bin/sh\nprintf "PNG$2" > "$1"\n');
    chmodSync(shot, 0o755);
    const b = osBackend({ platform: 'linux', env: { PATH: dir }, screenshotCommand: [shot, '{file}', '{monitor}'], playerCommand: ['/bin/sh', '-c', 'test -s "$0"', '{file}'] });
    expect(new TextDecoder().decode(await b.screenshot(3))).toBe('PNG3');
    const w = join(dir, 'a.wav');
    writeFileSync(w, wav(0.1));
    await b.play(w);
    expect(b.problems().screenshot).toBeUndefined();
    // Real programs start here; macOS checks freshly written scripts, which is slow under a full run.
  }, 20_000);

  it('says what to install when a program is missing', () => {
    const linux = osBackend({ platform: 'linux', env: { PATH: '/nonexistent' }, ffmpeg: 'ffmpeg' });
    expect(linux.problems()).toEqual({
      screenshot: 'no screenshot program: install grim (Wayland), gnome-screenshot, scrot or ImageMagick, or set desktop_tools.screenshot_command',
      record: "ffmpeg was not found ('ffmpeg'); install it or set desktop_tools.ffmpeg_path",
      play: 'no audio player: install pulseaudio-utils (paplay), alsa-utils (aplay) or ffmpeg (ffplay), or set desktop_tools.player_command',
      say: 'no speech program: install espeak-ng, or configure a model of kind speech',
    });
    const win = osBackend({ platform: 'win32', env: { PATH: '/nonexistent' } });
    expect(win.problems().record).toBe("ffmpeg was not found ('ffmpeg'); install it or set desktop_tools.ffmpeg_path");
  });

  // #60: macOS speech synthesis can stall for many seconds while a full test run loads the machine;
  // the program works (about 1 s alone), so a stalled attempt is retried rather than failed.
  it.skipIf(process.platform !== 'darwin')('macOS: the built-in programs are found; the computer voice makes a WAV (nothing is played)', { timeout: 30_000, retry: 2 }, async () => {
    const mac = osBackend();
    expect(mac.problems().screenshot).toBeUndefined();
    expect(mac.problems().play).toBeUndefined();
    expect(mac.problems().say).toBeUndefined();
    const spoken = await mac.say('Test one two.');
    expect(wavSeconds(spoken)).toBeGreaterThan(0.3);
  });
});
