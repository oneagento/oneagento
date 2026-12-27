import { z } from 'zod';
import { CLOCK, CONFIG, meta } from '@oneagento/config';
import type { Feature } from '@oneagento/config';
import { HUB, TOOLS } from '@oneagento/engine';
import { LLM } from '@oneagento/llm';
import type { Gateway, VideoPosition } from '@oneagento/llm';
import { CONVERSATIONS, JOBS, MEDIA, PENDING_CALLS } from '@oneagento/store';
import { WORKSPACE, egressGuard } from '@oneagento/tools-core';
import { videoGenTools } from './tools.ts';
import type { VideoGenSettings, VideoMaker } from './tools.ts';
import { VideoJobs } from './worker.ts';

export const VIDEO_GEN_SECTION = 'video_gen_tools';

export interface VideoGenFeatureOptions {
  /** Replaces the gateway (tests). */
  maker?: VideoMaker;
  /** How often due jobs are looked for; default 3 s (each job keeps its own poll interval). */
  tickMs?: number;
}

/** The gateway as the tools see it. */
export function gatewayMaker(llm: () => Gateway): VideoMaker {
  return {
    model: (position: VideoPosition) => llm().videoModel(undefined, position),
    style: (position: VideoPosition) => llm().videoTarget(undefined, position).api.style,
    submit: (request) => llm().submitVideo(request),
    poll: (modelId, job, signal) => llm().pollVideo(modelId, job, signal),
    download: (modelId, url, opts) => llm().downloadVideo(modelId, url, opts),
  };
}

/**
 * Video generation (spec 07 §4.5, ADR 0022). Models are `models:` entries of kind
 * `video`, chosen by `positions.video_gen` (else the first one), `positions.video_edit` and
 * `positions.video_upscale`; this section holds what the tools do with the videos.
 */
export function videoGenFeature(options: VideoGenFeatureOptions = {}): Feature {
  return {
    name: 'tools-videogen',
    schema(registry) {
      registry.section(
        VIDEO_GEN_SECTION,
        z
          .object({
            enabled: z.boolean().default(true).meta(meta({ description: 'Offer the video tools (the plugin being listed under plugins: is the switch; this turns them off without removing it). generate_video and continue_video are offered while a model of kind video is configured; edit_video needs positions.video_edit, upscale_video positions.video_upscale.' })),
            output_dir: z.string().min(1).default('generated_videos').meta(meta({ description: 'Workspace folder for copies of the videos (relative to the workspace root).' })),
            enable_save_to_disk: z.boolean().default(true).meta(meta({ description: 'Also save each video in output_dir. The videos are sent to the person either way.' })),
            max_duration_seconds: z.number().int().min(1).max(600).default(20).meta(meta({ description: 'Longest video a call may ask for.' })),
            max_videos_per_call: z.number().int().min(1).max(4).default(1).meta(meta({ description: 'Most videos one call may ask for (each one costs money).' })),
            poll_timeout_seconds: z.number().int().min(30).max(86_400).default(600).meta(meta({ description: 'How long to wait for the provider to finish a video before giving up.' })),
            poll_interval_seconds: z.number().int().min(0).max(600).default(0).meta(meta({ description: 'How often to ask the provider whether a video is done. 0: the provider\'s pace (OpenRouter 30 s, others 10 s).' })),
            max_video_mb: z.number().int().min(1).max(4096).default(200).meta(meta({ description: 'Largest finished video that is downloaded.' })),
            max_source_mb: z.number().int().min(1).max(1024).default(50).meta(meta({ description: 'Largest video edit_video, upscale_video (and continue_video without ffmpeg) send to the provider.' })),
            ffmpeg_path: z.string().min(1).default('ffmpeg').meta(meta({ description: 'The ffmpeg program continue_video uses to take a video\'s last frame.' })),
          })
          .prefault({})
          .meta(meta({ impact: 'live', mutableBy: 'operator' })),
      );
    },
    plugin: {
      name: 'tools-videogen',
      requires: ['tools-core', 'llm', 'engine'],
      setup(ctx) {
        const config = () => ctx.services.get(CONFIG);
        const c = <T,>(key: string) => config().get<T>(`${VIDEO_GEN_SECTION}.${key}`);
        const maker = (): VideoMaker => options.maker ?? gatewayMaker(() => ctx.services.get(LLM));
        let worker: VideoJobs | undefined;
        // Also run by `agento doctor`. Models can be added at runtime: the tools appear when one is.
        const check = () => {
          if (!c<boolean>('enabled')) {
            ctx.diagnostics.disabled('video_gen_tools.enabled is false');
            return;
          }
          const model = maker().model('video_gen');
          if (!model) {
            ctx.diagnostics.degraded('no video model: the video tools are not offered', { fix: { kind: 'config', path: 'models', hint: 'add a model with kind: video (and set positions.video_gen), e.g. provider openrouter, model google/veo-3.1' } });
            return;
          }
          try {
            const tools = ['generate_video', 'continue_video'];
            for (const [position, tool] of [['video_edit', 'edit_video'], ['video_upscale', 'upscale_video']] as const) {
              if (!maker().model(position)) continue;
              maker().style(position);
              tools.push(tool);
            }
            maker().style('video_gen');
            ctx.diagnostics.ok(`${tools.join(', ')} with ${model.id}`);
          } catch (err) {
            ctx.diagnostics.degraded(err instanceof Error ? err.message : String(err), { fix: { kind: 'config', path: 'models', hint: `fix the video model '${model.id}' or its provider` } });
          }
        };
        ctx.onCheck(check);
        ctx.onStart(() => {
          check();
          for (const section of ['providers', 'models', 'positions', VIDEO_GEN_SECTION]) config().subscribe(section, check);
          if (!c<boolean>('enabled')) return;
          const settings = (): VideoGenSettings => ({
            outputDir: c<string>('output_dir'), saveToDisk: c<boolean>('enable_save_to_disk'), maxDurationSeconds: c<number>('max_duration_seconds'),
            maxPerCall: c<number>('max_videos_per_call'), pollTimeoutMs: c<number>('poll_timeout_seconds') * 1000, pollIntervalMs: c<number>('poll_interval_seconds') * 1000,
            maxVideoBytes: c<number>('max_video_mb') * 1024 * 1024, maxSourceBytes: c<number>('max_source_mb') * 1024 * 1024, ffmpeg: c<string>('ffmpeg_path'),
          });
          const s = ctx.services;
          const workspace = s.get(WORKSPACE);
          const registry = s.get(TOOLS);
          for (const t of videoGenTools({ maker, jobs: () => s.tryGet(JOBS), workspace, egress: egressGuard(config()), settings })) registry.add(t, { source: 'plugin:tools-videogen', priority: 30 });
          const jobs = s.tryGet(JOBS);
          if (!jobs) return;
          // Jobs left by an earlier run are picked up by the first tick.
          worker = new VideoJobs({
            maker, jobs, pending: s.get(PENDING_CALLS), store: s.get(CONVERSATIONS), media: () => s.tryGet(MEDIA), workspace, settings, clock: s.get(CLOCK), logger: ctx.logger,
            submit: async (sessionId, command) => void (await s.get(HUB).submit(sessionId, command)),
          });
          worker.start(options.tickMs);
        });
        ctx.onStop(() => worker?.stop());
      },
    },
  };
}
