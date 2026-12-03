/**
 * The contract kit's own checks: what it must refuse that an earlier kit let through (a mixed
 * `rgb()`, a shadow that is not one, an `on-primary` unreadable on a surface), and what it must
 * still accept.
 */
import { describe, expect, it } from 'vitest';
import type { UiTheme } from './contract';
import { parseColour, runThemeContract, shadowProblem } from './kit';
import { DEFAULT_THEME } from './test-support';

/** The default theme with some light-scheme values changed. */
const withLight = (changes: Record<string, string>): UiTheme => ({
  ...DEFAULT_THEME,
  light: { ...DEFAULT_THEME.light, ...changes },
});

describe('rgb() parsing', () => {
  it.each([
    ['commas, then spaces', 'rgb(1, 2 3)'],
    ['spaces, then commas', 'rgb(1 2,3)'],
    ['a slash among commas', 'rgba(10, 16, 36 / 0.5)'],
    ['a comma before the alpha slash', 'rgb(10 16 36, / 0.5)'],
    ['a space-separated alpha after commas', 'rgba(10, 16, 36 0.5)'],
    ['two channels', 'rgb(10, 16)'],
    ['five channels', 'rgb(1, 2, 3, 4, 5)'],
    ['an unclosed call', 'rgb(10, 16, 36'],
    ['a unit on a channel', 'rgb(23px 23px 23px)'],
  ])('refuses %s', (_, value) => {
    expect(parseColour(value)).toBeUndefined();
    expect(runThemeContract(withLight({ text: value })).join('\n')).toMatch(
      /light: --omr-text is not a colour/,
    );
  });

  it.each([
    ['rgb(230, 236, 252)', [230 / 255, 236 / 255, 252 / 255, 1]],
    ['rgba(10,16,36,0.5)', [10 / 255, 16 / 255, 36 / 255, 0.5]],
    ['rgb(10 16 36)', [10 / 255, 16 / 255, 36 / 255, 1]],
    ['rgb(10 16 36 / 50%)', [10 / 255, 16 / 255, 36 / 255, 0.5]],
    ['RGB( 0 0 0/.25 )', [0, 0, 0, 0.25]],
    ['rgb(100%, 0%, 0%)', [1, 0, 0, 1]],
  ])('reads %s', (value, rgba) => {
    expect(parseColour(value)).toEqual(rgba);
  });

  it('refuses a mixed rgb() nested in a colour-mix', () => {
    expect(parseColour('color-mix(in srgb, rgb(1, 2 3) 50%, #fff)')).toBeUndefined();
    expect(parseColour('color-mix(in srgb, rgb(1 2 3) 50%, #fff)')).toBeDefined();
  });
});

describe('box-shadow parsing', () => {
  it.each([
    ['a colour that is not one', '0 10px bogus'],
    ['no colour', '0 0 0 1px'],
    ['one length', '4px rgba(0,0,0,0.5)'],
    ['five lengths', '0 1px 2px 3px 4px #000'],
    ['bare numbers for lengths', '0 4 8 #000'],
    ['an empty last layer', '0 1px 2px #f00,'],
    ['an empty first layer', ', 0 1px 2px #f00'],
    ['a doubled comma', '0 1px 2px #000,,0 0 0 1px #fff'],
    ['an empty middle layer', '0 1px 2px #000, ,0 0 0 1px #fff'],
    ['a malformed second layer', '0 8px 24px -10px rgba(16,23,42,0.22), 0 0 0 1px garbage'],
    ['a negative blur', '0 1px -2px #000'],
    ['two colours', '0 1px 2px #000 #fff'],
    ['inset twice', 'inset inset 0 1px 2px #000'],
    ['a mixed rgb() colour', '0 1px 2px rgba(0 0, 0, 0.5)'],
    ['a unit that is not a length', '0 1em 2px #000'],
  ])('refuses a shadow with %s', (_, value) => {
    expect(shadowProblem(value, DEFAULT_THEME.light)).toEqual(expect.any(String));
    expect(runThemeContract(withLight({ shadow: value })).join('\n')).toMatch(
      /light: --omr-shadow is not a box-shadow/,
    );
  });

  it.each([
    'none',
    '0 1px 2px #000',
    '0 1px 2px black',
    'inset 0 1px 0 rgba(255,255,255,0.1)',
    '0 10px 28px -12px rgba(0,0,0,0.7), 0 0 0 1px rgba(255,255,255,0.1)',
    '0 12px 36px rgb(0 0 0 / 0.22)',
    '0 1px 2px 0 var(--omr-scrim)',
    '#000 0 1px 2px',
    '0 8px 24px color-mix(in srgb, #000 20%, transparent)',
    'var(--omr-shadow)',
  ])('accepts the shadow %s', (value) => {
    expect(shadowProblem(value, DEFAULT_THEME.dark)).toBeUndefined();
  });

  it('does not split a layer on the commas inside rgba()', () => {
    expect(shadowProblem('0 1px 2px rgba(0, 0, 0, 0.5)', {})).toBeUndefined();
  });
});

describe('on-primary over every surface', () => {
  // Over the white canvas the half-transparent grey is light enough for black text; over the black
  // surface and raised panel it is dark, and there it is under 4.5:1. The kit once looked at the
  // canvas only.
  const grey = '#767676';
  const greys = {
    canvas: '#ffffff',
    text: grey,
    'text-muted': grey,
    'text-subtle': grey,
    danger: grey,
    ok: grey,
    warn: grey,
    primary: 'rgba(118,118,118,0.9)',
    focus: 'rgba(118,118,118,0.9)',
    'on-primary': '#000000',
  };

  it('fails when only the surface and raised panel are too dark', () => {
    const problems = runThemeContract(
      withLight({ ...greys, surface: '#000000', raised: '#000000' }),
    );
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /light: --omr-on-primary on --omr-primary over --omr-surface is 3\.89:1/,
        ),
        expect.stringMatching(
          /light: --omr-on-primary on --omr-primary over --omr-raised is 3\.89:1/,
        ),
      ]),
    );
    expect(problems.join('\n')).not.toMatch(/--omr-on-primary on --omr-primary is /);
  });

  it('fails on the raised panel alone', () => {
    const problems = runThemeContract(
      withLight({ ...greys, surface: '#ffffff', raised: '#000000' }),
    );
    expect(problems.filter((p) => p.includes('--omr-on-primary'))).toEqual([
      expect.stringMatching(/over --omr-raised is 3\.89:1/),
    ]);
  });

  it('still fails on the canvas, in the old words', () => {
    const problems = runThemeContract(withLight({ primary: '#00000080', 'on-primary': '#fff' }));
    expect(problems.join('\n')).toMatch(/--omr-on-primary on --omr-primary is 4\.\d+:1/);
  });

  it('passes when every surface is readable', () => {
    expect(
      runThemeContract(withLight({ ...greys, surface: '#ffffff', raised: '#ffffff' })).filter((p) =>
        p.includes('--omr-on-primary'),
      ),
    ).toEqual([]);
  });
});
