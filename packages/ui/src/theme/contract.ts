/**
 * The theme contract, API 1 (docs/THEMING.md). A theme is a set of `--omr-*` custom properties,
 * light and dark, declared in the `omr-theme` cascade layer over the core's `omr-default`. Core
 * reads only these names; radar accents and surfaces are content and never theme tokens.
 *
 * Changing a token's meaning or removing one is a new major `THEME_API`; adding an optional token
 * is not.
 */
export const THEME_API = 1;

type Kind = 'colour' | 'font' | 'length' | 'shadow' | 'percentage';

/** Every token a theme must give, in both schemes, and what kind of value it holds. */
export const THEME_TOKENS = {
  // surfaces
  canvas: 'colour',
  surface: 'colour',
  raised: 'colour',
  sunk: 'colour',
  hover: 'colour',
  scrim: 'colour',
  // lines
  line: 'colour',
  'line-strong': 'colour',
  // text
  text: 'colour',
  'text-muted': 'colour',
  'text-subtle': 'colour',
  // action
  primary: 'colour',
  'primary-hover': 'colour',
  'primary-soft': 'colour',
  'on-primary': 'colour',
  focus: 'colour',
  // status
  danger: 'colour',
  ok: 'colour',
  warn: 'colour',
  orphan: 'colour',
  human: 'colour',
  // fonts
  'font-ui': 'font',
  'font-reading': 'font',
  'font-mono': 'font',
  'font-display': 'font',
  // radius
  'radius-sm': 'length',
  'radius-md': 'length',
  'radius-card': 'length',
  'radius-pill': 'length',
  // sizing
  'control-h': 'length',
  'touch-min': 'length',
  // shadows
  shadow: 'shadow',
  'shadow-pop': 'shadow',
} as const satisfies Record<string, Kind>;

/** Tokens the core gives a default for; a theme may override them and need not. */
export const OPTIONAL_THEME_TOKENS = {
  /** The dark end core mixes toward: the lightbox ground, ink on an accent fill. */
  shade: 'colour',
  /** The light end core mixes toward: an accent fill's hover, controls on the lightbox. */
  highlight: 'colour',
  /** An added line in a text diff. */
  'diff-add': 'colour',
  /**
   * How far the focus ring, a field's focus border, checkboxes, radios and the primary button
   * move from a radar's accent (and, outside one, the core's own) to the theme's `focus` and
   * `primary` colours. 0% (the default) keeps them; 100% paints them in the theme's everywhere.
   */
  'primary-weight': 'percentage',
  /** A signed-in page's title. Unset, each page keeps its own size. */
  'text-title': 'length',
  /** Body text on a signed-in page. Unset, 1rem. */
  'text-body': 'length',
  /** The widest a settings, list or reading page grows. Unset, each page keeps its own. */
  'page-narrow': 'length',
  /** The widest a radar, the home page or an agent's page grows. Unset, each keeps its own. */
  'page-wide': 'length',
} as const satisfies Record<string, Kind>;

export type ThemeToken = keyof typeof THEME_TOKENS;
export type OptionalThemeToken = keyof typeof OPTIONAL_THEME_TOKENS;

/** One scheme's values, keyed by token name without the `--omr-` prefix. */
export type ThemeTokens = Record<ThemeToken, string> & Partial<Record<OptionalThemeToken, string>>;

/**
 * What an extension registers as `UiExtension.theme`. The CSS itself is pre-built and imported
 * by the build; these maps are its values, which `runThemeContract` checks.
 */
export interface UiTheme {
  id: string;
  api: number;
  light: ThemeTokens;
  dark: ThemeTokens;
}

export const tokenKind = (name: string): Kind | undefined =>
  (THEME_TOKENS as Record<string, Kind>)[name] ??
  (OPTIONAL_THEME_TOKENS as Record<string, Kind>)[name];
