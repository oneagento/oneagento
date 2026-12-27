import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition } from '@oneagento/engine';
import { AUDIO_EXTENSIONS, sniffAudioType, sniffImageType } from '@oneagento/llm';
import type { SpeechFormat } from '@oneagento/llm';
import { MediaStore } from '@oneagento/store';
import { AUDIO_TYPES, isUrl, readMediaInput, runFfmpeg, linkAsks } from '@oneagento/tools-core';
import type { EgressGuard, Workspace } from '@oneagento/tools-core';
import { wavSeconds } from './platform.ts';
import type { DesktopBackend } from './platform.ts';

/** The configured speech model, when there is one (the gateway; tests pass a fake). */
export interface SpeechModel {
  speechModel(): { id: string } | undefined;
  speak(request: { text: string; format?: SpeechFormat; signal?: AbortSignal; sessionId?: string; turnId?: string }): Promise<{ data: Uint8Array; mime: string; model: { id: string } }>;
}

export interface DesktopSettings {
  screenshotDir: string;
  audioDir: string;
  /** Longest recording (spec 07 TCAT-093: 300 s). */
  maxRecordSeconds: number;
  /** `auto`: the speech model if one is configured, else the computer's own voice. */
  speakWith: 'auto' | 'model' | 'system';
  ffmpeg: string;
  maxBytes: number;
  downloadTimeoutMs: number;
}

export interface DesktopToolOptions {
  backend: () => DesktopBackend;
  speech: () => SpeechModel | undefined;
  media: () => MediaStore | undefined;
  workspace: Workspace;
  egress: EgressGuard;
  enabled: () => { screenshot: boolean; record: boolean; play: boolean; speak: boolean };
  settings: () => DesktopSettings;
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function freeName(dir: string, base: string, ext: string): string {
  for (let k = 1; ; k++) {
    const path = join(dir, k === 1 ? `${base}.${ext}` : `${base}_${k}.${ext}`);
    if (!existsSync(path)) return path;
  }
}

/** A workspace path, jail-checked before any folder is made (spec 07 D15). */
function writable(path: string, ctx: ToolContext, o: DesktopToolOptions, label: string): string {
  if (ctx.trust === 'untrusted') throw new Error('This computer cannot be used from this conversation.');
  const jail = o.workspace.jail(ctx.principal);
  if (!jail) throw new Error('Workspace files cannot be written: the workspace is not available (see `agento doctor`).');
  return jail.resolve(path, { cwd: o.workspace.cwd(ctx.session.id, ctx.principal), label });
}

/** `<dir>/<prefix>_<stamp>.<ext>` when no path is given, else the path with the right extension (TCAT-093 forces .wav). */
function outputFile(given: string, prefix: string, dirSetting: string, ext: string, ctx: ToolContext, o: DesktopToolOptions, label: string): string {
  if (!given) return freeName(writable(dirSetting, ctx, o, label), `${prefix}_${stamp(ctx.clock.now())}`, ext);
  const path = writable(given, ctx, o, 'output_path');
  const has = extname(path);
  const fixed = has.toLowerCase() === `.${ext}` ? path : `${has ? path.slice(0, -has.length) : path}.${ext}`;
  if (existsSync(fixed) && statSync(fixed).isDirectory()) throw new Error(`Cannot save: ${fixed} is a directory`);
  return fixed;
}

async function save(path: string, data: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

/** Plays audio bytes: WAV as is, anything else converted with ffmpeg first. Returns seconds played. */
async function playBytes(data: Uint8Array, mime: string, o: DesktopToolOptions, signal: AbortSignal): Promise<number | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'agento-play-'));
  try {
    let wav = data;
    if (sniffAudioType(data) !== 'audio/wav' || wavSeconds(data) === undefined) {
      const converted = await runFfmpeg({ ffmpeg: o.settings().ffmpeg, timeoutMs: 60_000, input: { data, inputExt: AUDIO_EXTENSIONS[mime] ?? 'bin' }, args: ['-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', '-f', 'wav'], output: 'play.wav' });
      if (!converted.ok) throw new Error(`${mime} has to be converted to WAV to play it, and that failed: ${converted.reason}. Install ffmpeg or set desktop_tools.ffmpeg_path.`);
      wav = converted.data;
    }
    const file = join(dir, 'play.wav');
    await writeFile(file, wav);
    await o.backend().play(file, signal);
    return wavSeconds(wav);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const seconds = (s: number | undefined) => (s === undefined ? 'unknown' : `${s.toFixed(1)}s`);

export function desktopTools(o: DesktopToolOptions): ToolDefinition[] {
  return [
    // TCAT-064: the whole screen goes to the model, so the person approves each one.
    defineTool({
      name: 'screenshot',
      description: 'Take a screenshot of this computer\'s screen and look at it. The user approves each one. monitor: 0 = all screens, 1 = the main one, 2+ = others.',
      input: z.object({
        output_path: z.string().default('').describe('Leave empty to save it in the screenshots folder; else a workspace path'),
        monitor: z.number().int().min(0).default(0).describe('0 = all screens, 1 = main, 2+ = others'),
      }),
      meta: { group: 'desktop', modes: ['r', 'w'], criticality: 'high', permission: 'approval_required' },
      preview: ({ output_path, monitor }) => ({ output_path, monitor }),
      timeoutMs: 60_000,
      when: () => o.enabled().screenshot,
      async execute({ output_path, monitor }, ctx) {
        const s = o.settings();
        const media = o.media();
        if (!media) throw new Error('the screenshot cannot be stored: the database is unavailable');
        const path = outputFile(output_path, 'screenshot', s.screenshotDir, 'png', ctx, o, 'desktop_tools.screenshot_dir');
        const data = await o.backend().screenshot(monitor, ctx.signal);
        const mime = sniffImageType(data) ?? 'image/png';
        await save(path, data);
        const item = await media.put({ data, filename: basename(path), mime, ownerUserId: ctx.session.ownerUserId, sessionId: ctx.session.id, turnId: ctx.turnId, direction: 'outbound' });
        return {
          content: [
            { type: 'text', text: `[Screenshot: ${item.filename} (${item.size} bytes, ${mime})]\nSaved to: ${path}` },
            { ...MediaStore.part(item), inline: true },
          ],
          ledger: [{ kind: 'file_written', detail: path }],
        };
      },
    }),

    // TCAT-093: the microphone, so the person approves each recording.
    defineTool({
      name: 'record_audio',
      description: 'Record sound from this computer\'s microphone for a number of seconds and save it as a WAV file in the workspace. The user approves each recording. Use transcribe_audio on the file to read what was said.',
      input: z.object({
        duration: z.number().default(5).describe('Seconds to record'),
        output_path: z.string().default('').describe('Leave empty to save it in the audio folder; else a workspace path (.wav)'),
      }),
      meta: { group: 'desktop', modes: ['r', 'w'], criticality: 'high', permission: 'approval_required' },
      preview: ({ duration, output_path }) => ({ duration, output_path }),
      timeoutMs: 360_000,
      when: () => o.enabled().record,
      async execute({ duration, output_path }, ctx) {
        const s = o.settings();
        if (!(duration > 0) || duration > s.maxRecordSeconds) throw new Error(`Duration must be between 0 and ${s.maxRecordSeconds} seconds (desktop_tools.max_record_seconds).`);
        const path = outputFile(output_path, 'recording', s.audioDir, 'wav', ctx, o, 'desktop_tools.audio_dir');
        const data = await o.backend().record(duration, ctx.signal);
        await save(path, data);
        const got = wavSeconds(data);
        return {
          content: `Audio recorded successfully.\n  Path: ${path}\n  Duration: ${got === undefined ? duration : Math.round(got * 10) / 10}s\n  Size: ${data.byteLength} bytes`,
          ledger: [{ kind: 'file_written', detail: path }],
        };
      },
    }),

    // TCAT-094: audible in the room; no approval, as in Python, except to open a link.
    defineTool({
      name: 'play_audio',
      description: 'Play an audio file out loud on this computer\'s speakers and wait until it ends: a workspace file, an audio URL, or an attachment med_… id.',
      input: z.object({ file_path: z.string().min(1).describe('A workspace path, an http(s) URL, or an attachment id (med_…)') }),
      meta: { group: 'desktop', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      approvalPolicy: ({ file_path }) => (linkAsks(file_path, o.egress) ? 'ask' : 'skip'),
      timeoutMs: 15 * 60_000,
      when: () => o.enabled().play,
      async execute({ file_path }, ctx) {
        const s = o.settings();
        if (ctx.trust === 'untrusted') throw new Error('This computer cannot be used from this conversation.');
        const ref = file_path.trim();
        let audio: { data: Uint8Array; mime: string; fileName: string };
        if (/^med_[A-Za-z0-9_-]+$/.test(ref)) {
          const media = o.media();
          const item = media && (await media.get(ref));
          if (!media || !item || item.ownerUserId !== ctx.session.ownerUserId) throw new Error(`No attachment '${ref}' in this conversation's files.`);
          if (item.kind !== 'audio' && item.kind !== 'video') throw new Error(`Attachment '${item.filename}' is ${item.mime}, not audio.`);
          const data = await media.bytes(item.id);
          if (!data) throw new Error(`The file for attachment '${item.filename}' is missing from storage.`);
          audio = { data, mime: item.mime, fileName: item.filename };
        } else {
          const common = { egress: o.egress, maxBytes: s.maxBytes, timeoutMs: s.downloadTimeoutMs, fallbackName: 'audio', approved: ctx.approved === true, types: AUDIO_TYPES, family: 'audio' as const };
          const jail = o.workspace.jail(ctx.principal);
          if (!isUrl(ref) && !jail) throw new Error('Workspace files cannot be read: the workspace is not available (see `agento doctor`).');
          audio = await readMediaInput(ref, isUrl(ref) ? common : { ...common, ...(jail ? { jail } : {}), cwd: o.workspace.cwd(ctx.session.id, ctx.principal) });
        }
        const played = await playBytes(audio.data, audio.mime, o, ctx.signal);
        return `Audio played successfully.\n  File: ${audio.fileName}\n  Duration: ${seconds(played)}`;
      },
    }),

    // TCAT-095: text to speech, then play it.
    defineTool({
      name: 'speak',
      description: 'Say something out loud on this computer\'s speakers (for the person in the room). Uses the configured speech model, or the computer\'s own voice.',
      input: z.object({
        text: z.string().min(1).describe('What to say'),
        language: z.string().default('').describe('Leave empty; only the computer\'s own voice on Linux uses it (an espeak voice such as en or de)'),
      }),
      meta: { group: 'desktop', modes: ['w'], criticality: 'mid', permission: 'auto' },
      timeoutMs: 15 * 60_000,
      when: () => o.enabled().speak,
      async execute({ text, language }, ctx) {
        const s = o.settings();
        const speech = o.speech();
        const useModel = s.speakWith === 'model' || (s.speakWith === 'auto' && speech?.speechModel() !== undefined);
        // Check the path before spending money on the audio.
        const dir = writable(s.audioDir, ctx, o, 'desktop_tools.audio_dir');
        let data: Uint8Array;
        let mime: string;
        let by: string;
        if (useModel) {
          if (!speech?.speechModel()) throw new Error('desktop_tools.speak_with is model, but no model of kind speech is configured.');
          const out = await speech.speak({ text, signal: ctx.signal, sessionId: ctx.session.id, turnId: ctx.turnId });
          data = out.data;
          mime = sniffAudioType(out.data) ?? out.mime;
          by = `speech model '${out.model.id}'`;
        } else {
          data = await o.backend().say(text, language || undefined, ctx.signal);
          mime = 'audio/wav';
          by = 'the computer\'s voice';
        }
        const path = freeName(dir, `speak_${stamp(ctx.clock.now())}`, AUDIO_EXTENSIONS[mime] ?? 'wav');
        await save(path, data);
        const played = await playBytes(data, mime, o, ctx.signal);
        return {
          content: `Spoke text out loud.\n  Duration: ${seconds(played)}\n  Saved to: ${path}\n  Voice: ${by}`,
          ledger: [...(useModel ? [{ kind: 'network_call' as const, detail: `${by}: ${text.length} characters` }] : []), { kind: 'file_written', detail: path }],
        };
      },
    }),
  ];
}
