# UI extensions

How a build that is not the open core adds to the web client. The code is
`packages/ui/src/extensions.ts`; its doc comments are the reference and this page follows them.
The server half of the seam is `packages/server/src/extensions/registry.ts`, imported by a build
as `@onmyradar/server/extension`.

## Registering

A build imports a module that calls `registerUiExtensions([...])` before anything imports the
router. The router reads the registry once, when it is built, and refuses registration after that.
The core's own `main.tsx` registers nothing: with nothing registered every slot is empty and the
app renders exactly as it does without the seam.

```ts
import { registerUiExtensions } from '@onmyradar/ui/src/extensions';

registerUiExtensions([{ name: 'my-build', ownsTheme: true /* , … */ }]);
```

Registration refuses, with an error that names the slot:

- two extensions with one name;
- a settings section, radar settings tab or layout the core already has, or another extension holds;
- a second frame shell, not-found page, sign-in page, toast handler, Connections or Admin → People;
- a theme for another major version of the core's theme API.

The router also refuses an extension page at any address a core page answers (a `$param` matches
anything, `$` the rest).

## What an extension adds

| Slot                | What it is                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes`            | Pages beside `/login`, outside the signed-in frame.                                                                                                     |
| `settingsSections`  | Account settings sections, each at `/settings/<key>`, after the core's.                                                                                 |
| `radarSettingsTabs` | Tabs on a radar's settings page, after the core's, at `?section=<key>`. `when(radar)` says whether a radar shows the tab.                               |
| `connectionsPanels` | Panels at the foot of Settings → Connections. Each renders `null` when it should not show.                                                              |
| `views`             | Views for layouts the core does not draw. A layout nobody draws renders as the stream.                                                                  |
| `theme`             | The build's theme: its `--omr-*` values (see `THEMING.md`). Its CSS is pre-built and imported by the build in `@layer omr-theme`.                       |
| `ownsTheme`         | The host stores and applies the colour scheme, so Settings shows no Appearance picker and the account's setting is not applied.                         |
| `ownsAccountMenu`   | The host's frame has the account menu, so Settings shows no Account card. A function is asked each time Settings draws.                                 |
| `showsActivity`     | The host's frame shows what people are told, so the dashboard has no Activity panel and All radars no Activity row. The page stays at `/notifications`. |

## What an extension may draw in the core's place

Each of these is handed the core's own (`core`), to render for any session or visit it leaves
alone. With none registered the core's component is used itself, so the tree does not change.
One extension at most for each.

| Slot                  | Replaces                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frame.shell`         | The signed-in frame. Given `children` (the page) and `core` (the core's frame).                                                                                                                                                 |
| `notFound`            | The page for an address that is nothing, drawn inside the signed-in frame.                                                                                                                                                      |
| `signedOut`           | The sign-in page at `/login`. The core's page reads `next` and `error` from the address itself, and is not loaded unless the extension renders it.                                                                              |
| `replace.connections` | The core's part of Settings → Connections (tokens, connected apps, the MCP address). `connectionsPanels` still follow it.                                                                                                       |
| `replace.adminPeople` | Admin → People.                                                                                                                                                                                                                 |
| `toast`               | Not a component: a function asked for every toast the core raises (`message`, `tone`, and an optional `action` such as Undo). Answer `true` when it was shown, and the core shows nothing; anything else leaves it to the core. |

`switchWorkspace` is not a component: a function `(target, returnTo)` that puts the browser in a
workspace (an id), then opens `returnTo`. The core's switch prompt calls it; without one it uses
`PUT /api/workspaces/current`. When it cannot switch it rejects with an `ApiError` and goes nowhere;
the prompt shows the message and stays. `switchRefusal(target)` beside it answers, before the button
is drawn, a sentence saying why this person cannot switch there, or `null`. One extension at most.

## What the seam does not do

- Sign-in buttons come from the server (`/api/auth/config`); the UI never decides what a person may
  sign in with.
- An extension never takes a core address, section, tab or layout.
- Hiding a page is not access control. Every refusal that matters is made by the server.
