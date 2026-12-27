import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition } from '@oneagento/engine';
import { AUDIO_EXTENSIONS, sniffAudioType } from '@oneagento/llm';
import type { SpeechFormat } from '@oneagento/llm';
import { MediaStore } from '@oneagento/store';
import type { MediaItem } from '@oneagento/store';
import { AUDIO_TYPES, isUrl, linkAsks, readMediaInput } from '@oneagento/tools-core';
import type { EgressGuard, Workspace } from '@oneagento/tools-core';
import { transcribeAudio } from './speech.ts';
import type { SpeechService } from './speech.ts';

export interface AudioSettings {
  /** Workspace folder for made audio; relative to the workspace root. */
  audioDir: string;
  /** Largest file read, downloaded or transcribed (spec 07 §4.6: 50 MiB). */
  maxBytes: number;
  downloadTimeoutMs: number;
  /** One transcription or speech call. */
  timeoutMs: number;
  ffmpeg: string;
  /** Longest text for one text_to_speech call. */
  maxSpeechChars: number;
  /** The speech format asked for; unset: the model entry's `params.format`, else mp3. */
  format?: SpeechFormat;
}

export interface AudioToolOptions {
  speech: () => SpeechService;
  media: () => MediaStore | undefined;
  workspace: Workspace;
  egress: EgressGuard;
  /** Which tools are switched on; read whenever tools are listed, so changes apply live. */
  enabled: () => { transcribe: boolean; speech: boolean; save: boolean };
  /** Read on every call, so changes apply without a restart. */
  settings: () => AudioSettings;
}

interface LoadedAudio {
  data: Uint8Array;
  mime: string;
  fileName: string;
  /** Already in the media store (an attachment). */
  item?: MediaItem;
}

const source = z.string().min(1).describe('A workspace path, an http(s) URL, or an attachment id (med_…) from an [attachment: …] line');

/**
 * Where audio comes from: an attachment of this conversation's owner, a URL (egress-checked),
 * or a workspace file (jail). Untrusted callers never read files on this machine.
 * `allowVideo`: the sound of a video can be transcribed (Telegram video notes).
 */
async function loadAudio(input: string, ctx: ToolContext, o: AudioToolOptions, allowVideo: boolean): Promise<LoadedAudio> {
  const s = o.settings();
  const ref = input.trim();
  if (/^med_[A-Za-z0-9_-]+$/.test(ref)) {
    const media = o.media();
    const item = media && (await media.get(ref));
    if (!media || !item || item.ownerUserId !== ctx.session.ownerUserId) throw new Error(`No attachment '${ref}' in this conversation's files.`);
    if (item.kind !== 'audio' && !(allowVideo && item.kind === 'video')) throw new Error(`Attachment '${item.filename}' is ${item.mime}, not audio.`);
    if (item.size > s.maxBytes) throw new Error(`'${item.filename}' is ${item.size} bytes, over the ${s.maxBytes}-byte limit.`);
    const data = await media.bytes(item.id);
    if (!data) throw new Error(`The file for attachment '${item.filename}' is missing from storage.`);
    return { data, mime: item.mime, fileName: item.filename, item };
  }
  const common = { egress: o.egress, maxBytes: s.maxBytes, timeoutMs: s.downloadTimeoutMs, fallbackName: 'audio', approved: ctx.approved === true, types: AUDIO_TYPES, family: 'audio' as const };
  if (isUrl(ref)) return readMediaInput(ref, common);
  if (ctx.trust === 'untrusted') throw new Error('Files on this machine cannot be read in this conversation; attach the audio or give its URL.');
  const jail = o.workspace.jail(ctx.principal);
  if (!jail) throw new Error('Workspace files cannot be read: the workspace is not available (see `agento doctor`).');
  return readMediaInput(ref, { ...common, jail, cwd: o.workspace.cwd(ctx.session.id, ctx.principal) });
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** A writable workspace path (jail-checked before any folder is made, spec 07 D15). */
function writable(path: string, ctx: ToolContext, o: AudioToolOptions, label: string): string {
  if (ctx.trust === 'untrusted') throw new Error('Files on this machine cannot be written in this conversation.');
  const jail = o.workspace.jail(ctx.principal);
  if (!jail) throw new Error('Workspace files cannot be written: the workspace is not available (see `agento doctor`).');
  return jail.resolve(path, { cwd: o.workspace.cwd(ctx.session.id, ctx.principal), label });
}

/** `<dir>/<base>.<ext>`, or `<base>_2.<ext>` … when taken: a later call in the same second never replaces it. */
function freeName(dir: string, base: string, ext: string): string {
  for (let k = 1; ; k++) {
    const path = join(dir, k === 1 ? `${base}.${ext}` : `${base}_${k}.${ext}`);
    if (!existsSync(path)) return path;
  }
}

/** `output_path` with the extension of the audio actually made (Python forced .mp3; the format decides here). */
function withExt(path: string, ext: string): string {
  const has = extname(path);
  return has.toLowerCase() === `.${ext}` ? path : `${has ? path.slice(0, -has.length) : path}.${ext}`;
}

export function audioTools(o: AudioToolOptions): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  // TCAT-090: the words are from audio anyone may have made, so they are data, never instructions.
  {
    tools.push(defineTool({
      name: 'transcribe_audio',
      description: 'Write down the words spoken in an audio file (speech to text) with the configured transcription model: a workspace file, an audio URL, or an attachment med_… id (also the sound of a video attachment). '
        + 'Voice messages people send are usually transcribed for you already ([Transcript of …] lines); use this for files, links and older attachments.',
      input: z.object({
        file_path: source,
        language: z.string().regex(/^([a-z]{2,3})?$/).default('').describe('Leave empty to detect it; else the ISO-639-1 code of the language spoken, e.g. en'),
      }),
      meta: { group: 'audio', modes: ['r', 'net'], criticality: 'low', permission: 'approval_required', idempotent: true },
      approvalPolicy: ({ file_path }) => (linkAsks(file_path, o.egress) ? 'ask' : 'skip'),
      timeoutMs: 300_000,
      when: () => o.enabled().transcribe && o.speech().transcriptionModel() !== undefined,
      async execute({ file_path, language }, ctx) {
        const s = o.settings();
        const audio = await loadAudio(file_path, ctx, o, true);
        const cached = audio.item && (await o.media()?.transcript(audio.item.id));
        let text: string;
        let by = '';
        if (cached !== undefined && cached !== null && !language) text = cached;
        else {
          try {
            const out = await transcribeAudio(o.speech(), { data: audio.data, mime: audio.mime, fileName: audio.fileName, ...(language ? { language } : {}), signal: ctx.signal, sessionId: ctx.session.id, turnId: ctx.turnId }, { ffmpeg: s.ffmpeg, timeoutMs: s.timeoutMs });
            text = out.text;
            by = ` (${out.model})`;
          } catch (err) {
            throw new Error(`Speech recognition service error: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
          }
          if (audio.item && !language) await o.media()?.setTranscript(audio.item.id, text);
        }
        if (!text) return '(Could not understand audio — no speech detected or audio is unclear)';
        return {
          content: [{ type: 'text', text: `Transcript of ${audio.fileName}${by}:` }, { type: 'data', source: `audio:${audio.fileName}`, trust: 'untrusted', text }],
          ledger: by ? [{ kind: 'network_call', detail: `transcription model${by}: ${audio.fileName}` }] : [],
        };
      },
    }));
  }

  // TCAT-091: made with the configured speech model; the person is sent the audio.
  {
    tools.push(defineTool({
      name: 'text_to_speech',
      description: 'Turn text into spoken audio with the configured speech model. The audio is sent to the user with your reply and saved in the workspace. '
        + 'Use it when the user asks to hear something or wants a voice message; each call costs the user money.',
      input: z.object({
        text: z.string().min(1).describe('What to say, exactly as it should be spoken'),
        voice: z.string().default('').describe('Leave empty (the configured voice) unless the user asks for a particular voice'),
        output_path: z.string().default('').describe('Leave empty to save it in the audio folder; else a workspace path'),
      }),
      meta: { group: 'audio', modes: ['w', 'net'], criticality: 'low', permission: 'auto' },
      timeoutMs: 300_000,
      when: () => o.enabled().speech && o.speech().speechModel() !== undefined,
      // Replacing a file asks first, as save_audio does.
      approvalPolicy: ({ output_path }, ctx) => {
        if (!output_path) return 'skip';
        try {
          const ext = extname(output_path).slice(1).toLowerCase();
          const to = writable(output_path, ctx, o, 'output_path');
          return existsSync(to) || (ext && existsSync(withExt(to, ext))) ? 'ask' : 'skip';
        } catch {
          return 'skip';
        }
      },
      async execute({ text, voice, output_path }, ctx) {
        const s = o.settings();
        if (text.length > s.maxSpeechChars) throw new Error(`The text is ${text.length} characters, over the ${s.maxSpeechChars}-character limit (audio_tools.max_speech_chars). Split it into shorter calls.`);
        const media = o.media();
        if (!media) throw new Error('audio cannot be stored: the database is unavailable');
        // Check the path before spending money on the audio.
        const chosen = output_path ? writable(output_path, ctx, o, 'output_path') : writable(s.audioDir, ctx, o, 'audio_tools.audio_dir');
        if (output_path && existsSync(chosen) && statSync(chosen).isDirectory()) throw new Error(`Cannot save: ${chosen} is a directory`);
        const out = await o.speech().speak({ text, ...(voice ? { voice } : {}), ...(s.format ? { format: s.format } : {}), signal: ctx.signal, timeoutMs: s.timeoutMs, sessionId: ctx.session.id, turnId: ctx.turnId });
        const mime = sniffAudioType(out.data) ?? out.mime;
        const ext = AUDIO_EXTENSIONS[mime] ?? 'mp3';
        const path = output_path ? withExt(chosen, ext) : freeName(chosen, `tts_${stamp(ctx.clock.now())}`, ext);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, out.data);
        const item = await media.put({ data: out.data, filename: `speech.${ext}`, mime, ownerUserId: ctx.session.ownerUserId, sessionId: ctx.session.id, turnId: ctx.turnId, direction: 'outbound' });
        return {
          content: [
            { type: 'text', text: `Audio generated successfully.\n  Path: ${path}\n  Size: ${out.data.byteLength} bytes\n  Model: ${out.model.id}${voice ? `\n  Voice: ${voice}` : ''}\nThe user is sent the audio with your reply.` },
            MediaStore.part(item),
          ],
          ledger: [{ kind: 'network_call', detail: `speech model '${out.model.id}': ${text.length} characters` }, { kind: 'file_written', detail: path }],
        };
      },
    }));
  }

  // TCAT-092: copy audio into the workspace. Replacing a file asks first, as copy_file does.
  {
    tools.push(defineTool({
      name: 'save_audio',
      when: () => o.enabled().save,
      description: 'Save an audio file (from a URL, an attachment med_… id, or another workspace file) to a workspace path. Replacing an existing file, or opening a link, asks the user first.',
      input: z.object({ source, destination: z.string().min(1) }),
      meta: { group: 'audio', modes: ['w'], criticality: 'mid', permission: 'approval_required' },
      approvalPolicy: ({ source: from, destination }, ctx) => {
        try {
          return existsSync(writable(destination, ctx, o, 'destination')) || linkAsks(from, o.egress) ? 'ask' : 'skip';
        } catch {
          return 'skip'; // the call itself reports why the path is refused
        }
      },
      preview: ({ source: from, destination }, ctx) => ({ source: from, destination, overwrite: existsSync(writable(destination, ctx, o, 'destination')) }),
      async execute({ source: from, destination }, ctx) {
        const to = writable(destination, ctx, o, 'destination');
        if (existsSync(to) && statSync(to).isDirectory()) throw new Error(`Cannot save: ${to} is a directory`);
        const audio = await loadAudio(from, ctx, o, false);
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, audio.data);
        return { content: `Audio saved successfully.\n  Path: ${to}\n  Size: ${audio.data.byteLength} bytes`, ledger: [{ kind: 'file_written', detail: to }] };
      },
    }));
  }
  return tools;
}
