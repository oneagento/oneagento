import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { defineTool } from '@oneagento/engine';
import type { ToolContext, ToolDefinition, ToolOutput } from '@oneagento/engine';
import { sniffImageType, sniffVideoType } from '@oneagento/llm';
import type { GeneratedVideo, VideoJob, VideoMediaInput, VideoPoll, VideoPosition, VideoSubmitRequest, VideoSubmitResult } from '@oneagento/llm';
import type { JobQueue } from '@oneagento/store';
import { isUrl } from '@oneagento/tools-core';
import type { EgressGuard, Workspace } from '@oneagento/tools-core';
import { lastFrame } from './ffmpeg.ts';

/** The part of the gateway the tools and the worker need (tests pass a fake). */
export interface VideoMaker {
  model(position: VideoPosition): { id: string } | undefined;
  /** Which built-in shape the position's model uses: `openrouter`, or a generic job API. */
  style(position: VideoPosition): 'openrouter' | 'http';
  submit(request: VideoSubmitRequest): Promise<VideoSubmitResult>;
  poll(modelId: string, job: VideoJob, signal?: AbortSignal): Promise<VideoPoll>;
  download(modelId: string, url: string, opts: { maxBytes: number; signal?: AbortSignal }): Promise<GeneratedVideo>;
}

export interface VideoGenSettings {
  /** Workspace folder for copies; relative to the workspace root. */
  outputDir: string;
  saveToDisk: boolean;
  maxDurationSeconds: number;
  maxPerCall: number;
  pollTimeoutMs: number;
  /** 0 = the provider's pace (OpenRouter 30 s, others 10 s). */
  pollIntervalMs: number;
  maxVideoBytes: number;
  maxSourceBytes: number;
  ffmpeg: string;
}

/** What is stored with the queued job: enough to finish the call after a restart (no keys). */
export interface VideoJobPayload {
  sessionId: string;
  callId: string;
  turnId: string;
  tool: string;
  modelId: string;
  job: VideoJob;
  /** File names: `<stem>_<i>` (TCAT-085…088). */
  stem: 'video' | 'continuation' | 'edited' | 'upscaled';
  deadline: number;
  intervalMs: number;
  /** Shown when the job ends: provider notes, the last poll problem. */
  warnings: string[];
  lastNote?: string;
}

export const VIDEO_JOB = 'videogen.poll';

export interface VideoGenToolOptions {
  maker: () => VideoMaker;
  jobs: () => JobQueue | undefined;
  workspace: Workspace;
  /** Knows the sites a picture may come from without asking. */
  egress: EgressGuard;
  /** Read on every call, so changes apply without a restart. */
  settings: () => VideoGenSettings;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function intervalFor(style: 'openrouter' | 'http', configuredMs: number): number {
  if (configuredMs > 0) return configuredMs;
  // OpenRouter asks clients to poll about every 30 s (TCAT-080).
  return style === 'openrouter' ? 30_000 : 10_000;
}

function jail(o: VideoGenToolOptions, ctx: ToolContext) {
  const j = o.workspace.jail(ctx.principal);
  if (!j) throw new Error('the workspace is not available (see `agento doctor`)');
  return j;
}

/** A start or end frame: an http(s) address is passed on, and the provider opens it; a file is read from the workspace (D3: inside the jail). */
async function loadImage(ref: string, what: string, ctx: ToolContext, o: VideoGenToolOptions): Promise<VideoMediaInput> {
  if (isUrl(ref)) return { url: ref.trim(), mime: 'image/*' };
  const path = jail(o, ctx).resolve(ref, { cwd: o.workspace.cwd(ctx.session.id, ctx.principal), label: what });
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${what} '${ref}' was not found`);
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`${what} '${ref}' is ${info.size} bytes; at most ${MAX_IMAGE_BYTES} are sent`);
  const data = new Uint8Array(await readFile(path));
  const mime = sniffImageType(data);
  if (!mime) throw new Error(`${what} '${ref}' is not a picture (png, jpeg, webp, gif or avif)`);
  return { data, mime };
}

/** The video a call works on, from the workspace (D3: inside the jail), within `max_source_mb`. */
async function loadSource(ref: string, ctx: ToolContext, o: VideoGenToolOptions, s: VideoGenSettings): Promise<{ path: string; input: () => Promise<VideoMediaInput> }> {
  const path = jail(o, ctx).resolve(ref, { cwd: o.workspace.cwd(ctx.session.id, ctx.principal), label: 'source_video_path' });
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`source video '${ref}' was not found`);
  return {
    path,
    input: async () => {
      if (info.size > s.maxSourceBytes) throw new Error(`source video '${ref}' is ${info.size} bytes, more than video_gen_tools.max_source_mb allows`);
      const data = new Uint8Array(await readFile(path));
      return { data, mime: sniffVideoType(data) ?? 'video/mp4' };
    },
  };
}

/**
 * Starts the job and queues the polling. The call stays pending (kind `provider_job`) and does
 * not hold the turn: the agent answers now, and the finished video patches this call's result
 * and starts a new turn (redesign note 6, ADR 0022).
 */
async function start(o: VideoGenToolOptions, ctx: ToolContext, tool: string, position: VideoPosition, stem: VideoJobPayload['stem'], request: VideoSubmitRequest, extraNotes: string[] = []): Promise<ToolOutput> {
  const s = o.settings();
  const jobs = o.jobs();
  if (!jobs) throw new Error('videos cannot be made: the job queue (database) is unavailable');
  const maker = o.maker();
  const style = maker.style(position);
  const submitted = await maker.submit({ ...request, position, signal: ctx.signal, sessionId: ctx.session.id, turnId: ctx.turnId });
  const now = ctx.clock.now();
  const intervalMs = intervalFor(style, s.pollIntervalMs);
  const payload: VideoJobPayload = {
    sessionId: ctx.session.id, callId: ctx.callId, turnId: ctx.turnId, tool, modelId: submitted.model.id, job: submitted.job, stem,
    deadline: now + s.pollTimeoutMs, intervalMs, warnings: [...extraNotes, ...submitted.warnings],
  };
  // An answer that already holds the video is collected at once.
  const jobId = await jobs.enqueue({ kind: VIDEO_JOB, payload, key: `video:${ctx.session.id}:${ctx.callId}`, runAt: submitted.job.outputs ? now : now + Math.min(intervalMs, s.pollTimeoutMs), maxAttempts: 5 });
  const notes = payload.warnings.length ? `\nNote: ${payload.warnings.join('; ')}` : '';
  return {
    content: `Started making the video with ${submitted.model.id}${submitted.job.id ? ` (job ${submitted.job.id})` : ''}. It usually takes one to five minutes. `
      + `The user is sent the video when it is ready, and you will be told then. Tell the user it is on its way; do not call ${tool} again for the same video.${notes}`,
    pending: { kind: 'provider_job', ref: jobId, suspend: false, expiresAt: payload.deadline },
    ledger: [{ kind: 'network_call', detail: `video model '${submitted.model.id}': job ${submitted.job.id || '(answered at once)'}` }],
  };
}

// Costs money per call and writes to video_gen_tools.output_dir; no approval, as in Python.
const META = (): ToolDefinition['meta'] => ({ group: 'video_gen', modes: ['w', 'net'], criticality: 'mid', permission: 'auto' });
const COST = 'Each call costs the user money; only call it when the user asks for this.';

/** The four video tools (spec 07 TCAT-085…088). */
export function videoGenTools(o: VideoGenToolOptions): ToolDefinition[] {
  const has = (position: VideoPosition) => () => o.maker().model(position) !== undefined;
  return [
    defineTool({
      name: 'generate_video',
      description: `Make a short video from a text description with the configured video model, optionally starting from (start_image) or ending on (end_image) a picture. ${COST} `
        + 'It runs in the background (one to five minutes): you get an answer at once, and the finished video is sent to the user.',
      input: z.object({
        prompt: z.string().min(1).describe('A detailed description of the video to make'),
        // Models copy examples into calls, and each model takes different values: leave these empty by default.
        duration: z.number().int().min(0).default(0).describe('Length in seconds; 0 (the model\'s default) unless the user asks for a length'),
        resolution: z.string().default('').describe('Leave empty unless the user asks; then e.g. 720p, 1080p or 1280x720'),
        aspect_ratio: z.string().default('').describe('Leave empty unless the user asks; then e.g. 16:9 or 9:16'),
        n: z.number().int().min(1).default(1).describe('How many videos to make'),
        start_image: z.string().default('').describe('A picture the video starts from: a workspace file path or an https address'),
        end_image: z.string().default('').describe('A picture the video ends on: a workspace file path or an https address'),
        generate_audio: z.boolean().default(false).describe('Also make sound, for models that can'),
        negative_prompt: z.string().default('').describe('What the video should not show, for models that take it'),
      }),
      meta: { ...META(), permission: 'approval_required' },
      when: has('video_gen'),
      // Asks only before a link is opened. The provider opens it, so the guard's own refusals do not help here.
      approvalPolicy: ({ start_image, end_image }) => ([start_image, end_image].some((ref) => isUrl(ref) && !o.egress.listed(ref.trim())) ? 'ask' : 'skip'),
      async execute(args, ctx) {
        const s = o.settings();
        if (args.duration > s.maxDurationSeconds) throw new Error(`duration ${args.duration} s exceeds video_gen_tools.max_duration_seconds (${s.maxDurationSeconds}).`);
        if (args.n > s.maxPerCall) throw new Error(`n=${args.n} exceeds the configured max_videos_per_call (${s.maxPerCall}).`);
        if (args.n > 1 && o.maker().style('video_gen') === 'openrouter') throw new Error('OpenRouter makes one video per request; call with n=1 (once per video wanted).');
        const startImage = args.start_image ? await loadImage(args.start_image, 'start_image', ctx, o) : undefined;
        const endImage = args.end_image ? await loadImage(args.end_image, 'end_image', ctx, o) : undefined;
        return start(o, ctx, 'generate_video', 'video_gen', 'video', {
          prompt: args.prompt, n: args.n, ...(args.duration ? { duration: args.duration } : {}), ...(args.resolution ? { resolution: args.resolution } : {}),
          ...(args.aspect_ratio ? { aspectRatio: args.aspect_ratio } : {}), ...(startImage ? { startImage } : {}), ...(endImage ? { endImage } : {}),
          ...(args.generate_audio ? { generateAudio: true } : {}), ...(args.negative_prompt ? { negativePrompt: args.negative_prompt } : {}),
        });
      },
    }),
    defineTool({
      name: 'continue_video',
      description: `Make a video that carries on from the end of an existing video file in the workspace (its last frame starts the new one). ${COST} Runs in the background like generate_video.`,
      input: z.object({
        source_video_path: z.string().min(1).describe('The video to continue: a workspace file path'),
        prompt: z.string().min(1).describe('What happens next'),
        duration: z.number().int().min(0).default(0).describe('Length in seconds; 0 (the model\'s default) unless the user asks'),
        resolution: z.string().default('').describe('Leave empty unless the user asks'),
        aspect_ratio: z.string().default('').describe('Leave empty unless the user asks'),
      }),
      meta: META(),
      when: has('video_gen'),
      async execute(args, ctx) {
        const s = o.settings();
        if (args.duration > s.maxDurationSeconds) throw new Error(`duration ${args.duration} s exceeds video_gen_tools.max_duration_seconds (${s.maxDurationSeconds}).`);
        const source = await loadSource(args.source_video_path, ctx, o, s);
        const frame = await lastFrame(source.path, s.ffmpeg);
        const common = { prompt: args.prompt, n: 1, task: 'extend' as const, ...(args.duration ? { duration: args.duration } : {}), ...(args.resolution ? { resolution: args.resolution } : {}), ...(args.aspect_ratio ? { aspectRatio: args.aspect_ratio } : {}) };
        if (frame.ok) return start(o, ctx, 'continue_video', 'video_gen', 'continuation', { ...common, startImage: { data: frame.data, mime: 'image/jpeg' } });
        // D9: without the frame only a generic endpoint can take the video itself; never a silent text-to-video.
        if (o.maker().style('video_gen') !== 'http') {
          throw new Error(`continue_video needs the last frame of the video, and it could not be taken: ${frame.reason}. Install ffmpeg or set video_gen_tools.ffmpeg_path.`);
        }
        return start(o, ctx, 'continue_video', 'video_gen', 'continuation', { ...common, sourceVideo: await source.input() }, [`the last frame could not be taken (${frame.reason}), so the whole video was sent`]);
      },
    }),
    defineTool({
      name: 'edit_video',
      description: `Change an existing video file in the workspace as described, with the configured video-editing model. ${COST} Runs in the background like generate_video.`,
      input: z.object({
        source_video_path: z.string().min(1).describe('The video to edit: a workspace file path'),
        prompt: z.string().min(1).describe('The change to make'),
      }),
      meta: META(),
      when: has('video_edit'),
      async execute(args, ctx) {
        if (o.maker().style('video_edit') !== 'openrouter') throw new Error('edit_video works only with an OpenRouter model (positions.video_edit).');
        const source = await loadSource(args.source_video_path, ctx, o, o.settings());
        return start(o, ctx, 'edit_video', 'video_edit', 'edited', { prompt: args.prompt, task: 'edit', sourceVideo: await source.input() });
      },
    }),
    defineTool({
      name: 'upscale_video',
      description: `Make a sharper, larger copy of an existing video file in the workspace with the configured upscaling model. ${COST} Runs in the background like generate_video.`,
      input: z.object({
        source_video_path: z.string().min(1).describe('The video to upscale: a workspace file path'),
        upscale_factor: z.number().min(1.5).max(4).default(2).describe('How much larger, 1.5 to 4'),
        prompt: z.string().default('').describe('Optional guidance'),
      }),
      meta: META(),
      when: has('video_upscale'),
      async execute(args, ctx) {
        if (o.maker().style('video_upscale') !== 'openrouter') throw new Error('upscale_video works only with an OpenRouter model (positions.video_upscale).');
        const source = await loadSource(args.source_video_path, ctx, o, o.settings());
        return start(o, ctx, 'upscale_video', 'video_upscale', 'upscaled', { prompt: args.prompt, task: 'upscale', upscaleFactor: args.upscale_factor, sourceVideo: await source.input() });
      },
    }),
  ];
}
