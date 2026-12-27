import type { SpeechFormat } from '@oneagento/llm';
import { AUDIO_EXTENSIONS, normalAudioMime } from '@oneagento/llm';
import { toSpeechWav } from '@oneagento/tools-core';

/** The part of the gateway the audio tools need (tests pass a fake). */
export interface SpeechService {
  transcriptionModel(): { id: string } | undefined;
  speechModel(): { id: string } | undefined;
  /** Audio types the transcription model takes. Throws when the model cannot be called. */
  transcriptionTarget(): { accepts: readonly string[] };
  transcribe(request: { data: Uint8Array; mime: string; fileName?: string; language?: string; signal?: AbortSignal; timeoutMs?: number; sessionId?: string; turnId?: string }): Promise<{ text: string; model: { id: string } }>;
  speak(request: { text: string; voice?: string; format?: SpeechFormat; signal?: AbortSignal; timeoutMs?: number; sessionId?: string; turnId?: string }): Promise<{ data: Uint8Array; mime: string; model: { id: string } }>;
}

export interface TranscribeInput {
  data: Uint8Array;
  mime: string;
  fileName: string;
  language?: string;
  signal?: AbortSignal;
  sessionId?: string;
  turnId?: string;
}

export interface TranscribeSettings {
  ffmpeg: string;
  timeoutMs: number;
}

/**
 * Speech to text for one file. Audio the model does not take (an Opus voice note for a chat
 * model, AAC, AIFF, the sound of a video) is first turned into 16 kHz mono WAV with ffmpeg.
 */
export async function transcribeAudio(speech: SpeechService, input: TranscribeInput, s: TranscribeSettings): Promise<{ text: string; model: string; converted: boolean }> {
  const accepts = speech.transcriptionTarget().accepts;
  let { data, mime, fileName } = input;
  mime = normalAudioMime(mime);
  let converted = false;
  if (!accepts.includes(mime)) {
    const ext = AUDIO_EXTENSIONS[mime] ?? /\.([a-z0-9]+)$/i.exec(fileName)?.[1] ?? 'bin';
    const wav = await toSpeechWav(data, ext, s.ffmpeg, s.timeoutMs);
    if (!wav.ok) {
      throw new Error(`the transcription model does not take ${mime} (it takes ${accepts.join(', ')}), and converting it failed: ${wav.reason}. Install ffmpeg or set audio_tools.ffmpeg_path.`);
    }
    data = wav.data;
    mime = 'audio/wav';
    fileName = `${fileName.replace(/\.[^.]*$/, '') || 'audio'}.wav`;
    converted = true;
  }
  const out = await speech.transcribe({
    data, mime, fileName, timeoutMs: s.timeoutMs,
    ...(input.language ? { language: input.language } : {}), ...(input.signal ? { signal: input.signal } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.turnId ? { turnId: input.turnId } : {}),
  });
  return { text: out.text, model: out.model.id, converted };
}
