/** What the colours are for. No value = the terminal's normal text colour. */
export interface Theme {
  accent?: string;
  user?: string;
  ok?: string;
  warn?: string;
  error?: string;
  dim?: string;
}

export const THEMES = {
  /** For dark backgrounds: the GitHub-like palette of spec 01 CLI-200. */
  dark: { accent: '#58a6ff', user: '#e6edf3', ok: '#3fb950', warn: '#d29922', error: '#f85149', dim: '#8b949e' },
  /** The same for light backgrounds. */
  light: { accent: '#0969da', user: '#1f2328', ok: '#1a7f37', warn: '#9a6700', error: '#cf222e', dim: '#59636e' },
  /** The colours the terminal itself is set to. */
  terminal: { accent: 'blue', ok: 'green', warn: 'yellow', error: 'red', dim: 'gray' },
  /** No colours; everything they say is also said by a sign or a word. */
  mono: {},
} as const satisfies Record<string, Theme>;

export type ThemeName = keyof typeof THEMES;
export const THEME_NAMES = Object.keys(THEMES) as ThemeName[];
export const isTheme = (name: string): name is ThemeName => Object.hasOwn(THEMES, name);

/** The theme in use. There is one terminal, so there is one; the app draws again after `applyTheme`. */
export const THEME: Theme = { ...THEMES.dark };

export function applyTheme(name: ThemeName): void {
  Object.assign(THEME, { accent: undefined, user: undefined, ok: undefined, warn: undefined, error: undefined, dim: undefined }, THEMES[name]);
}

/** Asked for by name, else no colours when the terminal's user wants none (no-color.org), else dark. */
export function chooseTheme(asked: string | undefined, env: Record<string, string | undefined>): ThemeName {
  const name = asked || env.AGENTO_TUI_THEME;
  if (name && isTheme(name)) return name;
  return env.NO_COLOR ? 'mono' : 'dark';
}
