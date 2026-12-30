/**
 * The emails a share sends: one per change, and no more than the person's budget.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import type * as OutboxModule from './outbox.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import type { Actor } from '../http.js';
import { must } from '../errors.js';
import { createRadar, shareRadar } from './radars.js';
import { createTopic, shareTopic } from './topics.js';
import { SHARE_MAIL_BUDGET } from './invites.js';
import { purgeIdleBuckets, resetTokenBucketsForTesting } from './token-bucket.js';

// Queued mail stays in the outbox where the test can count it.
vi.mock('./outbox.js', async (original) => ({
  ...(await original<typeof OutboxModule>()),
  drainOne: async () => undefined,
}));
process.env['SESSION_SECRET'] ??= 'share-mail-test-secret-not-used-in-production';

describe.skipIf(!process.env['DATABASE_URL'])('share emails (real PostgreSQL)', () => {
  const database = `omr_share_mail_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let url: URL;
  const useLimits = (on: boolean) =>
    setEnvForTesting(
      loadEnv({
        ...process.env,
        DATABASE_URL: url.toString(),
        RATE_LIMIT_ENABLED: on ? 'true' : 'false',
        RATE_LIMIT_LEASE: '5',
      }),
    );

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
    await admin.query(`CREATE DATABASE ${database}`);
    url = new URL(must(process.env['DATABASE_URL']));
    url.pathname = `/${database}`;
    useLimits(false);
    await runMigrations();
  }, 30_000);
  beforeEach(() => {
    useLimits(false);
    resetTokenBucketsForTesting();
  });
  afterAll(async () => {
    await closeDb();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  async function person(label: string): Promise<Actor> {
    const [user] = await getDb()
      .insert(schema.users)
      .values({ email: `${label}-${randomUUID()}@example.test`, name: label, state: 'active' })
      .returning();
    return { user: must(user), kind: 'user' };
  }
  async function mailTo(address: string): Promise<number> {
    const [row] = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.outbox)
      .where(
        and(eq(schema.outbox.kind, 'email'), sql`${schema.outbox.payload}->>'to' = ${address}`),
      );
    return must(row).count;
  }
  const address = (label: string) => `${label}-${randomUUID()}@example.test`;

  it('emails a pending invitation once per role, on a radar and on an array', async () => {
    const owner = await person('owner');
    const radar = await createRadar(owner, { name: 'Plans' });
    const guest = address('guest');
    expect(await shareRadar(owner, radar.id, guest, 'viewer')).toMatchObject({ emailed: true });
    // The caller is told, so it does not say an email went out.
    expect(await shareRadar(owner, radar.id, guest, 'viewer')).toMatchObject({ emailed: false });
    expect(await mailTo(guest)).toBe(1);
    expect(await shareRadar(owner, radar.id, guest, 'editor')).toMatchObject({ emailed: true });
    expect(await mailTo(guest)).toBe(2);

    const topic = await createTopic(owner, { name: 'Group' });
    const other = address('other');
    await shareTopic(owner, topic.id, other, 'viewer');
    await shareTopic(owner, topic.id, other, 'viewer');
    expect(await mailTo(other)).toBe(1);
    await shareTopic(owner, topic.id, other, 'editor');
    expect(await mailTo(other)).toBe(2);
  });

  it("stops one person's share emails at the budget, and writes nothing when it does", async () => {
    useLimits(true);
    const owner = await person('busy');
    const radar = await createRadar(owner, { name: 'Many' });
    for (let i = 0; i < SHARE_MAIL_BUDGET.burst; i++)
      await shareRadar(owner, radar.id, address(`invitee${i}`), 'viewer');

    const refused = address('refused');
    await expect(shareRadar(owner, radar.id, refused, 'viewer')).rejects.toMatchObject({
      status: 429,
    });
    const topic = await createTopic(owner, { name: 'Also many' });
    await expect(shareTopic(owner, topic.id, refused, 'viewer')).rejects.toMatchObject({
      status: 429,
    });
    const member = await person('member');
    await expect(shareRadar(owner, radar.id, member.user.email, 'viewer')).rejects.toMatchObject({
      status: 429,
    });
    expect(await mailTo(refused)).toBe(0);
    const invites = await getDb()
      .select()
      .from(schema.radarInvites)
      .where(eq(schema.radarInvites.email, refused));
    expect(invites).toEqual([]);
    const memberships = await getDb()
      .select()
      .from(schema.radarMembers)
      .where(eq(schema.radarMembers.userId, member.user.id));
    expect(memberships).toEqual([]);

    // Somebody else's budget is their own.
    const neighbour = await person('neighbour');
    const theirs = await createRadar(neighbour, { name: 'Theirs' });
    await shareRadar(neighbour, theirs.id, refused, 'viewer');
    expect(await mailTo(refused)).toBe(1);
  });

  it('sends a pending invitation again at the same role once it is an hour old', async () => {
    const owner = await person('resend');
    const radar = await createRadar(owner, { name: 'Resend' });
    const topic = await createTopic(owner, { name: 'Resend group' });
    const guest = address('resend-guest');
    await shareRadar(owner, radar.id, guest, 'viewer');
    await shareTopic(owner, topic.id, guest, 'viewer');
    const age = (minutes: number) =>
      Promise.all([
        getDb()
          .update(schema.radarInvites)
          .set({ createdAt: new Date(Date.now() - minutes * 60_000) })
          .where(eq(schema.radarInvites.email, guest)),
        getDb()
          .update(schema.topicInvites)
          .set({ createdAt: new Date(Date.now() - minutes * 60_000) })
          .where(eq(schema.topicInvites.email, guest)),
      ]);

    await age(59);
    expect(await shareRadar(owner, radar.id, guest, 'viewer')).toMatchObject({ emailed: false });
    await shareTopic(owner, topic.id, guest, 'viewer');
    expect(await mailTo(guest)).toBe(2);

    await age(61);
    expect(await shareRadar(owner, radar.id, guest, 'viewer')).toMatchObject({ emailed: true });
    await shareTopic(owner, topic.id, guest, 'viewer');
    expect(await mailTo(guest)).toBe(4);
  });

  it('refills a person’s share emails by the day, and the idle sweep keeps that bucket', async () => {
    useLimits(true);
    const owner = await person('daily');
    const radar = await createRadar(owner, { name: 'Daily' });
    for (let i = 0; i < SHARE_MAIL_BUDGET.burst; i++)
      await shareRadar(owner, radar.id, address(`day${i}`), 'viewer');
    const key = `daily:share-mail:${owner.user.id}`;
    const rewind = (interval: string) =>
      getDb().execute(
        sql`UPDATE rate_limit_buckets SET refilled_at = refilled_at - ${interval}::interval WHERE key = ${key}`,
      );

    // An hour later the bucket holds under three: two more emails, then a refusal.
    await rewind('1 hour');
    resetTokenBucketsForTesting();
    await shareRadar(owner, radar.id, address('hour1'), 'viewer');
    await shareRadar(owner, radar.id, address('hour2'), 'viewer');
    await expect(shareRadar(owner, radar.id, address('hour3'), 'viewer')).rejects.toMatchObject({
      status: 429,
    });

    await rewind('2 hours');
    await purgeIdleBuckets();
    const kept = await getDb().execute(sql`SELECT 1 FROM rate_limit_buckets WHERE key = ${key}`);
    expect(kept.rows).toHaveLength(1);
    await rewind('1 day');
    await purgeIdleBuckets();
    const gone = await getDb().execute(sql`SELECT 1 FROM rate_limit_buckets WHERE key = ${key}`);
    expect(gone.rows).toHaveLength(0);
  });

  it('charges one token per email, however far apart the shares are', async () => {
    useLimits(true);
    const owner = await person('spaced');
    const radar = await createRadar(owner, { name: 'Spaced' });
    // Each share comes after a replica's lease of tokens has gone.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      for (let i = 0; i < SHARE_MAIL_BUDGET.burst; i++) {
        vi.setSystemTime(Date.now() + 6_000);
        await shareRadar(owner, radar.id, address(`spaced${i}`), 'viewer');
      }
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        shareRadar(owner, radar.id, address('spaced-over'), 'viewer'),
      ).rejects.toMatchObject({ status: 429 });
    } finally {
      vi.useRealTimers();
    }
    // About 21 minutes refills one token at 70 a day.
    await getDb().execute(
      sql`UPDATE rate_limit_buckets SET refilled_at = refilled_at - interval '21 minutes' WHERE key = ${`daily:share-mail:${owner.user.id}`}`,
    );
    resetTokenBucketsForTesting();
    const later = address('spaced-later');
    await shareRadar(owner, radar.id, later, 'viewer');
    expect(await mailTo(later)).toBe(1);
  });

  it('charges only the shares that send an email', async () => {
    useLimits(true);
    const owner = await person('careful');
    const radar = await createRadar(owner, { name: 'Roles' });
    const member = await person('member');
    await shareRadar(owner, radar.id, member.user.email, 'viewer');
    const guest = address('guest');
    await shareRadar(owner, radar.id, guest, 'viewer');
    // Role changes of a member, and repeats of a pending invitation, send nothing.
    for (let i = 0; i < SHARE_MAIL_BUDGET.burst; i++) {
      await shareRadar(owner, radar.id, member.user.email, i % 2 ? 'viewer' : 'editor');
      await shareRadar(owner, radar.id, guest, 'viewer');
    }
    expect(await mailTo(member.user.email)).toBe(1);
    expect(await mailTo(guest)).toBe(1);
  });
});
