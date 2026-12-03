/** Tests only: the default theme and core's older names, read from the CSS that ships. */
import { readFileSync } from 'node:fs';
import { themeFromCss } from './kit';

export const STYLES_CSS = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
export const DEFAULT_THEME = themeFromCss(
  readFileSync(new URL('./default.css', import.meta.url), 'utf8'),
  'default',
);

/** Core's names before the theme seam, and the token each became (theme API 1, S3). */
export const RENAMED: Record<string, string> = {
  'ink-900': 'canvas',
  'ink-850': 'sunk',
  'ink-800': 'surface',
  'ink-750': 'raised',
  'ink-700': 'hover',
  line: 'line-strong',
  'line-soft': 'line',
  paper: 'text',
  'paper-dim': 'text-muted',
  'paper-faint': 'text-subtle',
  danger: 'danger',
  ok: 'ok',
  warn: 'warn',
  orphan: 'orphan',
  human: 'human',
  'font-sans': 'font-ui',
  'font-serif': 'font-reading',
  'font-mono': 'font-mono',
  'radius-card': 'radius-card',
  'accent-from': 'primary',
};

/** What an older name resolved to in one scheme of the default theme. */
export function legacy(scheme: 'light' | 'dark'): Record<string, string> {
  const tokens = DEFAULT_THEME[scheme] as Record<string, string>;
  // As a browser computes a custom property: references substituted, nothing else.
  const value = (token: string): string =>
    (tokens[token] ?? `missing ${token}`).replace(/var\(--omr-([a-z-]+)\)/g, (_, t: string) =>
      value(t),
    );
  return Object.fromEntries(Object.entries(RENAMED).map(([name, token]) => [name, value(token)]));
}
