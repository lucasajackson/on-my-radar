/**
 * The default theme is the app as it was before the theme seam (docs/THEMING.md): every older
 * name's token still holds the value that name had, and the default passes the contract kit.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OPTIONAL_THEME_TOKENS, THEME_TOKENS, type UiTheme } from './contract';
import { runThemeContract } from './kit';
import { DEFAULT_THEME, RENAMED, STYLES_CSS, legacy } from './test-support';

const SANS =
  "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const SERIF =
  "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Charter, Georgia, 'Times New Roman', serif";
const MONO =
  "ui-monospace, 'SF Mono', SFMono-Regular, 'JetBrains Mono', Menlo, Consolas, monospace";
const BOTH = { 'font-sans': SANS, 'font-serif': SERIF, 'font-mono': MONO, 'radius-card': '14px' };

// styles.css at 1f981c54, before the seam. accent-from is its value computed at :root.
// prettier-ignore
const TODAY = {
  dark: {
    ...BOTH,
    'ink-900': '#000000', 'ink-850': '#0a0a0a', 'ink-800': '#141414', 'ink-750': '#1c1c1c',
    'ink-700': '#242424', line: '#383838', 'line-soft': '#292929', paper: '#f5f5f5',
    'paper-dim': '#b5b5b5', 'paper-faint': '#999999', danger: '#ff6b6b', ok: '#4ade80',
    warn: '#d98a3a', orphan: '#b79cf5', human: '#ffb457',
    'accent-from': 'color-mix(in srgb, #60a5fa 80%, #f5f5f5)',
  },
  light: {
    ...BOTH,
    'ink-900': '#fafafa', 'ink-850': '#f5f5f5', 'ink-800': '#ffffff', 'ink-750': '#fcfcfc',
    'ink-700': '#eeeeee', line: '#d4d4d4', 'line-soft': '#e5e5e5', paper: '#171717',
    'paper-dim': '#525252', 'paper-faint': '#646464', danger: '#b91c1c', ok: '#166534',
    warn: '#a35d10', orphan: '#6d3fc4', human: '#9c4f06',
    'accent-from': 'color-mix(in srgb, #60a5fa 35%, #171717)',
  },
};

describe('the default theme', () => {
  it.each(['dark', 'light'] as const)(
    "keeps every older name's value in its token, %s",
    (scheme) => {
      expect(Object.keys(RENAMED).sort()).toEqual(Object.keys(TODAY[scheme]).sort());
      expect(legacy(scheme)).toEqual(TODAY[scheme]);
    },
  );

  it('pins every --omr-* value in both schemes', () => {
    for (const scheme of ['dark', 'light'] as const)
      expect(Object.keys(DEFAULT_THEME[scheme])).toEqual(
        expect.arrayContaining(Object.keys(THEME_TOKENS)),
      );
    expect(DEFAULT_THEME).toMatchSnapshot();
  });

  it('no longer declares or reads a name from before the seam', () => {
    const names = Object.keys(RENAMED)
      .filter((name) => name !== 'accent-from')
      .map((name) => name.replace(/-/g, '\\-'));
    // A bare `--paper`, not `--omr-paper`; and a read of Tailwind's font or radius names, which
    // are only the utility classes' own theme (`@theme` in styles.css).
    const old = new RegExp(`(?<![\\w-])--(${names.join('|')})(?![\\w-])`);
    const direct = /var\(--(font-sans|font-serif|font-mono|radius-card)[,)]/;
    const src = new URL('..', import.meta.url);
    const walk = (dir: URL): URL[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(new URL(`${e.name}/`, dir))
          : /\.(tsx?|css)$/.test(e.name)
            ? [new URL(e.name, dir)]
            : [],
      );
    const found = walk(src).flatMap((file) =>
      readFileSync(file, 'utf8')
        // Tailwind's own `@theme inline` names stay: they are what makes `font-mono` a class.
        .replace(/@theme inline \{[^}]*\}/, (block) => block.replace(/[^\n]/g, ' '))
        .split('\n')
        .flatMap((line, i) =>
          (old.test(line) || direct.test(line)) && !file.pathname.endsWith('.test.ts')
            ? [`${file.pathname.split('/src/')[1]}:${i + 1}`]
            : [],
        ),
    );
    expect(found).toEqual([]);
  });

  it('passes the contract kit', () => {
    expect(runThemeContract(DEFAULT_THEME)).toEqual([]);
  });

  it('reads every token a theme must give, and every optional one', () => {
    const src = new URL('..', import.meta.url);
    const walk = (dir: URL): URL[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(new URL(`${e.name}/`, dir))
          : /\.(tsx?|css)$/.test(e.name) &&
              !/\.test\.tsx?$/.test(e.name) &&
              e.name !== 'default.css'
            ? [new URL(e.name, dir)]
            : [],
      );
    const code = walk(src)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const unread = [...Object.keys(THEME_TOKENS), ...Object.keys(OPTIONAL_THEME_TOKENS)].filter(
      (name) => !code.includes(`var(--omr-${name})`) && !code.includes(`var(--omr-${name},`),
    );
    expect(unread).toEqual([]);
  });

  it('declares its layer under the theme layer, before anything else', () => {
    expect(STYLES_CSS.trimStart()).toMatch(/^(\/\*[\s\S]*?\*\/\s*)?@layer omr-default, omr-theme;/);
  });
});

describe('the contract kit', () => {
  const broken = (scheme: Partial<Record<string, string>>, api = 1): UiTheme => ({
    id: 'broken',
    api,
    dark: DEFAULT_THEME.dark,
    light: { ...DEFAULT_THEME.light, ...scheme },
  });

  it.each<[string, UiTheme, RegExp]>([
    ['another major API', broken({}, 2), /theme API 2/],
    ['a missing token', broken({ canvas: undefined }), /light: --omr-canvas is missing/],
    ['an unknown token', broken({ paper: '#fff' }), /--omr-paper is not a theme token/],
    ['a colour it cannot read', broken({ ok: 'oklch(0.5 0.1 140)' }), /--omr-ok is not a colour/],
    ['a remote value', broken({ 'font-ui': 'url(https://x)' }), /not a value a theme may set/],
    ['faint text', broken({ 'text-subtle': '#bbbbbb' }), /--omr-text-subtle on --omr-canvas is/],
    ['a pale primary', broken({ primary: '#eeeeff' }), /--omr-primary on --omr-surface is/],
    ['unreadable on-primary', broken({ 'on-primary': '#2a4a70' }), /--omr-on-primary on/],
    ['small touch targets', broken({ 'touch-min': '2.5rem' }), /touch-min is 40px/],
    ['a malformed rgb()', broken({ text: 'rgb(23px 23px 23px)' }), /--omr-text is not a colour/],
    ['a length for a font', broken({ 'font-ui': '14px' }), /--omr-font-ui is not a font-family/],
    ['a colour for a shadow', broken({ shadow: '#000' }), /--omr-shadow is not a box-shadow/],
    ['a malformed length', broken({ 'touch-min': '4..4px' }), /touch-min is not a px or rem/],
    ['a see-through canvas', broken({ canvas: '#fafafa80' }), /--omr-canvas is not opaque/],
    [
      'a weight over 100%',
      broken({ 'primary-weight': '120%' }),
      /primary-weight is not a percentage/,
    ],
    [
      'a weight that is not a percentage',
      broken({ 'primary-weight': '1' }),
      /primary-weight is not/,
    ],
    [
      'a translucent primary',
      broken({ primary: '#00000080', 'on-primary': '#fff' }),
      /--omr-on-primary on --omr-primary is 4\.\d+:1/,
    ],
  ])('refuses %s', (_why, theme, problem) => {
    expect(runThemeContract(theme).join('\n')).toMatch(problem);
  });
});
