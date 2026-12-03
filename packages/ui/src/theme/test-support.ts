/** Tests only: the default theme and core's older names, read from the CSS that ships. */
import { readFileSync } from 'node:fs';
import { themeFromCss } from './kit';

export const STYLES_CSS = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
export const DEFAULT_THEME = themeFromCss(
  readFileSync(new URL('./default.css', import.meta.url), 'utf8'),
  'default',
);

/** `--paper: var(--omr-text)` and the like, from the alias block and `@theme`. */
export const ALIASES: Record<string, string> = Object.fromEntries(
  [...STYLES_CSS.matchAll(/^\s*--([a-z0-9-]+): var\(--omr-([a-z-]+)\);/gm)].map(
    ([, name = '', token = '']) => [name, token],
  ),
);

/** What an older name resolves to in one scheme of the default theme. */
export function legacy(scheme: 'light' | 'dark'): Record<string, string> {
  const tokens = DEFAULT_THEME[scheme] as Record<string, string>;
  // As a browser computes a custom property: references substituted, nothing else.
  const value = (token: string): string =>
    (tokens[token] ?? `missing ${token}`).replace(/var\(--omr-([a-z-]+)\)/g, (_, t: string) =>
      value(t),
    );
  return Object.fromEntries(Object.entries(ALIASES).map(([name, token]) => [name, value(token)]));
}
