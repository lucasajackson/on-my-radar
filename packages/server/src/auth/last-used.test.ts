import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { must } from '../errors.js';
import { touchLastSeen } from './accounts.js';
import { resolveBearerToken } from './bearer.js';
import { hashSecret, newApiToken } from './crypto.js';
import { createSession, resolveSession } from './session.js';

const hasDatabase = Boolean(process.env['DATABASE_URL']);
process.env['SESSION_SECRET'] ??= 'test-only-session-secret-not-used-anywhere-else';

describe.skipIf(!hasDatabase)('last_used_at on bearer requests', () => {
  let tokenId: string;
  let token: string;
  beforeAll(async () => {
    await runMigrations();
    const user = must(
      (
        await getDb()
          .insert(schema.users)
          .values({ email: `lastused-${randomUUID()}@example.test`, state: 'active' })
          .returning()
      )[0],
    );
    token = newApiToken();
    tokenId = must(
      (
        await getDb()
          .insert(schema.apiTokens)
          .values({
            userId: user.id,
            name: 'pat',
            prefix: token.slice(0, 14),
            tokenHash: hashSecret(token),
          })
          .returning()
      )[0],
    ).id;
  }, 30_000);
  afterAll(closeDb);

  const lastUsed = async () =>
    must(
      (
        await getDb()
          .select({ at: schema.apiTokens.lastUsedAt })
          .from(schema.apiTokens)
          .where(eq(schema.apiTokens.id, tokenId))
      )[0],
    ).at;
  const settle = () => new Promise((r) => setTimeout(r, 150));

  it('writes on first use, not again inside a minute, and again once it is a minute old', async () => {
    expect(await lastUsed()).toBeNull();
    await resolveBearerToken(token);
    await settle();
    const first = must(await lastUsed());
    await new Promise((r) => setTimeout(r, 30));
    for (let i = 0; i < 5; i++) await resolveBearerToken(token);
    await settle();
    expect(must(await lastUsed()).getTime()).toBe(first.getTime());

    const old = new Date(Date.now() - 120_000);
    await getDb()
      .update(schema.apiTokens)
      .set({ lastUsedAt: old })
      .where(eq(schema.apiTokens.id, tokenId));
    await resolveBearerToken(token);
    await settle();
    expect(must(await lastUsed()).getTime()).toBeGreaterThan(old.getTime() + 100_000);
  });
});

describe.skipIf(!hasDatabase)('last_seen_at', () => {
  it('a refused update is not a rejection: nobody awaits it, and one would stop the server', async () => {
    await expect(touchLastSeen('not-a-uuid')).resolves.toBeUndefined();
  });
});

describe.skipIf(!hasDatabase)('last_used_at on session requests', () => {
  let sessionId: string;
  let token: string;
  beforeAll(async () => {
    await runMigrations();
    const user = must(
      (
        await getDb()
          .insert(schema.users)
          .values({ email: `lastused-session-${randomUUID()}@example.test`, state: 'active' })
          .returning()
      )[0],
    );
    ({ id: sessionId, token } = await createSession(user));
  }, 30_000);

  const read = async () =>
    must(
      (
        await getDb()
          .select({ at: schema.sessions.lastUsedAt, expiresAt: schema.sessions.expiresAt })
          .from(schema.sessions)
          .where(eq(schema.sessions.id, sessionId))
      )[0],
    );
  const settle = () => new Promise((r) => setTimeout(r, 150));
  const setRow = (values: { lastUsedAt?: Date; expiresAt?: Date }) =>
    getDb().update(schema.sessions).set(values).where(eq(schema.sessions.id, sessionId));

  it('writes once a minute, not on every request', async () => {
    const recent = new Date(Date.now() - 10_000);
    await setRow({ lastUsedAt: recent });
    for (let i = 0; i < 5; i++) expect(await resolveSession(token)).not.toBeNull();
    await settle();
    expect((await read()).at.getTime()).toBe(recent.getTime());

    const old = new Date(Date.now() - 120_000);
    await setRow({ lastUsedAt: old });
    await resolveSession(token);
    await settle();
    expect((await read()).at.getTime()).toBeGreaterThan(old.getTime() + 100_000);
  });

  it('still renews a session past its halfway mark, even inside the minute', async () => {
    const recent = new Date(Date.now() - 10_000);
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await setRow({ lastUsedAt: recent, expiresAt: soon });
    const resolved = must(await resolveSession(token));
    expect(resolved.renewed).toBe(true);
    await settle();
    expect((await read()).expiresAt.getTime()).toBeGreaterThan(
      soon.getTime() + 24 * 60 * 60 * 1000,
    );
  });
});
