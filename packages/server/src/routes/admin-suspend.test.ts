/**
 * Suspending an account (`POST /api/admin/users/:id`): never yourself, never the last active
 * admin, whatever form the id is written in, and two suspensions at once cannot each leave the
 * other as the last admin. Real Postgres, in a database of its own: the last-admin rule counts
 * every admin, so it cannot share one with other suites.
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { setAdminRole, suspendAccount } from '../auth/accounts.js';
import { createSession, SESSION_COOKIE } from '../auth/session.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import { ApiError } from '../http.js';

describe.skipIf(!process.env['DATABASE_URL'])('suspending an admin (isolated postgres)', () => {
  const database = `omr_suspend_${randomUUID().replaceAll('-', '')}`;
  let root: pg.Pool;
  let testUrl = '';
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    root = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
    await root.query(`CREATE DATABASE ${database}`);
    const url = new URL(process.env['DATABASE_URL'] ?? '');
    url.pathname = `/${database}`;
    testUrl = url.toString();
    setEnvForTesting(
      loadEnv({
        ...process.env,
        DATABASE_URL: url.toString(),
        SESSION_SECRET: 'suspend-test-secret-not-used-anywhere-else',
        NODE_ENV: 'test',
      }),
    );
    await runMigrations();
    app = createApp();
  }, 30_000);

  afterAll(async () => {
    await closeDb();
    setEnvForTesting(null);
    await root.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await root.end();
  });

  async function user(state: 'pending' | 'active' | 'suspended', isAdmin: boolean) {
    const [row] = await getDb()
      .insert(schema.users)
      .values({ email: `suspend-${randomUUID()}@example.test`, state, isAdmin })
      .returning();
    return must(row);
  }
  const cookieOf = async (u: Awaited<ReturnType<typeof user>>) =>
    `${SESSION_COOKIE}=${(await createSession(u)).token}`;
  const suspend = (cookie: string, id: string, action = 'suspend') =>
    app.request(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ action }),
    });
  const stateOf = async (id: string) =>
    (await getDb().select().from(schema.users).where(eq(schema.users.id, id)))[0]?.state;
  /** Every admin but the ones named is made an ordinary account, so a case starts from a known set. */
  async function onlyAdmins(...keep: string[]) {
    for (const row of await getDb()
      .select()
      .from(schema.users)
      .where(eq(schema.users.isAdmin, true)))
      if (!keep.includes(row.id))
        await getDb()
          .update(schema.users)
          .set({ isAdmin: false })
          .where(eq(schema.users.id, row.id));
  }
  const forms = (id: string): Array<[string, string]> => [
    ['upper-case', id.toUpperCase()],
    ['hyphen-less', id.replaceAll('-', '')],
    ['braced', `{${id}}`],
    ['braced upper-case without hyphens', `{${id.replaceAll('-', '').toUpperCase()}}`],
  ];

  it('suspends an admin while another stays active', async () => {
    const a = await user('active', true);
    const b = await user('active', true);
    await onlyAdmins(a.id, b.id);
    expect((await suspend(await cookieOf(a), b.id)).status).toBe(200);
    expect(await stateOf(b.id)).toBe('suspended');
    expect(await stateOf(a.id)).toBe('active');
  });

  it('refuses to suspend the last active admin: 409 last_admin, and nothing changes', async () => {
    const a = await user('active', true);
    await onlyAdmins(a.id);
    const err = await suspendAccount(a.id).then(
      () => null,
      (e: unknown) => e as ApiError,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect(err?.status).toBe(409);
    expect(err?.code).toBe('last_admin');
    expect(await stateOf(a.id)).toBe('active');
  });

  it('counts only active admins, and only an admin target is guarded', async () => {
    const a = await user('active', true);
    await onlyAdmins(a.id);
    // A suspended or waiting admin is not a spare: only `a` counts.
    await user('suspended', true);
    await user('pending', true);
    await expect(suspendAccount(a.id)).rejects.toMatchObject({ status: 409, code: 'last_admin' });
    // An ordinary account is suspended freely, even when it is the only admin who is left.
    const plain = await user('active', false);
    expect((await suspendAccount(plain.id))?.state).toBe('suspended');
    // A waiting account that is an admin was never counted, so it can be suspended.
    const waiting = await user('pending', true);
    expect((await suspendAccount(waiting.id))?.state).toBe('suspended');
    expect(await stateOf(a.id)).toBe('active');
  });

  it('refuses self-suspension in every spelling of the id, and the account stays active', async () => {
    const a = await user('active', true);
    const b = await user('active', true);
    await onlyAdmins(a.id, b.id);
    const cookie = await cookieOf(a);
    for (const [form, id] of [['canonical', a.id], ...forms(a.id)]) {
      const res = await suspend(cookie, id ?? '');
      expect(res.status, form).toBe(400);
      expect(await res.text(), form).toContain('cannot suspend your own account');
      expect(await stateOf(a.id), form).toBe('active');
    }
  });

  it('suspends another admin named in any spelling of the id', async () => {
    for (const form of forms(randomUUID()).map(([name]) => name)) {
      const a = await user('active', true);
      const b = await user('active', true);
      await onlyAdmins(a.id, b.id);
      const id = forms(b.id).find(([name]) => name === form)?.[1] ?? '';
      const res = await suspend(await cookieOf(a), id);
      expect(res.status, form).toBe(200);
      expect(await stateOf(b.id), form).toBe('suspended');
    }
  });

  it('reads an id that names nobody as a 404', async () => {
    const a = await user('active', true);
    await onlyAdmins(a.id);
    const cookie = await cookieOf(a);
    for (const id of ['nope', '1234', '{not-a-uuid}', randomUUID().slice(0, 30), randomUUID()])
      expect((await suspend(cookie, id)).status, id).toBe(404);
  });

  it('answers 409 busy, never waits, while another suspension holds the lock', async () => {
    const a = await user('active', true);
    const b = await user('active', true);
    const c = await user('active', true);
    await onlyAdmins(a.id, b.id, c.id);
    // Advisory locks are per database, so the holder connects to this suite's own.
    const holder = new pg.Client({ connectionString: testUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext('omr/admin/suspend'))`);
      const res = await suspend(await cookieOf(a), b.id);
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('"busy"');
      expect(await stateOf(b.id)).toBe('active');
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    expect((await suspend(await cookieOf(a), b.id)).status).toBe(200);
  });

  it('leaves exactly one active admin when the last two suspend each other at once', async () => {
    for (let round = 0; round < 12; round += 1) {
      const a = await user('active', true);
      const b = await user('active', true);
      await onlyAdmins(a.id, b.id);
      const results = await Promise.allSettled([suspendAccount(a.id), suspendAccount(b.id)]);
      expect(
        results.filter((r) => r.status === 'fulfilled'),
        `round ${round}`,
      ).toHaveLength(1);
      const refused = results.find((r) => r.status === 'rejected');
      expect((refused as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      const active = await getDb()
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.isAdmin, true), eq(schema.users.state, 'active')));
      expect(active, `round ${round}`).toHaveLength(1);
    }
  });

  describe('the admin role', () => {
    const isAdminOf = async (id: string) =>
      (await getDb().select().from(schema.users).where(eq(schema.users.id, id)))[0]?.isAdmin;

    it('an admin makes an active account an admin, and removes the role again', async () => {
      const a = await user('active', true);
      const b = await user('active', false);
      await onlyAdmins(a.id);
      const cookie = await cookieOf(a);
      const made = await suspend(cookie, b.id, 'make_admin');
      expect(made.status).toBe(200);
      expect(await made.json()).toMatchObject({ user: { id: b.id, isAdmin: true } });
      expect(await isAdminOf(b.id)).toBe(true);
      // The new admin can use the admin API at once.
      expect((await suspend(await cookieOf(b), a.id, 'remove_admin')).status).toBe(200);
      expect(await isAdminOf(a.id)).toBe(false);
      const audit = await getDb()
        .select()
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.subjectId, b.id), eq(schema.auditLog.action, 'user.make_admin')),
        );
      expect(audit).toHaveLength(1);
    });

    it('refuses anyone who is not an admin, and nothing changes', async () => {
      const a = await user('active', true);
      const plain = await user('active', false);
      await onlyAdmins(a.id);
      const cookie = await cookieOf(plain);
      expect((await suspend(cookie, plain.id, 'make_admin')).status).toBe(403);
      expect((await suspend(cookie, a.id, 'remove_admin')).status).toBe(403);
      expect(await isAdminOf(plain.id)).toBe(false);
      expect(await isAdminOf(a.id)).toBe(true);
    });

    it('never removes the last active admin, and never your own role', async () => {
      const a = await user('active', true);
      await onlyAdmins(a.id);
      const err = await setAdminRole(a.id, false).then(
        () => null,
        (e: unknown) => e as ApiError,
      );
      expect(err).toMatchObject({ status: 409, code: 'last_admin' });
      expect(err?.message).toMatch(/Make another active account an admin first/);
      expect(await isAdminOf(a.id)).toBe(true);
      const b = await user('active', true);
      const own = await suspend(await cookieOf(a), a.id, 'remove_admin');
      expect(own.status).toBe(400);
      expect(await isAdminOf(a.id)).toBe(true);
      expect(await isAdminOf(b.id)).toBe(true);
    });

    it('gives the role only to an active account', async () => {
      const a = await user('active', true);
      await onlyAdmins(a.id);
      const cookie = await cookieOf(a);
      for (const state of ['pending', 'suspended'] as const) {
        const other = await user(state, false);
        expect((await suspend(cookie, other.id, 'make_admin')).status, state).toBe(409);
        expect(await isAdminOf(other.id), state).toBe(false);
      }
    });

    it('leaves one active admin when the last two remove each other at once', async () => {
      for (let round = 0; round < 12; round += 1) {
        const a = await user('active', true);
        const b = await user('active', true);
        await onlyAdmins(a.id, b.id);
        const results = await Promise.allSettled([
          setAdminRole(a.id, false),
          setAdminRole(b.id, false),
        ]);
        expect(
          results.filter((r) => r.status === 'fulfilled'),
          `round ${round}`,
        ).toHaveLength(1);
        const active = await getDb()
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(eq(schema.users.isAdmin, true), eq(schema.users.state, 'active')));
        expect(active, `round ${round}`).toHaveLength(1);
      }
    });
  });
});
