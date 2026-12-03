/**
 * The theme contract kit (docs/THEMING.md): what a theme must pass before a build ships it. Core
 * CI runs it against the default theme; a build that registers a theme runs it against its own.
 */
import {
  THEME_API,
  THEME_TOKENS,
  tokenKind,
  type ThemeToken,
  type ThemeTokens,
  type UiTheme,
} from './contract';

type Rgba = [number, number, number, number];

const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)%?$/;

const NAMED: Record<string, Rgba> = {
  black: [0, 0, 0, 1],
  white: [1, 1, 1, 1],
  transparent: [0, 0, 0, 0],
};

/** Splits on top-level commas only. */
function args(inner: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  return [...out, inner.slice(start).trim()];
}

/**
 * A colour value: hex, `rgb()`, black/white/transparent, `color-mix(in srgb, ...)` of those, or
 * `var(--omr-*)` of another token in the same scheme. Anything else is `undefined`.
 */
export function parseColour(
  value: string,
  scheme: Partial<ThemeTokens> = {},
  depth = 0,
): Rgba | undefined {
  const v = value.trim().toLowerCase();
  if (depth > 8) return undefined;
  if (NAMED[v]) return NAMED[v];
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? hex.replace(/./g, '$&$&') : hex;
    const n = (i: number) => Number.parseInt(full.slice(i, i + 2), 16) / 255;
    return [n(0), n(2), n(4), full.length === 8 ? n(6) : 1];
  }
  const ref = /^var\(--omr-([a-z-]+)\)$/.exec(v)?.[1];
  if (ref) {
    const next = (scheme as Record<string, string>)[ref];
    return next === undefined ? undefined : parseColour(next, scheme, depth + 1);
  }
  const rgb = /^rgba?\((.*)\)$/.exec(v)?.[1];
  if (rgb) {
    const parts = rgb.split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3 || parts.length > 4 || !parts.every((p) => NUMBER.test(p)))
      return undefined;
    const num = (p: string, scale: number) =>
      p.endsWith('%') ? Number.parseFloat(p) / 100 : Number.parseFloat(p) / scale;
    const [r, g, b, a = '1'] = parts as [string, string, string, string?];
    const out: Rgba = [num(r, 255), num(g, 255), num(b, 255), num(a, 1)];
    return out.every((x) => Number.isFinite(x) && x >= 0 && x <= 1) ? out : undefined;
  }
  const mix = /^color-mix\((.*)\)$/.exec(v)?.[1];
  if (mix) {
    const [space, first, second] = args(mix);
    if (space !== 'in srgb' || first === undefined || second === undefined) return undefined;
    const split = (s: string) => {
      const m = /^(.*?)(?:\s+([\d.]+)%)?$/.exec(s);
      return { colour: parseColour(m?.[1] ?? '', scheme, depth + 1), p: m?.[2] };
    };
    const a = split(first);
    const b = split(second);
    if (!a.colour || !b.colour) return undefined;
    let pa = a.p === undefined ? undefined : Number(a.p) / 100;
    let pb = b.p === undefined ? undefined : Number(b.p) / 100;
    pa ??= pb === undefined ? 0.5 : 1 - pb;
    pb ??= 1 - pa;
    const total = pa + pb;
    if (!(total > 0)) return undefined;
    // Premultiplied, as CSS mixes.
    const [ar, ag, ab, aa] = a.colour;
    const [br, bg, bb, ba] = b.colour;
    const [wa, wb] = [(pa / total) * aa, (pb / total) * ba];
    const alpha = wa + wb;
    const channel = (x: number, y: number) => (alpha === 0 ? 0 : (x * wa + y * wb) / alpha);
    return [channel(ar, br), channel(ag, bg), channel(ab, bb), alpha * Math.min(1, total)];
  }
  return undefined;
}

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: Rgba) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);

/** `fg` painted over `bg`. */
const over = (fg: Rgba, bg: Rgba): Rgba => {
  const a = fg[3];
  const mix = (f: number, b: number) => f * a + b * (1 - a);
  return [mix(fg[0], bg[0]), mix(fg[1], bg[1]), mix(fg[2], bg[2]), a + bg[3] * (1 - a)];
};

/** WCAG contrast of `fg` over an opaque `bg`; a translucent `fg` is composited first. */
export function contrast(fg: Rgba, bg: Rgba): number {
  const [l1, l2] = [luminance(over(fg, bg)), luminance(bg)];
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** px, or rem at 16px. */
const pixels = (value: string): number | undefined => {
  const m = /^((?:\d+(?:\.\d+)?|\.\d+))(px|rem)$/.exec(value.trim());
  return m ? Number(m[1]) * (m[2] === 'rem' ? 16 : 1) : undefined;
};

/** A font-family list: quoted names, or unquoted names that do not start with a digit. */
const FONT_LIST =
  /^(?:var\(--omr-[a-z-]+\)|(?:'[^']+'|"[^"]+"|[a-z_-][\w-]*(?: [a-z_-][\w-]*)*)(?:,\s*(?:'[^']+'|"[^"]+"|[a-z_-][\w-]*(?: [a-z_-][\w-]*)*))*)$/i;
/** `none`, or a shadow with at least its two offsets. */
const SHADOW =
  /^(?:none|var\(--omr-[a-z-]+\)|.*?(?:^|\s)-?[\d.]+(?:px|rem)?\s+-?[\d.]+(?:px|rem)?\b.*)$/;

/**
 * Every rule the theme breaks, as sentences; an empty list is a pass. `minimum` contrasts are
 * WCAG 2.2 AA: 4.5:1 for text, 3:1 for the primary and focus ring against the surfaces.
 */
export function runThemeContract(theme: UiTheme): string[] {
  const problems: string[] = [];
  if (Math.trunc(theme.api) !== THEME_API)
    problems.push(
      `theme "${theme.id}" targets theme API ${theme.api}; this core speaks ${THEME_API}`,
    );
  for (const scheme of ['light', 'dark'] as const) {
    const tokens = theme[scheme] as Partial<Record<string, string>> | undefined;
    if (!tokens) {
      problems.push(`${scheme}: missing`);
      continue;
    }
    const say = (s: string) => problems.push(`${scheme}: ${s}`);
    for (const name of Object.keys(THEME_TOKENS))
      if (typeof tokens[name] !== 'string') say(`--omr-${name} is missing`);
    for (const [name, value] of Object.entries(tokens)) {
      const kind = tokenKind(name);
      if (!kind) say(`--omr-${name} is not a theme token`);
      else if (typeof value !== 'string' || !value.trim() || /[;{}]|url\(/i.test(value))
        say(`--omr-${name} is not a value a theme may set`);
      else if (kind === 'colour' && !parseColour(value, tokens))
        say(`--omr-${name} is not a colour this kit can read: ${value}`);
      else if (kind === 'length' && pixels(value) === undefined)
        say(`--omr-${name} is not a px or rem length: ${value}`);
      else if (kind === 'font' && !FONT_LIST.test(value.trim()))
        say(`--omr-${name} is not a font-family list: ${value}`);
      else if (kind === 'shadow' && !SHADOW.test(value.trim()))
        say(`--omr-${name} is not a box-shadow: ${value}`);
    }
    const colour = (name: ThemeToken) => parseColour(tokens[name] ?? '', tokens);
    // Backgrounds are judged as painted: a translucent one over the canvas, which must be opaque.
    const canvas = colour('canvas');
    if (canvas && canvas[3] < 1) say('--omr-canvas is not opaque');
    const need = (fg: ThemeToken, bg: ThemeToken, min: number) => {
      const f = colour(fg);
      const under = colour(bg);
      if (!f || !under || !canvas) return;
      const b = over(under, over(canvas, [1, 1, 1, 1]));
      const ratio = contrast(f, b);
      if (ratio < min) say(`--omr-${fg} on --omr-${bg} is ${ratio.toFixed(2)}:1, under ${min}:1`);
    };
    for (const bg of ['canvas', 'surface', 'raised'] as const) {
      for (const fg of ['text', 'text-muted', 'text-subtle', 'danger', 'warn', 'ok'] as const)
        need(fg, bg, 4.5);
      need('primary', bg, 3);
      need('focus', bg, 3);
    }
    need('on-primary', 'primary', 4.5);
    const touch = pixels(tokens['touch-min'] ?? '');
    if (touch !== undefined && touch < 44) say(`--omr-touch-min is ${touch}px, under 44px`);
  }
  return problems;
}

/**
 * A theme's values read from its CSS: the `--omr-*` declarations of `:root` (dark, and shared),
 * then `:root[data-theme='light']` over them for light. The `prefers-color-scheme: light` copy
 * must declare exactly what the light block does, or this throws.
 */
export function themeFromCss(css: string, id: string): UiTheme {
  const block = (selector: string): Record<string, string> => {
    const at = css.indexOf(`${selector} {`);
    if (at < 0) throw new Error(`no ${selector} block`);
    const body = css.slice(at + selector.length + 2, css.indexOf('}', at));
    const out: Record<string, string> = {};
    for (const [, name = '', value = ''] of body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .matchAll(/--omr-([a-z-]+):\s*([^;]+);/g))
      out[name] = value.replace(/\s+/g, ' ').trim();
    return out;
  };
  const dark = block(':root');
  const light = block(":root[data-theme='light']");
  if (JSON.stringify(block(":root:not([data-theme='dark'])")) !== JSON.stringify(light))
    throw new Error('the prefers-color-scheme light block differs from the data-theme one');
  return {
    id,
    api: THEME_API,
    dark: dark as ThemeTokens,
    light: { ...dark, ...light } as ThemeTokens,
  };
}
