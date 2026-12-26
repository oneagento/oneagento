import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * This computer's screen, microphone, speakers and voice, through the operating system's own
 * programs (no native modules; spec 07 §8 "desktop only"):
 *
 * | | macOS | Linux | Windows |
 * |---|---|---|---|
 * | screenshot | `screencapture` | `grim` (Wayland), `gnome-screenshot`, `scrot`, ImageMagick `import` | PowerShell + System.Drawing |
 * | record | ffmpeg avfoundation | ffmpeg pulse, else alsa | ffmpeg dshow (device from config) |
 * | play (WAV) | `afplay` | `paplay`, `aplay`, `ffplay` | PowerShell SoundPlayer |
 * | own voice | `say` | `espeak-ng`, `espeak` | PowerShell System.Speech |
 *
 * Every program gets its arguments as a list, never through a shell. Each part can be replaced
 * with a command from config (`{file}` and `{monitor}` are filled in).
 */
export interface DesktopBackend {
  /** A PNG of the screen: 0 = all screens (where the program can), 1 = main, 2+ = others. */
  screenshot(monitor: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Mono 16-bit 44.1 kHz WAV from the default microphone. */
  record(seconds: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Plays a WAV file to the end. */
  play(wavFile: string, signal?: AbortSignal): Promise<void>;
  /** The computer's own voice, as WAV. */
  say(text: string, language?: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Why each part cannot work here (missing program), for `agento doctor`; empty when all can. */
  problems(): Partial<Record<'screenshot' | 'record' | 'play' | 'say', string>>;
}

export interface BackendOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  ffmpeg?: string;
  /** Replaces the screenshot program: argv with `{file}` and `{monitor}`. */
  screenshotCommand?: readonly string[];
  /** Replaces the player: argv with `{file}`. */
  playerCommand?: readonly string[];
  /** ffmpeg input device: macOS `:0` / `:default`, Linux pulse/alsa name, Windows `audio=<name>`. */
  recordDevice?: string;
  /** The computer voice (`say -v`, `espeak -v`, a Windows voice name). */
  systemVoice?: string;
}

/** Finds a program on PATH without a shell. */
export function which(program: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (program.includes('/') || program.includes('\\')) return existsSync(program) ? program : undefined;
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(platform === 'win32' ? ';' : delimiter)) {
    for (const ext of exts) {
      const file = join(dir, program + ext);
      try {
        accessSync(file, constants.X_OK);
        return file;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

export function run(cmd: string, args: readonly string[], opts: { timeoutMs: number; signal?: AbortSignal; input?: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: opts.timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...(opts.signal ? { signal: opts.signal } : {}) }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      if (e.code === 'ENOENT') return reject(new Error(`'${cmd}' was not found`));
      if (e.name === 'AbortError') return reject(new Error('stopped'));
      if (e.killed) return reject(new Error(`'${cmd}' took longer than ${Math.round(opts.timeoutMs / 1000)} s`));
      reject(new Error(`'${cmd}' failed: ${String(stderr).trim().split('\n').pop()?.slice(0, 300) || e.message}`));
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

const fill = (argv: readonly string[], values: Record<string, string>) => argv.map((a) => a.replace(/\{(file|monitor)\}/g, (_m, k: string) => values[k] ?? ''));

/** Seconds of sound in a WAV file, from its header; undefined when it is not plain PCM WAV. */
export function wavSeconds(b: Uint8Array): number | undefined {
  const ascii = (at: number) => String.fromCharCode(...b.subarray(at, at + 4));
  if (b.length < 12 || ascii(0) !== 'RIFF' || ascii(8) !== 'WAVE') return undefined;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let byteRate = 0;
  for (let at = 12; at + 8 <= b.length;) {
    const id = ascii(at);
    let size = view.getUint32(at + 4, true);
    if (id === 'fmt ' && at + 16 <= b.length) byteRate = view.getUint32(at + 16, true);
    if (id === 'data') {
      // Streamed WAVs (ffmpeg to a pipe, `say`) may leave the size unset.
      if (size === 0 || size === 0xffffffff || at + 8 + size > b.length) size = b.length - at - 8;
      return byteRate ? size / byteRate : undefined;
    }
    at += 8 + size + (size % 2);
  }
  return undefined;
}

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'agento-desktop-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PS_SCREENSHOT = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$screens = [System.Windows.Forms.Screen]::AllScreens
$m = [int]$env:AGENTO_MONITOR
if ($m -ge 1 -and $m -le $screens.Count) { $b = $screens[$m - 1].Bounds } else { $b = [System.Windows.Forms.SystemInformation]::VirtualScreen }
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save($env:AGENTO_FILE, [System.Drawing.Imaging.ImageFormat]::Png)`;

const PS_SAY = `Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($env:AGENTO_VOICE) { $s.SelectVoice($env:AGENTO_VOICE) }
$s.SetOutputToWaveFile($env:AGENTO_FILE)
$s.Speak([IO.File]::ReadAllText($env:AGENTO_TEXT))
$s.Dispose()`;

const PS_PLAY = `(New-Object Media.SoundPlayer $env:AGENTO_FILE).PlaySync()`;

export function osBackend(o: BackendOptions = {}): DesktopBackend {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const ffmpeg = o.ffmpeg ?? 'ffmpeg';
  const has = (p: string) => which(p, env, platform) !== undefined;
  const powershell = () => (has('pwsh') ? 'pwsh' : 'powershell');
  // PowerShell scripts read their values from the environment, so nothing is quoted into code.
  const ps = (script: string, values: Record<string, string>, timeoutMs: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      execFile(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: timeoutMs, windowsHide: true, env: { ...env, ...values }, ...(signal ? { signal } : {}) }, (err, _o, stderr) =>
        err ? reject(new Error(`PowerShell failed: ${String(stderr).trim().split('\n').pop()?.slice(0, 300) || err.message}`)) : resolve());
    });

  const screenshotArgv = (monitor: number): { cmd: string; args: string[] } | undefined => {
    if (o.screenshotCommand?.length) {
      const [cmd, ...args] = o.screenshotCommand;
      return cmd ? { cmd, args } : undefined;
    }
    if (platform === 'darwin') return { cmd: 'screencapture', args: ['-x', '-t', 'png', ...(monitor >= 1 ? ['-D', String(monitor)] : []), '{file}'] };
    if (platform === 'linux') {
      if (env.WAYLAND_DISPLAY && has('grim')) return { cmd: 'grim', args: ['{file}'] };
      if (has('gnome-screenshot')) return { cmd: 'gnome-screenshot', args: ['-f', '{file}'] };
      if (has('scrot')) return { cmd: 'scrot', args: ['-o', ...(monitor >= 1 ? ['-M', String(monitor - 1)] : []), '{file}'] };
      if (has('import')) return { cmd: 'import', args: ['-window', 'root', '{file}'] };
    }
    return undefined;
  };

  const playerArgv = (): { cmd: string; args: string[] } | undefined => {
    if (o.playerCommand?.length) {
      const [cmd, ...args] = o.playerCommand;
      return cmd ? { cmd, args } : undefined;
    }
    if (platform === 'darwin') return { cmd: 'afplay', args: ['{file}'] };
    if (platform === 'linux') {
      if (has('paplay')) return { cmd: 'paplay', args: ['{file}'] };
      if (has('aplay')) return { cmd: 'aplay', args: ['-q', '{file}'] };
      if (has('ffplay')) return { cmd: 'ffplay', args: ['-nodisp', '-autoexit', '-loglevel', 'error', '{file}'] };
    }
    return undefined;
  };

  const recordInput = (): string[] | undefined => {
    if (platform === 'darwin') return ['-f', 'avfoundation', '-i', o.recordDevice ?? ':default'];
    if (platform === 'linux') return has('pactl') || o.recordDevice?.startsWith('pulse:') ? ['-f', 'pulse', '-i', (o.recordDevice ?? 'default').replace(/^pulse:/, '')] : ['-f', 'alsa', '-i', o.recordDevice ?? 'default'];
    if (platform === 'win32') return o.recordDevice ? ['-f', 'dshow', '-i', o.recordDevice] : undefined;
    return undefined;
  };

  const sayArgv = (text: string, language: string | undefined): { cmd: string; args: string[] } | undefined => {
    if (platform === 'darwin') return { cmd: 'say', args: [...(o.systemVoice ? ['-v', o.systemVoice] : []), '--file-format=WAVE', '--data-format=LEI16@22050', '-o', '{file}', '-f', '{text}'] };
    if (platform === 'linux') {
      const voice = o.systemVoice ?? language;
      for (const p of ['espeak-ng', 'espeak']) if (has(p)) return { cmd: p, args: [...(voice ? ['-v', voice] : []), '-w', '{file}', '-f', '{text}'] };
    }
    void text;
    return undefined;
  };

  return {
    async screenshot(monitor, signal) {
      return withTemp(async (dir) => {
        const file = join(dir, 'screen.png');
        if (platform === 'win32' && !o.screenshotCommand?.length) await ps(PS_SCREENSHOT, { AGENTO_FILE: file, AGENTO_MONITOR: String(monitor) }, 30_000, signal);
        else {
          const argv = screenshotArgv(monitor);
          if (!argv) throw new Error(this.problems().screenshot ?? 'no screenshot program');
          await run(argv.cmd, fill(argv.args, { file, monitor: String(monitor) }), { timeoutMs: 30_000, ...(signal ? { signal } : {}) });
        }
        if (!existsSync(file)) throw new Error('the screenshot program made no file (on macOS, allow Screen Recording for this terminal in System Settings → Privacy & Security)');
        const data = new Uint8Array(await readFile(file));
        if (!data.byteLength) throw new Error('the screenshot is empty');
        return data;
      });
    },
    async record(seconds, signal) {
      const input = recordInput();
      if (!input) throw new Error(this.problems().record ?? 'recording is not supported here');
      return withTemp(async (dir) => {
        const file = join(dir, 'recording.wav');
        await run(ffmpeg, ['-y', '-loglevel', 'error', ...input, '-t', String(seconds), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', file], { timeoutMs: seconds * 1000 + 20_000, ...(signal ? { signal } : {}) });
        return new Uint8Array(await readFile(file));
      });
    },
    async play(wavFile, signal) {
      if (platform === 'win32' && !o.playerCommand?.length) return ps(PS_PLAY, { AGENTO_FILE: wavFile }, 15 * 60_000, signal);
      const argv = playerArgv();
      if (!argv) throw new Error(this.problems().play ?? 'no audio player');
      await run(argv.cmd, fill(argv.args, { file: wavFile }), { timeoutMs: 15 * 60_000, ...(signal ? { signal } : {}) });
    },
    async say(text, language, signal) {
      return withTemp(async (dir) => {
        const file = join(dir, 'speech.wav');
        const textFile = join(dir, 'text.txt');
        await writeFile(textFile, text);
        if (platform === 'win32') await ps(PS_SAY, { AGENTO_FILE: file, AGENTO_TEXT: textFile, AGENTO_VOICE: o.systemVoice ?? '' }, 120_000, signal);
        else {
          const argv = sayArgv(text, language);
          if (!argv) throw new Error(this.problems().say ?? 'no speech program');
          await run(argv.cmd, argv.args.map((a) => a.replace('{file}', file).replace('{text}', textFile)), { timeoutMs: 120_000, ...(signal ? { signal } : {}) });
        }
        return new Uint8Array(await readFile(file));
      });
    },
    problems() {
      const out: ReturnType<DesktopBackend['problems']> = {};
      const missing = (p: string) => !has(p);
      if (o.screenshotCommand?.length) {
        if (o.screenshotCommand[0] && missing(o.screenshotCommand[0])) out.screenshot = `'${o.screenshotCommand[0]}' (desktop_tools.screenshot_command) was not found`;
      } else if (platform === 'win32') {
        if (missing('powershell') && missing('pwsh')) out.screenshot = 'PowerShell was not found';
      } else if (!screenshotArgv(0)) out.screenshot = platform === 'linux' ? 'no screenshot program: install grim (Wayland), gnome-screenshot, scrot or ImageMagick, or set desktop_tools.screenshot_command' : `screenshots are not supported on ${platform}; set desktop_tools.screenshot_command`;
      else if (missing(screenshotArgv(0)?.cmd ?? '')) out.screenshot = `'${screenshotArgv(0)?.cmd}' was not found`;
      if (missing(ffmpeg)) out.record = `ffmpeg was not found ('${ffmpeg}'); install it or set desktop_tools.ffmpeg_path`;
      else if (!recordInput()) out.record = platform === 'win32' ? 'set desktop_tools.record_device to audio=<microphone name> (list them with: ffmpeg -list_devices true -f dshow -i dummy)' : `recording is not supported on ${platform}`;
      if (o.playerCommand?.length) {
        if (o.playerCommand[0] && missing(o.playerCommand[0])) out.play = `'${o.playerCommand[0]}' (desktop_tools.player_command) was not found`;
      } else if (platform === 'win32') {
        if (missing('powershell') && missing('pwsh')) out.play = 'PowerShell was not found';
      } else if (!playerArgv()) out.play = platform === 'linux' ? 'no audio player: install pulseaudio-utils (paplay), alsa-utils (aplay) or ffmpeg (ffplay), or set desktop_tools.player_command' : `playing audio is not supported on ${platform}; set desktop_tools.player_command`;
      if (platform === 'win32') {
        if (missing('powershell') && missing('pwsh')) out.say = 'PowerShell was not found';
      } else if (!sayArgv('', undefined)) out.say = platform === 'linux' ? 'no speech program: install espeak-ng, or configure a model of kind speech' : `the computer voice is not supported on ${platform}; configure a model of kind speech`;
      return out;
    },
  };
}
