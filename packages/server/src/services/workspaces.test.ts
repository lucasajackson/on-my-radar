/**
 * Account workspaces (ADR-0035), through every door, over real HTTP and MCP on an isolated
 * database.
 *
 * One workspace holds one of each container, with children: a radar with a blip, a comment,
 * an attachment, a webhook, a feed and a public page, an array, a dashboard, and an agent with
 * a memory and a brief. Seven people meet it: an admin, the editor who started everything,
 * another editor, a viewer, a stranger (who also holds a stale share), somebody who has left,
 * and an editor who was later made a viewer. Each is asked the same questions over REST and
 * MCP, and the answers are held to one table: a reader gets the thing, somebody who may read
 * but not do this is refused (403), and somebody outside gets 404, even by its id.
 * The whole table is asked again with the workspace read only.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createSession, SESSION_COOKIE } from '../auth/session.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import {
  getRepoAgentAccess,
  readableRadarIds,
  readersOfRadars,
  requireRadar,
  type WorkspaceState,
} from './access.js';
import { remember } from './agent-memory.js';
import { createBlip } from './blips.js';
import { createComment } from './comments.js';
import { createDashboard } from './dashboards.js';
import { createRadar, shareRadar, setVisibility } from './radars.js';
import { pollFeed } from './rss.js';
import { acceptTransfer, createRepoAgent, offerTransfer, updateBrief } from './repo-agents.js';
import { createToken } from './tokens.js';
import { createTopic, setRadarTopic } from './topics.js';
import { createWebhook } from './webhooks.js';
import {
  reassignWorkspaceContent,
  setWorkspace,
  setWorkspaceMembers,
  setWorkspaceState,
  type WorkspaceRole,
} from './workspaces.js';
import type * as Storage from './storage.js';

vi.mock('./storage.js', async (original) => ({
  ...(await original<typeof Storage>()),
  createDownloadUrl: vi.fn(async () => 'https://storage.example.test/file'),
  createUploadTicket: vi.fn(async () => ({ uploadUrl: 'https://storage.example.test/up' })),
}));

const REF = 'account-resource-1';
type Who = 'admin' | 'starter' | 'other' | 'viewer' | 'outsider' | 'leaver' | 'demoted';
const WHO: Who[] = ['admin', 'starter', 'other', 'viewer', 'outsider', 'leaver', 'demoted'];
const ROLE: Partial<Record<Who, WorkspaceRole>> = {
  admin: 'admin',
  starter: 'editor',
  other: 'editor',
  viewer: 'viewer',
  demoted: 'viewer',
};
type Need = 'read' | 'write' | 'manage' | 'admin';
type Answer = 'ok' | 403 | 404;

describe.skipIf(!process.env['DATABASE_URL'])('account workspaces (real postgres)', () => {
  const database = `omr_workspaces_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let listener: ReturnType<typeof serve>;
  let base: URL;
  const clients: Client[] = [];
  const actor = {} as Record<Who, Actor>;
  const pat = {} as Record<Who, string>;
  const cookie = {} as Record<Who, string>;
  const mcp = {} as Record<Who, Client>;
  let state: WorkspaceState = 'active';
  let lastRefusal = '';
  let workspaceId = '';
  let radar = '';
  let blip = '';
  let attachment = '';
  let webhookPath = '';
  let topic = '';
  let dashboard = '';
  let agent = '';
  let publicSlug = '';
  let publicRadar = '';
  let feedId = '';
  let second = '';

  const db = () => getDb();
  const asMembers = (roles: Partial<Record<Who, WorkspaceRole>>) =>
    setWorkspaceMembers(
      REF,
      (Object.entries(roles) as Array<[Who, WorkspaceRole]>).map(([who, role]) => ({
        userId: actor[who].user.id,
        role,
      })),
    );
  const members = (extra: Partial<Record<Who, WorkspaceRole>> = {}) =>
    asMembers({ ...ROLE, leaver: 'editor', ...extra });
  const file = (table: 'radars' | 'topics' | 'agents' | 'dashboards', id: string) =>
    db().execute(
      sql`UPDATE ${sql.identifier(table)} SET organization_id = ${workspaceId}::uuid WHERE id = ${id}::uuid`,
    );

  const rest = (who: Who, method: string, path: string, body?: unknown, signedIn = false) =>
    fetch(new URL(`/api${path}`, base), {
      method,
      redirect: 'manual',
      headers: {
        ...(signedIn ? { cookie: cookie[who] } : { authorization: `Bearer ${pat[who]}` }),
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const restAnswer = async (res: Response): Promise<Answer> => {
    if (res.status < 400) return 'ok';
    expect([403, 404], await res.clone().text()).toContain(res.status);
    return res.status as 403 | 404;
  };
  const tool = async (who: Who, name: string, args: Record<string, unknown>): Promise<Answer> => {
    const result = await mcp[who].callTool({ name, arguments: args });
    if (!result.isError) return 'ok';
    lastRefusal = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join(' ');
    return /not found/i.test(lastRefusal) ? 404 : 403;
  };
  const session = async (who: Who) => {
    const result = await mcp[who].callTool({ name: 'load_agent', arguments: { agent } });
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join(' ');
    return result.isError ? null : (/"session": "([0-9a-f-]{36})"/.exec(text)?.[1] ?? null);
  };

  /** What `who` should be told when they need `need` of something in the workspace. */
  function expected(who: Who, need: Need): Answer {
    if (who === 'outsider' || who === 'leaver') return 404;
    if (need === 'read') return 'ok';
    // A read-only workspace makes every member a viewer.
    const level = state === 'read_only' ? 'viewer' : (ROLE[who] ?? 'viewer');
    if (need === 'write') return level === 'viewer' ? 403 : 'ok';
    if (level === 'viewer') return 403;
    // Taking something out is the admin's alone.
    if (need === 'admin') return level === 'admin' ? 'ok' : 403;
    // Managing is the admin's, and the editor's who started it.
    return level === 'admin' || who === 'starter' ? 'ok' : 403;
  }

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
        SESSION_SECRET: 'workspaces-test-secret-not-used-anywhere',
        PUBLIC_URL: 'http://localhost:3500',
      }),
    );
    await runMigrations();
    for (const who of WHO) {
      const [user] = await db()
        .insert(schema.users)
        .values({ email: `${who}@workspaces.test`, state: 'active', name: who })
        .returning();
      actor[who] = { user: must(user), kind: 'user' };
    }
    workspaceId = (await setWorkspace({ externalRef: REF, name: 'Example workspace' })).id;
    await members({ demoted: 'editor' });

    const s = actor.starter;
    radar = (await createRadar(s, { name: 'Roadmap' })).id;
    blip = (await createBlip(s, radar, { body: 'the first plan' })).id;
    await createComment(s, blip, { body: 'a comment' });
    const [att] = await db()
      .insert(schema.attachments)
      .values({
        blipId: blip,
        radarId: radar,
        objectKey: `k/${randomUUID()}`,
        filename: 'a.txt',
        contentType: 'text/plain',
        size: 1,
      })
      .returning();
    attachment = must(att).id;
    const hook = await createWebhook(s, radar, { name: 'hook' });
    webhookPath = new URL(must(hook.secretUrl)).pathname;
    feedId = must(
      (
        await db()
          .insert(schema.radarFeeds)
          .values({
            radarId: radar,
            createdBy: s.user.id,
            url: 'https://feeds.example.test/rss',
            lookback: 'week',
          } as typeof schema.radarFeeds.$inferInsert)
          .returning()
      )[0],
    ).id;
    topic = (await createTopic(s, { name: 'Plans' })).id;
    await setRadarTopic(s, radar, topic);
    dashboard = (await createDashboard(s, 'Board')).id;
    const helper = await createRepoAgent(s, { name: 'Helper', slug: 'helper', prompt: 'be kind' });
    agent = helper.id;
    await remember(s, agent, {
      name: 'a-note',
      mode: 'create',
      type: 'project',
      description: 'a note',
      body: 'remember this',
    });
    await updateBrief(s, agent, 'house-style', { description: 'style', body: 'plain words' });
    second = (await createRadar(s, { name: 'Second radar' })).id;
    publicRadar = (await createRadar(s, { name: 'Public page' })).id;
    publicSlug = must((await setVisibility(s, publicRadar, 'public')).publicSlug);
    // A share from before the radar moved in: the stranger must gain nothing from it.
    await shareRadar(s, radar, actor.outsider.user.email, 'editor');
    for (const [table, id] of [
      ['radars', radar],
      ['radars', second],
      ['radars', publicRadar],
      ['topics', topic],
      ['dashboards', dashboard],
      ['agents', agent],
    ] as const)
      await file(table, id);
    // The leaver left, and the demoted editor became a viewer, after all of it existed.
    await asMembers(ROLE);

    listener = serve({ fetch: createApp().fetch, port: 0 });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('no listener');
    base = new URL(`http://127.0.0.1:${address.port}`);
    const { httpTransport } = await import('../mcp/test-client.js');
    for (const who of WHO) {
      pat[who] = must((await createToken(actor[who], { name: who })).token);
      cookie[who] = `${SESSION_COOKIE}=${(await createSession(actor[who].user)).token}`;
      mcp[who] = new Client({ name: `ws-${who}`, version: '1' });
      clients.push(mcp[who]);
      await mcp[who].connect(
        httpTransport(new URL('/mcp', base), {
          requestInit: { headers: { authorization: `Bearer ${pat[who]}` } },
        }),
      );
    }
  }, 120_000);

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await closeDb();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  /* ------------------------------ the matrix ------------------------------ */

  interface Door {
    name: string;
    need: Need;
    restCall: (who: Who) => Promise<Response>;
    mcpCall: (who: Who) => Promise<Answer>;
  }
  const doors = (): Door[] => [
    {
      name: 'the radar',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/radars/${radar}`),
      mcpCall: (w) => tool(w, 'read_radar', { radarId: radar }),
    },
    {
      name: 'a blip',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/blips/${blip}`),
      mcpCall: (w) => tool(w, 'get_blip', { blipId: blip }),
    },
    {
      name: 'its comments',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/blips/${blip}/comments`),
      mcpCall: (w) => tool(w, 'list_comments', { blipId: blip }),
    },
    {
      name: 'an attachment',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/attachments/${attachment}`),
      mcpCall: (w) => tool(w, 'download_attachment', { attachmentId: attachment }),
    },
    {
      name: 'the array',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/arrays/${topic}`),
      mcpCall: (w) => tool(w, 'read_array', { arrayId: topic }),
    },
    {
      name: 'the agent',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/repo-agents/${agent}`),
      mcpCall: (w) => tool(w, 'load_agent', { agent }),
    },
    {
      name: 'its memories',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/repo-agents/${agent}/memories`),
      mcpCall: (w) => tool(w, 'agent_recall', { agent }),
    },
    {
      name: 'its briefs',
      need: 'read',
      restCall: (w) => rest(w, 'GET', `/repo-agents/${agent}/briefs`),
      mcpCall: (w) => tool(w, 'list_agent_briefs', { agent }),
    },
    {
      name: 'adding a blip',
      need: 'write',
      restCall: (w) => rest(w, 'POST', `/radars/${radar}/blips`, { body: `by ${w}` }),
      mcpCall: (w) => tool(w, 'create_blip', { radarId: radar, body: `by ${w}` }),
    },
    {
      name: 'editing a blip',
      need: 'write',
      restCall: (w) => rest(w, 'PATCH', `/blips/${blip}`, { title: `by ${w}` }),
      mcpCall: (w) => tool(w, 'update_blip', { blipId: blip, title: `by ${w}` }),
    },
    {
      name: 'commenting',
      need: 'write',
      restCall: (w) => rest(w, 'POST', `/blips/${blip}/comments`, { body: `by ${w}` }),
      mcpCall: (w) => tool(w, 'create_comment', { blipId: blip, body: `by ${w}` }),
    },
    {
      name: 'an upload',
      need: 'write',
      restCall: (w) =>
        rest(w, 'POST', `/radars/${radar}/uploads`, {
          filename: 'b.txt',
          contentType: 'text/plain',
          size: 1,
        }),
      mcpCall: (w) =>
        tool(w, 'create_upload_ticket', {
          radarId: radar,
          filename: 'b.txt',
          contentType: 'text/plain',
          size: 1,
        }),
    },
    {
      name: 'arranging the dashboard',
      need: 'write',
      restCall: (w) => rest(w, 'PATCH', `/dashboards/${dashboard}`, { name: `by ${w}` }),
      mcpCall: (w) => tool(w, 'update_dashboard', { dashboardId: dashboard, name: `by ${w}` }),
    },
    {
      name: 'an agent memory',
      need: 'write',
      restCall: (w) =>
        rest(
          w,
          'POST',
          `/repo-agents/${agent}/memories`,
          { name: `note-${w}-rest`, type: 'project', description: 'a note', body: `by ${w}` },
          true,
        ),
      mcpCall: async (w) => {
        const id = await session(w);
        if (!id) return 404;
        return tool(w, 'agent_remember', {
          agent,
          session: id,
          allowSimilar: true,
          name: `note-${w}-mcp`,
          type: 'project',
          description: 'a note',
          body: `by ${w}`,
        });
      },
    },
    {
      name: 'an agent brief',
      need: 'manage',
      restCall: (w) =>
        rest(
          w,
          'PUT',
          `/repo-agents/${agent}/briefs/by-${w}-rest`,
          { description: 'a brief', body: `by ${w}` },
          true,
        ),
      mcpCall: async (w) => {
        const id = await session(w);
        if (!id) return 404;
        return tool(w, 'update_agent_brief', {
          agent,
          session: id,
          name: `by-${w}-mcp`,
          description: 'a brief',
          body: `by ${w}`,
        });
      },
    },
    {
      name: 'the agent itself',
      need: 'manage',
      restCall: (w) => rest(w, 'PATCH', `/repo-agents/${agent}`, { description: `by ${w}` }),
      mcpCall: (w) => tool(w, 'update_agent', { agent, description: `by ${w}` }),
    },
    {
      name: 'publishing',
      need: 'manage',
      restCall: (w) => rest(w, 'PUT', `/radars/${radar}/visibility`, { visibility: 'private' }),
      mcpCall: (w) => tool(w, 'set_radar_visibility', { radarId: radar, visibility: 'private' }),
    },
    {
      name: 'its webhooks',
      need: 'manage',
      restCall: (w) => rest(w, 'GET', `/radars/${radar}/webhooks`),
      mcpCall: (w) => tool(w, 'list_webhooks', { radarId: radar }),
    },
    {
      name: 'its feeds',
      need: 'manage',
      restCall: (w) => rest(w, 'GET', `/radars/${radar}/feeds`),
      mcpCall: (w) => tool(w, 'list_feeds', { radarId: radar }),
    },
    {
      name: 'renaming the array',
      need: 'manage',
      restCall: (w) => rest(w, 'PATCH', `/arrays/${topic}`, { name: 'Plans' }),
      mcpCall: (w) => tool(w, 'update_array', { arrayId: topic, name: 'Plans' }),
    },
  ];

  /** Asked once with the workspace active and once read only. */
  function matrix() {
    for (const who of WHO) {
      it(`${who}: every door answers as the table says, over REST and MCP`, async () => {
        for (const door of doors()) {
          const want = expected(who, door.need);
          expect(
            await restAnswer(await door.restCall(who)),
            `REST ${door.name} as ${who} (${state})`,
          ).toBe(want);
          const got = await door.mcpCall(who);
          expect(got, `MCP ${door.name} as ${who} (${state}): ${lastRefusal}`).toBe(want);
        }
      });
    }

    for (const who of WHO) {
      it(`${who}: deleting is the starter's and the admin's, and a stranger finds nothing`, async () => {
        const want = expected(who, 'manage');
        const spawn = async (kind: 'radar' | 'topic' | 'agent') => {
          const s = actor.starter;
          const name = `Doomed ${randomUUID().slice(0, 8)}`;
          if (kind === 'radar') {
            const r = await createRadar(s, { name });
            await file('radars', r.id);
            return { id: r.id, name };
          }
          if (kind === 'topic') {
            const t = await createTopic(s, { name });
            await file('topics', t.id);
            return { id: t.id, name };
          }
          const a = await createRepoAgent(s, {
            name,
            slug: `d-${randomUUID().slice(0, 8)}`,
            prompt: 'p',
          });
          await file('agents', a.id);
          return { id: a.id, name };
        };
        const r1 = await spawn('radar');
        expect(await restAnswer(await rest(who, 'DELETE', `/radars/${r1.id}`)), 'REST radar').toBe(
          want,
        );
        const r2 = await spawn('radar');
        expect(await tool(who, 'delete_radar', { radarId: r2.id, confirmName: r2.name })).toBe(
          want,
        );
        const t1 = await spawn('topic');
        expect(await restAnswer(await rest(who, 'DELETE', `/arrays/${t1.id}`)), 'REST array').toBe(
          want,
        );
        const t2 = await spawn('topic');
        expect(await tool(who, 'delete_array', { arrayId: t2.id }), 'MCP array').toBe(want);
        // Deleting an agent is a person's decision at a screen, so it is asked with a session.
        const a1 = await spawn('agent');
        expect(
          await restAnswer(await rest(who, 'DELETE', `/repo-agents/${a1.id}`, undefined, true)),
          'REST agent',
        ).toBe(want);
      });
    }

    for (const who of WHO) {
      it(`${who}: the agent's prompt is edited by an admin or its starter, and every member runs it`, async () => {
        const got = await getRepoAgentAccess(agent, actor[who]);
        if (who === 'outsider' || who === 'leaver') {
          expect(got).toBeNull();
          return;
        }
        const level = state === 'read_only' ? 'viewer' : ROLE[who];
        const editsPrompt = level === 'admin' || (who === 'starter' && level === 'editor');
        expect(got?.prompt, 'prompt').toBe(editsPrompt ? 'edit' : 'view');
        expect(got?.memory, 'memory').toBe(level === 'viewer' ? 'view' : 'edit');
        expect(got?.canManage, 'manage').toBe(editsPrompt);
      });

      it(`${who}: a dashboard is deleted by an admin or its starter`, async () => {
        const make = async () => {
          const d = await createDashboard(actor.starter, `Doomed ${randomUUID().slice(0, 6)}`);
          await file('dashboards', d.id);
          return d.id;
        };
        const want = expected(who, 'manage');
        expect(
          await restAnswer(await rest(who, 'DELETE', `/dashboards/${await make()}`)),
          'REST',
        ).toBe(want);
        expect(await tool(who, 'delete_dashboard', { dashboardId: await make() }), 'MCP').toBe(
          want,
        );
      });

      it(`${who}: taking a blip out of the workspace is an admin's act, moving it within is not`, async () => {
        const mine = (await createRadar(actor[who], { name: `Mine ${who} ${state}` })).id;
        // Made while the workspace is active: a read-only one takes no new blip, not even the fixture's.
        const fresh = async () => {
          await setWorkspaceState(REF, 'active');
          const id = (await createBlip(actor.starter, radar, { body: 'movable' })).id;
          await setWorkspaceState(REF, state);
          return id;
        };
        const out = expected(who, 'admin');
        expect(
          await restAnswer(await rest(who, 'PATCH', `/blips/${await fresh()}`, { radarId: mine })),
          'REST out',
        ).toBe(out);
        expect(
          await tool(who, 'update_blip', { blipId: await fresh(), radarId: mine }),
          'MCP out',
        ).toBe(out);
        const within = expected(who, 'write');
        expect(
          await restAnswer(
            await rest(who, 'PATCH', `/blips/${await fresh()}`, { radarId: second }),
          ),
          'REST within',
        ).toBe(within);
        expect(
          await tool(who, 'update_blip', { blipId: await fresh(), radarId: second }),
          'MCP within',
        ).toBe(within);
      });
    }

    it('lists: a member sees everything in the workspace, everywhere, and a stranger sees none of it', async () => {
      for (const who of WHO) {
        const member = who !== 'outsider' && who !== 'leaver';
        const radars = (await (await rest(who, 'GET', '/radars')).json()) as {
          radars: Array<{ id: string; access: { canWrite: boolean; canManage: boolean } }>;
        };
        const mine = radars.radars.find((r) => r.id === radar);
        expect(Boolean(mine), `${who} sees the radar`).toBe(member);
        if (mine) {
          expect(mine.access.canWrite, `${who} canWrite`).toBe(expected(who, 'write') === 'ok');
          expect(mine.access.canManage, `${who} canManage`).toBe(expected(who, 'manage') === 'ok');
        }
        const dashboards = (await (await rest(who, 'GET', '/dashboards')).json()) as {
          dashboards: Array<{ id: string }>;
        };
        expect(dashboards.dashboards.some((d) => d.id === dashboard)).toBe(member);
        const arrays = (await (await rest(who, 'GET', '/arrays')).json()) as {
          topics?: Array<{ id: string }>;
          arrays?: Array<{ id: string }>;
        };
        expect((arrays.topics ?? arrays.arrays ?? []).some((t) => t.id === topic)).toBe(member);
        const found = await mcp[who].callTool({
          name: 'search_blips',
          arguments: { query: 'first plan' },
        });
        const text = (found.content as Array<{ text?: string }>).map((b) => b.text ?? '').join(' ');
        expect(text.includes(blip), `${who} finds it by search`).toBe(member);
        expect(await readableRadarIds(actor[who].user.id)).toEqual(
          expect.arrayContaining(member ? [radar] : []),
        );
        if (!member) expect(await readableRadarIds(actor[who].user.id)).not.toContain(radar);
      }
      const readers = (await readersOfRadars([radar])).map((r) => r.id).sort();
      expect(readers).toEqual(
        [actor.admin, actor.starter, actor.other, actor.viewer, actor.demoted]
          .map((a) => a.user.id)
          .sort(),
      );
    });

    it('a webhook, a feed and a public page follow the state', async () => {
      const ingest = await fetch(new URL(webhookPath, base), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hello' }),
      });
      const page = await fetch(new URL(`/api/public/radars/${publicSlug}`, base));
      if (state === 'active') {
        expect(ingest.status).toBeLessThan(300);
        expect(page.status).toBe(200);
      } else {
        // Paused: the delivery is refused, the poll stops at the write check, the page is offline.
        expect(ingest.status).toBe(403);
        expect(page.status).toBe(404);
        await pollFeed(feedId);
        const [feed] = await db()
          .select()
          .from(schema.radarFeeds)
          .where(eq(schema.radarFeeds.id, feedId));
        expect(feed?.lastError ?? '').toMatch(/read-only/i);
        expect(feed?.lastSuccessAt ?? null).toBeNull();
      }
      // The public radar is still there, and still its starter's, for members.
      expect(await restAnswer(await rest('viewer', 'GET', `/radars/${publicRadar}`))).toBe('ok');
      expect(await restAnswer(await rest('outsider', 'GET', `/radars/${publicRadar}`))).toBe(404);
    });
  }

  describe('active', () => {
    matrix();

    it('a private radar is a 404 by its id to a stranger who holds a share, and to somebody who left', async () => {
      for (const who of ['outsider', 'leaver'] as const)
        await expect(requireRadar(radar, actor[who], 'read')).rejects.toMatchObject({
          status: 404,
        });
    });

    it('somebody who was made a viewer reads what they started and cannot change it', async () => {
      const mine = (await createRadar(actor.demoted, { name: 'Started as an editor' })).id;
      await db().execute(
        sql`UPDATE radars SET owner_id = ${actor.demoted.user.id}::uuid WHERE id = ${mine}::uuid`,
      );
      await file('radars', mine);
      await expect(requireRadar(mine, actor.demoted, 'read')).resolves.toBeTruthy();
      await expect(requireRadar(mine, actor.demoted, 'write')).rejects.toMatchObject({
        status: 403,
      });
      await expect(requireRadar(mine, actor.demoted, 'manage')).rejects.toMatchObject({
        status: 403,
      });
      await members({ demoted: 'editor' });
      await expect(requireRadar(mine, actor.demoted, 'manage')).resolves.toBeTruthy();
      await members({ demoted: 'viewer' });
    });

    it('what somebody started stays, credited to them, after they leave', async () => {
      await members();
      const theirs = (await createRadar(actor.leaver, { name: 'Left behind' })).id;
      await file('radars', theirs);
      await asMembers(ROLE);
      await expect(requireRadar(theirs, actor.leaver, 'read')).rejects.toMatchObject({
        status: 404,
      });
      await expect(requireRadar(theirs, actor.admin, 'manage')).resolves.toMatchObject({
        radar: { ownerId: actor.leaver.user.id },
      });
      // Put back, they have it all again.
      await members();
      await expect(requireRadar(theirs, actor.leaver, 'manage')).resolves.toBeTruthy();
      await asMembers(ROLE);
    });
  });

  describe('read only', () => {
    it('switching it off hides and deletes nothing', async () => {
      await setWorkspaceState(REF, 'read_only');
      state = 'read_only';
      const [row] = await db()
        .select()
        .from(schema.organizations)
        .where(eq(schema.organizations.id, workspaceId));
      expect(row?.state).toBe('read_only');
      expect(await readableRadarIds(actor.viewer.user.id)).toContain(radar);
    });
    matrix();
    it('switching it back on restores everything as it was', async () => {
      await setWorkspaceState(REF, 'active');
      state = 'active';
      expect(
        await restAnswer(await rest('starter', 'POST', `/radars/${radar}/blips`, { body: 'back' })),
      ).toBe('ok');
      expect((await fetch(new URL(`/api/public/radars/${publicSlug}`, base))).status).toBe(200);
    });
  });

  /* --------------------------- the rest of the rules --------------------------- */

  describe('slugs, people and the migration', () => {
    it('a slug is unique per workspace, and only there', async () => {
      const a = (await createRadar(actor.starter, { name: 'Same name' })).id;
      const b = (await createRadar(actor.other, { name: 'Same name' })).id;
      await file('radars', a);
      // Both people have 'same-name' in Personal. The second cannot move in under it.
      await expect(file('radars', b)).rejects.toMatchObject({
        cause: { constraint: 'radars_workspace_slug_key' },
      });
      await db().execute(sql`UPDATE radars SET slug = 'same-name-2' WHERE id = ${b}::uuid`);
      await file('radars', b);
      expect(
        (
          await db()
            .select({ s: schema.radars.slug })
            .from(schema.radars)
            .where(eq(schema.radars.id, a))
        )[0]?.s,
      ).toBe('same-name');
    });

    it('somebody who started workspace content cannot be deleted until it is handed on', async () => {
      const [user] = await db()
        .insert(schema.users)
        .values({ email: 'gone@workspaces.test', state: 'active' })
        .returning();
      const gone = { user: must(user), kind: 'user' } as Actor;
      await setWorkspaceMembers(REF, [
        ...(Object.entries(ROLE) as Array<[Who, WorkspaceRole]>).map(([w, role]) => ({
          userId: actor[w].user.id,
          role,
        })),
        { userId: gone.user.id, role: 'editor' },
      ]);
      const kept = (await createRadar(gone, { name: 'Must survive' })).id;
      await file('radars', kept);
      await expect(
        db().execute(sql`DELETE FROM users WHERE id = ${gone.user.id}::uuid`),
      ).rejects.toMatchObject({
        cause: { code: '23001' },
      });
      await expect(
        reassignWorkspaceContent(REF, gone.user.id, actor.viewer.user.id),
      ).rejects.toMatchObject({ status: 400 });
      await reassignWorkspaceContent(REF, gone.user.id, actor.admin.user.id);
      await db().execute(sql`DELETE FROM users WHERE id = ${gone.user.id}::uuid`);
      const [still] = await db().select().from(schema.radars).where(eq(schema.radars.id, kept));
      expect(still?.ownerId).toBe(actor.admin.user.id);
    });

    it('a viewer is only a workspace member and a guest never one', async () => {
      const [org] = await db()
        .insert(schema.organizations)
        .values({ kind: 'team', name: 'Plain', slug: `plain-${randomUUID()}` })
        .returning();
      await expect(
        db()
          .insert(schema.memberships)
          .values({ orgId: must(org).id, userId: actor.viewer.user.id, role: 'viewer' }),
      ).rejects.toMatchObject({ cause: { code: '23514' } });
      await expect(
        db()
          .insert(schema.memberships)
          .values({ orgId: workspaceId, userId: actor.outsider.user.id, role: 'guest' }),
      ).rejects.toMatchObject({ cause: { code: '23514' } });
    });

    it('the migration can run twice, and adds no required column or table', async () => {
      const file0107 = readFileSync(
        new URL('../../drizzle/0107_account_workspaces.sql', import.meta.url),
        'utf8',
      );
      await db().execute(sql.raw(file0107));
      const columns = await db().execute(sql`
        SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_name = 'organizations' AND column_name IN ('external_ref', 'state')`);
      expect(columns.rows.map((r) => r['is_nullable'])).toEqual(['YES', 'YES']);
    });
  });
  describe('what belongs to the workspace', () => {
    const roster = () =>
      (Object.entries(ROLE) as Array<[Who, WorkspaceRole]>).map(([w, role]) => ({
        userId: actor[w].user.id,
        role,
      }));
    const newPerson = async (label: string) => {
      const [user] = await db()
        .insert(schema.users)
        .values({ email: `${label}@workspaces.test`, state: 'active', name: label })
        .returning();
      return { user: must(user), kind: 'user' } as Actor;
    };

    it('an agent in a workspace cannot be handed to anybody, and an older offer fails at accept', async () => {
      const wsAgent = (
        await db().select().from(schema.agents).where(eq(schema.agents.id, agent))
      )[0];
      expect(wsAgent?.organizationId).toBe(workspaceId);
      for (const who of ['starter', 'admin'] as const) {
        const res = await rest(
          who,
          'POST',
          `/repo-agents/${agent}/transfer`,
          { email: actor.outsider.user.email },
          true,
        );
        expect(res.status, who).toBe(400);
      }
      // An offer made while the agent was personal, then filed into the workspace.
      const old = await createRepoAgent(actor.starter, {
        name: 'Older',
        slug: 'older',
        prompt: 'p',
      });
      await offerTransfer(actor.starter, old.id, actor.outsider.user.email);
      await file('agents', old.id);
      await expect(acceptTransfer(actor.outsider, old.id)).rejects.toMatchObject({ status: 400 });
      const [after] = await db().select().from(schema.agents).where(eq(schema.agents.id, old.id));
      expect(after?.ownerId).toBe(actor.starter.user.id);
    });

    it('content stays whatever its starter does, and is handed on when their account is closed', async () => {
      const closer = await newPerson('closer');
      await setWorkspaceMembers(REF, [...roster(), { userId: closer.user.id, role: 'editor' }]);
      const r = (await createRadar(closer, { name: 'Closer radar' })).id;
      const b = (await createBlip(closer, r, { body: 'closer blip' })).id;
      const t = (await createTopic(closer, { name: 'Closer array' })).id;
      const a = (
        await createRepoAgent(closer, { name: 'Closer agent', slug: 'closer-agent', prompt: 'p' })
      ).id;
      const d = (await createDashboard(closer, 'Closer board')).id;
      const priv = (await createRadar(closer, { name: 'Closer private' })).id;
      await shareRadar(closer, priv, actor.admin.user.email, 'viewer');
      for (const [table, id] of [
        ['radars', r],
        ['topics', t],
        ['agents', a],
        ['dashboards', d],
      ] as const)
        await file(table, id);
      await db()
        .execute(sql`INSERT INTO account_closure_requests (id, user_id, confirmed_session_id, billing_snapshot)
        VALUES (gen_random_uuid(), ${closer.user.id}::uuid, gen_random_uuid(), '{}'::jsonb)`);

      for (const who of ['admin', 'other', 'viewer'] as const) {
        expect(await restAnswer(await rest(who, 'GET', `/radars/${r}`)), `REST radar ${who}`).toBe(
          'ok',
        );
        expect(await tool(who, 'get_blip', { blipId: b }), `MCP blip ${who}`).toBe('ok');
        expect(await restAnswer(await rest(who, 'GET', `/arrays/${t}`)), `REST array ${who}`).toBe(
          'ok',
        );
        expect(
          await restAnswer(await rest(who, 'GET', `/repo-agents/${a}`)),
          `REST agent ${who}`,
        ).toBe('ok');
        const boards = (await (await rest(who, 'GET', '/dashboards')).json()) as {
          dashboards: Array<{ id: string }>;
        };
        expect(
          boards.dashboards.some((x) => x.id === d),
          `dashboard ${who}`,
        ).toBe(true);
      }
      // Writing to it, and uploading into it, still work for the people who are here.
      expect(
        await restAnswer(await rest('other', 'POST', `/radars/${r}/blips`, { body: 'still here' })),
      ).toBe('ok');
      expect(await tool('other', 'create_blip', { radarId: r, body: 'still here' })).toBe('ok');
      expect(
        await restAnswer(
          await rest('other', 'POST', `/radars/${r}/uploads`, {
            filename: 'c.txt',
            contentType: 'text/plain',
            size: 1,
          }),
        ),
      ).toBe('ok');
      // Changing the rows themselves is not fenced by the closed starter either.
      expect(
        await restAnswer(await rest('admin', 'PATCH', `/radars/${r}`, { name: 'Renamed' })),
        'radar',
      ).toBe('ok');
      expect(
        await restAnswer(await rest('admin', 'PATCH', `/arrays/${t}`, { name: 'Renamed' })),
        'array',
      ).toBe('ok');
      expect(
        await restAnswer(await rest('other', 'PATCH', `/dashboards/${d}`, { name: 'Renamed' })),
        'dashboard',
      ).toBe('ok');
      expect(
        await restAnswer(
          await rest('admin', 'PATCH', `/repo-agents/${a}`, { description: 'Renamed' }),
        ),
        'agent',
      ).toBe('ok');
      expect(await readableRadarIds(actor.admin.user.id)).toContain(r);
      expect((await readersOfRadars([r])).map((x) => x.id)).not.toContain(closer.user.id);
      // Personal content of a closed account is still closed to the people it was shared with.
      expect(await restAnswer(await rest('admin', 'GET', `/radars/${priv}`))).toBe(404);

      // Handing it on works although the starter is closed, and what was theirs is an admin's now.
      await reassignWorkspaceContent(REF, closer.user.id, actor.admin.user.id);
      const [moved] = await db().select().from(schema.radars).where(eq(schema.radars.id, r));
      expect(moved?.ownerId).toBe(actor.admin.user.id);
      const [movedAgent] = await db().select().from(schema.agents).where(eq(schema.agents.id, a));
      expect(movedAgent?.ownerId).toBe(actor.admin.user.id);
    });

    it('handing content on takes the next free address where the admin already has one', async () => {
      const gone = await newPerson('gone-slugs');
      await setWorkspaceMembers(REF, [...roster(), { userId: gone.user.id, role: 'editor' }]);
      const made = async (who: Actor) => ({
        radar: (await createRadar(who, { name: 'Taken name' })).id,
        topic: (await createTopic(who, { name: 'Taken name' })).id,
        agent: (await createRepoAgent(who, { name: 'Taken', slug: 'taken-name', prompt: 'p' })).id,
      });
      const mineAlready = await made(actor.admin);
      const theirs = await made(gone);
      await file('radars', theirs.radar);
      await file('topics', theirs.topic);
      await file('agents', theirs.agent);
      await reassignWorkspaceContent(REF, gone.user.id, actor.admin.user.id);
      const slug = async (table: 'radars' | 'topics' | 'agents', id: string) =>
        must(
          (
            await db().execute<{ slug: string; owner_id: string }>(
              sql`SELECT slug, owner_id FROM ${sql.identifier(table)} WHERE id = ${id}::uuid`,
            )
          ).rows[0],
        );
      for (const kind of ['radar', 'topic', 'agent'] as const) {
        const table = `${kind}s` as const;
        const handed = await slug(table, theirs[kind]);
        expect(handed.owner_id, kind).toBe(actor.admin.user.id);
        expect(handed.slug, kind).toBe('taken-name-2');
        expect((await slug(table, mineAlready[kind])).slug, kind).toBe('taken-name');
      }
    });

    it('content is only handed to an active admin whose account is open', async () => {
      const from = await newPerson('hand-from');
      const suspended = await newPerson('hand-suspended');
      const closed = await newPerson('hand-closed');
      const left = await newPerson('hand-left');
      await setWorkspaceMembers(REF, [
        ...roster(),
        { userId: from.user.id, role: 'editor' },
        { userId: suspended.user.id, role: 'admin' },
        { userId: closed.user.id, role: 'admin' },
        { userId: left.user.id, role: 'admin' },
      ]);
      const kept = (await createRadar(from, { name: 'Handed on' })).id;
      await file('radars', kept);
      await db()
        .update(schema.users)
        .set({ state: 'suspended' })
        .where(eq(schema.users.id, suspended.user.id));
      await db()
        .execute(sql`INSERT INTO account_closure_requests (id, user_id, confirmed_session_id, billing_snapshot)
        VALUES (gen_random_uuid(), ${closed.user.id}::uuid, gen_random_uuid(), '{}'::jsonb)`);
      await setWorkspaceMembers(REF, [
        ...roster(),
        { userId: from.user.id, role: 'editor' },
        { userId: suspended.user.id, role: 'admin' },
        { userId: closed.user.id, role: 'admin' },
      ]);
      for (const to of [
        suspended.user.id,
        closed.user.id,
        left.user.id,
        'not-a-person',
        actor.viewer.user.id,
      ])
        await expect(reassignWorkspaceContent(REF, from.user.id, to), to).rejects.toMatchObject({
          status: 400,
        });
      const [unmoved] = await db().select().from(schema.radars).where(eq(schema.radars.id, kept));
      expect(unmoved?.ownerId).toBe(from.user.id);
      await reassignWorkspaceContent(REF, from.user.id, actor.admin.user.id);
    });

    it('an id that is not a uuid is unknown, and the rest of the sync still applies', async () => {
      const result = await setWorkspaceMembers(REF, [
        ...roster().filter((m) => m.userId !== actor.viewer.user.id),
        { userId: 'not-a-uuid', role: 'editor' },
        { userId: '', role: 'viewer' },
      ]);
      expect(result.unknown.sort()).toEqual(['', 'not-a-uuid']);
      await expect(requireRadar(radar, actor.viewer, 'read')).rejects.toMatchObject({
        status: 404,
      });
      await expect(requireRadar(radar, actor.other, 'write')).resolves.toBeTruthy();
      await asMembers(ROLE);
    });

    it('one person nobody knows yet does not stop the rest of a sync, or its removals', async () => {
      const stranger = randomUUID();
      const result = await setWorkspaceMembers(REF, [
        ...roster().filter((m) => m.userId !== actor.viewer.user.id),
        { userId: stranger, role: 'editor' },
      ]);
      expect(result.unknown).toEqual([stranger]);
      await expect(requireRadar(radar, actor.viewer, 'read')).rejects.toMatchObject({
        status: 404,
      });
      await expect(requireRadar(radar, actor.other, 'write')).resolves.toBeTruthy();
      await asMembers(ROLE);
      await expect(requireRadar(radar, actor.viewer, 'read')).resolves.toBeTruthy();
    });
  });
});
