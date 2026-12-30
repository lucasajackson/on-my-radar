import { randomUUID } from 'node:crypto';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { BlipDto } from '@onmyradar/contract';
import type * as PublicRequestModule from './public-request.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { createSession, SESSION_COOKIE } from '../auth/session.js';
import type { Actor } from '../http.js';
import { createApp } from '../app.js';
import { createRadar, setVisibility } from './radars.js';
import { createBlip } from './blips.js';
import { must } from '../errors.js';

const transport = vi.hoisted(() => vi.fn<typeof PublicRequestModule.publicRequest>());
vi.mock('./public-request.js', async (original) => ({
  ...(await original<typeof PublicRequestModule>()),
  publicRequest: transport,
}));
process.env['SESSION_SECRET'] ??= 'preview-image-test-secret-not-used-in-production';

/** What the image host serves, by URL. */
const host = new Map<string, { type: string; bytes: Buffer }>();

describe.skipIf(!process.env['DATABASE_URL'])('link-preview images (real PostgreSQL)', () => {
  const database = `omr_preview_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let owner: Actor;
  let ownerCookie: string;
  let strangerCookie: string;
  let privateRadarId: string;
  let publicRadarId: string;
  let slug: string;
  let png: Buffer;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(must(process.env['DATABASE_URL']));
    url.pathname = `/${database}`;
    setEnvForTesting(loadEnv({ ...process.env, DATABASE_URL: url.toString() }));
    await runMigrations();
    app = createApp();
    const person = async (name: string) =>
      must(
        (
          await getDb()
            .insert(schema.users)
            .values({ email: `${name}-${randomUUID()}@example.test`, state: 'active' })
            .returning()
        )[0],
      );
    const ownerRow = await person('owner');
    owner = { user: ownerRow, kind: 'user' };
    ownerCookie = `${SESSION_COOKIE}=${(await createSession(ownerRow)).token}`;
    strangerCookie = `${SESSION_COOKIE}=${(await createSession(await person('stranger'))).token}`;
    privateRadarId = (await createRadar(owner, { name: 'Reading' })).id;
    publicRadarId = (await createRadar(owner, { name: 'Published reading' })).id;
    slug = must((await setVisibility(owner, publicRadarId, 'public')).publicSlug);
    png = await sharp({
      create: { width: 2400, height: 1200, channels: 3, background: '#c33' },
    })
      .png()
      .toBuffer();
  }, 60_000);
  beforeEach(() => {
    host.clear();
    transport.mockReset();
    transport.mockImplementation(async (url) => {
      const served = host.get(url.toString());
      if (!served) return { status: 404, headers: {}, body: '', bytes: Buffer.alloc(0) };
      return {
        status: 200,
        headers: { 'content-type': served.type },
        body: '',
        bytes: served.bytes,
      };
    });
  });
  afterAll(async () => {
    await closeDb();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  /** A blip whose preview names `imageUrl`, as the unfurl job leaves it. */
  async function linkedBlip(radarId: string, imageUrl: string) {
    // Captured without the link, so no unfurl runs; the row is then what one leaves.
    const blip = await createBlip(owner, radarId, { body: 'worth reading' });
    await getDb()
      .update(schema.blips)
      .set({
        url: 'https://news.example/a',
        preview: {
          title: 'A story',
          description: null,
          siteName: 'news.example',
          imageUrl,
          fetchedAt: new Date().toISOString(),
        },
      })
      .where(eq(schema.blips.id, blip.id));
    return blip.id;
  }
  const get = (path: string, cookie?: string) =>
    app.request(path, { headers: cookie ? { cookie } : {} });

  it("names this server's copy of the image, never the host's URL, and fetches it once", async () => {
    host.set('https://img.example/a.png', { type: 'image/png', bytes: png });
    const id = await linkedBlip(privateRadarId, 'https://img.example/a.png');
    const { blip } = (await (await get(`/api/blips/${id}`, ownerCookie)).json()) as {
      blip: BlipDto;
    };
    const path = must(blip.preview?.imageUrl);
    expect(path).toMatch(new RegExp(`^/api/blips/${id}/preview-image\\?v=[0-9a-f]{12}$`));
    expect(JSON.stringify(blip)).not.toContain('img.example');

    const res = await get(path, ownerCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toMatch(/^private/);
    const kept = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    expect([kept.format, kept.width, kept.height]).toEqual(['webp', 1200, 600]);
    expect((await get(path, ownerCookie)).status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(must(transport.mock.calls[0])[0].toString()).toBe('https://img.example/a.png');
  });

  it('refuses the image to anyone who cannot read the blip, and fetches nothing for them', async () => {
    host.set('https://img.example/b.png', { type: 'image/png', bytes: png });
    const id = await linkedBlip(privateRadarId, 'https://img.example/b.png');
    expect((await get(`/api/blips/${id}/preview-image`, strangerCookie)).status).toBe(404);
    expect((await get(`/api/blips/${id}/preview-image`)).status).toBe(401);
    // A published radar's slug reaches only that radar's blips.
    expect((await get(`/api/public/radars/${slug}/blips/${id}/preview-image`)).status).toBe(404);
    expect(transport).not.toHaveBeenCalled();
  });

  it("serves a published radar's preview images under its public identity", async () => {
    host.set('https://img.example/c.png', { type: 'image/png', bytes: png });
    const id = await linkedBlip(publicRadarId, 'https://img.example/c.png');
    const page = (await (await get(`/api/public/radars/${slug}/blips`)).json()) as {
      items: BlipDto[];
    };
    const path = must(page.items.find((b) => b.id === id)?.preview?.imageUrl);
    expect(path).toMatch(
      new RegExp(`^/api/public/radars/${slug}/blips/${id}/preview-image\\?v=[0-9a-f]{12}$`),
    );
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    // Unpublished, the same address serves nothing.
    await setVisibility(owner, publicRadarId, 'private');
    expect((await get(path)).status).toBe(404);
    await setVisibility(owner, publicRadarId, 'public');
  });

  it('keeps only still raster images within the size limit, and does not ask again at once', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    host.set('https://img.example/d.svg', { type: 'image/png', bytes: svg });
    host.set('https://img.example/e.html', { type: 'text/html', bytes: Buffer.from('<p>no</p>') });
    host.set('https://img.example/f.png', {
      type: 'image/png',
      bytes: Buffer.alloc(5 * 1024 * 1024 + 1),
    });
    for (const source of ['d.svg', 'e.html', 'f.png']) {
      const id = await linkedBlip(privateRadarId, `https://img.example/${source}`);
      expect((await get(`/api/blips/${id}/preview-image`, ownerCookie)).status).toBe(404);
      expect((await get(`/api/blips/${id}/preview-image`, ownerCookie)).status).toBe(404);
    }
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('keeps only images within the shared decode limits: 8 megapixels, 8 bits, four channels', async () => {
    const big = await sharp({
      create: { width: 4000, height: 2100, channels: 3, background: '#3c3' },
    })
      .png()
      .toBuffer();
    const deep = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#33c' } })
      .toColourspace('rgb16')
      .png()
      .toBuffer();
    expect((await sharp(deep).metadata()).depth).toBe('ushort');
    host.set('https://img.example/big.png', { type: 'image/png', bytes: big });
    host.set('https://img.example/deep.png', { type: 'image/png', bytes: deep });
    host.set('https://img.example/ok.png', { type: 'image/png', bytes: png });
    for (const source of ['big.png', 'deep.png']) {
      const id = await linkedBlip(privateRadarId, `https://img.example/${source}`);
      expect((await get(`/api/blips/${id}/preview-image`, ownerCookie)).status).toBe(404);
    }
    const id = await linkedBlip(privateRadarId, 'https://img.example/ok.png');
    expect((await get(`/api/blips/${id}/preview-image`, ownerCookie)).status).toBe(200);
  });

  it('fetches again when the preview names a different image', async () => {
    host.set('https://img.example/g.png', { type: 'image/png', bytes: png });
    host.set('https://img.example/h.png', { type: 'image/png', bytes: png });
    const id = await linkedBlip(privateRadarId, 'https://img.example/g.png');
    const before = (await (await get(`/api/blips/${id}`, ownerCookie)).json()) as {
      blip: BlipDto;
    };
    expect((await get(must(before.blip.preview?.imageUrl), ownerCookie)).status).toBe(200);
    await getDb()
      .update(schema.blips)
      .set({
        preview: {
          ...must(before.blip.preview),
          imageUrl: 'https://img.example/h.png',
        },
      })
      .where(eq(schema.blips.id, id));
    const after = (await (await get(`/api/blips/${id}`, ownerCookie)).json()) as {
      blip: BlipDto;
    };
    expect(after.blip.preview?.imageUrl).not.toBe(before.blip.preview?.imageUrl);
    expect((await get(must(after.blip.preview?.imageUrl), ownerCookie)).status).toBe(200);
    expect(transport.mock.calls.map(([url]) => url.toString())).toEqual([
      'https://img.example/g.png',
      'https://img.example/h.png',
    ]);
  });
});
