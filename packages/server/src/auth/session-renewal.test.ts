/**
 * A browser session in use renews past its halfway mark, and the browser is
 * handed the cookie again with the new lifetime.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { SESSION_TTL_DAYS } from '@onmyradar/contract';
import { createApp } from '../app.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { must } from '../errors.js';
import { createSession, SESSION_COOKIE } from './session.js';

process.env['SESSION_SECRET'] ??= 'test-only-session-secret-not-used-anywhere-else';
const DAY = 86_400_000;

describe.skipIf(!process.env['DATABASE_URL'])('browser session renewal (real postgres)', () => {
  let app: ReturnType<typeof createApp>;
  let user: typeof schema.users.$inferSelect;

  beforeAll(async () => {
    app = createApp();
    await runMigrations();
    const [row] = await getDb()
      .insert(schema.users)
      .values({ email: `renew-${Date.now()}@example.test`, state: 'active' })
      .returning();
    user = must(row);
  }, 30_000);
  afterAll(async () => {
    await closeDb();
  });

  async function sessionExpiring(inDays: number) {
    const issued = await createSession(user, { client: 'web' });
    await getDb()
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() + inDays * DAY) })
      .where(eq(schema.sessions.id, issued.id));
    return issued;
  }
  const expiry = async (id: string) =>
    must((await getDb().select().from(schema.sessions).where(eq(schema.sessions.id, id)))[0])
      .expiresAt;
  const request = (token: string) =>
    app.request('/api/radars', { headers: { cookie: `${SESSION_COOKIE}=${token}` } });

  it('renews a session past halfway and sets the cookie again', async () => {
    const issued = await sessionExpiring(SESSION_TTL_DAYS / 2 - 1);
    const res = await request(issued.token);
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=${issued.token}`);
    expect(cookie).toContain(`Max-Age=${SESSION_TTL_DAYS * 24 * 60 * 60}`);
    await vi.waitFor(async () =>
      expect((await expiry(issued.id)).getTime()).toBeGreaterThan(
        Date.now() + (SESSION_TTL_DAYS - 1) * DAY,
      ),
    );
  });

  it('renews only on API and OAuth responses, never on an asset', async () => {
    const issued = await sessionExpiring(SESSION_TTL_DAYS / 2 - 1);
    const before = await expiry(issued.id);
    const asset = await app.request('/assets/index-abc123.js', {
      headers: { cookie: `${SESSION_COOKIE}=${issued.token}` },
    });
    expect(asset.headers.get('set-cookie')).toBeNull();
    expect((await expiry(issued.id)).getTime()).toBe(before.getTime());

    const api = await request(issued.token);
    expect(api.headers.get('set-cookie') ?? '').toContain(`${SESSION_COOKIE}=${issued.token}`);
  });

  it('leaves a session short of halfway, and its cookie, alone', async () => {
    const issued = await sessionExpiring(SESSION_TTL_DAYS / 2 + 1);
    const before = await expiry(issued.id);
    const res = await request(issued.token);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await expiry(issued.id)).getTime()).toBe(before.getTime());
  });
});
