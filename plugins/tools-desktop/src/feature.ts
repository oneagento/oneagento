import { existsSync } from 'node:fs';
import { z } from 'zod';
import { CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { TOOLS } from '@oneagento/engine';
import { LLM } from '@oneagento/llm';
import { MEDIA } from '@oneagento/store';
import { egressGuard, WORKSPACE } from '@oneagento/tools-core';
import { osBackend } from './platform.ts';
import type { DesktopBackend } from './platform.ts';
import { desktopTools } from './tools.ts';
import type { DesktopSettings, SpeechModel } from './tools.ts';

export const DESKTOP_SECTION = 'desktop_tools';

export interface DesktopFeatureOptions {
  /** `desktop` or `server` (`agento run --mode`); the tools exist only on a desktop. */
  mode?: 'desktop' | 'server';
  /** Replaces the operating system's programs (tests). */
  backend?: DesktopBackend;
  /** Replaces the gateway's speech model (tests). */
  speech?: SpeechModel;
  /** Replaces the container check (tests). */
  inContainer?: boolean;
}

/** Docker and Podman leave these behind; a container has no screen, microphone or speakers. */
export function runningInContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv') || process.env.container !== undefined;
}

/**
 * Desktop tools (spec 07 TCAT-064, 093–095, ADR 0024): screenshot, record_audio,
 * play_audio and speak, through the operating system's own programs. Decision N12 / spec 07 Q4:
 * only on a desktop — in server mode or a container the plugin reports itself off and offers
 * nothing, and the plugin is never copied into the server image (layer-check).
 */
export function desktopFeature(options: DesktopFeatureOptions = {}): Feature {
  return {
    name: 'tools-desktop',
    schema(registry) {
      registry.section(
        DESKTOP_SECTION,
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer the desktop tools (the plugin being listed under plugins: is the switch; this turns them off without removing it). Never offered in server mode or a container.' })),
            enable_screenshot: z.boolean().default(true).meta(meta({ description: 'Offer screenshot (asks each time).' })),
            enable_record: z.boolean().default(true).meta(meta({ description: 'Offer record_audio (the microphone; asks each time).' })),
            enable_play: z.boolean().default(true).meta(meta({ description: 'Offer play_audio (plays out loud).' })),
            enable_speak: z.boolean().default(true).meta(meta({ description: 'Offer speak (says text out loud).' })),
            screenshot_dir: z.string().min(1).default('screenshots').meta(meta({ description: 'Workspace folder for screenshots.' })),
            audio_dir: z.string().min(1).default('audio').meta(meta({ description: 'Workspace folder for recordings and spoken audio.' })),
            max_record_seconds: z.number().positive().max(3600).default(300).meta(meta({ description: 'Longest recording.' })),
            speak_with: z.enum(['auto', 'model', 'system']).default('auto').meta(meta({ description: 'speak uses: auto = the speech model if one is configured, else the computer\'s own voice; model; system (the computer\'s voice: say, espeak-ng, Windows speech).' })),
            system_voice: z.string().min(1).optional().meta(meta({ description: 'The computer voice for speak (say -v, espeak -v, or a Windows voice name). Unset: the default voice.' })),
            record_device: z.string().min(1).optional().meta(meta({ description: 'The microphone, as an ffmpeg input: macOS ":0" (default ":default"), Linux a pulse or alsa name (default "default"), Windows "audio=<name>" (required there).' })),
            screenshot_command: z.array(z.string().min(1)).min(1).optional().meta(meta({ description: 'Replaces the screenshot program: the program and its arguments; {file} is the PNG to write, {monitor} the monitor number.' })),
            player_command: z.array(z.string().min(1)).min(1).optional().meta(meta({ description: 'Replaces the audio player: the program and its arguments; {file} is a WAV file.' })),
            ffmpeg_path: z.string().min(1).default('ffmpeg').meta(meta({ description: 'The ffmpeg program, for recording and for playing formats other than WAV.' })),
            max_file_size_bytes: z.number().int().positive().default(50 * 1024 * 1024).meta(meta({ description: 'Largest audio file play_audio reads or downloads.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'tools-desktop',
      requires: ['tools-core', 'engine'],
      setup(ctx) {
        const config = () => ctx.services.get(CONFIG);
        const c = <T,>(key: string) => config().get<T>(`${DESKTOP_SECTION}.${key}`);
        const off = options.mode === 'server'
          ? 'off in server mode: the desktop tools need this computer\'s screen, microphone and speakers (agento run --mode desktop)'
          : (options.inContainer ?? runningInContainer()) ? 'off in a container: there is no screen, microphone or speakers here' : undefined;
        const backend = (): DesktopBackend => options.backend ?? osBackend({
          ffmpeg: c<string>('ffmpeg_path'),
          ...(c<string[] | undefined>('screenshot_command') ? { screenshotCommand: c<string[]>('screenshot_command') } : {}),
          ...(c<string[] | undefined>('player_command') ? { playerCommand: c<string[]>('player_command') } : {}),
          ...(c<string | undefined>('record_device') ? { recordDevice: c<string>('record_device') } : {}),
          ...(c<string | undefined>('system_voice') ? { systemVoice: c<string>('system_voice') } : {}),
        });
        const speech = (): SpeechModel | undefined => options.speech ?? ctx.services.tryGet(LLM);
        const enabled = () => {
          const on = !off && c<boolean>('enabled');
          return { screenshot: on && c<boolean>('enable_screenshot'), record: on && c<boolean>('enable_record'), play: on && c<boolean>('enable_play'), speak: on && c<boolean>('enable_speak') };
        };
        // Also run by `agento doctor`: which tools work here, and what is missing for the rest.
        const check = () => {
          if (off) return ctx.diagnostics.disabled(off);
          if (!c<boolean>('enabled')) return ctx.diagnostics.disabled('desktop_tools.enabled is false');
          const problems = backend().problems();
          const e = enabled();
          const hasModel = (() => {
            try {
              return speech()?.speechModel() !== undefined;
            } catch {
              return false;
            }
          })();
          const speakWith = c<'auto' | 'model' | 'system'>('speak_with');
          const speakProblem = speakWith === 'model' ? (hasModel ? undefined : 'no model of kind speech is configured (desktop_tools.speak_with: model)') : speakWith === 'auto' && hasModel ? undefined : problems.say;
          const parts: [string, boolean, string | undefined][] = [
            ['screenshot', e.screenshot, problems.screenshot],
            ['record_audio', e.record, problems.record],
            ['play_audio', e.play, problems.play],
            ['speak', e.speak, speakProblem ?? (problems.play && 'it needs an audio player')],
          ];
          const ok = parts.filter(([, on, p]) => on && !p).map(([n]) => n);
          const bad = parts.filter(([, on, p]) => on && p).map(([n, , p]) => `${n}: ${p}`);
          if (bad.length) ctx.diagnostics.degraded(`${ok.length ? `${ok.join(', ')} ready; ` : ''}${bad.join('; ')}`, { fix: { kind: 'config', path: DESKTOP_SECTION, hint: 'install the missing program, or point desktop_tools at one' } });
          else ctx.diagnostics.ok(`${ok.join(', ') || 'no tools switched on'}${e.speak ? ` (speak with ${speakWith === 'system' || (speakWith === 'auto' && !hasModel) ? 'the computer\'s voice' : 'the speech model'})` : ''}`);
        };
        ctx.onCheck(check);
        ctx.onStart(() => {
          check();
          if (off) return;
          for (const section of ['models', 'positions', DESKTOP_SECTION]) config().subscribe(section, check);
          const settings = (): DesktopSettings => ({
            screenshotDir: c<string>('screenshot_dir'), audioDir: c<string>('audio_dir'), maxRecordSeconds: c<number>('max_record_seconds'),
            speakWith: c<'auto' | 'model' | 'system'>('speak_with'), ffmpeg: c<string>('ffmpeg_path'), maxBytes: c<number>('max_file_size_bytes'), downloadTimeoutMs: 60_000,
          });
          const registry = ctx.services.get(TOOLS);
          for (const t of desktopTools({ backend, speech, media: () => ctx.services.tryGet(MEDIA), workspace: ctx.services.get(WORKSPACE), egress: egressGuard(config()), enabled, settings })) {
            registry.add(t, { source: 'plugin:tools-desktop', priority: 30 });
          }
        });
      },
    },
  };
}
