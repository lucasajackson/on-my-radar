/**
 * The extension registry: how a build that is not the open core adds to it (On My Radar
 * Architecture, contract "Core extension seam"; ADR-0032).
 *
 * A build passes its extensions to `startServer` and `startWorker`. The core's own entry
 * points pass none, and with nothing registered every seam below is the core exactly as it
 * was: no route, tool, setting, field or lane is added and no hook is called.
 *
 * **What the seam holds, and what it does not.** An extension is code the build trusts: it runs
 * in this process, with the database, and an extension router is a plain Hono router that can
 * read and set anything on the request. So the seam is not a sandbox. What it holds is shape:
 * an extension cannot replace a core route, tool, template, setting or export table, nor mount
 * a route another extension mounts (`install.ts`, `createApp` and `buildMcpServer` refuse each
 * with a named error at boot); its hooks run only after the core has already allowed something
 * and can only turn that into a refusal; no extension code runs inside `decide()` in
 * `services/access.ts`; a cookie-borne write to a route it mounts at the root is refused from
 * another site, as on `/api` (`csrf.ts`); its MCP tools run inside the core's tool boundary;
 * and the one way it may widen access, running the admin API for a person on its own admin
 * credential, is named (`delegateAdmin` in `http.ts`) rather than done by building an actor.
 * What an extension may import is `@onmyradar/server/extension` (`extension-api.ts`).
 *
 * State lives here and validation in `install.ts`, so the service modules that read the
 * registry (accounts, the auth middleware) never import the modules validation needs.
 */
import type { NotificationKind, RadarTemplateDef } from '@onmyradar/contract';
import type { Hono } from 'hono';
import type { ToolAnnotations, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { Db } from '../db/client.js';
import type { Actor, AppEnv } from '../http.js';
import type { ExportTablePolicy } from '../services/account-export-tables.js';

/** A seam refused an extension. Thrown at boot, so a bad build never starts serving. */
export class ExtensionError extends Error {
  override name = 'ExtensionError';
}

/** Routes mounted under `/api` and `/api/v1`, or at the root when `root` is set. */
export interface ExtensionRoute {
  path: `/${string}`;
  router: Hono<AppEnv>;
  root?: boolean;
  /**
   * Resolve an `omr_int_` integration credential under this route's versioned mount
   * (`/api/v1<path>`; its exact path for a root route). Without it the token is nobody here: the
   * request is anonymous, as it is on every other route, and so it is on this route's unversioned
   * `/api<path>` twin. A route can only add a place the credential is accepted, and its handlers
   * still decide what the actor may do.
   */
  credential?: 'integration';
  /**
   * Paths under this route (relative, matched exactly) whose POST body the core leaves unread: no
   * cap and no buffering. For a handler that takes a large body from a caller only it can
   * recognise. It must check that caller before reading, and then bound the body itself. Every
   * other request keeps the core's cap.
   */
  ownBody?: readonly `/${string}`[];
  /** As `mcp/capabilities.ts` classifies every core route: the tool that does the same, or why none does. */
  coverage: { tool: string; reason?: never } | { reason: string; tool?: never };
}

/**
 * An MCP tool, registered on every connection inside the core's tool boundary (`guard` in
 * `mcp/result.ts`): its call is counted in the tool metrics, a refusal (`ApiError`, a schema
 * error) comes back as the tool's error result, a busy database as the sentence to wait, and
 * anything else as a logged fault with an error id.
 *
 * Give it `run`, which returns the payload: the core sends it as JSON and fences a client's words
 * in it as every core tool's result is fenced. `handler`, which builds its own result, still
 * works inside the same boundary, but fencing that result is then the extension's own job.
 */
export type ExtensionTool = {
  name: string;
  config: {
    title?: string;
    description: string;
    inputSchema: z.ZodRawShape;
    annotations?: ToolAnnotations;
  };
} & (
  | { run: (actor: Actor, args: Record<string, unknown>) => Promise<unknown>; handler?: never }
  | {
      handler: (actor: Actor, args: Record<string, unknown>) => Promise<CallToolResult>;
      run?: never;
    }
);

/**
 * A sign-in method: its router is mounted at `/api/auth/<id>` and the login screen offers
 * `/api/auth/<id>/start`. It binds a person only through `signInWithIdentity` (routes/auth.ts),
 * the core's `identities` path.
 */
export interface LoginMethod {
  id: string;
  label: string;
  router: Hono<AppEnv>;
  /** Whether the login screen offers it now; absent means always. Its router stays mounted either way. */
  offered?: () => boolean;
}

/** The core's own ways to sign in, which `refuseSignIn` can turn off. */
export type CoreSignInMethod = 'email' | 'password' | 'oidc';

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
  /**
   * Before a core sign-in method signs someone in: `browser` gets a cookie, `app` is a native or
   * CLI client that is handed a token. A refused browser method is also left off the login screen.
   */
  refuseSignIn?: (
    method: CoreSignInMethod,
    client: 'browser' | 'app',
  ) => Refusal | Promise<Refusal>;
  /** After the core accepted a browser session cookie (`attachActor`). A refusal ends that session. */
  refuseSession?: (
    session: { sessionId: string; userId: string },
    request: Request,
  ) => Refusal | Promise<Refusal>;
  /**
   * Hold new accounts on the waitlist although `SIGNUP_MODE` is open. Never opens a waitlisted
   * install. Synchronous, because every sign-up decision reads it.
   */
  holdSignups?: () => boolean;
  /**
   * Where a browser goes to finish signing out a session that a registered sign-in method opened:
   * that method's own `/api/auth/<id>/logout`, which signs out at the identity provider too. The
   * core ends its own session first either way; anything else a hook returns is ignored.
   */
  signOutVia?: (
    sessionId: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
}

/**
 * How the approval email tells somebody to sign in, for a build whose sign-in is not the core's
 * emailed code (On My Radar Architecture, "Core extension seam"). It changes wording and one link
 * and nothing else: with none registered the email is the core's, byte for byte.
 */
export interface SignInCopy {
  /** The sentence that replaces "…we'll send a six-digit code…", e.g. `Sign in with Roving`. Plain text; the HTML part escapes it. */
  sentence: string;
  /** Where the sign-in link and button go. `https`, or this server's own origin (`APP_URL`). Refused at boot otherwise. */
  url: string;
}

/** The open transaction a notice is given in; what the listener writes commits or goes with it. */
export type NoticeTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * One thing a person was just told: an event on their Activity page. Several events can share a
 * line there ("left 3 comments"); each is a notice of its own, with its own words. Never one that
 * is addressed to an agent.
 */
export interface PersonNotice {
  /** Unique to this event, for good: `notification:<id>:<n>`, the line and which event of it, or `proposal:<id>`. */
  key: string;
  /** A notification's kind, or a proposed change to a prompt, which waits on the page without a line of its own. */
  kind: NotificationKind | 'prompt_proposal';
  userId: string;
  /** One plain sentence. */
  title: string;
  detail: string | null;
  /** Where it opens, a path in the web app. */
  path: string;
  /** The organization that holds what it is about. */
  organizationId: string | null;
}

export interface ServerExtension {
  /** Lower-case kebab. */
  name: string;
  /** Settings, validated at boot like the core's; read with `extensionSettings(name)`. */
  env?: z.ZodObject<z.ZodRawShape>;
  routes?: readonly ExtensionRoute[];
  tools?: readonly ExtensionTool[];
  /** Templates the extension adds; a core id cannot be replaced. */
  templates?: Readonly<Record<string, RadarTemplateDef>>;
  loginMethods?: readonly LoginMethod[];
  workerLanes?: readonly WorkerLane[];
  /** Housekeeping run in the worker's retention sweep, by name. */
  retentionSweeps?: Readonly<Record<string, () => Promise<unknown>>>;
  /** A directory of migrations on the second track (`db/migrate.ts`). At most one extension. */
  migrations?: string;
  /** Tables the extension owns, classified for the account export. */
  exportTables?: readonly ExportTablePolicy[];
  hooks?: ExtensionHooks;
  /**
   * Called for each thing a person is told (`PersonNotice`), last in the transaction that records
   * it and in a savepoint of its own (`notices.ts`). It adds rows of the extension's own; a failure
   * is logged and costs the person's notification, and the act behind it, nothing. It decides
   * nothing: who is told, and the email and push, are settled before it.
   */
  onNotice?: (tx: NoticeTx, notice: PersonNotice) => Promise<void>;
  /** The approval email's sign-in wording and link. At most one extension. */
  signIn?: SignInCopy;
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

/** The installed extension's sign-in wording for the approval email, or null for the core's own. */
export function signInCopy(): SignInCopy | null {
  return slots('signIn')[0]?.value ?? null;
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

/** Whether an extension is holding sign-ups on the waitlist (`ExtensionHooks.holdSignups`). */
export function signupsHeld(): boolean {
  return installed.some((e) => e.hooks?.holdSignups?.() === true);
}

/**
 * The first refusal any extension's hook gives, or null. Only a non-empty string refuses: a
 * hook cannot return a grant, so the worst a hook can do is say no. A hook that throws fails
 * the request, which is also a no.
 */
/**
 * The path a browser must POST to finish signing out (`ExtensionHooks.signOutVia`): only a
 * registered sign-in method's own logout route, so a hook cannot send anybody anywhere else.
 */
export async function signOutContinuation(sessionId: string): Promise<string | null> {
  const methods = new Set(
    installed.flatMap((e) => (e.loginMethods ?? []).map((m) => `/api/auth/${m.id}/logout`)),
  );
  for (const e of installed) {
    const via = await e.hooks?.signOutVia?.(sessionId);
    if (typeof via === 'string' && methods.has(via)) return via;
  }
  return null;
}

export async function hookRefusal<
  H extends Exclude<keyof ExtensionHooks, 'holdSignups' | 'signOutVia'>,
>(name: H, ...args: Parameters<NonNullable<ExtensionHooks[H]>>): Promise<string | null> {
  for (const e of installed) {
    const hook = e.hooks?.[name] as ((...a: typeof args) => Refusal | Promise<Refusal>) | undefined;
    if (!hook) continue;
    const said = await hook(...args);
    if (typeof said === 'string' && said.trim() !== '') return said;
  }
  return null;
}
