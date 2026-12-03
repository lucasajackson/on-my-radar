/** The native sign-in handoff (`HANDOFF`): an extension's sign-in ends with a code an app trades once. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HANDOFF } from '@onmyradar/contract';
import { getDb, schema } from '../db/client.js';
import { installExtensions } from '../extensions/install.js';
import type { AppEnv } from '../http.js';
import { signInWithIdentity } from '../routes/auth.js';
import { hashSecret } from './crypto.js';
import { cookieOf, json, startAuthApp } from './auth-test-kit.js';

const onSession = vi.fn(async () => {});
/** A sign-in method that vouches for whoever the query names, native when it carries a client. */
const method = new Hono<AppEnv>().get('/go', (c) => {
  const client = c.req.query('client') as 'ios' | undefined;
  const challenge = c.req.query('challenge') ?? '';
  return signInWithIdentity(
    c,
    'test-idp',
    {
      subject: c.req.query('sub') ?? '',
      issuer: 'https://idp.test',
      email: c.req.query('email') ?? '',
      emailVerified: true,
      name: null,
      avatarUrl: null,
    },
    '/',
    onSession,
    client ? { client, challenge } : undefined,
  );
});

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

describe.skipIf(!process.env['DATABASE_URL'])('native sign-in handoff (isolated postgres)', () => {
  let kit: Awaited<ReturnType<typeof startAuthApp>>;
  beforeAll(async () => {
    installExtensions([
      { name: 'idp', loginMethods: [{ id: 'test-idp', label: 'IdP', router: method }] },
    ]);
    kit = await startAuthApp({ PUBLIC_URL: 'http://localhost:3500' });
  }, 30_000);
  afterAll(async () => {
    await kit.stop();
    installExtensions([]);
  });

  /** A native sign-in for a new person: the redirect, and the code it carries. */
  async function nativeSignIn(challenge: string, client = 'ios') {
    onSession.mockClear();
    const email = `handoff-${randomUUID()}@example.test`;
    const query = new URLSearchParams({ sub: randomUUID(), email, client, challenge });
    const res = await kit.app.request(`/api/auth/test-idp/go?${query.toString()}`);
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost:3500');
    return { res, location, email, code: location.searchParams.get('handoff') ?? '' };
  }
  const trade = (body: Record<string, unknown>) =>
    kit.app.request('/api/auth/handoff', {
      method: 'POST',
      headers: json,
      body: JSON.stringify(body),
    });

  it('ends a native sign-in on the handoff path with a code, and opens no browser session', async () => {
    const { verifier, challenge } = pkce();
    const { res, location, email, code } = await nativeSignIn(challenge);
    expect(res.status).toBe(302);
    expect(location.pathname).toBe(HANDOFF.path);
    expect(code.length).toBeGreaterThanOrEqual(43);
    expect(cookieOf(res, 'omr_session')).toBeUndefined();
    expect(onSession).not.toHaveBeenCalled();
    const [user] = await getDb().select().from(schema.users).where(eq(schema.users.email, email));
    const sessions = await getDb()
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, user?.id ?? ''));
    expect(sessions).toEqual([]);
    // Stored as its HMAC, never as the code.
    const [row] = await getDb().select().from(schema.handoffCodes);
    expect(row?.codeHash).toBe(hashSecret(code));
    expect(JSON.stringify(row)).not.toContain(code);

    const traded = await trade({ code, verifier, client: 'ios', label: 'Test iPhone' });
    expect(traded.status).toBe(200);
    expect(cookieOf(traded, 'omr_session')).toBeUndefined();
    const body = (await traded.json()) as { user: { email: string }; session: { token: string } };
    expect(body.user.email).toBe(email);
    expect(body.session.token).toMatch(/^omr_s_/);
    const me = await kit.app.request('/api/auth/session', {
      headers: { authorization: `Bearer ${body.session.token}` },
    });
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe(email);
    const [session] = await getDb()
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, user?.id ?? ''));
    expect(session).toMatchObject({ client: 'ios', label: 'Test iPhone' });

    // Single use.
    expect((await trade({ code, verifier, client: 'ios' })).status).toBe(401);
  });

  it('spends a code on a wrong verifier or client, so the right one cannot follow', async () => {
    for (const wrong of [{ verifier: pkce().verifier }, { client: 'android' }]) {
      const { verifier, challenge } = pkce();
      const { code } = await nativeSignIn(challenge);
      expect((await trade({ code, verifier, client: 'ios', ...wrong })).status).toBe(401);
      expect((await trade({ code, verifier, client: 'ios' })).status).toBe(401);
    }
  });

  it('refuses an expired code and a code it never issued', async () => {
    const { verifier, challenge } = pkce();
    const { code } = await nativeSignIn(challenge);
    await getDb()
      .update(schema.handoffCodes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.handoffCodes.codeHash, hashSecret(code)));
    expect((await trade({ code, verifier, client: 'ios' })).status).toBe(401);
    expect((await trade({ code: 'x'.repeat(43), verifier, client: 'ios' })).status).toBe(401);
  });

  it('refuses a malformed trade: a web client, or a verifier too short to be one', async () => {
    const { verifier, challenge } = pkce();
    const { code } = await nativeSignIn(challenge);
    expect((await trade({ code, verifier, client: 'web' })).status).toBe(400);
    expect((await trade({ code, verifier: 'short', client: 'ios' })).status).toBe(400);
    // Neither attempt reached the code.
    expect((await trade({ code, verifier, client: 'ios' })).status).toBe(200);
  });

  it('leaves the browser sign-in as it was: a cookie and the session hook', async () => {
    onSession.mockClear();
    const query = new URLSearchParams({
      sub: randomUUID(),
      email: `web-${randomUUID()}@example.test`,
    });
    const res = await kit.app.request(`/api/auth/test-idp/go?${query.toString()}`);
    expect(res.headers.get('location')).toBe('/');
    expect(cookieOf(res, 'omr_session')).toBeTruthy();
    expect(onSession).toHaveBeenCalledOnce();
  });
});
