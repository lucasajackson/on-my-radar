/**
 * Upload tickets that were never attached are counted, and nothing is removed: a ticket counts
 * only when it is more than 7 days old and no attachment, captured email or capture in flight
 * refers to its object. Real Postgres, in a database of its own, because the count is global.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import type * as StorageModule from './storage.js';

const deleted: string[][] = [];
vi.mock('./storage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof StorageModule>()),
  deleteObjects: (keys: string[]) => {
    deleted.push(keys);
    return Promise.resolve();
  },
}));

const { countAbandonedUploads } = await import('./attachment-access.js');
const { createRadar } = await import('./radars.js');
const { createBlip } = await import('./blips.js');

describe.skipIf(!process.env['DATABASE_URL'])('abandoned upload tickets', () => {
  const database = `omr_uploads_${randomUUID().replaceAll('-', '')}`;
  let root: pg.Pool;
  let actor: Actor;
  let radarId: string;
  let blipId: string;

  beforeAll(async () => {
    root = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
    await root.query(`CREATE DATABASE ${database}`);
    const url = new URL(process.env['DATABASE_URL'] ?? '');
    url.pathname = `/${database}`;
    setEnvForTesting(
      loadEnv({
        ...process.env,
        DATABASE_URL: url.toString(),
        SESSION_SECRET: 'uploads-test-secret-not-used-anywhere-else',
        NODE_ENV: 'test',
      }),
    );
    await runMigrations();
    const [user] = await getDb()
      .insert(schema.users)
      .values({ email: `uploads-${randomUUID()}@example.test`, state: 'active' })
      .returning();
    actor = { user: must(user), kind: 'user' };
    radarId = (await createRadar(actor, { name: 'Uploads' })).id;
    blipId = (await createBlip(actor, radarId, { body: 'holds an attachment' })).id;
  }, 60_000);

  afterAll(async () => {
    await closeDb();
    setEnvForTesting(null);
    await root.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await root.end();
  });

  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const ticket = async (createdAt: Date) => {
    const objectKey = `radars/${radarId}/${randomUUID()}/file.png`;
    await getDb()
      .insert(schema.uploadTickets)
      .values({ objectKey, radarId, userId: actor.user.id, createdAt });
    return objectKey;
  };

  it('counts only old tickets that nothing refers to, and removes nothing', async () => {
    expect(await countAbandonedUploads()).toBe(0);

    await ticket(daysAgo(8));
    await ticket(daysAgo(30));
    // Younger than a week: an upload may still be on its way.
    await ticket(daysAgo(6));
    // Attached: the ticket row stays behind when the object went in with create_blip.
    const attached = await ticket(daysAgo(40));
    await getDb().insert(schema.attachments).values({
      blipId,
      radarId,
      objectKey: attached,
      filename: 'file.png',
      contentType: 'image/png',
      size: 10,
    });
    // Referenced by a captured email, and by a capture still in flight.
    const emailed = await ticket(daysAgo(40));
    await getDb()
      .insert(schema.blipEmails)
      .values({ blipId, receivedAt: new Date(), originalKey: emailed });
    const inFlight = await ticket(daysAgo(40));
    await getDb()
      .insert(schema.emailCaptureReceipts)
      .values({
        id: randomUUID(),
        radarId,
        sender: 'someone@example.test',
        body: '',
        files: [{ key: inFlight, filename: 'file.png', contentType: 'image/png', size: 10 }],
      });

    expect(await countAbandonedUploads()).toBe(2);

    // Counting is all it does: every ticket, attachment and object is still there.
    expect(await getDb().select().from(schema.uploadTickets)).toHaveLength(6);
    expect(await getDb().select().from(schema.attachments)).toHaveLength(1);
    expect(await getDb().select().from(schema.outbox)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ kind: 'object-cleanup' })]),
    );
    expect(deleted).toEqual([]);
  });
});
