# Theming

A build of On My Radar can re-skin the app with a **theme**: a set of `--omr-*` CSS custom
properties, light and dark. The open core ships one, the default; a build that is not the open
core may register one more. This page is the contract, theme API **1**
(`packages/ui/src/theme/contract.ts`, `THEME_API`).

## The tokens

Every theme gives every token below, in both schemes. Values are plain CSS.

| Group    | Tokens                                                            |
| -------- | ----------------------------------------------------------------- |
| surfaces | `canvas`, `surface`, `raised`, `sunk`, `hover`, `scrim`           |
| lines    | `line`, `line-strong`                                             |
| text     | `text`, `text-muted`, `text-subtle`                               |
| action   | `primary`, `primary-hover`, `primary-soft`, `on-primary`, `focus` |
| status   | `danger`, `ok`, `warn`, `orphan`, `human`                         |
| fonts    | `font-ui`, `font-reading`, `font-mono`, `font-display`            |
| radius   | `radius-sm`, `radius-md`, `radius-card`, `radius-pill`            |
| sizing   | `control-h`, `touch-min`                                          |
| shadows  | `shadow`, `shadow-pop`                                            |

Optional, with core defaults: `shade` and `highlight` (the dark and light ends core mixes toward,
for the lightbox, ink on an accent fill and elevation shadows) and `diff-add`.

Colours are hex, `rgb()`, `black`/`white`/`transparent`, `color-mix(in srgb, …)` of those, or
`var(--omr-…)` of another token. Lengths are `px` or `rem`. No value may contain `url(`.

**Radar accents and radar surfaces are content, not theme tokens.** A radar's accent and its
themed surface (`set_radar_theme`) belong to the radar and look the same under every theme. A
theme styles the app around them.

## The cascade

```css
@layer omr-default, omr-theme;
```

The core declares its values in `@layer omr-default` (`packages/ui/src/theme/default.css`). A
theme declares its own in `@layer omr-theme`, which wins. A theme's stylesheet starts with the
same layer statement, so the order holds whichever file loads first. The shape:

```css
@layer omr-default, omr-theme;
@layer omr-theme {
  :root {
    /* every token, dark */
  }
  :root[data-theme='light'] {
    /* the colours that differ in light */
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme='dark']) {
      /* exactly the light block again */
    }
  }
}
```

Theme CSS is built ahead of time and imported by the build. Core never injects CSS at runtime.

In API 1, core's older names (`--ink-900`, `--paper`, `--line`, `--danger`, `--font-sans` and so
on) are aliases of these tokens, declared once on `:root`. A theme sets `--omr-*` only.
Core does not yet read `primary-hover`, `primary-soft`, `on-primary`, `focus`, `font-display`,
`radius-sm`, `radius-md`, `radius-pill`, `control-h` or `touch-min`; it moves onto them as its
rules move onto `--omr-*` names. A theme gives them anyway, and the kit checks them. Where a
radar's own colours apply, the radar's values still win inside it.

## Registering

```ts
registerUiExtensions([{ name: 'hosted', theme: { id: 'sapphire', api: 1, light, dark } }]);
```

`light` and `dark` are the values the CSS declares. One extension at most may register a theme.
A theme whose major `api` is not this core's is refused at registration. With none registered,
the default stands.

## The contract kit

`runThemeContract(theme)` (`packages/ui/src/theme/kit.ts`) returns every rule a theme breaks; an
empty list is a pass. It checks that:

- every token is present in both schemes and is a value it can read: an `rgb()` is commas
  throughout or spaces with an optional `/ alpha`, never a mix, and a shadow is comma-separated
  layers of an optional `inset`, two to four lengths and one colour, none of them empty;
- `text`, `text-muted`, `text-subtle`, `danger`, `warn` and `ok` are at least 4.5:1 on `canvas`,
  `surface` and `raised`;
- `on-primary` is at least 4.5:1 on `primary`, painted over `canvas`, `surface` and `raised`;
- `primary` and `focus` are at least 3:1 on `canvas`, `surface` and `raised`;
- `touch-min` is at least 44px.

`themeFromCss(css, id)` reads a theme's values back out of its stylesheet, so a build can check
the CSS it ships against the maps it registers. Core CI runs the kit against the default theme
(`theme/default-theme.test.ts`), which also pins every default value to what the app had before
the seam.

## Versions

Removing a token or changing what one means is a new major `THEME_API`. Adding an optional token
is not.
