import { runFfmpeg } from '@oneagento/tools-core';
import type { FfmpegResult } from '@oneagento/tools-core';

export type FrameResult = FfmpegResult;

/**
 * The last frame of a video as a JPEG (TCAT-086):
 * `ffmpeg -y -sseof -1 -i <src> -frames:v 1 -f image2 <tmp.jpg>`, 30 s at most.
 */
export async function lastFrame(source: string, ffmpeg = 'ffmpeg', timeoutMs = 30_000): Promise<FrameResult> {
  const r = await runFfmpeg({ ffmpeg, timeoutMs, input: source, before: ['-sseof', '-1'], args: ['-frames:v', '1', '-f', 'image2'], output: 'last.jpg' });
  return r.ok ? r : { ok: false, reason: r.reason === 'ffmpeg produced no output' ? 'ffmpeg produced no frame' : r.reason };
}
