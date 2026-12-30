/**
 * Mail and notification delivery hold no database connection while they wait
 * on a provider, and one event starts only a few deliveries itself.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import type * as OutboxModule from './outbox.js';

const kicked = vi.hoisted(() => ({ kinds: [] as string[] }));
vi.mock('./outbox.js', async (original) => {
  const real = await original<typeof OutboxModule>();
  const { getDb, schema } = await import('../db/client.js');
  return {
    ...real,
    // Events fan out for real; the deliveries they kick are only counted.
    drainOne: async (id: string) => {
      const [job] = await getDb()
        .select({ kind: schema.outbox.kind })
        .from(schema.outbox)
        .where(eq(schema.outbox.id, id));
      if (job?.kind === 'notification-event') return real.drainOne(id);
      kicked.kinds.push(job?.kind ?? 'gone');
    },
  };
});

const { closeDb, getDb, schema } = await import('../db/client.js');
const { runMigrations } = await import('../db/migrate.js');
const { loadEnv, setEnvForTesting } = await import('../env.js');
const { must } = await import('../errors.js');
const { withOpenRecipient } = await import('./account-lifecycle.js');
const { createRadar } = await import('./radars.js');
const { createBlip } = await import('./blips.js');
const { INLINE_DELIVERY_KICKS } = await import('./notifications.js');

process.env['SESSION_SECRET'] ??= 'delivery-kicks-test-secret-not-used-in-production';

describe.skipIf(!process.env['DATABASE_URL'])('delivery (real PostgreSQL)', () => {
  const database = `omr_delivery_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let url: URL;
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
    await admin.query(`CREATE DATABASE ${database}`);
    url = new URL(must(process.env['DATABASE_URL']));
    url.pathname = `/${database}`;
    setEnvForTesting(loadEnv({ ...process.env, DATABASE_URL: url.toString() }));
    await runMigrations();
  }, 30_000);
  beforeEach(() => {
    kicked.kinds.length = 0;
  });
  afterAll(async () => {
    await closeDb();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  async function person(label: string) {
    const [user] = await getDb()
      .insert(schema.users)
      .values({ email: `${label}-${randomUUID()}@example.test`, name: label, state: 'active' })
      .returning();
    return must(user);
  }

  it('holds no lock on the recipient while the send is in flight', async () => {
    const recipient = await person('recipient');
    const other = new pg.Client({ connectionString: url.toString() });
    await other.connect();
    try {
      let sent = false;
      await withOpenRecipient(recipient.email, async () => {
        // Another connection can take the recipient's fence for itself at once.
        await other.query('BEGIN');
        await other.query(
          'SELECT user_id FROM account_lifecycle_fences WHERE user_id = $1 FOR UPDATE NOWAIT',
          [recipient.id],
        );
        await other.query('ROLLBACK');
        sent = true;
      });
      expect(sent).toBe(true);
    } finally {
      await other.end();
    }
  });

  it('sends nothing to an account that is being closed', async () => {
    const closing = await person('closing');
    await getDb().execute(
      sql`INSERT INTO account_closure_requests (id, user_id, confirmed_session_id, billing_snapshot)
        VALUES (gen_random_uuid(), ${closing.id}::uuid, gen_random_uuid(), '{}'::jsonb)`,
    );
    const send = vi.fn(async () => undefined);
    await withOpenRecipient(closing.email, send);
    expect(send).not.toHaveBeenCalled();
    const open = await person('open');
    await withOpenRecipient(open.email, send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('starts only a few deliveries of one event itself, and queues the rest', async () => {
    const owner = await person('owner');
    const radar = await createRadar({ user: owner, kind: 'user' }, { name: 'Busy radar' });
    const members = await Promise.all(Array.from({ length: 10 }, (_, i) => person(`member${i}`)));
    await getDb()
      .insert(schema.radarMembers)
      .values(members.map((m) => ({ radarId: radar.id, userId: m.id, role: 'editor' as const })));
    await getDb()
      .insert(schema.radarNotificationPrefs)
      .values(members.map((m) => ({ radarId: radar.id, userId: m.id, level: 'all' as const })));
    await createBlip({ user: owner, kind: 'user' }, radar.id, {
      body: 'Everyone hears about this',
    });

    const queued = await getDb()
      .select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(
        inArray(
          schema.notifications.userId,
          members.map((m) => m.id),
        ),
      );
    expect(queued.length).toBe(10);
    const deliveries = kicked.kinds.filter((kind) => kind === 'notification');
    expect(deliveries.length).toBe(INLINE_DELIVERY_KICKS);
    const waiting = await getDb()
      .select({ id: schema.outbox.id })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, 'notification'));
    expect(waiting.length).toBe(10);
  });
});
