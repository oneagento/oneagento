/** What the screens look like, as text; and that every theme can be read on its background. */
import { createElement as h } from 'react';
import chalk from 'chalk';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import { App, THEME, THEMES, THEME_NAMES, applyTheme, chooseTheme } from '../src/index.ts';
import { FakeClient, tick, until } from './fake-client.ts';

let ui: ReturnType<typeof render> | undefined;
const level = chalk.level;
afterEach(() => {
  ui?.unmount();
  ui = undefined;
  chalk.level = level;
  applyTheme('dark');
});

async function start() {
  const client = new FakeClient();
  ui = render(h(App, { client, info: { version: '9.9.9', where: 'port 1' }, refreshSeconds: 0 }));
  const raw = () => ui?.lastFrame() ?? '';
  await until(() => raw().includes('Tools   : 3') && raw().includes('1 warning') && raw().includes('files'));
  const type = async (text: string) => {
    for (const ch of text) ui?.stdin.write(ch);
    await tick(60);
  };
  /** The frame without what differs between runs: the clock. */
  const frame = () => raw().replace(/\d\d:\d\d:\d\d/g, '12:34:56').split('\n').map((l) => l.trimEnd()).join('\n');
  return { client, raw, frame, type };
}

describe('frames', () => {
  it('the start screen', async () => {
    const { frame } = await start();
    expect(frame()).toMatchSnapshot();
  });

  it('a conversation with a tool that waits for approval', async () => {
    const { client, frame, type } = await start();
    await type('tidy up\r');
    client.emit('turn.started', { trigger: 'user', trust: 'trusted' });
    client.emit('approval.requested', { approvalId: 'ap_77', shortId: 'ap77', callId: 'c1', tool: 'delete_file', preview: { file_path: 'old.txt' }, risk: 'high' } as never);
    await until(() => frame().includes('Approval needed'));
    expect(frame()).toMatchSnapshot();
  });

  it('a step that needs an account the person has not connected', async () => {
    const { client, frame, type } = await start();
    await type('what is in my calendar\r');
    client.emit('approval.requested', { approvalId: 'ap_78', shortId: 'ap78', callId: 'c1', tool: 'list_events', preview: {}, own: true, connect: { service: 'calendar', title: 'Google Calendar' } } as never);
    await until(() => frame().includes('Account needed'));
    expect(frame()).toContain('Settings, My accounts');
    expect(frame()).not.toContain('/approve ap78 once');
  });

  it('help and the command menu', async () => {
    const { frame, type } = await start();
    await type('/t');
    expect(frame()).toMatchSnapshot();
    ui?.stdin.write('\u0015');
    await type('/help\r');
    expect(frame()).toMatchSnapshot();
  });
});

describe('themes', () => {
  const light = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m) as [number, number]; return (x + 0.05) / (y + 0.05); };

  it('dark and light have enough contrast on their backgrounds (WCAG AA)', () => {
    for (const [name, background] of [['dark', '#0d1117'], ['light', '#ffffff']] as const) {
      for (const [use, colour] of Object.entries(THEMES[name])) expect(contrast(colour, background), `${name} ${use}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('/theme changes the colours at once, and mono has none', async () => {
    chalk.level = 3;
    const { raw, type } = await start();
    const sgr = (hex: string) => `\u001B[38;2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';')}m`;
    expect(raw()).toContain(sgr(THEMES.dark.accent));
    await type('/theme light\r');
    expect(raw()).toContain('Theme: light.');
    expect(raw()).toContain(sgr(THEMES.light.accent));
    expect(raw()).not.toContain(sgr(THEMES.dark.accent));
    await type('/theme mono\r');
    // eslint-disable-next-line no-control-regex -- looks for colour codes
    expect(raw()).not.toMatch(/\u001B\[(3[0-8]|9[0-7])/);
    await type('/theme pink\r');
    expect(raw()).toContain(`No theme 'pink'. There are: ${THEME_NAMES.join(', ')}.`);
  });

  it('is the one asked for, else the environment\'s, else dark', () => {
    expect(chooseTheme('light', { AGENTO_TUI_THEME: 'mono' })).toBe('light');
    expect(chooseTheme(undefined, { AGENTO_TUI_THEME: 'terminal', NO_COLOR: '1' })).toBe('terminal');
    expect(chooseTheme(undefined, { NO_COLOR: '1' })).toBe('mono');
    expect(chooseTheme(undefined, { AGENTO_TUI_THEME: 'pink' })).toBe('dark');
    applyTheme('mono');
    expect(THEME).toEqual({});
  });
});
