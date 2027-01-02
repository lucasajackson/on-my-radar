/**
 * The UI half of the extension registry (On My Radar Architecture, contract "Core extension
 * seam"; the server half is `packages/server/src/extensions/registry.ts`).
 *
 * A build that is not the open core imports a module that calls `registerUiExtensions` before
 * it imports the router; the core's own `main.tsx` registers nothing, and with nothing
 * registered every slot below is empty and the app renders exactly as it did. An extension
 * adds pages, settings sections, radar settings tabs, template views and a theme. It may draw
 * a few named things in the core's place (the signed-in frame, the not-found page, the sign-in
 * page, toasts, Settings → Connections and Admin → People), each handed the core's own so it
 * can leave any session alone; it never takes a core URL, section, tab or layout. Sign-in
 * buttons come from the server (`/api/auth/config`), which is the side that decides what a
 * person may sign in with.
 */
import { RADAR_TEMPLATES, sealRadarTemplates, type RadarDto } from '@onmyradar/contract';
import type { LucideIcon } from 'lucide-react';
import { createElement, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { RADAR_SETTINGS_SECTIONS } from './lib/radar-settings';
import { SETTINGS_SECTIONS } from './lib/settings-sections';
import { THEME_API, type UiTheme } from './theme/contract';
import type { Pane, TemplateViewProps } from './templates';

export interface UiExtension {
  name: string;
  /** Pages beside /login, outside the signed-in frame. */
  routes?: readonly { path: `/${string}`; component: () => ReactElement }[];
  /**
   * `shell` draws the signed-in frame itself; it is handed the core's frame and renders that for
   * any session it leaves alone. One extension at most.
   */
  frame?: { shell?: ComponentType<FrameShellProps> };
  /**
   * Puts this browser in a workspace (an id), then goes to `returnTo`.
   * The core asks for it from the switch prompt. An extension whose menu chooses
   * the workspace another way (it also tells the account it belongs to) draws it here; without one
   * the core's own `PUT /api/workspaces/current` is used. When it cannot, it rejects with an
   * `ApiError` and goes nowhere: the prompt shows the message. One extension at most.
   */
  switchWorkspace?: (target: string, returnTo: string) => Promise<void> | void;
  /**
   * Asked before the prompt offers a switch: a sentence saying why this person cannot make it, shown
   * in place of the button, or null to offer it. Registered with `switchWorkspace`.
   */
  switchRefusal?: (target: string) => Promise<string | null>;
  /**
   * Panels at the foot of Settings → Connections, after the core's own. Each decides for itself
   * whether it shows (it renders `null` when not), so a panel only some people see adds no section.
   */
  connectionsPanels?: readonly ComponentType[];
  /**
   * The host owns the colour scheme (its own menu stores and applies it). Core's /settings then
   * shows no Appearance picker, so there is one Theme control. Self-hosted core leaves it unset.
   */
  ownsTheme?: boolean;
  /**
   * The host's frame has the account menu (Admin, Sign out). Core's /settings then shows no Account
   * card repeating them. Self-hosted core leaves it unset. A host with more than one frame passes a
   * function, asked each time Settings draws: true only while the frame that has the menu is up.
   */
  ownsAccountMenu?: boolean | (() => boolean);
  /**
   * The host's frame shows people what they are told. Core then draws no Activity panel on the
   * dashboard and no Activity row on All radars; the page itself stays at `/notifications`.
   * Self-hosted core leaves it unset. A host with more than one frame passes a function, asked
   * each time either is drawn: true only while the frame that shows it is up.
   */
  showsActivity?: boolean | (() => boolean);
  /**
   * The page for an address that is nothing, which core draws inside the signed-in frame (a
   * signed-out visitor still gets the bare page). It is handed core's own page, to render for any
   * session it leaves alone. Core's page stands when none is registered. One extension at most.
   */
  notFound?: ComponentType<NotFoundProps>;
  /**
   * The sign-in page at `/login`, where a signed-out visitor is sent. It is handed core's own page
   * (which reads `next` and `error` from the address itself), to render for any visit it leaves
   * alone; core's page is not loaded unless it does. One extension at most.
   */
  signedOut?: ComponentType<CoreProps>;
  /**
   * Shows a toast in the host's own way. Asked for every toast the core raises; `true` means it
   * was shown, and the core shows nothing. Anything else leaves the toast to the core, so a host
   * with more than one frame answers `true` only while its own is up. One extension at most.
   */
  toast?: (toast: ToastMessage) => boolean;
  /**
   * Draw these in the core's place, each handed the core's own to render for anyone it leaves
   * alone: `connections` is the core's part of Settings → Connections (connection panels still
   * follow it), `adminPeople` is Admin → People. One extension at most for each.
   */
  replace?: {
    connections?: ComponentType<CoreProps>;
    adminPeople?: ComponentType<CoreProps>;
  };
  /**
   * Account settings sections, each at `/settings/<key>`, after the core's. Nothing in this
   * repository registers one; it stays as the place a host adds settings of its own.
   */
  settingsSections?: readonly {
    key: string;
    label: string;
    hint: string;
    icon: LucideIcon;
    component: () => ReactElement;
  }[];
  /**
   * Tabs on a radar's settings page, after the core's, each at `?section=<key>`. `when` says
   * whether this radar shows the tab. The core's tabs are never replaced.
   */
  radarSettingsTabs?: readonly {
    key: string;
    label: string;
    when: (radar: RadarDto) => boolean;
    component: ComponentType<{ radar: RadarDto }>;
  }[];
  /** Views for layouts the core does not draw. A layout nobody draws renders as the stream. */
  views?: Readonly<
    Record<string, { view: (props: TemplateViewProps) => ReactElement; pane?: Pane }>
  >;
  /**
   * The build's theme (docs/THEMING.md): its `--omr-*` values, which the contract kit checks. Its
   * CSS is pre-built and imported by the build in `@layer omr-theme`; core injects nothing. One
   * extension at most, and only for this core's theme API.
   */
  theme?: UiTheme;
}

/** What something drawn in the core's place is given: the core's own. */
export interface CoreProps {
  core: ComponentType;
}

/** What a `notFound` page is given: core's own page. */
export type NotFoundProps = CoreProps;

/** A toast the core raises: its words, whether it reports a failure, and its one action (undo). */
export interface ToastMessage {
  message: string;
  tone: 'ok' | 'error';
  action?: { label: string; run: () => void };
}

/** What an extension can draw in the core's place, by name (`replaced`). */
export type Replaceable = 'signedOut' | 'connections' | 'adminPeople';

/** What a frame `shell` is given: the signed-in page, and the core's own frame. */
export interface FrameShellProps {
  children: ReactNode;
  core: ComponentType<{ children: ReactNode }>;
}

const CORE_LAYOUTS = new Set<string>(Object.values(RADAR_TEMPLATES).map((t) => t.layout));

let registered: readonly UiExtension[] = [];
let sealed = false;

export function registerUiExtensions(list: readonly UiExtension[]): void {
  if (sealed) throw new Error('UI extensions must be registered before the router is imported');
  const taken = {
    name: new Set<string>(),
    section: new Set<string>(SETTINGS_SECTIONS.map((s) => s.key)),
    radarTab: new Set<string>(RADAR_SETTINGS_SECTIONS),
    layout: new Set(CORE_LAYOUTS),
    shell: new Set<string>(),
    notFound: new Set<string>(),
    theme: new Set<string>(),
    replace: new Set<string>(),
  };
  for (const ext of list) {
    const claim = (kind: keyof typeof taken, id: string) => {
      if (taken[kind].has(id))
        throw new Error(`UI extension "${ext.name}" cannot register ${kind} "${id}": it is taken`);
      taken[kind].add(id);
    };
    claim('name', ext.name);
    for (const section of ext.settingsSections ?? []) claim('section', section.key);
    for (const tab of ext.radarSettingsTabs ?? []) claim('radarTab', tab.key);
    for (const layout of Object.keys(ext.views ?? {})) claim('layout', layout);
    if (ext.frame?.shell) claim('shell', 'frame');
    if (ext.notFound) claim('notFound', 'page');
    if (ext.signedOut) claim('replace', 'signedOut');
    if (ext.toast) claim('replace', 'toast');
    if (ext.switchWorkspace) claim('replace', 'switchWorkspace');
    for (const key of Object.keys(ext.replace ?? {})) claim('replace', key);
    if (ext.theme) {
      if (Math.trunc(ext.theme.api) !== THEME_API)
        throw new Error(
          `UI extension "${ext.name}" cannot register theme "${ext.theme.id}": it is for theme API ${ext.theme.api}, this core speaks ${THEME_API}`,
        );
      claim('theme', 'build');
    }
  }
  registered = Object.freeze([...list]);
}

/** Every slot of one kind across the registered extensions. */
export function uiSlots<K extends Exclude<keyof UiExtension, 'name'>>(
  key: K,
): NonNullable<UiExtension[K]>[] {
  return registered.flatMap((e) =>
    e[key] === undefined ? [] : [e[key] as NonNullable<UiExtension[K]>],
  );
}

/** True when a registered extension supplies the theme, so core hides its own picker. */
export function hostOwnsTheme(): boolean {
  return registered.some((e) => e.ownsTheme === true);
}

/** True when a registered extension's frame carries the account menu, so core's Settings hides its Account card. */
export function hostOwnsAccountMenu(): boolean {
  return registered.some((e) =>
    typeof e.ownsAccountMenu === 'function' ? e.ownsAccountMenu() : e.ownsAccountMenu === true,
  );
}

/** True when a registered extension's frame shows people what they are told, so core draws Activity only on its page. */
export function hostShowsActivity(): boolean {
  return registered.some((e) =>
    typeof e.showsActivity === 'function' ? e.showsActivity() : e.showsActivity === true,
  );
}

/** The registered not-found page, or none: core's own stands. */
export function uiNotFound(): ComponentType<NotFoundProps> | undefined {
  return registered.find((e) => e.notFound)?.notFound;
}

/**
 * The frame signed-in pages render in. With no `shell` registered it is the core's frame itself,
 * the same component, so the tree is exactly what it was.
 */
export function signedInFrame(
  core: ComponentType<{ children: ReactNode }>,
): ComponentType<{ children: ReactNode }> {
  const Shell = registered.find((e) => e.frame?.shell)?.frame?.shell;
  if (!Shell) return core;
  return function ExtensionFrame({ children }: { children: ReactNode }) {
    return createElement(Shell, { core, children });
  };
}

/** The extension's component for `key`, or none: the core's own stands. */
export function uiReplacement(key: Replaceable): ComponentType<CoreProps> | undefined {
  for (const e of registered) {
    const found = key === 'signedOut' ? e.signedOut : e.replace?.[key];
    if (found) return found;
  }
  return undefined;
}

/**
 * What draws `key`: the core's own component itself when nothing is registered for it, so the
 * tree is exactly what it was, or the extension's, handed the core's.
 */
export function replaced<C extends ComponentType>(
  key: Replaceable,
  core: C,
): C | (() => ReactElement) {
  const Replacement = uiReplacement(key);
  if (!Replacement) return core;
  return function Replaced() {
    return createElement(Replacement, { core });
  };
}

/** Whether the registered `toast` showed this one, so the core shows nothing. */
export function hostShowedToast(toast: ToastMessage): boolean {
  const show = registered.find((e) => e.toast)?.toast;
  return show?.(toast) === true;
}

/** The registered way to switch workspace, or none: the core's own call stands. */
export function uiSwitchWorkspace(): UiExtension['switchWorkspace'] {
  return registered.find((e) => e.switchWorkspace)?.switchWorkspace;
}

/** The `switchRefusal` of the extension that switches, or none: every switch is offered. */
export function uiSwitchRefusal(): UiExtension['switchRefusal'] {
  return registered.find((e) => e.switchWorkspace)?.switchRefusal;
}

/** The build's registered theme, or none: the default theme's values stand. */
export function uiTheme(): UiTheme | undefined {
  return registered.find((e) => e.theme)?.theme;
}

/** The router's read: after it, the route table is built and registering is refused. */
export function sealUiExtensions(): void {
  sealed = true;
  sealRadarTemplates();
}

/** For tests only. */
export function resetUiExtensionsForTesting(): void {
  registered = [];
  sealed = false;
}
