/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-non-null-assertion */
/**
 * Filing a radar into an array in an account workspace (ADR-0035), on a real database, over REST
 * and MCP, and what `canFile` tells a picker.
 *
 * A Member may create a radar in, or move their own radar into, any array of the workspace, except
 * a cascading one that has a member from outside it: that would widen who sees the radar, so only
 * the array's owner and the workspace's owners and admins may. Personal arrays and arrays shared
 * person to person are as they were, and viewers and a read-only workspace cannot file at all.
 */
import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import { createRadar } from './radars.js';
import { createToken } from './tokens.js';
import { createTopic, listTopics, setRadarTopic } from './topics.js';
import { setWorkspace, setWorkspaceMembers, setWorkspaceState } from './workspaces.js';

type Who = 'admin' | 'maker' | 'member' | 'viewer' | 'outsider';
const WHO: Who[] = ['admin', 'maker', 'member', 'viewer', 'outsider'];

describe.skipIf(!process.env['DATABASE_URL'])(
  'filing into workspace arrays (real postgres)',
  () => {
    const database = `omr_ws_filing_${randomUUID().replaceAll('-', '')}`;
    let admin: pg.Pool;
    let listener: ReturnType<typeof serve>;
    const mcp: Partial<Record<Who, Client>> = {};
    const actor = {} as Record<Who, Actor>;
    const pat = {} as Record<Who, string>;
    let ws = '';
    const arrays = {} as Record<'plain' | 'shared' | 'sharedOut' | 'plainOut' | 'personal', string>;

    const asToken = (who: Who, method: string, path: string, body?: unknown) =>
      createApp().request(`/api${path}`, {
        method,
        headers: { authorization: `Bearer ${pat[who]}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    /** A radar started in the workspace (as a browser in it would), or the person's own. */
    const mineRadar = (who: Who, name: string, inWorkspace = true) =>
      inWorkspace
        ? createRadar({ ...actor[who], workspace: ws }, { name }, ws)
        : createRadar(actor[who], { name });
    const canFile = async (who: Who) =>
      Object.fromEntries(
        (await listTopics(actor[who])).map((t) => [t.name, t.access.canFile] as const),
      );
    const makeArray = async (name: string, options: { cascade?: boolean; outside?: boolean }) => {
      const topic = await createTopic({ ...actor.maker, workspace: ws }, { name }, ws);
      if (options.cascade)
        await getDb()
          .update(schema.topics)
          .set({ cascade: true })
          .where(eq(schema.topics.id, topic.id));
      if (options.outside)
        await getDb()
          .insert(schema.topicMembers)
          .values({ topicId: topic.id, userId: actor.outsider.user.id, role: 'viewer' });
      return topic.id;
    };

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
          SESSION_SECRET: 'workspace-filing-test-secret-not-used-anywhere',
          PUBLIC_URL: 'http://localhost:3500',
        }),
      );
      await runMigrations();
      for (const who of WHO) {
        const [user] = await getDb()
          .insert(schema.users)
          .values({ email: `${who}@filing.test`, state: 'active', name: who })
          .returning();
        actor[who] = { user: must(user), kind: 'user' };
      }
      ws = (await setWorkspace({ externalRef: 'filing-ref', name: 'Filing workspace' })).id;
      const id = (who: Who) => actor[who].user.id;
      await setWorkspaceMembers('filing-ref', [
        { userId: id('admin'), role: 'admin' },
        { userId: id('maker'), role: 'editor' },
        { userId: id('member'), role: 'editor' },
        { userId: id('viewer'), role: 'viewer' },
      ]);
      arrays.plain = await makeArray('Plain', {});
      arrays.plainOut = await makeArray('Plain with outsider', { outside: true });
      arrays.shared = await makeArray('Shared inside', { cascade: true });
      arrays.sharedOut = await makeArray('Shared outside', { cascade: true, outside: true });
      // A personal array shared person to person: the maker's, with the member an editor on it.
      const personal = await createTopic(actor.maker, { name: 'Personal shared' });
      await getDb()
        .insert(schema.topicMembers)
        .values({ topicId: personal.id, userId: id('member'), role: 'editor' });
      arrays.personal = personal.id;

      listener = serve({ fetch: createApp().fetch, port: 0 });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('no listener');
      const { httpTransport } = await import('../mcp/test-client.js');
      for (const who of WHO) pat[who] = must((await createToken(actor[who], { name: who })).token);
      for (const who of ['member'] as const) {
        const client = new Client({ name: `filing-${who}`, version: '1' });
        mcp[who] = client;
        await client.connect(
          httpTransport(new URL('/mcp', `http://127.0.0.1:${address.port}`), {
            requestInit: { headers: { authorization: `Bearer ${pat[who]}` } },
          }),
        );
      }
    }, 120_000);

    afterAll(async () => {
      await Promise.all(Object.values(mcp).map((c) => c.close()));
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await closeDb();
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    });

    it('a Member moves their own radar into any workspace array, shared inside or not', async () => {
      for (const key of ['plain', 'plainOut', 'shared'] as const) {
        const radar = await mineRadar('member', `Mine into ${key}`);
        await expect(setRadarTopic(actor.member, radar.id, arrays[key])).resolves.toMatchObject({
          topicId: arrays[key],
        });
      }
    });

    it('a Member creates a radar straight into one, over REST', async () => {
      const res = await asToken('member', 'POST', '/radars', {
        name: 'Created in plain',
        topicId: arrays.plain,
      });
      expect(res.status).toBe(201);
      const { radar } = (await res.json()) as { radar: { id: string; topicId: string | null } };
      expect(radar.topicId).toBe(arrays.plain);
      // It is the workspace's, as the array is.
      const [row] = await getDb()
        .select()
        .from(schema.radars)
        .where(eq(schema.radars.id, radar.id));
      expect(row?.organizationId).toBe(ws);
    });

    it('but not into a cascading array with a member from outside: filing would widen who sees it', async () => {
      const radar = await mineRadar('member', 'Mine into the wide one');
      await expect(setRadarTopic(actor.member, radar.id, arrays.sharedOut)).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('outside this workspace'),
      });
      const put = await asToken('member', 'PUT', `/radars/${radar.id}/topic`, {
        topicId: arrays.sharedOut,
      });
      expect(put.status).toBe(403);
      const post = await asToken('member', 'POST', '/radars', {
        name: 'Created in the wide one',
        topicId: arrays.sharedOut,
      });
      expect(post.status).toBe(403);
      const viaMcp = await mcp.member!.callTool({
        name: 'set_radar_array',
        arguments: { radarId: radar.id, arrayId: arrays.sharedOut },
      });
      expect(viaMcp.isError).toBe(true);
      const [after] = await getDb()
        .select()
        .from(schema.radars)
        .where(eq(schema.radars.id, radar.id));
      expect(after?.topicId).toBeNull();
    });

    it('the array owner and a workspace admin still can, and a Member can over MCP where allowed', async () => {
      const makers = await mineRadar('maker', 'Maker into the wide one');
      await setRadarTopic(actor.maker, makers.id, arrays.sharedOut);
      const admins = await mineRadar('admin', 'Admin into the wide one');
      await setRadarTopic(actor.admin, admins.id, arrays.sharedOut);
      const mine = await mineRadar('member', 'Member over MCP');
      const ok = await mcp.member!.callTool({
        name: 'set_radar_array',
        arguments: { radarId: mine.id, arrayId: arrays.plain },
      });
      expect(ok.isError).toBeFalsy();
    });

    it('a radar that is not theirs, a viewer and a read-only workspace are still refused', async () => {
      const theirs = await mineRadar('maker', 'Not the member’s radar');
      await expect(setRadarTopic(actor.member, theirs.id, arrays.plain)).rejects.toMatchObject({
        status: 403,
      });
      // A viewer starts nothing, and cannot file a radar of the workspace's either.
      await expect(mineRadar('viewer', 'Viewer radar')).rejects.toMatchObject({ status: 403 });
      await expect(setRadarTopic(actor.viewer, theirs.id, arrays.plain)).rejects.toMatchObject({
        status: 403,
      });
      const outsiders = await mineRadar('outsider', 'Outsider radar', false);
      await expect(setRadarTopic(actor.outsider, outsiders.id, arrays.plain)).rejects.toMatchObject(
        {
          status: 404,
        },
      );
      const mine = await mineRadar('member', 'Mine while read only');
      await setWorkspaceState('filing-ref', 'read_only');
      try {
        await expect(setRadarTopic(actor.member, mine.id, arrays.plain)).rejects.toMatchObject({
          status: 403,
        });
        expect(Object.values(await canFile('member')).some(Boolean)).toBe(false);
      } finally {
        await setWorkspaceState('filing-ref', 'active');
      }
    });

    it('an array shared person to person outside a workspace still needs manage', async () => {
      const mine = await mineRadar('member', 'Mine into a personal share', false);
      await expect(setRadarTopic(actor.member, mine.id, arrays.personal)).rejects.toMatchObject({
        status: 403,
      });
      const [after] = await getDb()
        .select()
        .from(schema.radars)
        .where(eq(schema.radars.id, mine.id));
      expect(after?.topicId).toBeNull();
    });

    it('canFile is what the server will accept, for each person', async () => {
      expect(await canFile('member')).toEqual({
        Plain: true,
        'Plain with outsider': true,
        'Shared inside': true,
        'Shared outside': false,
        'Personal shared': false,
      });
      const everything = {
        Plain: true,
        'Plain with outsider': true,
        'Shared inside': true,
        'Shared outside': true,
      };
      expect(await canFile('admin')).toEqual(everything);
      expect(await canFile('maker')).toEqual({ ...everything, 'Personal shared': true });
      expect(Object.values(await canFile('viewer')).some(Boolean)).toBe(false);
      // MCP and REST report the same answer.
      const { topics } = (await (await asToken('member', 'GET', '/arrays')).json()) as {
        topics: { name: string; access: { canFile: boolean } }[];
      };
      expect(Object.fromEntries(topics.map((t) => [t.name, t.access.canFile]))).toEqual(
        await canFile('member'),
      );
      const listed = (await mcp.member!.callTool({ name: 'list_arrays', arguments: {} })) as any;
      const text = JSON.stringify(listed.structuredContent ?? listed.content);
      expect(text).toContain('canFile');
    });
  },
);
