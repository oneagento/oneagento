import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * ffmpeg for the media plugins (video's last frame, audio conversion), one copy (spec 07 D22).
 * Arguments are passed as a list, never through a shell; ffmpeg is optional, so a missing one
 * is a result to explain, not an exception.
 */
export type FfmpegResult = { ok: true; data: Uint8Array } | { ok: false; reason: string };

export interface FfmpegJob {
  /** Path of the ffmpeg binary (config `*.ffmpeg_path`). */
  ffmpeg?: string;
  timeoutMs?: number;
  /** An input file path, or bytes written to a temporary file named `input.<inputExt>`. */
  input: string | { data: Uint8Array; inputExt: string };
  /** Arguments between the input and the output file. */
  args: readonly string[];
  /** Options before `-i` (e.g. `-sseof -1`). */
  before?: readonly string[];
  /** Output file name inside the temporary folder; its extension picks the format unless args set `-f`. */
  output: string;
}

export async function runFfmpeg(job: FfmpegJob): Promise<FfmpegResult> {
  const ffmpeg = job.ffmpeg ?? 'ffmpeg';
  const timeoutMs = job.timeoutMs ?? 30_000;
  const dir = await mkdtemp(join(tmpdir(), 'agento-ffmpeg-'));
  const out = join(dir, job.output.replace(/[\\/]/g, '_'));
  try {
    let input: string;
    if (typeof job.input === 'string') input = job.input;
    else {
      input = join(dir, `input.${job.input.inputExt.replace(/[^a-z0-9]/gi, '') || 'bin'}`);
      await writeFile(input, job.input.data);
    }
    const reason = await new Promise<string | undefined>((resolve) => {
      execFile(ffmpeg, ['-y', '-loglevel', 'error', ...(job.before ?? []), '-i', input, ...job.args, out], { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
        if (!err) return resolve(undefined);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return resolve(`ffmpeg was not found ('${ffmpeg}')`);
        if ((err as { killed?: boolean }).killed) return resolve(`ffmpeg took longer than ${Math.round(timeoutMs / 1000)} s`);
        resolve(`ffmpeg failed: ${String(stderr).trim().split('\n').pop()?.slice(0, 200) || err.message}`);
      });
    });
    if (reason) return { ok: false, reason };
    const data = new Uint8Array(await readFile(out));
    return data.byteLength ? { ok: true, data } : { ok: false, reason: 'ffmpeg produced no output' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Audio as 16 kHz mono 16-bit WAV, which every speech-to-text model takes. */
export function toSpeechWav(data: Uint8Array, inputExt: string, ffmpeg?: string, timeoutMs = 60_000): Promise<FfmpegResult> {
  return runFfmpeg({ ffmpeg, timeoutMs, input: { data, inputExt }, args: ['-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav'], output: 'speech.wav' });
}
