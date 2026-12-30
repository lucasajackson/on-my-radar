/**
 * The document served at `/r/<slug>` carries the radar's title and description only when a
 * stranger may open the radar: the same access decision the public read makes.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { closeDb, getDb, schema } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { loadEnv, setEnvForTesting } from './env.js';
import { must } from './errors.js';

describe.skipIf(!process.env['DATABASE_URL'])('public radar page tags (isolated postgres)', () => {
  const database = `omr_public_meta_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let dist: string;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(must(process.env['DATABASE_URL']));
    url.pathname = `/${database}`;
    dist = await mkdtemp(join(tmpdir(), 'omr-public-meta-'));
    await writeFile(
      join(dist, 'index.html'),
      '<!doctype html><html><head><title>On My Radar</title></head><body></body></html>',
    );
    setEnvForTesting(
      loadEnv({
        ...process.env,
        DATABASE_URL: url.toString(),
        SESSION_SECRET: 'public-meta-test-secret-not-used-anywhere-else',
        UI_DIST_DIR: dist,
      }),
    );
    await runMigrations();
  }, 60_000);

  afterAll(async () => {
    await closeDb();
    setEnvForTesting(null);
    await rm(dist, { recursive: true, force: true });
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  const publicRadar = async (name: string) => {
    const [owner] = await getDb()
      .insert(schema.users)
      .values({ email: `meta-${randomUUID()}@example.test`, state: 'active' })
      .returning();
    const slug = `pub${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await getDb()
      .insert(schema.radars)
      .values({
        ownerId: must(owner).id,
        name,
        slug: `s-${slug}`,
        tagline: `${name} tagline`,
        visibility: 'public',
        publicSlug: slug,
      });
    return { ownerId: must(owner).id, slug };
  };
  const page = async (slug: string) => (await createApp().request(`/r/${slug}`)).text();

  it('names a public radar in the page it serves', async () => {
    const { slug } = await publicRadar('Open notes');
    expect(await page(slug)).toContain(
      '<meta property="og:title" content="Open notes · On My Radar">',
    );
  });

  it('names nothing once the owner’s account is closed', async () => {
    const { ownerId, slug } = await publicRadar('Closed notes');
    await getDb().insert(schema.accountClosureRequests).values({
      id: randomUUID(),
      userId: ownerId,
      confirmedSessionId: randomUUID(),
      billingSnapshot: {},
    });
    const html = await page(slug);
    expect(html).not.toContain('Closed notes');
    expect(html).toContain('<title>On My Radar</title>');
  });
});
