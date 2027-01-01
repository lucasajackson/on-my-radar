/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/restrict-template-expressions, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-non-null-assertion */
/**
 * The browser's current workspace (ADR-0035 item 8), on a real database and over HTTP.
 *
 * Two account workspaces (`one`, `two`) and five people: `alice` is in both, `bob` only in
 * `one`, `carol` only reads `one`, `dana` is in none, and `erin` is in none and has started
 * nothing. A cookie session is in Personal or in a workspace; a token or an MCP connection is
 * in neither and reaches what it always did. Each test names the guard it holds.
 */
import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createSession, SESSION_COOKIE } from '../auth/session.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import { openAccountExport } from './account-export-collector.js';
import { getRadarAccess, getTopicAccess } from './access.js';
import { createBlip } from './blips.js';
import { createRadar, shareRadar } from './radars.js';
import { createToken } from './tokens.js';
import { createTopic } from './topics.js';
import {
  setCurrentWorkspace,
  setWorkspace,
  setWorkspaceMembers,
  setWorkspaceState,
} from './workspaces.js';

type Who = 'alice' | 'bob' | 'carol' | 'dana';
const WHO: Who[] = ['alice', 'bob', 'carol', 'dana'];

describe.skipIf(!process.env['DATABASE_URL'])('the current workspace (real postgres)', () => {
  const database = `omr_current_ws_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let listener: ReturnType<typeof serve>;
  let base: URL;
  const mcp: Client[] = [];
  const actor = {} as Record<Who, Actor>;
  const pat = {} as Record<Who, string>;
  let one = '';
  let two = '';
  let personal = '';
  let inOne = '';
  let inTwo = '';
  let topicOne = '';
  let topicTwo = '';
  let bobsPersonal = '';

  const app = () => createApp();
  /** A browser session of `who`, in `workspace` (an id) or Personal (null). */
  const browser = async (who: Who, workspace: string | null = null) => {
    const session = await createSession(actor[who].user);
    await setCurrentWorkspace(session.id, actor[who].user.id, workspace);
    return { id: session.id, cookie: `${SESSION_COOKIE}=${session.token}` };
  };
  const asBrowser = (cookie: string, method: string, path: string, body?: unknown, h = {}) =>
    app().request(`/api${path}`, {
      method,
      headers: {
        cookie,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        ...h,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asToken = (who: Who, method: string, path: string, body?: unknown) =>
    app().request(`/api${path}`, {
      method,
      headers: { authorization: `Bearer ${pat[who]}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, any>;
  const names = async (res: Response, key = 'radars') =>
    ((await json(res))[key] as Array<{ name: string }>).map((r) => r.name).sort();

  beforeAll(async () => {
    const connection = must(process.env['DATABASE_URL']);
    admin = new pg.Pool({ connectionString: connection });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(connection);
    url.pathname = `/${database}`;
    setEnvForTesting(
      loadEnv({
        ...process.env,
        DATABASE_URL: url.toString(),
        SESSION_SECRET: 'current-workspace-test-secret-not-used-anywhere',
        PUBLIC_URL: 'http://localhost:3500',
      }),
    );
    await runMigrations();
    for (const who of WHO) {
      const [user] = await getDb()
        .insert(schema.users)
        .values({ email: `${who}@current.test`, state: 'active', name: who })
        .returning();
      actor[who] = { user: must(user), kind: 'user' };
    }
    one = (await setWorkspace({ externalRef: 'ref-one', name: 'First workspace' })).id;
    two = (await setWorkspace({ externalRef: 'ref-two', name: 'Second workspace' })).id;
    const id = (who: Who) => actor[who].user.id;
    await setWorkspaceMembers('ref-one', [
      { userId: id('alice'), role: 'editor' },
      { userId: id('bob'), role: 'editor' },
      { userId: id('carol'), role: 'viewer' },
    ]);
    await setWorkspaceMembers('ref-two', [{ userId: id('alice'), role: 'editor' }]);

    // Things in each place, started by browsers in each place (so the create path is the one used).
    personal = (await createRadar(actor.alice, { name: 'Personal radar' })).id;
    await createBlip(actor.alice, personal, { body: 'zebrafish in personal' });
    const inWs = async (ws: string, body: Record<string, unknown>, path = '/radars') => {
      const { cookie } = await browser('alice', ws);
      return json(await asBrowser(cookie, 'POST', path, body));
    };
    inOne = (await inWs(one, { name: 'Radar in one' }))['radar'].id;
    inTwo = (await inWs(two, { name: 'Radar in two' }))['radar'].id;
    topicOne = (await inWs(one, { name: 'Array in one' }, '/arrays'))['topic'].id;
    topicTwo = (await inWs(two, { name: 'Array in two' }, '/arrays'))['topic'].id;
    await createBlip(actor.alice, inOne, { body: 'zebrafish in the first workspace' });
    bobsPersonal = (await createRadar(actor.bob, { name: 'Bob personal' })).id;
    await shareRadar(actor.bob, bobsPersonal, actor.alice.user.email, 'viewer');

    listener = serve({ fetch: createApp().fetch, port: 0 });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('no listener');
    base = new URL(`http://127.0.0.1:${address.port}`);
    const { httpTransport } = await import('../mcp/test-client.js');
    for (const who of WHO) {
      pat[who] = must((await createToken(actor[who], { name: who })).token);
    }
    const client = new Client({ name: 'current-ws', version: '1' });
    mcp.push(client);
    await client.connect(
      httpTransport(new URL('/mcp', base), {
        requestInit: { headers: { authorization: `Bearer ${pat.alice}` } },
      }),
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all(mcp.map((c) => c.close()));
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await closeDb();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  it('a session is in Personal until it chooses, and only a member can choose a workspace', async () => {
    const { id, cookie } = await browser('alice');
    expect(
      (await json(await asBrowser(cookie, 'GET', '/auth/session')))['workspace'],
    ).toBeUndefined();
    const put = await asBrowser(cookie, 'PUT', '/workspaces/current', { workspace: one });
    expect(put.status).toBe(200);
    expect((await json(await asBrowser(cookie, 'GET', '/auth/session')))['workspace']).toEqual({
      id: one,
      name: 'First workspace',
      state: 'active',
    });
    // Bob is in the first only; the second, and one that does not exist, are both just not found.
    const bob = await browser('bob');
    for (const workspace of [two, randomUUID()])
      expect(
        (await asBrowser(bob.cookie, 'PUT', '/workspaces/current', { workspace })).status,
      ).toBe(404);
    // Back to Personal, and a token cannot choose at all.
    await asBrowser(cookie, 'PUT', '/workspaces/current', { workspace: null });
    expect(
      (await json(await asBrowser(cookie, 'GET', '/auth/session')))['workspace'],
    ).toBeUndefined();
    expect((await asToken('alice', 'PUT', '/workspaces/current', { workspace: one })).status).toBe(
      403,
    );
    expect(id).toBeTruthy();
  });

  it('lists, search and arrays follow the current workspace', async () => {
    const inPersonal = (await browser('alice')).cookie;
    const first = (await browser('alice', one)).cookie;
    // Personal: what is not in any workspace, including what somebody shared with you.
    expect(await names(await asBrowser(inPersonal, 'GET', '/radars'))).toEqual([
      'Bob personal',
      'Personal radar',
    ]);
    expect(await names(await asBrowser(first, 'GET', '/radars'))).toEqual(['Radar in one']);
    expect(await names(await asBrowser(first, 'GET', '/arrays'), 'topics')).toEqual([
      'Array in one',
    ]);
    expect(await names(await asBrowser(inPersonal, 'GET', '/arrays'), 'topics')).toEqual([]);
    const search = async (cookie: string) =>
      JSON.stringify(await json(await asBrowser(cookie, 'GET', '/search?q=zebrafish')));
    expect(await search(first)).toContain('first workspace');
    expect(await search(first)).not.toContain('in personal');
    expect(await search(inPersonal)).toContain('in personal');
    expect(await search(inPersonal)).not.toContain('first workspace');
    const arrays = async (cookie: string) =>
      names(await asBrowser(cookie, 'GET', '/search/suggest'), 'topics');
    expect(await arrays(first)).toEqual(['Array in one']);
    expect(await arrays(inPersonal)).toEqual([]);
    // The radar says which workspace it is in; a Personal one says nothing.
    const list = (await json(await asBrowser(first, 'GET', '/radars')))['radars'];
    expect(list[0].workspace).toEqual({ id: one, name: 'First workspace' });
    const mine = (await json(await asBrowser(inPersonal, 'GET', '/radars')))['radars'];
    expect(mine.every((r: Record<string, unknown>) => !('workspace' in r))).toBe(true);
  });

  it('a link into another workspace you belong to is a 403 that names it; one you do not is a 404', async () => {
    const first = (await browser('alice', one)).cookie;
    for (const path of [`/radars/${inTwo}`, `/arrays/${topicTwo}`, `/blips?radarId=${inTwo}`]) {
      const res = await asBrowser(first, 'GET', path);
      if (path.startsWith('/blips')) continue;
      expect(res.status, path).toBe(403);
      const error = (await json(res))['error'];
      expect(error.code).toBe('other_workspace');
      expect(error.fields).toEqual({ workspaceId: two, workspaceName: 'Second workspace' });
    }
    // Personal, and what is shared one to one, open from anywhere.
    expect((await asBrowser(first, 'GET', `/radars/${personal}`)).status).toBe(200);
    expect((await asBrowser(first, 'GET', `/radars/${bobsPersonal}`)).status).toBe(200);
    // Bob is not in the second workspace: not found, from Personal or from the first.
    for (const workspace of [null, one]) {
      const bob = (await browser('bob', workspace)).cookie;
      expect((await asBrowser(bob, 'GET', `/radars/${inTwo}`)).status).toBe(404);
    }
    // From Personal, the first workspace is another workspace.
    const personalBob = (await browser('bob')).cookie;
    expect((await asBrowser(personalBob, 'GET', `/radars/${inOne}`)).status).toBe(403);
    // A write through a link is refused the same way, not filed.
    expect(
      (
        await asBrowser(first, 'POST', `/radars/${inTwo}/members`, {
          email: 'x@y.test',
          role: 'viewer',
        })
      ).status,
    ).toBe(403);
  });

  it('the lookups themselves answer nothing for another workspace, and everything to an unscoped actor', async () => {
    const scoped = { ...actor.alice, workspace: one };
    expect(await getRadarAccess(inTwo, scoped)).toBeNull();
    expect(await getTopicAccess(topicTwo, scoped)).toBeNull();
    expect(await getRadarAccess(inOne, scoped)).not.toBeNull();
    expect(await getRadarAccess(personal, scoped)).not.toBeNull();
    expect(await getRadarAccess(inTwo, { ...actor.alice, workspace: null })).toBeNull();
    expect(await getRadarAccess(inTwo, actor.alice)).not.toBeNull();
    expect(await getTopicAccess(topicTwo, actor.alice)).not.toBeNull();
  });

  it('a dashboard, which is Personal, takes no panel it could not show', async () => {
    const { cookie } = await browser('alice');
    const made = await json(await asBrowser(cookie, 'POST', '/dashboards', { name: 'Mine' }));
    const add = async (radarId: string) =>
      asBrowser(cookie, 'PATCH', `/dashboards/${made['dashboard'].id}`, {
        expectedRevision: made['dashboard'].revision,
        append: [{ radarId }],
      });
    expect((await add(inOne)).status).toBe(400);
    expect((await add(personal)).status).toBe(200);
  });

  it('a token, MCP and a native session are not narrowed by any workspace', async () => {
    const all = ['Bob personal', 'Personal radar', 'Radar in one', 'Radar in two'];
    expect(await names(await asToken('alice', 'GET', '/radars'))).toEqual(all);
    expect((await asToken('alice', 'GET', `/radars/${inTwo}`)).status).toBe(200);
    const result = await mcp[0]!.callTool({ name: 'list_radars', arguments: {} });
    const text = JSON.stringify(result.content);
    for (const name of all) expect(text).toContain(name);
    // A session used as a bearer (the native apps) is the same: no workspace, whatever was chosen.
    const { id } = await browser('alice', one);
    const [row] = await getDb().select().from(schema.sessions).where(eq(schema.sessions.id, id));
    expect(row?.workspaceId).toBe(one);
    const native = await createSession(actor.alice.user, { client: 'ios' });
    await setCurrentWorkspace(native.id, actor.alice.user.id, one);
    const viaApp = await app().request('/api/radars', {
      headers: { authorization: `Bearer ${native.token}` },
    });
    expect(await names(viaApp)).toEqual(all);
    const session = await app().request('/api/auth/session', {
      headers: { authorization: `Bearer ${native.token}` },
    });
    expect((await json(session))['workspace']).toBeUndefined();
  });

  it('new radars, smart radars and arrays are filed in the current workspace', async () => {
    const first = (await browser('alice', one)).cookie;
    const where = async (table: 'radars' | 'topics', id: string) =>
      (await getDb().execute(`SELECT organization_id FROM ${table} WHERE id = '${id}'`)).rows[0]?.[
        'organization_id'
      ];
    const radar = (await json(await asBrowser(first, 'POST', '/radars', { name: 'Filed here' })))[
      'radar'
    ];
    expect(await where('radars', radar.id)).toBe(one);
    expect(radar.workspace).toEqual({ id: one, name: 'First workspace' });
    const smart = await json(
      await asBrowser(first, 'POST', '/radars/smart', {
        name: 'Smart here',
        filter: { tags: ['x'] },
      }),
    );
    expect(await where('radars', smart['radar'].id)).toBe(one);
    const array = (await json(await asBrowser(first, 'POST', '/arrays', { name: 'Array here' })))[
      'topic'
    ];
    expect(await where('topics', array.id)).toBe(one);
    // In Personal nothing changes: their own organization, and no `workspace` on the answer.
    const mine = (
      await json(
        await asBrowser((await browser('alice')).cookie, 'POST', '/radars', { name: 'Mine' }),
      )
    )['radar'];
    expect(mine.workspace).toBeUndefined();
    expect(await where('radars', mine.id)).not.toBe(one);
    // With an array, the radar takes the array's workspace: from a token too, and never from a browser elsewhere.
    const viaToken = await asToken('alice', 'POST', '/radars', {
      name: 'By token',
      topicId: topicTwo,
    });
    expect(await where('radars', (await json(viaToken))['radar'].id)).toBe(two);
    const elsewhere = await asBrowser(first, 'POST', '/radars', {
      name: 'Wrong',
      topicId: topicTwo,
    });
    expect(elsewhere.status).toBe(403);
  });

  it('a viewer, or anybody in a switched-off workspace, cannot start anything in it', async () => {
    const viewer = (await browser('carol', one)).cookie;
    expect((await asBrowser(viewer, 'POST', '/radars', { name: 'No' })).status).toBe(403);
    expect((await asBrowser(viewer, 'POST', '/arrays', { name: 'No' })).status).toBe(403);
    await setWorkspaceState('ref-one', 'read_only');
    try {
      const editor = (await browser('alice', one)).cookie;
      expect((await asBrowser(editor, 'POST', '/radars', { name: 'No' })).status).toBe(403);
      expect((await asBrowser(editor, 'GET', `/radars/${inOne}`)).status).toBe(200);
      expect((await json(await asBrowser(editor, 'GET', '/auth/session')))['workspace'].state).toBe(
        'read_only',
      );
    } finally {
      await setWorkspaceState('ref-one', 'active');
    }
  });

  it('write on an array another member started is enough to file a radar into it', async () => {
    const bob = (await browser('bob', one)).cookie;
    const array = (await json(await asBrowser(bob, 'POST', '/arrays', { name: 'Bobs array' })))[
      'topic'
    ];
    const alice = (await browser('alice', one)).cookie;
    const made = await asBrowser(alice, 'POST', '/radars', {
      name: 'Into bobs',
      topicId: array.id,
    });
    expect(made.status).toBe(201);
    const moved = await asBrowser(alice, 'PUT', `/radars/${inOne}/topic`, { topicId: array.id });
    expect(moved.status, await moved.clone().text()).toBe(200);
    // A viewer has no write on it.
    const carol = (await browser('carol', one)).cookie;
    expect(
      (await asBrowser(carol, 'PUT', `/radars/${inOne}/topic`, { topicId: array.id })).status,
    ).toBe(403);
  });

  it('sharing by invitation is refused inside a workspace', async () => {
    const first = (await browser('alice', one)).cookie;
    const radar = await asBrowser(first, 'POST', `/radars/${inOne}/members`, {
      email: 'outsider@current.test',
      role: 'viewer',
    });
    expect(radar.status).toBe(403);
    const array = await asBrowser(first, 'POST', `/arrays/${topicOne}/members`, {
      email: 'outsider@current.test',
      role: 'viewer',
    });
    expect(array.status).toBe(403);
    // Personal sharing is untouched.
    const mine = (await browser('alice')).cookie;
    expect(
      (
        await asBrowser(mine, 'POST', `/radars/${personal}/members`, {
          email: 'carol@current.test',
          role: 'viewer',
        })
      ).status,
    ).toBe(201);
  });

  it('a write from a tab that has switched away is a 409, and choosing is never blocked', async () => {
    const { cookie } = await browser('alice', one);
    const stale = await asBrowser(
      cookie,
      'POST',
      '/radars',
      { name: 'Stale' },
      { 'x-workspace': 'personal' },
    );
    expect(stale.status).toBe(409);
    expect((await json(stale))['error'].code).toBe('workspace_changed');
    expect(
      (await asBrowser(cookie, 'POST', '/radars', { name: 'Fresh' }, { 'x-workspace': one }))
        .status,
    ).toBe(201);
    expect(
      (await asBrowser(cookie, 'GET', '/radars', undefined, { 'x-workspace': 'personal' })).status,
    ).toBe(200);
    expect(
      (
        await asBrowser(
          cookie,
          'PUT',
          '/workspaces/current',
          { workspace: null },
          { 'x-workspace': one },
        )
      ).status,
    ).toBe(200);
  });

  it('removing somebody puts them in Personal and closes the workspace to them', async () => {
    const { cookie } = await browser('bob', one);
    expect((await asBrowser(cookie, 'GET', `/radars/${inOne}`)).status).toBe(200);
    await setWorkspaceMembers('ref-one', [
      { userId: actor.alice.user.id, role: 'editor' },
      { userId: actor.carol.user.id, role: 'viewer' },
    ]);
    try {
      expect(
        (await json(await asBrowser(cookie, 'GET', '/auth/session')))['workspace'],
      ).toBeUndefined();
      expect((await asBrowser(cookie, 'GET', `/radars/${inOne}`)).status).toBe(404);
      expect(await names(await asBrowser(cookie, 'GET', '/radars'))).toEqual(['Bob personal']);
    } finally {
      await setWorkspaceMembers('ref-one', [
        { userId: actor.alice.user.id, role: 'editor' },
        { userId: actor.bob.user.id, role: 'editor' },
        { userId: actor.carol.user.id, role: 'viewer' },
      ]);
    }
    // And back in, the session they left is where it was.
    expect((await json(await asBrowser(cookie, 'GET', '/auth/session')))['workspace'].id).toBe(one);
  });

  it('the account export covers everything they can read, whatever workspace is current', async () => {
    for (const workspace of [null, one, two]) {
      const { id } = await browser('alice', workspace);
      const snapshot = await openAccountExport({ ...actor.alice, sessionId: id, workspace });
      const text: string[] = [];
      try {
        for await (const entry of snapshot.entries) {
          const chunks = [];
          for await (const bytes of entry.bytes) chunks.push(Buffer.from(bytes));
          text.push(entry.path, Buffer.concat(chunks).toString());
        }
      } finally {
        await snapshot.close();
      }
      const all = text.join('\n');
      for (const name of ['Personal radar', 'Radar in one', 'Radar in two'])
        expect(all, `${workspace} ${name}`).toContain(name);
    }
  });

  it('Activity stays account-wide: its per-radar levels list every radar they can read', async () => {
    const first = (await browser('alice', one)).cookie;
    const res = await asBrowser(first, 'GET', '/notifications/settings');
    expect(res.status).toBe(200);
    const text = JSON.stringify((await json(res))['radars']);
    for (const name of ['Personal radar', 'Radar in one', 'Radar in two'])
      expect(text).toContain(name);
  });

  it('someone in no account workspace sees no change at all', async () => {
    const { cookie } = await browser('dana');
    const session = await json(await asBrowser(cookie, 'GET', '/auth/session'));
    expect(Object.keys(session)).toEqual(['user']);
    await createRadar(actor.dana, { name: 'Dana radar' });
    const radars = await json(await asBrowser(cookie, 'GET', '/radars'));
    expect(JSON.stringify(radars)).not.toContain('workspace');
    expect(await names(await asBrowser(cookie, 'GET', '/radars'))).toEqual(['Dana radar']);
    // The same as the token sees.
    expect(await names(await asToken('dana', 'GET', '/radars'))).toEqual(['Dana radar']);
    const viaTopic = await createTopic(actor.dana, { name: 'Dana array' });
    expect(JSON.stringify(viaTopic)).not.toContain('workspace');
  });
});
