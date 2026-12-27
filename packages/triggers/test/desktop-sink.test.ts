import { describe, expect, it } from 'vitest';
import type { Notification } from '@oneagento/store';
import { desktopCommand, desktopSink } from '../src/desktop-sink.ts';
import type { DesktopCommand } from '../src/desktop-sink.ts';

const alert = (text: string, level: Notification['level'] = 'info'): Notification => ({ id: 'ntf_1', userId: 'u', source: 'agent', level, text, handover: '', status: 'unread', createdAt: 0 });
const HOSTILE = '"; rm -rf ~ #\' $(touch /tmp/x) `id` <b>& -e';

describe('desktop alerts', () => {
  it.each([['darwin', '/usr/bin/osascript'], ['linux', 'notify-send'], ['win32', 'powershell.exe']] as const)('on %s, text is only ever data', (platform, file) => {
    const a = desktopCommand(platform, alert('hello')) as DesktopCommand;
    const b = desktopCommand(platform, alert(HOSTILE)) as DesktopCommand;
    expect(a.file).toBe(file);
    // The program part is the same whatever the text is; only the last argument or a variable differs.
    if (platform === 'win32') {
      expect(b.args).toEqual(a.args);
      expect(b.env?.AGENTO_ALERT_TEXT).toBe(HOSTILE);
    } else {
      expect(b.args.slice(0, -1)).toEqual(a.args.slice(0, -1));
      expect(b.args.at(-1)).toBe(platform === 'linux' ? HOSTILE.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;') : HOSTILE);
    }
  });

  it('is one line, cut to what a desktop shows, and marks what is critical', () => {
    expect(desktopCommand('darwin', alert('a\n\nb'))?.args.at(-1)).toBe('a b');
    expect(desktopCommand('darwin', alert('x'.repeat(5000)))?.args.at(-1)).toHaveLength(240);
    expect(desktopCommand('linux', alert('x', 'critical'))?.args).toContain('--urgency=critical');
    expect(desktopCommand('aix', alert('x'))).toBeUndefined();
  });

  it('says when there is no desktop, and does not ask to be tried again', async () => {
    const ran: DesktopCommand[] = [];
    const run = async (c: DesktopCommand) => void ran.push(c);
    const server = desktopSink({ platform: 'linux', env: {}, run })({});
    expect(server.unavailable?.()).toMatch(/no desktop session/);
    expect(await server.deliver(alert('x'), 'x')).toMatchObject({ ok: false, permanent: true });
    const off = desktopSink({ platform: 'darwin', env: { AGENTO_NO_DESKTOP_ALERTS: '1' }, run })({});
    expect(await off.deliver(alert('x'), 'x')).toMatchObject({ ok: false, permanent: true });
    expect(ran).toEqual([]);
    const desk = desktopSink({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, run })({});
    expect(desk.unavailable?.()).toBeUndefined();
    expect(await desk.deliver(alert('x'), 'x')).toEqual({ ok: true });
    expect(ran).toHaveLength(1);
  });

  it('a missing program is final, another failure is worth a retry', async () => {
    const failing = (err: Error) => desktopSink({ platform: 'linux', env: { DISPLAY: ':0' }, run: () => Promise.reject(err) })({});
    expect(await failing(Object.assign(new Error('spawn notify-send ENOENT'), { code: 'ENOENT' })).deliver(alert('x'), 'x')).toMatchObject({ ok: false, permanent: true, error: expect.stringContaining('libnotify') });
    const other = await failing(new Error('the bus did not answer')).deliver(alert('x'), 'x');
    expect(other).toEqual({ ok: false, error: expect.stringContaining('the bus did not answer') });
  });
});
