/**
 * The extension registry: how a build that is not the open core adds to it (On My Radar
 * Architecture, contract "Core extension seam"; ADR-0032).
 *
 * A build passes its extensions to `startServer` and `startWorker`. The core's own entry
 * points pass none, and with nothing registered every seam below is the core exactly as it
 * was: no route, tool, setting, field or lane is added and no hook is called.
 *
 * **An extension may add and may refuse; it never widens access.** That is held by shape, not
 * by trust: an extension cannot replace a core route, tool, template, setting, outbox kind or
 * export table (`install.ts` and the seams refuse each with a named error at boot); its hooks
 * run only after the core has already allowed something and can only turn that into a
 * refusal; and no extension code runs inside `decide()` in `services/access.ts`.
 *
 * State lives here and validation in `install.ts`, so the service modules that read the
 * registry (access, accounts, outbox) never import the modules validation needs.
 */
import type { RadarTemplateDef } from '@onmyradar/contract';
import type { Hono } from 'hono';
import type { ToolAnnotations, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { Actor, AppEnv } from '../http.js';
import type { AccessNeed, RadarAccess } from '../services/access.js';
import type { ExportTablePolicy } from '../services/account-export-tables.js';
import type { OutboxHandler } from '../services/outbox.js';

/** A seam refused an extension. Thrown at boot, so a bad build never starts serving. */
export class ExtensionError extends Error {
  override name = 'ExtensionError';
}

/** Routes mounted under `/api` and `/api/v1`, or at the root when `root` is set. */
export interface ExtensionRoute {
  path: `/${string}`;
  router: Hono<AppEnv>;
  root?: boolean;
  /** As `mcp/capabilities.ts` classifies every core route: the tool that does the same, or why none does. */
  coverage: { tool: string; reason?: never } | { reason: string; tool?: never };
}

/** An MCP tool, registered on every connection through the core's one path and error boundary. */
export interface ExtensionTool {
  name: string;
  config: {
    title?: string;
    description: string;
    inputSchema: z.ZodRawShape;
    annotations?: ToolAnnotations;
  };
  handler: (actor: Actor, args: Record<string, unknown>) => Promise<CallToolResult>;
}

/**
 * A sign-in method: its router is mounted at `/api/auth/<id>` and the login screen offers
 * `/api/auth/<id>/start`. It binds a person only through `signInWithIdentity` (routes/auth.ts),
 * the core's `identities` path.
 */
export interface LoginMethod {
  id: string;
  label: string;
  router: Hono<AppEnv>;
}

/** A worker lane: `step` returns whether it did work; an idle lane sleeps `idleMs`. */
export interface WorkerLane {
  name: string;
  step: (signal: AbortSignal) => Promise<boolean>;
  idleMs?: number;
}

/** A refusal is a sentence saying why. Anything else a hook returns means "no objection". */
export type Refusal = string | null | undefined;

/** Hooks that can only refuse. Each runs after the core has already allowed the act. */
export interface ExtensionHooks {
  /** Before a new account is created. */
  refuseSignup?: (email: string) => Refusal | Promise<Refusal>;
  /** After the core allowed a change to a radar (`requireRadar` at write or manage). */
  refuseRadarChange?: (
    actor: Actor | null,
    access: RadarAccess,
    need: Exclude<AccessNeed, 'read'>,
  ) => Refusal | Promise<Refusal>;
}

export interface ServerExtension {
  /** Lower-case kebab; it also namespaces the extension's outbox kinds (`<name>:<kind>`). */
  name: string;
  /** Settings, validated at boot like the core's; read with `extensionSettings(name)`. */
  env?: z.ZodObject<z.ZodRawShape>;
  routes?: readonly ExtensionRoute[];
  tools?: readonly ExtensionTool[];
  /** Templates the extension adds; a core id cannot be replaced. */
  templates?: Readonly<Record<string, RadarTemplateDef>>;
  loginMethods?: readonly LoginMethod[];
  outbox?: Readonly<Record<`${string}:${string}`, OutboxHandler>>;
  workerLanes?: readonly WorkerLane[];
  /** Housekeeping run in the worker's retention sweep, by name. */
  retentionSweeps?: Readonly<Record<string, () => Promise<unknown>>>;
  /** A directory of migrations on the second track (`db/migrate.ts`). At most one extension. */
  migrations?: string;
  /** Tables the extension owns, classified for the account export. */
  exportTables?: readonly ExportTablePolicy[];
  hooks?: ExtensionHooks;
}

let installed: readonly ServerExtension[] = [];
let settings = new Map<string, Readonly<Record<string, unknown>>>();

/** What `install.ts` accepted. Not for anything else to call. */
export function setInstalled(
  list: readonly ServerExtension[],
  parsed: Map<string, Readonly<Record<string, unknown>>>,
): void {
  installed = Object.freeze([...list]);
  settings = parsed;
}

export function installedExtensions(): readonly ServerExtension[] {
  return installed;
}

/** An extension's validated settings. */
export function extensionSettings<T extends Record<string, unknown>>(name: string): Readonly<T> {
  const found = settings.get(name);
  if (!found) throw new ExtensionError(`No settings for extension "${name}"`);
  return found as T;
}

/** Every slot of one kind across the installed extensions, each with its extension's name. */
export function slots<K extends keyof ServerExtension>(
  key: K,
): Array<{ extension: string; value: NonNullable<ServerExtension[K]> }> {
  return installed.flatMap((e) =>
    e[key] === undefined ? [] : [{ extension: e.name, value: e[key] }],
  );
}

/** The second migration track, when an extension brings one (`db/migrate.ts`). */
export function extensionMigrationDirs(): { ee?: string } {
  const [track] = slots('migrations');
  return track ? { ee: track.value } : {};
}

/** Whether any extension registered this hook; callers skip the call entirely when none did. */
export function hasHook(name: keyof ExtensionHooks): boolean {
  return installed.some((e) => e.hooks?.[name] !== undefined);
}

/**
 * The first refusal any extension's hook gives, or null. Only a non-empty string refuses: a
 * hook cannot return a grant, so the worst a hook can do is say no. A hook that throws fails
 * the request, which is also a no.
 */
export async function hookRefusal<H extends keyof ExtensionHooks>(
  name: H,
  ...args: Parameters<NonNullable<ExtensionHooks[H]>>
): Promise<string | null> {
  for (const e of installed) {
    const hook = e.hooks?.[name] as ((...a: typeof args) => Refusal | Promise<Refusal>) | undefined;
    if (!hook) continue;
    const said = await hook(...args);
    if (typeof said === 'string' && said.trim() !== '') return said;
  }
  return null;
}
