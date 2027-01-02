/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/restrict-template-expressions, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-non-null-assertion */
/**
 * The browser's current workspace (ADR-0035 item 8), on a real database and over HTTP.
 *
 * Two account workspaces (`one`, `two`) and five people: `alice` is in both, `bob` only in
 * `one`, `carol` only reads `one`, `dana` is in none, and `erin` is in none and has started
 * nothing. A cookie session lists a person's own and the workspace it names; a token or an MCP
 * connection names none and reaches what it always did. Each test names the guard it holds.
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
  /** A browser session of `who`, in `workspace` (an id) or none (null). */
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
      return json(await asBrowser(cookie, 'POST', path, { ...body, workspace: ws }));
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

  it('a session is in no workspace until it chooses, and only a member can choose one', async () => {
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
    // There is no "none" to choose: a person's own is listed beside whichever it is.
    expect(
      (await asBrowser(cookie, 'PUT', '/workspaces/current', { workspace: null })).status,
    ).toBe(400);
    // And a token cannot choose at all.
    expect((await asToken('alice', 'PUT', '/workspaces/current', { workspace: one })).status).toBe(
      403,
    );
    expect(id).toBeTruthy();
  });

  it('lists, search and arrays hold your own always, and the workspace you are in beside it', async () => {
    const none = (await browser('alice')).cookie;
    const first = (await browser('alice', one)).cookie;
    const mine = (await json(await asBrowser(none, 'POST', '/arrays', { name: 'My array' })))[
      'topic'
    ].id;
    // Your own is what is in no workspace, including what somebody shared with you.
    const own = ['Bob personal', 'Personal radar'];
    expect(await names(await asBrowser(none, 'GET', '/radars'))).toEqual(own);
    expect(await names(await asBrowser(first, 'GET', '/radars'))).toEqual([...own, 'Radar in one']);
    const search = async (cookie: string) =>
      JSON.stringify(await json(await asBrowser(cookie, 'GET', '/search?q=zebrafish')));
    expect(await search(none)).toContain('in personal');
    expect(await search(none)).not.toContain('first workspace');
    expect(await search(first)).toContain('in personal');
    expect(await search(first)).toContain('first workspace');
    const arrays = async (cookie: string, path: string) =>
      names(await asBrowser(cookie, 'GET', path), 'topics');
    for (const path of ['/arrays', '/search/suggest']) {
      expect(await arrays(none, path)).toEqual(['My array']);
      expect(await arrays(first, path)).toEqual(['Array in one', 'My array']);
    }
    // A radar says which workspace it is in; your own says nothing.
    const list = (await json(await asBrowser(first, 'GET', '/radars')))['radars'];
    const ws = Object.fromEntries(
      list.map((r: { name: string; workspace?: unknown }) => [r.name, r.workspace]),
    );
    expect(ws).toEqual({
      'Bob personal': undefined,
      'Personal radar': undefined,
      'Radar in one': { id: one, name: 'First workspace' },
    });
    await asBrowser(none, 'DELETE', `/arrays/${mine}`);
  });

  it('a switched-off workspace leaves every list and still opens by link, to read', async () => {
    const first = (await browser('alice', one)).cookie;
    await setWorkspaceState('ref-one', 'read_only');
    try {
      expect(await names(await asBrowser(first, 'GET', '/radars'))).toEqual([
        'Bob personal',
        'Personal radar',
      ]);
      expect(await names(await asBrowser(first, 'GET', '/arrays'), 'topics')).toEqual([]);
      const found = await json(await asBrowser(first, 'GET', '/search?q=zebrafish'));
      expect(JSON.stringify(found)).not.toContain('first workspace');
      const radar = await json(await asBrowser(first, 'GET', `/radars/${inOne}`));
      expect(radar['radar'].access).toMatchObject({ canWrite: false });
    } finally {
      await setWorkspaceState('ref-one', 'active');
    }
  });

  // Written against the release before too, and holds on both, but for their own smart radar: it did
  // not show their own beside the workspace's then.
  it('what opens by link in a switched-off workspace still shows all it holds, to read', async () => {
    const first = (await browser('alice', one)).cookie;
    const put = (path: string, body: unknown) => asBrowser(first, 'PUT', path, body);
    const made = async (path: string, body: object) =>
      json(await asBrowser(first, 'POST', path, { ...body, workspace: one }));
    const array = (await made('/arrays', { name: 'Linked array' }))['topic'].id;
    const radar = (await made('/radars', { name: 'Linked radar' }))['radar'].id;
    const smart = (
      await made('/radars/smart', { name: 'Linked smart', filter: { tags: ['linked'] } })
    )['radar'].id;
    await put(`/radars/${radar}/topic`, { topicId: array });
    await createBlip(actor.alice, radar, { body: 'quagga in the linked radar #linked #both' });
    const mine = (
      await json(
        await asBrowser(first, 'POST', '/radars/smart', {
          name: 'My smart',
          filter: { tags: ['both'] },
        }),
      )
    )['radar'].id;
    const note = (await createBlip(actor.alice, personal, { body: 'okapi of my own #both' })).id;
    /** Their own smart radar: its count, its page, and a search held to it. */
    const own = async () => {
      const get = async (path: string) => json(await asBrowser(first, 'GET', path));
      const bodies = (page: Record<string, any>) =>
        (page['items'] as { body: string }[]).map((b) => b.body.split(' ')[0]).sort();
      return [
        (await get(`/radars/${mine}`))['radar'].blipCount as number,
        bodies(await get(`/radars/${mine}/blips`)),
        bodies(await get(`/search?q=tag%3Aboth&radarId=${mine}`)),
      ];
    };
    expect(await own()).toEqual([2, ['okapi', 'quagga'], ['okapi', 'quagga']]);
    await setWorkspaceState('ref-one', 'read_only');
    try {
      const opened = await json(await asBrowser(first, 'GET', `/arrays/${array}`));
      expect(opened['topic']).toMatchObject({ radarCount: 1, access: { canWrite: false } });
      expect(opened['radars']).toMatchObject([
        { name: 'Linked radar', blipCount: 1, access: { canWrite: false } },
      ]);
      const blips = await json(await asBrowser(first, 'GET', `/radars/${smart}/blips`));
      expect(JSON.stringify(blips['items'])).toContain('quagga');
      expect(
        (await json(await asBrowser(first, 'GET', `/radars/${smart}`)))['radar'],
      ).toMatchObject({ blipCount: 1, access: { canWrite: false } });
      // A search held to the radar they have open looks in it, by who wrote it too.
      for (const q of ['quagga', 'quagga from:alice'])
        for (const id of [radar, smart]) {
          const found = await json(
            await asBrowser(first, 'GET', `/search?q=${encodeURIComponent(q)}&radarId=${id}`),
          );
          expect(found['items'], `${q} in ${id}`).toHaveLength(1);
        }
      // Their own smart radar is in no workspace: it leaves the switched-off one out, as the lists do.
      expect(await own()).toEqual([1, ['okapi'], ['okapi']]);
    } finally {
      await setWorkspaceState('ref-one', 'active');
      for (const path of [
        `/blips/${note}`,
        `/radars/${mine}`,
        `/radars/${smart}`,
        `/radars/${radar}`,
        `/arrays/${array}`,
      ])
        await asBrowser(first, 'DELETE', path);
    }
  });

  /**
   * Who may open what, by the workspace their browser is in. This table was written against the
   * release before a person's own was listed beside a workspace, and holds on both: what is listed
   * changed, and nobody's reach did.
   */
  it('nobody reaches a radar or an array they did not before, and nobody lost one', async () => {
    const things = {
      personal: `/radars/${personal}`,
      bobs: `/radars/${bobsPersonal}`,
      inOne: `/radars/${inOne}`,
      inTwo: `/radars/${inTwo}`,
      topicOne: `/arrays/${topicOne}`,
      topicTwo: `/arrays/${topicTwo}`,
    };
    const reach = async (who: Who, place: string | null) => {
      const cookie = place === 'token' ? '' : (await browser(who, place)).cookie;
      const out: string[] = [];
      for (const [name, path] of Object.entries(things)) {
        const res = await (place === 'token'
          ? asToken(who, 'GET', path)
          : asBrowser(cookie, 'GET', path));
        const body = await json(res);
        const role = (body['radar'] ?? body['topic'])?.access.role;
        if (res.status !== 404) out.push(`${name}:${role ?? res.status}`);
      }
      return out.join(' ');
    };
    const all = 'personal:owner bobs:viewer inOne:owner inTwo:owner topicOne:owner topicTwo:owner';
    expect(await reach('alice', 'token')).toBe(all);
    expect(await reach('alice', null)).toBe(
      'personal:owner bobs:viewer inOne:403 inTwo:403 topicOne:403 topicTwo:403',
    );
    expect(await reach('alice', one)).toBe(
      'personal:owner bobs:viewer inOne:owner inTwo:403 topicOne:owner topicTwo:403',
    );
    expect(await reach('alice', two)).toBe(
      'personal:owner bobs:viewer inOne:403 inTwo:owner topicOne:403 topicTwo:owner',
    );
    expect(await reach('bob', 'token')).toBe('bobs:owner inOne:editor topicOne:editor');
    expect(await reach('bob', null)).toBe('bobs:owner inOne:403 topicOne:403');
    expect(await reach('bob', one)).toBe('bobs:owner inOne:editor topicOne:editor');
    expect(await reach('carol', 'token')).toBe('inOne:viewer topicOne:viewer');
    expect(await reach('carol', null)).toBe('inOne:403 topicOne:403');
    expect(await reach('carol', one)).toBe('inOne:viewer topicOne:viewer');
    for (const place of ['token', null] as const) expect(await reach('dana', place)).toBe('');
    // What the browser lists across its workspaces is what the person reaches, no more and no less.
    for (const who of ['alice', 'bob', 'carol'] as const) {
      const listed = new Set<string>();
      for (const place of who === 'alice' ? [null, one, two] : [null, one])
        for (const name of await names(
          await asBrowser((await browser(who, place)).cookie, 'GET', '/radars'),
        ))
          listed.add(name);
      expect([...listed].sort(), who).toEqual(await names(await asToken(who, 'GET', '/radars')));
    }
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
    // Your own, and what is shared one to one, open from anywhere.
    expect((await asBrowser(first, 'GET', `/radars/${personal}`)).status).toBe(200);
    expect((await asBrowser(first, 'GET', `/radars/${bobsPersonal}`)).status).toBe(200);
    // Bob is not in the second workspace: not found, from none or from the first.
    for (const workspace of [null, one]) {
      const bob = (await browser('bob', workspace)).cookie;
      expect((await asBrowser(bob, 'GET', `/radars/${inTwo}`)).status).toBe(404);
    }
    // In none, the first workspace is another workspace.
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

  it('a dashboard takes panels of your own and of the workspace you are in, and of no other', async () => {
    const add = async (cookie: string, radarId: string) => {
      const made = await json(await asBrowser(cookie, 'POST', '/dashboards', { name: 'Mine' }));
      const res = await asBrowser(cookie, 'PATCH', `/dashboards/${made['dashboard'].id}`, {
        expectedRevision: made['dashboard'].revision,
        append: [{ radarId }],
      });
      return res.status;
    };
    const none = (await browser('alice')).cookie;
    expect(await add(none, personal)).toBe(200);
    expect(await add(none, inOne)).toBe(400);
    const first = (await browser('alice', one)).cookie;
    expect(await add(first, personal)).toBe(200);
    expect(await add(first, inOne)).toBe(200);
    expect(await add(first, inTwo)).toBe(400);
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

  it('new radars, smart radars and arrays go where they say, and else are your own', async () => {
    const first = (await browser('alice', one)).cookie;
    const where = async (table: 'radars' | 'topics', id: string) =>
      (await getDb().execute(`SELECT organization_id FROM ${table} WHERE id = '${id}'`)).rows[0]?.[
        'organization_id'
      ];
    const radar = (
      await json(await asBrowser(first, 'POST', '/radars', { name: 'Filed here', workspace: one }))
    )['radar'];
    expect(await where('radars', radar.id)).toBe(one);
    expect(radar.workspace).toEqual({ id: one, name: 'First workspace' });
    const smart = await json(
      await asBrowser(first, 'POST', '/radars/smart', {
        name: 'Smart here',
        workspace: one,
        filter: { tags: ['x'] },
      }),
    );
    expect(await where('radars', smart['radar'].id)).toBe(one);
    const array = (
      await json(await asBrowser(first, 'POST', '/arrays', { name: 'Array here', workspace: one }))
    )['topic'];
    expect(await where('topics', array.id)).toBe(one);
    // Not said, or null: their own organization, whatever the browser is in, and no `workspace`.
    for (const body of [{ name: 'Mine' }, { name: 'Mine too', workspace: null }]) {
      const mine = (await json(await asBrowser(first, 'POST', '/radars', body)))['radar'];
      expect(mine.workspace).toBeUndefined();
      expect(await where('radars', mine.id)).not.toBe(one);
    }
    // Only into the workspace the browser is in, and not by a token, which is in none.
    for (const res of [
      await asBrowser(first, 'POST', '/radars', { name: 'No', workspace: two }),
      await asBrowser((await browser('bob')).cookie, 'POST', '/arrays', {
        name: 'No',
        workspace: two,
      }),
      await asToken('alice', 'POST', '/radars', { name: 'No', workspace: one }),
    ])
      expect(res.status).toBe(403);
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
    expect(
      (await asBrowser(viewer, 'POST', '/radars', { name: 'No', workspace: one })).status,
    ).toBe(403);
    expect(
      (await asBrowser(viewer, 'POST', '/arrays', { name: 'No', workspace: one })).status,
    ).toBe(403);
    await setWorkspaceState('ref-one', 'read_only');
    try {
      const editor = (await browser('alice', one)).cookie;
      expect(
        (await asBrowser(editor, 'POST', '/radars', { name: 'No', workspace: one })).status,
      ).toBe(403);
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
    const array = (
      await json(await asBrowser(bob, 'POST', '/arrays', { name: 'Bobs array', workspace: one }))
    )['topic'];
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
    // Sharing your own is untouched.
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
          { workspace: two },
          { 'x-workspace': 'personal' },
        )
      ).status,
    ).toBe(200);
  });

  it('removing somebody leaves them their own and closes the workspace to them', async () => {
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
