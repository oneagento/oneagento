import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock, ContentPart, SessionCommand } from '@oneagento/contracts';
import { describeError } from '@oneagento/kernel';
import type { Logger } from '@oneagento/kernel';
import { VIDEO_EXTENSIONS } from '@oneagento/llm';
import type { GeneratedVideo } from '@oneagento/llm';
import { MediaStore } from '@oneagento/store';
import type { ConversationStore, Job, JobQueue, PendingCalls } from '@oneagento/store';
import type { Workspace } from '@oneagento/tools-core';
import { VIDEO_JOB } from './tools.ts';
import type { VideoGenSettings, VideoJobPayload, VideoMaker } from './tools.ts';

export interface VideoJobsDeps {
  maker: () => VideoMaker;
  jobs: JobQueue;
  pending: PendingCalls;
  store: ConversationStore;
  media: () => MediaStore | undefined;
  workspace: Workspace;
  settings: () => VideoGenSettings;
  clock: Pick<Clock, 'now'>;
  logger: Logger;
  submit(sessionId: string, command: SessionCommand): Promise<void>;
}

type Outcome = { status: 'ok' | 'error'; content: ContentPart[] };

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** `gen_<YYYYmmdd_HHMMSS>_<stem>_<i>.<ext>` (TCAT-085); a later file in the same second never replaces it. */
function fileNameFor(dir: string, when: number, stem: string, index: number, video: GeneratedVideo): string {
  const ext = VIDEO_EXTENSIONS[video.mime] ?? 'mp4';
  const base = `gen_${stamp(when)}_${stem}_${index}`;
  for (let k = 1; ; k++) {
    const name = k === 1 ? `${base}.${ext}` : `${base}_${k}.${ext}`;
    if (!existsSync(join(dir, name))) return name;
  }
}

/**
 * Finishes video calls (TCAT-080): each queued job is polled at its own pace until the
 * provider is done, fails, or the deadline passes; then the videos are downloaded, kept, and
 * the call's result is patched through `tool_resume`. Jobs are stored, so a restart carries on
 * polling where it stopped.
 */
export class VideoJobs {
  private readonly d: VideoJobsDeps;
  private timer?: NodeJS.Timeout;
  private running?: Promise<number>;

  constructor(deps: VideoJobsDeps) {
    this.d = deps;
  }

  /** Handles the jobs that are due. Returns how many calls were finished. */
  async tick(limit = 4): Promise<number> {
    let finished = 0;
    // The lease covers the downloads; a crash lets another tick take the job again.
    for (const job of await this.d.jobs.lease<VideoJobPayload>([VIDEO_JOB], 15 * 60_000, limit)) {
      try {
        if (await this.step(job)) finished++;
      } catch (err) {
        this.d.logger.warn('video job step failed; trying again later', { job: job.id, error: describeError(err) });
        await this.d.jobs.reschedule(job.id, this.d.clock.now() + job.payload.intervalMs, { ...job.payload, lastNote: describeError(err) });
      }
    }
    return finished;
  }

  private async step(job: Job<VideoJobPayload>): Promise<boolean> {
    const p = job.payload;
    const call = await this.d.pending.byCall(p.sessionId, p.callId);
    if (!call || call.status !== 'waiting') {
      await this.d.jobs.complete(job.id);
      return false;
    }
    const session = await this.d.store.getSession(p.sessionId);
    if (!session || session.state === 'closed') {
      await this.d.pending.finish(p.sessionId, p.callId, 'cancelled');
      await this.d.jobs.complete(job.id);
      return false;
    }
    const now = this.d.clock.now();
    let poll;
    try {
      poll = await this.d.maker().poll(p.modelId, p.job);
    } catch (err) {
      // The model was removed or its key unset meanwhile: nothing more can be learned.
      poll = { state: 'failed' as const, error: `the video job could not be checked: ${describeError(err)}` };
    }
    if (poll.state === 'running') {
      if (now >= p.deadline) {
        const seconds = Math.round((p.deadline - call.createdAt) / 1000);
        const last = p.lastNote ? ` (last check: ${p.lastNote})` : '';
        return this.finish(job, p, { status: 'error', content: [{ type: 'text', text: `Video generation timed out after ${seconds} s${last}. Increase video_gen_tools.poll_timeout_seconds in config.yaml.` }] });
      }
      await this.d.jobs.reschedule(job.id, Math.min(now + p.intervalMs, p.deadline), { ...p, ...(poll.note ? { lastNote: poll.note } : {}) });
      return false;
    }
    if (poll.state === 'failed') return this.finish(job, p, { status: 'error', content: [{ type: 'text', text: poll.error }] });
    return this.finish(job, p, await this.collect(p, poll.outputs, session.ownerUserId));
  }

  /** Downloads, keeps and stores the finished videos; the outcome the call is patched with. */
  private async collect(p: VideoJobPayload, outputs: string[], ownerUserId: string): Promise<Outcome> {
    const s = this.d.settings();
    const media = this.d.media();
    if (!media) return { status: 'error', content: [{ type: 'text', text: 'The video was made, but it cannot be stored: the database is unavailable.' }] };
    const videos: GeneratedVideo[] = [];
    try {
      for (const url of outputs) videos.push(await this.d.maker().download(p.modelId, url, { maxBytes: s.maxVideoBytes }));
    } catch (err) {
      return { status: 'error', content: [{ type: 'text', text: `The video was made, but downloading it failed: ${describeError(err)}` }] };
    }
    const saved: string[] = [];
    let saveProblem = '';
    if (s.saveToDisk) {
      try {
        const jail = this.d.workspace.jail({ userId: ownerUserId }); // the conversation owner's folder with per-user workspaces (spec 12 V04)
        if (!jail) throw new Error('the workspace is not available');
        const dir = jail.resolve(s.outputDir, { label: 'video_gen_tools.output_dir' });
        await mkdir(dir, { recursive: true });
        const when = this.d.clock.now();
        for (const [i, video] of videos.entries()) {
          const path = join(dir, fileNameFor(dir, when, p.stem, i, video));
          await writeFile(path, video.data, { flag: 'wx' });
          saved.push(path);
        }
      } catch (err) {
        saveProblem = `\nCould not save a copy in the workspace: ${describeError(err)}`;
      }
    }
    // D10: the person gets the videos whether or not a copy is saved.
    const items = await Promise.all(videos.map((v, i) =>
      media.put({ data: v.data, filename: `${p.stem}_${i}.${VIDEO_EXTENSIONS[v.mime] ?? 'mp4'}`, mime: v.mime, ownerUserId, sessionId: p.sessionId, turnId: p.turnId, direction: 'outbound' })));
    const count = `${items.length} video${items.length === 1 ? '' : 's'}`;
    const where = saved.length
      ? `\nSaved to:\n${saved.join('\n')}`
      : saveProblem || '\nDid not save a copy in the workspace (video_gen_tools.enable_save_to_disk is false).';
    const notes = p.warnings.length ? `\nNote: ${p.warnings.join('; ')}` : '';
    return {
      status: 'ok',
      content: [
        { type: 'text', text: `Made ${count} with ${p.modelId}; the user has been sent ${items.length === 1 ? 'it' : 'them'}.${where}${notes}` },
        ...items.map((m) => MediaStore.part(m)),
      ],
    };
  }

  private async finish(job: Job<VideoJobPayload>, p: VideoJobPayload, outcome: Outcome): Promise<boolean> {
    await this.d.submit(p.sessionId, { t: 'tool_resume', callId: p.callId, outcome });
    await this.d.jobs.complete(job.id);
    return true;
  }

  start(intervalMs = 3_000): void {
    const loop = () => {
      this.running = this.tick().catch((err: unknown) => {
        this.d.logger.warn('video jobs check failed', { error: describeError(err) });
        return 0;
      });
      void this.running.finally(() => {
        if (!this.timer) return;
        this.timer = setTimeout(loop, intervalMs);
        this.timer.unref();
      });
    };
    this.timer = setTimeout(loop, intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
