/**
 * `onNotice`: an extension is told each thing a person is told, in the same transaction, and can
 * never cost it. Real Postgres, because the savepoint is the promise.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveBearerToken } from '../auth/bearer.js';
import { hashSecret, newApiToken, tokenPrefix } from '../auth/crypto.js';
import { closeDb, getDb, schema } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { must } from '../errors.js';
import type { Actor } from '../http.js';
import { createBlip } from '../services/blips.js';
import { createComment } from '../services/comments.js';
import { markRead, notifyComment, notifyMention, notifyShare } from '../services/notifications.js';
import { createRadar } from '../services/radars.js';
import { createRepoAgent, updatePrompt } from '../services/repo-agents.js';
import { installExtensions } from './install.js';
import { announce } from './notices.js';
import type { NoticeTx, PersonNotice } from './registry.js';

const hasDatabase = Boolean(process.env['DATABASE_URL']);
process.env['SESSION_SECRET'] ??= 'test-only-session-secret-not-used-anywhere-else';

describe.skipIf(!hasDatabase)('onNotice', () => {
  let told: PersonNotice[] = [];
  const listen = (onNotice: (tx: NoticeTx, notice: PersonNotice) => Promise<void>) =>
    installExtensions([{ name: 'listener', onNotice }], {});

  beforeAll(async () => {
    await runMigrations();
    await getDb().execute(sql`CREATE TABLE IF NOT EXISTS notice_probe (key text PRIMARY KEY)`);
  }, 30_000);
  beforeEach(() => {
    told = [];
    listen(async (_tx, notice) => void told.push(notice));
  });
  afterEach(() => installExtensions([]));
  afterAll(closeDb);

  async function fixture() {
    const db = getDb();
    const [owner, ada] = await db
      .insert(schema.users)
      .values(
        ['Lucas', 'Ada'].map((name) => ({
          name,
          email: `${name}-${randomUUID()}@example.test`,
          state: 'active' as const,
        })),
      )
      .returning();
    const actor: Actor = { user: must(owner), kind: 'user' };
    const commenter: Actor = { user: must(ada), kind: 'user' };
    const made = await createRadar(actor, { name: 'Harbour', template: 'stream' });
    await db
      .insert(schema.radarMembers)
      .values({ radarId: made.id, userId: commenter.user.id, role: 'editor' });
    const [radar] = await db.select().from(schema.radars).where(eq(schema.radars.id, made.id));
    const [blip] = await db
      .insert(schema.blips)
      .values({ radarId: made.id, authorId: actor.user.id, body: 'Crane', title: 'Crane' })
      .returning();
    const say = async (body: string) => {
      const [comment] = await db
        .insert(schema.blipComments)
        .values({ radarId: made.id, blipId: must(blip).id, authorId: commenter.user.id, body })
        .returning();
      await notifyComment(commenter, must(radar), must(blip), must(comment));
      return must(comment);
    };
    const lines = () =>
      db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, actor.user.id))
        .orderBy(schema.notifications.createdAt);
    return { db, actor, commenter, radar: must(radar), blip: must(blip), say, lines };
  }

  it('gives each comment in one folded line a notice of its own, with its own words', async () => {
    const f = await fixture();
    for (const body of ['one', 'two', 'three']) await f.say(body);
    const [line, ...more] = await f.lines();
    expect(more).toEqual([]);
    expect(line).toMatchObject({ kind: 'comment', count: 3 });
    expect(told.map((n) => [n.key, n.title, n.detail])).toEqual(
      ['one', 'two', 'three'].map((body, i) => [
        `notification:${must(line).id}:${i + 1}`,
        'Ada commented on “Crane”',
        body,
      ]),
    );
    expect(told[0]).toMatchObject({
      kind: 'comment',
      userId: f.actor.user.id,
      path: `/radar/${f.radar.id}?blip=${f.blip.id}`,
      organizationId: f.radar.organizationId,
    });
    // The next one after a read is a new line, so its key is new as well.
    await markRead(f.actor, { all: true });
    await f.say('four');
    expect(told.at(-1)?.key).toBe(`notification:${must((await f.lines())[1]).id}:1`);
  });

  it('tells of a share and a mention, and never of what is addressed to an agent', async () => {
    const f = await fixture();
    await notifyShare(f.actor, f.radar, f.commenter.user.id);
    const agent = await createRepoAgent(f.actor, { name: `Helper ${randomUUID()}` });
    await notifyMention(f.commenter, f.radar, f.blip, null, 'look', [
      { ownerId: f.actor.user.id, agentId: agent.id },
      { ownerId: f.actor.user.id, agentId: null },
    ] as Parameters<typeof notifyMention>[5]);
    expect(told.map((n) => [n.kind, n.userId, n.path])).toEqual([
      ['share', f.commenter.user.id, `/radar/${f.radar.id}`],
      ['mention', f.actor.user.id, `/radar/${f.radar.id}?blip=${f.blip.id}`],
    ]);
    expect(await f.lines()).toHaveLength(2); // the agent's copy is a line, and no notice
  });

  it('tells the owner of a proposed prompt change', async () => {
    const f = await fixture();
    const agent = await createRepoAgent(f.actor, { name: 'Lulu' });
    const secret = newApiToken();
    await f.db.insert(schema.apiTokens).values({
      userId: f.actor.user.id,
      name: 'synthetic',
      prefix: tokenPrefix(secret),
      tokenHash: hashSecret(secret),
      agentId: agent.id,
      voiceGrants: ['persona', 'principal'],
      defaultVoice: 'persona',
    });
    const asAgent: Actor = { ...must(await resolveBearerToken(secret)), kind: 'agent' };
    const held = await updatePrompt(asAgent, agent.id, {
      body: 'new',
      basedOn: 0,
      note: 'Shorter',
    });
    expect(told).toEqual([
      {
        key: `proposal:${'proposalId' in held ? held.proposalId : ''}`,
        kind: 'prompt_proposal',
        userId: f.actor.user.id,
        title: 'Lulu proposed a change to Lulu’s prompt',
        detail: 'Shorter',
        path: `/repo/${agent.id}`,
        organizationId: f.radar.organizationId,
      },
    ]);
  });

  it.each<[string, (tx: NoticeTx) => Promise<void>]>([
    ['throws', () => Promise.reject(new Error('the words of the notice'))],
    ['fails in the database', async (tx) => void (await tx.execute(sql`SELECT 1 / 0`))],
  ])('keeps the comment and its line when a listener %s', async (_how, fail) => {
    const f = await fixture();
    const key = randomUUID();
    listen(async (tx) => {
      await tx.execute(sql`INSERT INTO notice_probe VALUES (${key})`);
      await fail(tx);
    });
    const blip = await createBlip(f.actor, f.radar.id, { body: 'Winch' });
    const comment = await createComment(f.commenter, blip.id, { body: 'still here' });
    await expect
      .poll(async () =>
        f.db
          .select()
          .from(schema.notifications)
          .where(
            and(
              eq(schema.notifications.userId, f.actor.user.id),
              eq(schema.notifications.blipId, blip.id),
            ),
          ),
      )
      .toMatchObject([{ kind: 'comment', excerpt: 'still here' }]);
    const stored = await f.db
      .select()
      .from(schema.blipComments)
      .where(eq(schema.blipComments.id, comment.id));
    expect(stored).toHaveLength(1);
    // What the listener wrote before it failed went with its savepoint.
    const probe = await f.db.execute(sql`SELECT 1 FROM notice_probe WHERE key = ${key}`);
    expect(probe.rows).toEqual([]);
  });

  it('runs no statement when nothing listens', async () => {
    installExtensions([]);
    const tx = { transaction: () => Promise.reject(new Error('asked')) } as unknown as NoticeTx;
    await expect(announce(tx, [{} as PersonNotice])).resolves.toBeUndefined();
  });

  it('commits what the listener wrote with the line, or not at all', async () => {
    const f = await fixture();
    listen(
      async (tx, n) => void (await tx.execute(sql`INSERT INTO notice_probe VALUES (${n.key})`)),
    );
    await f.say('together');
    const key = `notification:${must((await f.lines())[0]).id}:1`;
    const probe = await f.db.execute(sql`SELECT 1 FROM notice_probe WHERE key = ${key}`);
    expect(probe.rows).toHaveLength(1);
  });
});
