/**
 * Accepting extensions at boot (`registry.ts` says what an extension is). Every check that
 * can be made from the extensions alone is made here, before anything takes effect; the two
 * that need the assembled core (route paths, MCP tool names) are made where those are built,
 * `createApp` and `buildMcpServer`, both of which run at boot.
 */
import { RADAR_TEMPLATES, registerRadarTemplates } from '@onmyradar/contract';
import { CORE_ENV_KEYS, env } from '../env.js';
import { CORE_EXPORT_TABLES } from '../services/account-export-schema.js';
import { registerOutboxHandler } from '../services/outbox.js';
import { ExtensionError, setInstalled, type ServerExtension, type SignInCopy } from './registry.js';

const NAME = /^[a-z][a-z0-9-]*$/;

/**
 * Why a sign-in copy cannot be used, or null. The URL becomes a link in an email the core
 * sends to a person it has just approved, so it is `https` or this server's own origin and
 * carries no credentials; anything else (`javascript:`, `data:`, another host over plain http)
 * is a build error, not a link.
 */
function signInCopyRefusal({ sentence, url }: SignInCopy): string | null {
  if (typeof sentence !== 'string' || sentence.trim() === '' || sentence.length > 200)
    return 'sentence must be 1 to 200 characters';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(sentence)) return 'sentence must be a single line of text';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'url is not a URL';
  }
  if (parsed.username !== '' || parsed.password !== '') return 'url must not carry credentials';
  if (parsed.protocol === 'https:') return null;
  if (parsed.protocol === 'http:' && parsed.origin === new URL(env().APP_URL).origin) return null;
  return 'url must be https, or on this server’s own origin (APP_URL)';
}

export function installExtensions(
  list: readonly ServerExtension[],
  source: NodeJS.ProcessEnv = process.env,
): void {
  const taken = {
    name: new Set<string>(),
    setting: new Set<string>(CORE_ENV_KEYS),
    tool: new Set<string>(),
    template: new Set<string>(Object.keys(RADAR_TEMPLATES)),
    loginMethod: new Set<string>(),
    exportTable: new Set<string>(CORE_EXPORT_TABLES),
  };
  const parsed = new Map<string, Readonly<Record<string, unknown>>>();
  let migrationTracks = 0;
  let signInCopies = 0;

  for (const ext of list) {
    const refuse = (why: string): never => {
      throw new ExtensionError(`Extension "${ext.name}" ${why}`);
    };
    // A core id or one another extension already holds is never replaced.
    const claim = (kind: keyof typeof taken, id: string) => {
      if (taken[kind].has(id)) refuse(`cannot register ${kind} "${id}": it is already taken`);
      taken[kind].add(id);
    };

    if (!NAME.test(ext.name)) refuse('needs a lower-case kebab name');
    claim('name', ext.name);

    if (ext.env) {
      for (const key of Object.keys(ext.env.shape)) claim('setting', key);
      const result = ext.env.safeParse(source);
      if (!result.success)
        refuse(
          `has an invalid environment:\n${result.error.issues
            .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
            .join('\n')}`,
        );
      parsed.set(ext.name, Object.freeze({ ...(result.data as Record<string, unknown>) }));
    } else parsed.set(ext.name, Object.freeze({}));

    for (const route of ext.routes ?? []) {
      const { tool, reason } = route.coverage;
      if (!route.path.startsWith('/') || Boolean(tool) === Boolean(reason))
        refuse(`route ${route.path} must start with / and name exactly one MCP coverage`);
    }
    for (const tool of ext.tools ?? []) claim('tool', tool.name);
    for (const id of Object.keys(ext.templates ?? {})) claim('template', id);
    for (const method of ext.loginMethods ?? []) {
      if (!NAME.test(method.id))
        refuse(`sign-in method "${method.id}" needs a lower-case kebab id`);
      claim('loginMethod', method.id);
    }
    // Namespaced by the extension's own name, so it can collide with neither the core's kinds
    // (which have no colon) nor another extension's.
    for (const kind of Object.keys(ext.outbox ?? {}))
      if (!kind.startsWith(`${ext.name}:`))
        refuse(`outbox kind "${kind}" must start "${ext.name}:"`);
    if (ext.migrations !== undefined && ++migrationTracks > 1)
      refuse('adds a second migration track; only one extension may');
    for (const table of ext.exportTables ?? []) claim('exportTable', table.table);
    if (ext.signIn) {
      if (++signInCopies > 1) refuse('adds a second sign-in copy; only one extension may');
      const why = signInCopyRefusal(ext.signIn);
      if (why) refuse(`has an invalid signIn: ${why}`);
    }
  }

  // Only once every extension is accepted does any of it take effect.
  // Templates first: it is the one step that can still refuse (once boot has sealed them).
  registerRadarTemplates(
    Object.fromEntries(list.flatMap((ext) => Object.entries(ext.templates ?? {}))),
  );
  setInstalled(list, parsed);
  for (const ext of list)
    for (const [kind, handler] of Object.entries(ext.outbox ?? {}))
      registerOutboxHandler(kind as `${string}:${string}`, handler);
}
