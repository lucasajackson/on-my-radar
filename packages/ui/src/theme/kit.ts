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

const NUM = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const CHANNEL = String.raw`${NUM}%?`;
/** `rgb(1, 2, 3)`, `rgba(1, 2, 3, .5)`: commas throughout, three channels and an optional alpha. */
const RGB_LEGACY = new RegExp(
  String.raw`^\s*(${CHANNEL})\s*,\s*(${CHANNEL})\s*,\s*(${CHANNEL})\s*(?:,\s*(${CHANNEL})\s*)?$`,
);
/** `rgb(1 2 3)`, `rgb(1 2 3 / 50%)`: spaces throughout, a slash before the alpha. Never a mix. */
const RGB_MODERN = new RegExp(
  String.raw`^\s*(${CHANNEL})\s+(${CHANNEL})\s+(${CHANNEL})\s*(?:/\s*(${CHANNEL})\s*)?$`,
);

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
  if (rgb !== undefined) {
    const m = RGB_LEGACY.exec(rgb) ?? RGB_MODERN.exec(rgb);
    if (!m) return undefined;
    const num = (p: string, scale: number) =>
      p.endsWith('%') ? Number.parseFloat(p) / 100 : Number.parseFloat(p) / scale;
    const [, r = '', g = '', b = '', a = '1'] = m;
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
/** 0% to 100%. */
const PERCENTAGE = /^(?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?)%$/;
const LENGTH = new RegExp(String.raw`^-?${NUM}(?:px|rem)$|^-?0$`);

/**
 * Splits at the top level only: commas (`','`) or whitespace (`' '`). Comma parts are kept even
 * when empty, so `,a`, `a,,b` and `a,` show up as an empty layer; whitespace runs collapse.
 */
function topLevel(value: string, at: ',' | ' '): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  const flush = (end: number) => {
    const part = value.slice(start, end).trim();
    if (part || at === ',') out.push(part);
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string;
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (at === ',' ? c === ',' : /\s/.test(c))) {
      flush(i);
      start = i + 1;
    }
  }
  flush(value.length);
  return out;
}

/**
 * Why a `box-shadow` value is not one, or `undefined`. Each comma-separated layer (commas inside
 * `rgb()` do not split) is an optional `inset`, two to four lengths (the blur not negative), and
 * one colour the kit can read; nothing else. `none` and one `var(--omr-*)` stand as they are.
 */
export function shadowProblem(
  value: string,
  scheme: Partial<ThemeTokens> = {},
): string | undefined {
  const v = value.trim();
  if (v === 'none' || /^var\(--omr-[a-z-]+\)$/.test(v)) return undefined;
  const layers = topLevel(v, ',');
  if (layers.some((layer) => layer === '')) return 'an empty layer';
  for (const layer of layers) {
    let inset = 0;
    const lengths: string[] = [];
    const colours: string[] = [];
    for (const part of topLevel(layer, ' ')) {
      if (part.toLowerCase() === 'inset') inset++;
      else if (LENGTH.test(part)) lengths.push(part);
      else colours.push(part);
    }
    if (inset > 1) return `"${layer}" says inset twice`;
    if (lengths.length < 2 || lengths.length > 4)
      return `"${layer}" has ${lengths.length} lengths, not 2 to 4`;
    if (lengths[2]?.startsWith('-')) return `"${layer}" has a negative blur radius`;
    if (colours.length !== 1) return `"${layer}" needs exactly one colour`;
    const colour = colours[0] as string;
    if (!parseColour(colour, scheme))
      return `"${layer}" has a colour the kit cannot read: ${colour}`;
  }
  return undefined;
}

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
      else if (kind === 'percentage' && !PERCENTAGE.test(value.trim()))
        say(`--omr-${name} is not a percentage from 0% to 100%: ${value}`);
      else if (kind === 'font' && !FONT_LIST.test(value.trim()))
        say(`--omr-${name} is not a font-family list: ${value}`);
      else if (kind === 'shadow') {
        const why = shadowProblem(value, tokens);
        if (why) say(`--omr-${name} is not a box-shadow: ${why}`);
      }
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
    // A translucent primary is painted over the canvas, a surface and a raised panel (buttons sit
    // on cards), and can be lighter or darker over one than over another: judge on-primary on all.
    const onPrimary = colour('on-primary');
    const primary = colour('primary');
    if (onPrimary && primary && canvas) {
      for (const bg of ['canvas', 'surface', 'raised'] as const) {
        const under = colour(bg);
        if (!under) continue;
        const base = over(canvas, [1, 1, 1, 1]);
        const painted = over(primary, bg === 'canvas' ? base : over(under, base));
        const ratio = contrast(onPrimary, painted);
        if (ratio < 4.5)
          say(
            `--omr-on-primary on --omr-primary${bg === 'canvas' ? '' : ` over --omr-${bg}`} is ${ratio.toFixed(2)}:1, under 4.5:1`,
          );
      }
    }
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
