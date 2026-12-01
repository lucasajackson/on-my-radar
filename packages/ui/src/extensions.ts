/**
 * The UI half of the extension registry (On My Radar Architecture, contract "Core extension
 * seam"; the server half is `packages/server/src/extensions/registry.ts`).
 *
 * A build that is not the open core imports a module that calls `registerUiExtensions` before
 * it imports the router; the core's own `main.tsx` registers nothing, and with nothing
 * registered every slot below is empty and the app renders exactly as it did. An extension
 * adds pages, sidebar entries, frame slots, settings sections and template views; it never
 * replaces a core page, section or view, and sign-in buttons come from the server
 * (`/api/auth/config`), which is the side that decides what a person may sign in with.
 */
import { RADAR_TEMPLATES } from '@onmyradar/contract';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import { SETTINGS_SECTIONS } from './lib/settings-sections';
import type { Pane, TemplateViewProps } from './templates';

export interface UiExtension {
  name: string;
  /** Pages. `signedIn` ones render inside the app frame; the rest beside /login. */
  routes?: readonly { path: `/${string}`; component: () => ReactElement; signedIn?: boolean }[];
  /** Sidebar entries, after the core's own. */
  nav?: readonly { to: `/${string}`; label: string; icon: ReactNode }[];
  /** The frame's slots: above every signed-in page, and at the foot of the sidebar. */
  frame?: { top?: ComponentType; rail?: ComponentType };
  /** Account settings sections, each at `/settings/<key>`, after the core's. */
  settingsSections?: readonly {
    key: string;
    label: string;
    hint: string;
    icon: LucideIcon;
    component: () => ReactElement;
  }[];
  /** Views for layouts the core does not draw. A layout nobody draws renders as the stream. */
  views?: Readonly<
    Record<string, { view: (props: TemplateViewProps) => ReactElement; pane?: Pane }>
  >;
}

const CORE_LAYOUTS = new Set<string>(Object.values(RADAR_TEMPLATES).map((t) => t.layout));

let registered: readonly UiExtension[] = [];
let sealed = false;

export function registerUiExtensions(list: readonly UiExtension[]): void {
  if (sealed) throw new Error('UI extensions must be registered before the router is imported');
  const taken = {
    name: new Set<string>(),
    section: new Set<string>(SETTINGS_SECTIONS.map((s) => s.key)),
    layout: new Set(CORE_LAYOUTS),
  };
  for (const ext of list) {
    const claim = (kind: keyof typeof taken, id: string) => {
      if (taken[kind].has(id))
        throw new Error(`UI extension "${ext.name}" cannot register ${kind} "${id}": it is taken`);
      taken[kind].add(id);
    };
    claim('name', ext.name);
    for (const section of ext.settingsSections ?? []) claim('section', section.key);
    for (const layout of Object.keys(ext.views ?? {})) claim('layout', layout);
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

/** The router's read: after it, the route table is built and registering is refused. */
export function sealUiExtensions(): void {
  sealed = true;
}

/** For tests only. */
export function resetUiExtensionsForTesting(): void {
  registered = [];
  sealed = false;
}
