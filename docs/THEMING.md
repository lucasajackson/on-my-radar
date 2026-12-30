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

Optional. A theme may give any of these; core supplies the rest:

| Token            | Kind       | Unset                                                                                       |
| ---------------- | ---------- | ------------------------------------------------------------------------------------------- |
| `shade`          | colour     | `#000`: the dark end core mixes toward (the lightbox, ink on an accent fill)                |
| `highlight`      | colour     | `#fff`: the light end (an accent fill's hover, controls on the lightbox)                    |
| `diff-add`       | colour     | an added line in a text diff                                                                |
| `primary-weight` | percentage | `0%`: see [The chrome accent and the radar accent](#the-chrome-accent-and-the-radar-accent) |
| `text-title`     | length     | each page keeps its own title size (19px to 21px)                                           |
| `text-body`      | length     | `1rem` on a signed-in page                                                                  |
| `page-narrow`    | length     | each settings, list or reading page keeps its own width (760px to 900px)                    |
| `page-wide`      | length     | a radar fills up to 1920px, the home page 1400px, an agent's page 1120px                    |

A percentage is `0%` to `100%`.

Colours are hex, `rgb()`, `black`/`white`/`transparent`, `color-mix(in srgb, …)` of those, or
`var(--omr-…)` of another token. Lengths are `px` or `rem`. No value may contain `url(`.

**Radar accents and radar surfaces are content, not theme tokens.** A radar's accent and its
themed surface (`set_radar_theme`) belong to the radar and look the same under every theme. A
theme styles the app around them; `primary-weight` is the one token that reaches inside a radar,
and only for the focus ring, checkboxes, radios and the primary button.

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

Core reads the `--omr-*` names directly. The names it used before the seam (`--ink-900`,
`--paper`, `--line`, `--danger`, and so on) are gone: a theme that set one of them sets nothing
now, and one that read one gets an unset property. Each became the token of the same job:

| Before                                              | Now                                                      |
| --------------------------------------------------- | -------------------------------------------------------- |
| `--ink-900`, `-850`, `-800`, `-750`, `-700`         | `--omr-canvas`, `-sunk`, `-surface`, `-raised`, `-hover` |
| `--line-soft`, `--line`                             | `--omr-line`, `--omr-line-strong`                        |
| `--paper`, `--paper-dim`, `--paper-faint`           | `--omr-text`, `--omr-text-muted`, `--omr-text-subtle`    |
| `--danger`, `--ok`, `--warn`, `--orphan`, `--human` | `--omr-danger`, `-ok`, `-warn`, `-orphan`, `-human`      |
| `--font-sans`, `--font-serif`, `--font-mono`        | `--omr-font-ui`, `--omr-font-reading`, `--omr-font-mono` |
| `--radius-card`                                     | `--omr-radius-card`                                      |
| `--accent-from`, outside a radar                    | `--omr-primary`                                          |

Tailwind's `font-sans`, `font-serif`, `font-mono` and `rounded-card` classes still exist; they
read the `--omr-*` token themselves.

Where core reads the shape and action tokens:

| Token                                    | Read by                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| `radius-sm`                              | controls: a field, a select, a segmented control, the comment box, a tab       |
| `radius-md`                              | cards and menus: board cards, pickers, popovers, completions, suggestion lists |
| `radius-pill`                            | every pill and dot                                                             |
| `control-h`                              | the height of a button and of a primary select                                 |
| `touch-min`                              | every touch-target floor                                                       |
| `font-display`                           | a signed-in page's title (`[data-omr-title]`)                                  |
| `focus`                                  | the focus ring and a field's focus border, outside a radar                     |
| `primary-soft`                           | a pressed chrome toggle (Activity's Unread only)                               |
| `primary`, `primary-hover`, `on-primary` | the primary button and the primary select, as far as `primary-weight` says     |

The default theme gives `radius-sm` and `radius-md` the same 10px: its controls and menus share one
corner. Corners core draws at other sizes (a button's 8px, a chip's 6px, a dialog's) are its own.
Where a radar's own colours apply, the radar's values still win inside it, unless the theme sets
`primary-weight`.

## Hooks for a build's stylesheet

A build that styles more than tokens can reach targets these attributes, which keep their names
and meanings across releases. Class names do not: they are core's own and can change in any
release.

| Hook                                                 | On                                                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `[data-omr-page="narrow"]`, `[data-omr-page="wide"]` | a page's centred column                                                                      |
| `[data-omr-title]`                                   | a signed-in page's title                                                                     |
| `[data-omr-tabs]` (`pills` or `underline`)           | a strip of tab links; each link is `[data-omr-tab]`, the current one `[aria-current="page"]` |
| `[data-omr-segmented]` (`buttons` or `tabs`)         | a segmented control; its buttons carry `aria-pressed`, or `role="tab"` and `aria-selected`   |

The tab strips also carry `rv-tabs` and `rv-tab`, and Activity's box `rv-seg`, for a stylesheet
that still targets those names. They go once nothing does.

## The chrome accent and the radar accent

`--accent-from` (with `--accent-fill`, `--accent-to`, `--accent-ink`, `--accent-raw-from`,
`--accent-strength`) is the **radar's** accent: `accentStyle()` sets it on a container, and it is
content. Outside every such container it falls back to the theme: `--accent-from` is the theme's
`--omr-primary`. A rule that can only ever paint outside a radar's container, such as the sidebar
brand, the Settings page, sign-in, the tab bar, dialogs and toasts (both portaled to the body),
reads `--omr-primary` itself.

Audit of the 212 `var(--accent-from)` uses in core at v0.6.0 (S3):

| Class               | Uses | Rule                                                                    | Now                  |
| ------------------- | ---: | ----------------------------------------------------------------------- | -------------------- |
| Chrome              |   25 | the element is never inside an `accentStyle` container                  | `var(--omr-primary)` |
| Radar or contextual |  187 | inside a radar's container, or a class used both inside and outside one | `var(--accent-from)` |

The 25 chrome uses are Settings (4 icon and theme-switch), the integrations section, the sidebar
brand mark (2), sign-in, the connect and waiting screens, the admin overview and models pages
(4), the notifications filter (3), the add-radars dialog, and the rules `.sidebar-drop`,
`.nav-back`, `.app-tabbar`, `.tab-dot`, `.tab-capture-dot` and `.toast-undo` (7). The 187 stay
because switching one to the primary would repaint it in a radar: focus rings, fields, chips,
links, tags and the editor are radar-coloured inside a radar, and they already resolve to the
theme's primary outside one.

The resting `--accent-fill`, `--accent-to`, `--accent-ink` and `--accent-raw-from` at `:root` are
the default cobalt. `.btn-accent` (the Settings buttons, among others) and `.tab-capture-dot` paint
with `--accent-fill`, which is not a theme token, so the default stays `#60a5fa`.

`primary-weight` is how a theme takes the action colour back from the accent. The focus ring, a
field's focus border, a checkbox's or radio's mark and the primary button are mixed from the accent and the
theme's own colour (`focus` for the ring and the border, `primary`, `primary-hover` and
`on-primary` for the button and the primary select), in this proportion: at `0%`, the default,
they are the radar's inside a radar and core's outside one; at `100%` they are the theme's
everywhere, radars included.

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
