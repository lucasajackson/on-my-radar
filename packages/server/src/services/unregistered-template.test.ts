/**
 * A bare core holds data a build with the Helpdesk template wrote: radars, requests, client replies.
 * With that template not registered the core cannot show any of it as what it was, and must not
 * become more permissive for it. A helpdesk radar reads as a stream; everything that protects a
 * client keys on data (`never_public`, `was_client_facing`, a request row, a client-visible
 * comment), so it all still refuses, and the integration credential is nobody anywhere.
 *
 * The data is written first with the template registered, as the hosted build writes it, then
 * the set is emptied, as a core booted without the extension has it.
 *
 * Skipped when DATABASE_URL is absent. CI sets it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { registerRadarTemplates, type BlipStatusDef } from '@onmyradar/contract';
import { createApp } from '../app.js';
import { createSession, SESSION_COOKIE } from '../auth/session.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { ApiError, type Actor } from '../http.js';
import {
  insertEnrolledIntegration,
  registerFixtureTemplates,
} from '../__fixtures__/extension-templates.js';
import { createBlip, updateBlip } from './blips.js';
import { createComment, updateComment } from './comments.js';
import { getRadarAccess } from './access.js';
import { createRadar, getRadarDto, listRadars, setVisibility, updateRadar } from './radars.js';

const hasDatabase = Boolean(process.env['DATABASE_URL']);
process.env['SESSION_SECRET'] ??= 'test-only-session-secret-not-used-anywhere-else';

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected a refusal, got success');
}

describe.skipIf(!hasDatabase)('a core without the Helpdesk template (real postgres)', () => {
  let owner: Actor;
  let radarId: string;
  let otherId: string;
  let postsId: string;
  let requestId: string;
  let repliedId: string;
  let releasedId: string;
  let token: string;

  beforeAll(async () => {
    await runMigrations();
    const [user] = await getDb()
      .insert(schema.users)
      .values({
        email: `bare-${Math.random().toString(36).slice(2)}@example.test`,
        state: 'active',
      })
      .returning();
    if (!user) throw new Error('no user');
    owner = { user, kind: 'user' };

    // Written as the hosted build writes it: the template registered.
    registerFixtureTemplates();
    radarId = (await createRadar(owner, { name: 'Client site', template: 'helpdesk' })).id;
    otherId = (await createRadar(owner, { name: 'Elsewhere' })).id;
    postsId = (await createRadar(owner, { name: 'Notes', template: 'microblog' })).id;
    requestId = (await createBlip(owner, radarId, { body: 'The form is broken' })).id;
    await getDb().insert(schema.helpdeskRequests).values({
      blipId: requestId,
      requesterRef: 'u-1',
      requesterAccountRef: 'acct-1',
      requesterName: 'Dana',
      requesterEmail: 'dana@example.test',
    });
    repliedId = (await createBlip(owner, radarId, { body: 'Replied to' })).id;
    releasedId = (await createComment(owner, repliedId, { body: 'Fixed.', visibility: 'client' }))
      .id;
    ({ token } = await insertEnrolledIntegration(owner.user.id, radarId));

    // Now the core as it boots with no extension.
    registerRadarTemplates({});
  }, 60_000);

  afterAll(async () => {
    await closeDb();
  });

  it('shows the radar as a stream, in the radar DTO and in listings', async () => {
    const access = await getRadarAccess(radarId, owner);
    if (!access) throw new Error('the owner cannot read the radar');
    expect((await getRadarDto(access, owner)).template).toBe('stream');
    const listed = (await listRadars(owner, {})).find((r) => r.id === radarId);
    expect(listed?.template).toBe('stream');
    // Still never public: that is a stored fact about the radar, not the template's.
    expect(listed?.neverPublic).toBe(true);
  });

  it('shows a microblog radar as a stream too, and keeps it a radar of posts', async () => {
    const access = await getRadarAccess(postsId, owner);
    if (!access) throw new Error('the owner cannot read the radar');
    expect((await getRadarDto(access, owner)).template).toBe('stream');
    const [stored] = await getDb()
      .select({ template: schema.radars.template })
      .from(schema.radars)
      .where(eq(schema.radars.id, postsId));
    expect(stored?.template).toBe('microblog');
  });

  it('still refuses to publish it', async () => {
    expect((await refusal(setVisibility(owner, radarId, 'public'))).status).toBe(400);
  });

  it('refuses a client-visible reply: this radar has no client side to answer to', async () => {
    const err = await refusal(
      createComment(owner, repliedId, { body: 'to the client', visibility: 'client' }),
    );
    expect(err.status).toBe(400);
  });

  it('leaves a released reply immutable', async () => {
    const err = await refusal(
      updateComment({ ...owner, viaCookie: true }, releasedId, { body: 'Rewritten' }),
    );
    expect(err.status).toBeGreaterThanOrEqual(400);
    const [stored] = await getDb()
      .select({ body: schema.blipComments.body })
      .from(schema.blipComments)
      .where(eq(schema.blipComments.id, releasedId));
    expect(stored?.body).toBe('Fixed.');
  });

  it('keeps a client request on its radar, and a replied blip with it', async () => {
    expect((await refusal(updateBlip(owner, requestId, { radarId: otherId }))).status).toBe(400);
    expect((await refusal(updateBlip(owner, repliedId, { radarId: otherId }))).status).toBe(400);
    expect((await refusal(updateBlip(owner, requestId, { title: 'Reworded' }))).status).toBe(400);
  });

  it('refuses to change its template, and keeps it across a settings save', async () => {
    const err = await refusal(updateRadar(owner, radarId, { template: 'kanban' }));
    expect(err).toMatchObject({ status: 409, code: 'template_unregistered' });
    const lanes: BlipStatusDef[] = [
      { id: 'triage', label: 'Triage', state: 'inbox', clientStatus: 'in_progress' },
      { id: 'done', label: 'Done', state: 'done', clientStatus: 'resolved' },
    ];
    await getDb()
      .update(schema.radars)
      .set({ templateConfig: { lanes } })
      .where(eq(schema.radars.id, radarId));
    await updateRadar(owner, radarId, { name: 'Client site', template: 'stream' });
    const [stored] = await getDb()
      .select({ template: schema.radars.template, templateConfig: schema.radars.templateConfig })
      .from(schema.radars)
      .where(eq(schema.radars.id, radarId));
    expect(stored?.template).toBe('helpdesk');
    // The lanes' client statuses wait for the extension rather than being stripped.
    expect(stored?.templateConfig).toMatchObject({ lanes });
  });

  it('gives the integration credential no standing anywhere', async () => {
    const app = createApp();
    const call = (path: string) =>
      app.request(path, { headers: { authorization: `Bearer ${token}` } });
    // Nobody: a 401 wherever the route exists, and the portal's and the owner's integration paths
    // are no routes at all in a core without the extension.
    for (const path of ['/api/v1/radars', '/api/radars'])
      expect((await call(path)).status, path).toBe(401);
    for (const path of ['/api/v1/helpdesk/radars', '/api/integrations'])
      expect((await call(path)).status, path).toBe(404);
    // The owner's session still reads the radar, as the stream.
    const cookie = `${SESSION_COOKIE}=${(await createSession(owner.user)).token}`;
    const res = await app.request(`/api/radars/${radarId}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { radar: { template: string } }).radar.template).toBe('stream');
  });
});
