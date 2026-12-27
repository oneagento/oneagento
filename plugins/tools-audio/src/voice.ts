import type { ContentPart, Message, Part } from '@oneagento/contracts';
import type { ModelCallContext, TurnStage } from '@oneagento/engine';
import type { Logger } from '@oneagento/kernel';
import type { MediaStore } from '@oneagento/store';
import { transcribeAudio } from './speech.ts';
import type { SpeechService } from './speech.ts';

export type IncomingMode = 'off' | 'trusted' | 'all';

export interface VoiceStageOptions {
  speech: () => SpeechService;
  media: () => MediaStore | undefined;
  logger?: Logger;
  settings: () => { mode: IncomingMode; maxBytes: number; ffmpeg: string; timeoutMs: number };
}

type MediaPart = Extract<Part, { type: 'media' }>;

/**
 * Voice messages and audio people send are transcribed for the model (architecture 08 §4,
 * spec 10 open question on voice notes; ADR 0023). Each file is transcribed once: the text is
 * kept with the stored file and reused on every later call. The stored conversation is not
 * changed; the transcript is added to the copy sent to the model, after the attachment line.
 *
 * - `trusted` (default): conversations of trusted people only, so strangers on an open channel
 *   cannot spend the operator's money; `all`: every conversation; `off`: never.
 * - A message marked untrusted gets its transcript as untrusted data, like its text.
 * - A file that cannot be transcribed is tried once per process; the model is told why.
 */
export function voiceStage(o: VoiceStageOptions): TurnStage {
  const failed = new Map<string, string>();
  const busy = new Map<string, Promise<string | undefined>>();

  const transcriptOf = async (part: MediaPart, ctx: ModelCallContext, maxBytes: number, ffmpeg: string, timeoutMs: number): Promise<string | undefined> => {
    const media = o.media();
    if (!media) return undefined;
    const stored = await media.transcript(part.mediaId);
    if (stored !== undefined) return stored;
    if (failed.has(part.mediaId)) return undefined;
    const running = busy.get(part.mediaId);
    if (running) return running;
    const job = (async () => {
      try {
        const item = await media.get(part.mediaId);
        if (!item) throw new Error('the file is no longer stored');
        if (item.size > maxBytes) throw new Error(`it is ${item.size} bytes, over the ${maxBytes}-byte limit (audio_tools.max_file_size_bytes)`);
        const data = await media.bytes(item.id);
        if (!data) throw new Error('the file is missing from storage');
        const out = await transcribeAudio(o.speech(), { data, mime: item.mime, fileName: item.filename, signal: ctx.signal, sessionId: ctx.session.id, turnId: ctx.turnId }, { ffmpeg, timeoutMs });
        await media.setTranscript(item.id, out.text);
        return out.text;
      } catch (err) {
        if (ctx.signal.aborted) return undefined;
        const reason = err instanceof Error ? err.message : String(err);
        failed.set(part.mediaId, reason.slice(0, 300));
        o.logger?.warn('voice message not transcribed', { mediaId: part.mediaId, reason });
        return undefined;
      } finally {
        busy.delete(part.mediaId);
      }
    })();
    busy.set(part.mediaId, job);
    return job;
  };

  return {
    // After compaction (100), which may replace the window.
    order: 150,
    async beforeModelCall(messages: Message[], ctx: ModelCallContext): Promise<Message[]> {
      const s = o.settings();
      if (s.mode === 'off' || (s.mode === 'trusted' && ctx.trust === 'untrusted')) return messages;
      const hasAudio = (m: Message) => m.role === 'user' && m.parts.some((p) => p.type === 'media' && p.kind === 'audio');
      if (!messages.some(hasAudio)) return messages;
      let speech: SpeechService;
      try {
        speech = o.speech();
        if (!speech.transcriptionModel()) return messages;
      } catch {
        return messages;
      }
      const out: Message[] = [];
      for (const m of messages) {
        if (!hasAudio(m)) {
          out.push(m);
          continue;
        }
        const untrusted = m.meta.trust === 'untrusted';
        const parts: Part[] = [];
        for (const p of m.parts) {
          parts.push(p);
          if (p.type !== 'media' || p.kind !== 'audio') continue;
          const name = p.filename ?? p.mediaId;
          const text = await transcriptOf(p, ctx, s.maxBytes, s.ffmpeg, s.timeoutMs);
          let note: ContentPart;
          if (text === undefined) {
            const why = failed.get(p.mediaId);
            if (!why) continue;
            note = { type: 'text', text: `[Transcript of '${name}' unavailable: ${why}]` };
          } else if (!text) note = { type: 'text', text: `[Transcript of '${name}': no speech detected]` };
          else if (untrusted) note = { type: 'data', source: `voice:${name}`, trust: 'untrusted', text };
          else note = { type: 'text', text: `[Transcript of '${name}']\n${text}` };
          parts.push(note);
        }
        out.push({ ...m, parts });
      }
      return out;
    },
  };
}
