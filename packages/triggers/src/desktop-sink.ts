import { execFile } from 'node:child_process';
import { describeError } from '@oneagento/kernel';
import type { Notification } from '@oneagento/store';
import type { NotifySink, SinkFactory, SinkResult } from './notifier.ts';

/** One program to run: arguments and environment only, never a shell line, so alert text cannot become a command. */
export interface DesktopCommand {
  file: string;
  args: string[];
  env?: Record<string, string>;
}

const TITLES: Record<Notification['level'], string> = { info: 'OneAgento', warning: 'OneAgento: attention', critical: 'OneAgento: critical' };

/** Desktops show a few lines; the whole text is in the app. */
const MAX_CHARS = 240;

/** Reads title and text from the environment and adds them as XML text nodes: neither is ever parsed as code. */
const WINDOWS_TOAST = [
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  '$lines = $xml.GetElementsByTagName("text")',
  '$lines.Item(0).AppendChild($xml.CreateTextNode($env:AGENTO_ALERT_TITLE)) | Out-Null',
  '$lines.Item(1).AppendChild($xml.CreateTextNode($env:AGENTO_ALERT_TEXT)) | Out-Null',
  // Windows shows toasts only for a registered program; PowerShell is one everywhere.
  '$app = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
].join('; ');

export function desktopCommand(platform: NodeJS.Platform, alert: Pick<Notification, 'level' | 'text'>): DesktopCommand | undefined {
  const title = TITLES[alert.level];
  const flat = alert.text.replace(/\s+/g, ' ').trim();
  const text = flat.length > MAX_CHARS ? `${flat.slice(0, MAX_CHARS - 1)}…` : flat;
  if (platform === 'darwin') {
    const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run'];
    return { file: '/usr/bin/osascript', args: [...script.flatMap((line) => ['-e', line]), title, text] };
  }
  if (platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TOAST], env: { AGENTO_ALERT_TITLE: title, AGENTO_ALERT_TEXT: text } };
  }
  if (platform === 'linux' || platform === 'freebsd' || platform === 'openbsd') {
    // The body may be read as simple markup, so its special characters are escaped.
    const body = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return { file: 'notify-send', args: [`--app-name=OneAgento`, `--urgency=${alert.level === 'critical' ? 'critical' : 'normal'}`, '--', title, body] };
  }
  return undefined;
}

export interface DesktopSinkOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  run?: (command: DesktopCommand) => Promise<void>;
}

const runCommand = (c: DesktopCommand): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(c.file, c.args, { timeout: 12_000, windowsHide: true, env: { ...process.env, ...c.env } }, (err) => (err ? reject(err) : resolve()));
  });

/**
 * Shows an alert on the computer the agent runs on: macOS, Linux and BSD desktops, Windows. A
 * server or container has no desktop; that is said once per alert and not retried.
 */
export function desktopSink(options: DesktopSinkOptions = {}): SinkFactory {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? runCommand;
  const unavailable = (): string | undefined => {
    // For machines someone else is looking at (screen sharing, test runs).
    if (env.AGENTO_NO_DESKTOP_ALERTS) return 'turned off with AGENTO_NO_DESKTOP_ALERTS';
    if (!desktopCommand(platform, { level: 'info', text: '' })) return `desktop alerts are not supported on ${platform}`;
    if (platform !== 'darwin' && platform !== 'win32' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return 'there is no desktop session here';
    return undefined;
  };
  return (): NotifySink => ({
    unavailable,
    async deliver(alert): Promise<SinkResult> {
      const why = unavailable();
      if (why) return { ok: false, permanent: true, error: why };
      try {
        await run(desktopCommand(platform, alert) as DesktopCommand);
        return { ok: true };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, permanent: true, error: platform === 'win32' ? 'PowerShell was not found' : 'notify-send is not installed (package libnotify-bin or libnotify)' };
        }
        return { ok: false, error: describeError(err) };
      }
    },
  });
}
