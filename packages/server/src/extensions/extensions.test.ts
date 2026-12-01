/**
 * The extension registry (`registry.ts`, `install.ts`): an extension may add and may refuse,
 * never replace a core id or widen access, and with none installed the core is unchanged.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { findOrCreateUser } from '../auth/accounts.js';
import { getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import type { Actor, AppEnv, Ctx } from '../http.js';
import { buildMcpServer } from '../mcp/server.js';
import { accountExportPolicies } from '../services/account-export-schema.js';
import { requireRadar } from '../services/access.js';
import { createRadar, shareRadar } from '../services/radars.js';
import { installExtensions } from './install.js';
import { verifyExtensions } from './verify.js';
import { signInWithIdentity } from '../routes/auth.js';
import {
  extensionMigrationDirs,
  extensionSettings,
  ExtensionError,
  hookRefusal,
  installedExtensions,
  type ServerExtension,
} from './registry.js';

process.env['SESSION_SECRET'] ??= 'test-only-session-secret-not-used-anywhere-else';

const hello = () => new Hono<AppEnv>().get('/', (c) => c.json({ hello: 'extension' }));
const install = (...list: ServerExtension[]) => installExtensions(list, {});
const agent = { kind: 'agent', user: { id: 'u' }, scopes: null } as unknown as Actor;

afterEach(() => installExtensions([]));

describe('installing', () => {
  it('starts empty', () => {
    expect(installedExtensions()).toEqual([]);
    expect(extensionMigrationDirs()).toEqual({});
  });

  it.each<[string, ServerExtension[]]>([
    ['a name that is not kebab', [{ name: 'Hosted' }]],
    ['the same name twice', [{ name: 'a' }, { name: 'a' }]],
    ['a core setting', [{ name: 'a', env: z.object({ PUBLIC_URL: z.string().optional() }) }]],
    ['a core template', [{ name: 'a', templates: { stream: {} as never } }]],
    [
      'a template another extension holds',
      [
        { name: 'a', templates: { notes: {} as never } },
        { name: 'b', templates: { notes: {} as never } },
      ],
    ],
    [
      'an outbox kind outside its namespace',
      [{ name: 'a', outbox: { 'email:x': async () => {} } }],
    ],
    [
      'a second migration track',
      [
        { name: 'a', migrations: '/a' },
        { name: 'b', migrations: '/b' },
      ],
    ],
    [
      'a core export table',
      [{ name: 'a', exportTables: [{ table: 'users', include: [], exclude: [], reason: 'x' }] }],
    ],
    [
      'a table the core classifies only in some schema generations',
      [
        {
          name: 'a',
          exportTables: [
            { table: 'account_closure_requests', include: [], exclude: [], reason: 'x' },
          ],
        },
      ],
    ],
    [
      'a route without exactly one coverage',
      [{ name: 'a', routes: [{ path: '/x', router: hello(), coverage: {} as never }] }],
    ],
    [
      'a sign-in method twice',
      [
        { name: 'a', loginMethods: [{ id: 'roving', label: 'R', router: hello() }] },
        { name: 'b', loginMethods: [{ id: 'roving', label: 'R', router: hello() }] },
      ],
    ],
  ])('refuses %s, and installs nothing', (_why, list) => {
    expect(() => install({ name: 'first' }, ...list)).toThrow(ExtensionError);
    expect(installedExtensions()).toEqual([]);
  });

  it('validates settings like the core: a missing required one stops the boot', () => {
    const env = z.object({ HOSTED_KEY: z.string().min(1) });
    expect(() => install({ name: 'a', env })).toThrow(/HOSTED_KEY/);
    installExtensions([{ name: 'a', env }], { HOSTED_KEY: 'k' });
    expect(extensionSettings('a')).toEqual({ HOSTED_KEY: 'k' });
  });

  it('adds export tables and a migration track', () => {
    const table = { table: 'hosted_things', include: ['id'], exclude: [], reason: 'Yours' };
    install({ name: 'a', exportTables: [table], migrations: '/ext/drizzle' });
    expect(accountExportPolicies([])).toContainEqual(table);
    expect(extensionMigrationDirs()).toEqual({ ee: '/ext/drizzle' });
  });
});

describe('hooks may only refuse', () => {
  it('ignores anything that is not a sentence, and stops at the first one', async () => {
    const later = vi.fn(() => 'later');
    install(
      { name: 'a', hooks: { refuseSignup: () => true as never } },
      { name: 'b', hooks: { refuseSignup: () => ({ allow: true }) as never } },
      { name: 'c', hooks: { refuseSignup: () => '  ' } },
      { name: 'd', hooks: { refuseSignup: async () => 'Closed to new accounts' } },
      { name: 'e', hooks: { refuseSignup: later } },
    );
    expect(await hookRefusal('refuseSignup', 'x@example.test')).toBe('Closed to new accounts');
    expect(later).not.toHaveBeenCalled();
  });
});

describe('routes and sign-in methods', () => {
  it('serves the core unchanged with none installed', async () => {
    const before = createApp().routes.map((r) => `${r.method} ${r.path}`);
    install({ name: 'a' });
    expect(createApp().routes.map((r) => `${r.method} ${r.path}`)).toEqual(before);
    const config = (await (await createApp().request('/api/auth/config')).json()) as object;
    expect(config).not.toHaveProperty('methods');
  });

  it('mounts routes under /api, /api/v1 and the root, after the core', async () => {
    install({
      name: 'a',
      routes: [
        { path: '/hosted', router: hello(), coverage: { reason: 'test' } },
        { path: '/home-card', router: hello(), root: true, coverage: { reason: 'test' } },
      ],
      loginMethods: [{ id: 'roving', label: 'Roving', router: hello() }],
    });
    const app = createApp();
    for (const path of ['/api/hosted', '/api/v1/hosted', '/home-card', '/api/auth/roving'])
      expect(await (await app.request(path)).json(), path).toEqual({ hello: 'extension' });
    const config = (await (await app.request('/api/auth/config')).json()) as { methods: unknown };
    expect(config.methods).toEqual([{ id: 'roving', label: 'Roving' }]);
  });

  it.each([
    [
      'a core API path',
      { routes: [{ path: '/radars', router: hello(), coverage: { reason: 'x' } }] },
    ],
    [
      'a path a core parameter matches',
      { routes: [{ path: '/radars/known-id', router: hello(), coverage: { reason: 'x' } }] },
    ],
    [
      'a parameter over a core path',
      { routes: [{ path: '/blips/:anything', router: hello(), coverage: { reason: 'x' } }] },
    ],
    [
      'a reserved root',
      { routes: [{ path: '/mcp/x', root: true, router: hello(), coverage: { reason: 'x' } }] },
    ],
    [
      'the discovery documents',
      {
        routes: [{ path: '/.well-known', root: true, router: hello(), coverage: { reason: 'x' } }],
      },
    ],
    [
      'a page of the web client',
      { routes: [{ path: '/login', root: true, router: hello(), coverage: { reason: 'x' } }] },
    ],
    [
      'every root path with a parameter',
      { routes: [{ path: '/:page', root: true, router: hello(), coverage: { reason: 'x' } }] },
    ],
    ['the core SSO', { loginMethods: [{ id: 'oidc', label: 'SSO', router: hello() }] }],
    ['a core auth route', { loginMethods: [{ id: 'config', label: 'x', router: hello() }] }],
  ] as const)('refuses to take over %s', (_why, slots) => {
    install({ name: 'a', ...(slots as Partial<ServerExtension>) });
    expect(() => createApp()).toThrow(ExtensionError);
  });
});

describe('boot', () => {
  const whoami: ServerExtension = {
    name: 'a',
    tools: [{ name: 'whoami', config: { description: 'x', inputSchema: {} }, handler: vi.fn() }],
  };

  it.each([
    ['server', () => import('../boot.js').then((m) => m.startServer([whoami]))],
    ['worker', () => import('../worker-boot.js').then((m) => m.startWorker([whoami]))],
  ])('stops the %s before it serves or migrates anything', async (_process, start) => {
    const migrate = vi.spyOn(await import('../db/migrate.js'), 'runMigrations');
    await expect(start()).rejects.toThrow(ExtensionError);
    expect(migrate).not.toHaveBeenCalled();
  });

  it('refuses MCP coverage that names a tool nobody registered', async () => {
    install({
      name: 'a',
      routes: [{ path: '/x', router: hello(), coverage: { tool: 'no_such_tool' } }],
    });
    await expect(verifyExtensions()).rejects.toThrow(/no_such_tool/);
    install({ name: 'a', routes: [{ path: '/x', router: hello(), coverage: { tool: 'whoami' } }] });
    await expect(verifyExtensions()).resolves.toBeUndefined();
  });

  it('lets a sign-in method bind identities under its own id only', async () => {
    install({ name: 'a', loginMethods: [{ id: 'roving', label: 'R', router: hello() }] });
    const profile = {
      subject: 's',
      issuer: 'i',
      email: 'e@x.test',
      emailVerified: true,
      name: null,
      avatarUrl: null,
    };
    await expect(signInWithIdentity({} as Ctx, 'oidc', profile, '/')).rejects.toThrow(
      ExtensionError,
    );
  });
});

describe('MCP tools', () => {
  it('registers through the core path, with the core error boundary', async () => {
    install({
      name: 'a',
      tools: [
        {
          name: 'hosted_echo',
          config: { description: 'Echo', inputSchema: { say: z.string() } },
          handler: async (actor, args) => ({
            content: [{ type: 'text', text: `${actor.user.id}:${String(args['say'])}` }],
          }),
        },
        {
          name: 'hosted_broken',
          config: { description: 'Breaks', inputSchema: {} },
          handler: async () => {
            throw new Error('secret SQL detail');
          },
        },
      ],
    });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(agent).connect(far);
    const client = new Client({ name: 'ext', version: '1' });
    await client.connect(near);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('whoami');
    expect(names).toContain('hosted_echo');
    expect(await client.callTool({ name: 'hosted_echo', arguments: { say: 'hi' } })).toMatchObject({
      content: [{ text: 'u:hi' }],
    });
    const broken = JSON.stringify(await client.callTool({ name: 'hosted_broken', arguments: {} }));
    expect(broken).not.toContain('secret SQL detail');
    await client.close();
  });

  it('refuses a core tool name', () => {
    install({
      name: 'a',
      tools: [{ name: 'whoami', config: { description: 'x', inputSchema: {} }, handler: vi.fn() }],
    });
    expect(() => buildMcpServer(agent)).toThrow(ExtensionError);
  });
});

describe.skipIf(!process.env['DATABASE_URL'])('refusals never widen access (real postgres)', () => {
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const person = async (label: string): Promise<Actor> => {
    const [user] = await getDb()
      .insert(schema.users)
      .values({ email: `${label}-${rnd()}@example.test`, state: 'active', name: label })
      .returning();
    if (!user) throw new Error('no user');
    return { user, kind: 'user', sessionId: `web-${rnd()}` };
  };

  beforeAll(async () => {
    await runMigrations();
  }, 30_000);
  afterAll(() => installExtensions([]));

  it('refuses a change the core allowed, never a read, and is never asked about a denial', async () => {
    const owner = await person('owner');
    const viewer = await person('viewer');
    const stranger = await person('stranger');
    const radar = await createRadar(owner, { name: `Ext ${rnd()}` });
    await shareRadar(owner, radar.id, viewer.user.email, 'viewer');

    const hook = vi.fn((_actor: Actor | null, _access: unknown, need: string) =>
      need === 'write' ? (true as never) : 'Managed by the hosted edition',
    );
    install({ name: 'a', hooks: { refuseRadarChange: hook } });

    await expect(requireRadar(radar.id, owner, 'manage')).rejects.toMatchObject({
      status: 403,
      message: 'Managed by the hosted edition',
    });
    await expect(requireRadar(radar.id, owner, 'write')).resolves.toBeTruthy();
    await expect(requireRadar(radar.id, viewer, 'read')).resolves.toBeTruthy();
    hook.mockClear();
    // The core said no: the hook is not consulted, so nothing it returns can say yes.
    await expect(requireRadar(radar.id, viewer, 'write')).rejects.toMatchObject({ status: 403 });
    await expect(requireRadar(radar.id, stranger, 'write')).rejects.toMatchObject({ status: 404 });
    expect(hook).not.toHaveBeenCalled();
  });

  it('refuses a new account and creates nothing', async () => {
    const email = `refused-${rnd()}@example.test`;
    install({ name: 'a', hooks: { refuseSignup: () => 'Sign-up is closed' } });
    await expect(findOrCreateUser(email)).rejects.toMatchObject({ status: 403 });
    installExtensions([]);
    expect((await findOrCreateUser(email)).created).toBe(true);
  });
});
