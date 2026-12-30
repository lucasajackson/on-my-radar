/**
 * A person's decisions are made on screen, through /api. Through /mcp they are refused whatever
 * the credential: a token, the session cookie, or a session token sent as a bearer.
 */
import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { hashSecret, newApiToken, tokenPrefix } from '../auth/crypto.js';
import { createSession } from '../auth/session.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import { assertHumanDecision } from '../services/access.js';
import { createRadar } from '../services/radars.js';
import { httpTransport } from './test-client.js';

describe('assertHumanDecision', () => {
  const user = { id: 'u' } as Actor['user'];
  it('passes a person on /api and refuses the same person through /mcp', () => {
    expect(() => assertHumanDecision({ user, kind: 'user' }, 'no')).not.toThrow();
    expect(() => assertHumanDecision({ user, kind: 'user', viaCookie: true }, 'no')).not.toThrow();
    expect(() =>
      assertHumanDecision({ user, kind: 'user', viaCookie: true, invocation: 'mcp' }, 'no'),
    ).toThrow('no');
    expect(() =>
      assertHumanDecision({ user, kind: 'user', appSession: true, invocation: 'mcp' }, 'no'),
    ).toThrow('no');
    expect(() => assertHumanDecision({ user, kind: 'agent' }, 'no')).toThrow('no');
    expect(() => assertHumanDecision(null, 'no')).toThrow('no');
  });
});

describe.skipIf(!process.env['DATABASE_URL'])('human-only decisions by transport', () => {
  const database = `omr_human_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool | undefined;
  let listener: ReturnType<typeof serve> | undefined;
  let base: string;
  let owner: Actor;
  let sessionToken: string;
  let pat: string;
  let friendEmail: string;
  const clients: Client[] = [];

  async function mcpAs(authorization: Record<string, string>) {
    const client = new Client({ name: 'human-decisions', version: '1' });
    clients.push(client);
    await client.connect(
      httpTransport(new URL(`${base}/mcp`), { requestInit: { headers: authorization } }),
    );
    return client;
  }
  async function rest(
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
  ) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? null : JSON.stringify(body),
    });
    await res.body?.cancel();
    return { status: res.status };
  }
  const cookie = () => ({ cookie: `omr_session=${sessionToken}` });
  const role = async (radarId: string, email: string) => {
    const rows = await getDb()
      .select({ role: schema.radarMembers.role, email: schema.users.email })
      .from(schema.radarMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.radarMembers.userId))
      .where(eq(schema.radarMembers.radarId, radarId));
    return rows.find((r) => r.email === email)?.role ?? null;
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
        SESSION_SECRET: 'human-decisions-synthetic-session-secret',
        PUBLIC_URL: 'http://localhost:3500',
      }),
    );
    await runMigrations();
    friendEmail = `friend-${randomUUID()}@example.test`;
    const [user] = await getDb()
      .insert(schema.users)
      .values([
        { name: 'Owner', email: `owner-${randomUUID()}@example.test`, state: 'active' as const },
        { name: 'Friend', email: friendEmail, state: 'active' as const },
      ])
      .returning();
    owner = { user: must(user), kind: 'user' };
    sessionToken = (await createSession(owner.user)).token;
    pat = newApiToken();
    await getDb()
      .insert(schema.apiTokens)
      .values({
        userId: owner.user.id,
        name: 'human-decisions',
        prefix: tokenPrefix(pat),
        tokenHash: hashSecret(pat),
        scope: 'radars:read radars:write radars:manage',
      });
    listener = serve({ fetch: createApp().fetch, port: 0 });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener');
    base = `http://127.0.0.1:${address.port}`;
  }, 30_000);

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.close()));
    if (listener) await new Promise<void>((resolve) => must(listener).close(() => resolve()));
    await closeDb();
    setEnvForTesting(null);
    if (admin) {
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    }
  });

  it('refuses handing a radar over through /mcp with a token, the cookie or a session bearer', async () => {
    const radar = await createRadar(owner, { name: `Handover ${randomUUID()}` });
    for (const headers of [
      { authorization: `Bearer ${pat}` },
      cookie(),
      { authorization: `Bearer ${sessionToken}` },
    ]) {
      const client = await mcpAs(headers);
      const result = await client.callTool({
        name: 'share_radar',
        arguments: { radarId: radar.id, email: friendEmail, role: 'owner' },
      });
      expect(result.isError, JSON.stringify(headers)).toBe(true);
      expect(await role(radar.id, friendEmail)).toBeNull();
    }
    // A reversible share is still a connection's to make.
    const viewer = await (
      await mcpAs(cookie())
    ).callTool({
      name: 'share_radar',
      arguments: { radarId: radar.id, email: friendEmail, role: 'viewer' },
    });
    expect(viewer.isError).toBeFalsy();
    expect(await role(radar.id, friendEmail)).toBe('viewer');
  });

  it('lets the person hand the radar over on screen', async () => {
    const radar = await createRadar(owner, { name: `On screen ${randomUUID()}` });
    const shared = await rest(
      'POST',
      `/radars/${radar.id}/members`,
      { email: friendEmail, role: 'owner' },
      cookie(),
    );
    expect(shared.status).toBe(201);
    expect(await role(radar.id, friendEmail)).toBe('owner');
  });

  it('clears the notification badge for the person on screen, never for a token', async () => {
    expect(
      (await rest('POST', '/notifications/seen', {}, { authorization: `Bearer ${pat}` })).status,
    ).toBe(403);
    expect((await rest('POST', '/notifications/seen', {}, cookie())).status).toBe(200);
  });
});
