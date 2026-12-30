/**
 * `readersOfRadars` against the radar lookup itself: the people it returns for a set of radars
 * are exactly the active, open accounts whose own `getRadarAccess` holds a grant on one of them,
 * in id order. Every kind of grant is here (owner, direct member, cascading array), with the
 * cases that must not count (a plain array, an array holding another owner's radar, a public
 * link, a suspended, pending or closing account, a closing owner).
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import { getRadarAccess, readersOfRadars } from './access.js';
import { createRadar, setVisibility } from './radars.js';
import { createTopic, setCascade } from './topics.js';

type UserRow = typeof schema.users.$inferSelect;

describe.skipIf(!process.env['DATABASE_URL'])('readersOfRadars', () => {
  const database = `omr_readers_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool | undefined;
  const people: Record<string, UserRow> = {};
  const radars: Record<string, string> = {};
  const actor = (name: string): Actor => ({ user: must(people[name]), kind: 'user' });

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
        SESSION_SECRET: 'readers-synthetic-session-secret-000',
      }),
    );
    await runMigrations();

    const states: Record<string, 'active' | 'suspended' | 'pending'> = {
      ann: 'active',
      ben: 'active',
      cat: 'active',
      dan: 'active',
      eve: 'suspended',
      fay: 'active',
      gus: 'active',
      hal: 'pending',
      ivy: 'active',
      jon: 'active',
    };
    for (const [name, state] of Object.entries(states)) {
      const [row] = await getDb()
        .insert(schema.users)
        .values({ name, email: `${name}-${randomUUID()}@example.test`, state })
        .returning();
      people[name] = must(row);
    }

    // ann owns four radars; ivy owns one and is closing her account.
    for (const name of ['shared', 'cascaded', 'plain', 'public']) {
      radars[name] = (await createRadar(actor('ann'), { name: `${name} ${randomUUID()}` })).id;
    }
    radars['ivys'] = (await createRadar(actor('ivy'), { name: `ivys ${randomUUID()}` })).id;
    radars['bens'] = (await createRadar(actor('ben'), { name: `bens ${randomUUID()}` })).id;
    await setVisibility(actor('ann'), must(radars['public']), 'public');

    const member = async (radar: string, name: string, role: 'viewer' | 'editor' = 'viewer') =>
      getDb()
        .insert(schema.radarMembers)
        .values({ radarId: must(radars[radar]), userId: must(people[name]).id, role });
    await member('shared', 'ben');
    await member('shared', 'eve'); // suspended
    await member('shared', 'hal'); // pending
    await member('shared', 'fay', 'editor'); // closing, below
    await member('ivys', 'jon'); // the owner is closing

    // A cascading array of ann's holding "cascaded" and ben's radar (another owner's: no grant).
    const cascade = await createTopic(actor('ann'), { name: `cascade ${randomUUID()}` });
    await setCascade(actor('ann'), cascade.id, true);
    // A plain array grants the grouping only.
    const plain = await createTopic(actor('ann'), { name: `plain ${randomUUID()}` });
    for (const [radar, topic] of [
      ['cascaded', cascade.id],
      ['bens', cascade.id],
      ['plain', plain.id],
    ] as const) {
      await getDb()
        .update(schema.radars)
        .set({ topicId: topic })
        .where(eq(schema.radars.id, must(radars[radar])));
    }
    for (const [topic, name] of [
      [cascade.id, 'cat'],
      [cascade.id, 'eve'],
      [plain.id, 'dan'],
    ] as const) {
      await getDb()
        .insert(schema.topicMembers)
        .values({ topicId: topic, userId: must(people[name]).id, role: 'viewer' });
    }

    for (const name of ['fay', 'ivy']) {
      await getDb()
        .insert(schema.accountClosureRequests)
        .values({
          id: randomUUID(),
          userId: must(people[name]).id,
          confirmedSessionId: randomUUID(),
          billingSnapshot: {},
        });
    }
  }, 60_000);

  afterAll(async () => {
    await closeDb();
    setEnvForTesting(null);
    if (admin) {
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    }
  });

  /** Who the radar lookup says can read any of these radars by a grant of their own. */
  async function expected(ids: string[]): Promise<string[]> {
    const open = new Set(
      (
        await getDb()
          .select({ id: schema.accountClosureRequests.userId })
          .from(schema.accountClosureRequests)
      ).map((r) => r.id),
    );
    const out: string[] = [];
    for (const person of Object.values(people)) {
      if (person.state !== 'active' || open.has(person.id)) continue;
      for (const id of ids) {
        const access = await getRadarAccess(id, { user: person, kind: 'user' });
        if (access && access.role !== null && !open.has(access.radar.ownerId)) {
          out.push(person.id);
          break;
        }
      }
    }
    return out.sort();
  }

  const named = (ids: string[]) =>
    ids.map((id) => Object.entries(people).find(([, p]) => p.id === id)?.[0]).sort();

  it('matches the radar lookup for each radar, and in id order', async () => {
    const want: Record<string, string[]> = {
      shared: ['ann', 'ben'],
      cascaded: ['ann', 'cat'],
      plain: ['ann'],
      public: ['ann'],
      ivys: [],
      bens: ['ben'],
    };
    for (const [name, id] of Object.entries(radars)) {
      const got = (await readersOfRadars([id])).map((r) => r.id);
      expect(got, name).toEqual(await expected([id]));
      expect(named(got), name).toEqual(want[name]);
    }
  });

  it('answers a set of radars with each reader once', async () => {
    const ids = Object.values(radars);
    const got = await readersOfRadars(ids);
    expect(got.map((r) => r.id)).toEqual(await expected(ids));
    expect(named(got.map((r) => r.id))).toEqual(['ann', 'ben', 'cat']);
    const ann = must(people['ann']);
    expect(got.find((r) => r.id === ann.id)).toEqual({
      id: ann.id,
      name: ann.name,
      email: ann.email,
    });
    expect(await readersOfRadars([])).toEqual([]);
  });
});
