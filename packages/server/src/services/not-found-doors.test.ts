/**
 * A blip, comment or attachment on a radar the caller cannot read is refused with the same
 * answer as an id that does not exist; its own people still reach it.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import { getReadableAttachment } from './attachment-access.js';
import { createBlip, getBlip, updateBlip } from './blips.js';
import { createComment, deleteComment } from './comments.js';
import { createRadar } from './radars.js';

process.env['SESSION_SECRET'] ??= 'test-only-session-secret-not-used-anywhere-else';

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (err: unknown) => ({
      status: (err as { status?: number }).status,
      message: (err as Error).message,
    }),
  );

describe.skipIf(!process.env['DATABASE_URL'])('not found, whichever way (real postgres)', () => {
  let owner: Actor;
  let outsider: Actor;
  let blipId: string;
  let commentId: string;
  let attachmentId: string;

  beforeAll(async () => {
    await runMigrations();
    const person = async (label: string): Promise<Actor> => {
      const [user] = await getDb()
        .insert(schema.users)
        .values({ email: `${label}-${randomUUID()}@example.test`, state: 'active' })
        .returning();
      return { user: must(user), kind: 'user' };
    };
    owner = await person('owner');
    outsider = await person('outsider');
    const radar = await createRadar(owner, { name: 'Private' });
    blipId = (await createBlip(owner, radar.id, { body: 'Kept to myself' })).id;
    commentId = (await createComment(owner, blipId, { body: 'A note' })).id;
    const [attachment] = await getDb()
      .insert(schema.attachments)
      .values({
        blipId,
        radarId: radar.id,
        objectKey: `test/${randomUUID()}`,
        filename: 'a.txt',
        contentType: 'text/plain',
        size: 1,
      })
      .returning();
    attachmentId = must(attachment).id;
  }, 60_000);
  afterAll(closeDb);

  it('answers an unreadable blip exactly as a missing one, for reads and writes', async () => {
    const missing = await refusal(getBlip(randomUUID(), outsider));
    expect(missing).toEqual({ status: 404, message: 'Blip not found' });
    expect(await refusal(getBlip(blipId, outsider))).toEqual(missing);
    expect(await refusal(updateBlip(outsider, blipId, { body: 'mine now' }))).toEqual(missing);
    expect((await getBlip(blipId, owner)).id).toBe(blipId);
  });

  it('answers an unreadable comment exactly as a missing one', async () => {
    const missing = await refusal(deleteComment(outsider, randomUUID()));
    expect(missing).toEqual({ status: 404, message: 'Comment not found' });
    expect(await refusal(deleteComment(outsider, commentId))).toEqual(missing);
  });

  it('answers an unreadable attachment exactly as a missing one', async () => {
    const missing = await refusal(getReadableAttachment(outsider, randomUUID()));
    expect(missing).toEqual({ status: 404, message: 'Attachment not found' });
    expect(await refusal(getReadableAttachment(outsider, attachmentId))).toEqual(missing);
    expect(await refusal(getReadableAttachment(owner, attachmentId))).toBeNull();
  });
});
