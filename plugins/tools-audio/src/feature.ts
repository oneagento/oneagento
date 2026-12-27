import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TOOLS, TURN_STAGES } from '@oneagento/engine';
import { LLM, SPEECH_FORMATS } from '@oneagento/llm';
import type { Gateway, SpeechFormat } from '@oneagento/llm';
import { MEDIA } from '@oneagento/store';
import { egressGuard, WORKSPACE } from '@oneagento/tools-core';
import type { SpeechService } from './speech.ts';
import { audioTools } from './tools.ts';
import type { AudioSettings } from './tools.ts';
import { voiceStage } from './voice.ts';
import type { IncomingMode } from './voice.ts';

export const AUDIO_SECTION = 'audio_tools';

export interface AudioFeatureOptions {
  /** Replaces the gateway (tests). */
  speech?: SpeechService;
}

/** The gateway as the audio tools see it. */
export function gatewaySpeech(llm: () => Gateway): SpeechService {
  return {
    transcriptionModel: () => llm().transcriptionModel(),
    speechModel: () => llm().speechModel(),
    transcriptionTarget: () => llm().transcriptionTarget(),
    transcribe: (request) => llm().transcribe(request),
    speak: (request) => llm().speak(request),
  };
}

/**
 * Audio (spec 07 §4.6 TCAT-090–092, ADR 0023): speech to text and text to speech with
 * models of kind `transcription` and `speech` (`positions.transcription` / `positions.speech`,
 * else the first of each), and voice messages transcribed for the agent. Recording, playing and
 * speaking out loud are in the desktop plugin, never in a server image.
 */
export function audioFeature(options: AudioFeatureOptions = {}): Feature {
  return {
    name: 'tools-audio',
    schema(registry) {
      registry.section(
        AUDIO_SECTION,
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer the audio tools (the plugin being listed under plugins: is the switch; this turns them off without removing it). transcribe_audio is offered while a model of kind transcription is configured, text_to_speech while one of kind speech is.' })),
            enable_transcribe: z.boolean().default(true).meta(meta({ description: 'Offer transcribe_audio (speech to text).' })),
            enable_tts: z.boolean().default(true).meta(meta({ description: 'Offer text_to_speech.' })),
            enable_save: z.boolean().default(true).meta(meta({ description: 'Offer save_audio (copies audio into the workspace).' })),
            transcribe_incoming: z.enum(['off', 'trusted', 'all']).default('trusted').meta(meta({ description: 'Transcribe voice messages and audio people send, so the agent reads what was said (each file once; it costs a little per minute). trusted: only in conversations of trusted people; all: also strangers on open channels; off: never (the agent can still call transcribe_audio).' })),
            audio_dir: z.string().min(1).default('audio').meta(meta({ description: 'Workspace folder for audio text_to_speech makes (relative to the workspace root).' })),
            speech_format: z.enum(SPEECH_FORMATS).optional().meta(meta({ description: 'Format text_to_speech asks for: mp3, wav, opus (plays as a voice note on Telegram), aac, flac. Unset: the speech model\'s params.format, else mp3.' })),
            max_speech_chars: z.number().int().min(1).max(100_000).default(4096).meta(meta({ description: 'Longest text one text_to_speech call may speak (OpenAI takes 4096 characters, Groq Orpheus 200).' })),
            max_file_size_bytes: z.number().int().positive().default(50 * 1024 * 1024).meta(meta({ description: 'Largest audio file read, downloaded or transcribed.' })),
            download_timeout_seconds: z.number().positive().default(60).meta(meta({ description: 'How long a download may take.' })),
            timeout_seconds: z.number().positive().max(900).default(120).meta(meta({ description: 'How long one transcription or speech call may take.' })),
            ffmpeg_path: z.string().min(1).default('ffmpeg').meta(meta({ description: 'The ffmpeg program used to convert audio the transcription model does not take (e.g. Opus voice notes for a chat model).' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'tools-audio',
      requires: ['tools-core', 'llm', 'engine'],
      setup(ctx) {
        const config = () => ctx.services.get(CONFIG);
        const c = <T,>(key: string) => config().get<T>(`${AUDIO_SECTION}.${key}`);
        const speech = (): SpeechService => options.speech ?? gatewaySpeech(() => ctx.services.get(LLM));
        // Also run by `agento doctor`. Models can be added at runtime: the tools appear when one is.
        const check = () => {
          if (!c<boolean>('enabled')) {
            ctx.diagnostics.disabled('audio_tools.enabled is false');
            return;
          }
          const offered: string[] = [];
          const problems: string[] = [];
          const sp = speech();
          const stt = sp.transcriptionModel();
          if (stt) {
            try {
              sp.transcriptionTarget();
              if (c<boolean>('enable_transcribe')) offered.push(`transcribe_audio with ${stt.id}`);
              if (c<IncomingMode>('transcribe_incoming') !== 'off') offered.push('voice messages transcribed');
            } catch (err) {
              problems.push(err instanceof Error ? err.message : String(err));
            }
          }
          const tts = sp.speechModel();
          if (tts) {
            try {
              if (!options.speech) ctx.services.get(LLM).speechTarget();
              if (c<boolean>('enable_tts')) offered.push(`text_to_speech with ${tts.id}`);
            } catch (err) {
              problems.push(err instanceof Error ? err.message : String(err));
            }
          }
          if (c<boolean>('enable_save')) offered.push('save_audio');
          const fix = { kind: 'config' as const, path: 'models' };
          if (problems.length) ctx.diagnostics.degraded(problems.join('; '), { fix: { ...fix, hint: 'fix the transcription or speech model, or its provider' } });
          else if (!stt && !tts) {
            ctx.diagnostics.degraded(`no transcription or speech model: only ${offered.join(', ') || 'nothing'} is offered`, { fix: { ...fix, hint: 'add a model with kind: transcription (e.g. provider openai, model whisper-1; or groq whisper-large-v3-turbo) and/or kind: speech (e.g. openai gpt-4o-mini-tts with params.voice)' } });
          } else ctx.diagnostics.ok(offered.join(', '));
        };
        const settings = (): AudioSettings => ({
          audioDir: c<string>('audio_dir'), maxBytes: c<number>('max_file_size_bytes'), downloadTimeoutMs: c<number>('download_timeout_seconds') * 1000,
          timeoutMs: c<number>('timeout_seconds') * 1000, ffmpeg: c<string>('ffmpeg_path'), maxSpeechChars: c<number>('max_speech_chars'),
          ...(c<SpeechFormat | undefined>('speech_format') ? { format: c<SpeechFormat>('speech_format') } : {}),
        });
        ctx.register(TURN_STAGES, 'voice-transcripts', voiceStage({
          speech, media: () => ctx.services.tryGet(MEDIA), logger: ctx.logger,
          settings: () => {
            const s = settings();
            return { mode: c<boolean>('enabled') ? c<IncomingMode>('transcribe_incoming') : 'off', maxBytes: s.maxBytes, ffmpeg: s.ffmpeg, timeoutMs: s.timeoutMs };
          },
        }));
        ctx.onCheck(check);
        ctx.onStart(() => {
          check();
          for (const section of ['providers', 'models', 'positions', AUDIO_SECTION]) config().subscribe(section, check);
          const tools = audioTools({
            speech, media: () => ctx.services.tryGet(MEDIA), workspace: ctx.services.get(WORKSPACE),
            egress: egressGuard(config()),
            enabled: () => ({ transcribe: c<boolean>('enabled') && c<boolean>('enable_transcribe'), speech: c<boolean>('enabled') && c<boolean>('enable_tts'), save: c<boolean>('enabled') && c<boolean>('enable_save') }), settings,
          });
          const registry = ctx.services.get(TOOLS);
          for (const t of tools) registry.add(t, { source: 'plugin:tools-audio', priority: 30 });
        });
      },
    },
  };
}
