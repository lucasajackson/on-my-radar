/**
 * Account workspaces (ADR-0035): the calls an in-app admin or an extension makes to set a
 * workspace up, say who is in it and switch it on or off. They are the only writers of a
 * workspace's rows, and nothing in the core calls them: the grant itself is `access.ts`.
 *
 * A workspace is a `team` organization linked to an owning account's resource by
 * `externalRef`. Every call names it that way, is idempotent, and is safe to repeat with the
 * same input, because the caller is a sync that runs again and again.
 *
 * Nothing here deletes. Leaving a workspace deactivates the membership, so what a person
 * started stays in it and stays credited to them, and putting them back restores everything.
 */
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import { getDb, schema } from '../db/client.js';
import { badRequest, notFound } from '../http.js';
import type { WorkspaceState } from './access.js';

/** What a person is in a workspace. `editor` is membership role `member`. */
export type WorkspaceRole = 'admin' | 'editor' | 'viewer';
const MEMBERSHIP_ROLE = { admin: 'admin', editor: 'member', viewer: 'viewer' } as const;

export interface WorkspaceMember {
  userId: string;
  role: WorkspaceRole;
}

export interface MyWorkspace {
  id: string;
  /** The owning account's resource id (`externalRef`). */
  link: string;
  name: string;
  role: WorkspaceRole;
  state: WorkspaceState;
  people: number;
}

/** The account workspaces someone is an active member of, by name. */
export async function listMyWorkspaces(userId: string): Promise<MyWorkspace[]> {
  const rows = await getDb()
    .select({
      id: schema.organizations.id,
      link: schema.organizations.externalRef,
      name: schema.organizations.name,
      state: schema.organizations.state,
      role: schema.memberships.role,
      people: sql<number>`(SELECT count(*)::int FROM memberships p
        WHERE p.org_id = ${schema.organizations.id} AND p.deactivated_at IS NULL)`,
    })
    .from(schema.organizations)
    .innerJoin(
      schema.memberships,
      and(
        eq(schema.memberships.orgId, schema.organizations.id),
        eq(schema.memberships.userId, userId),
        isNull(schema.memberships.deactivatedAt),
      ),
    )
    .where(isNotNull(schema.organizations.state))
    .orderBy(asc(schema.organizations.name));
  return rows.flatMap((r) =>
    r.link && r.state
      ? [
          {
            id: r.id,
            link: r.link,
            name: r.name,
            state: r.state,
            people: r.people,
            role:
              r.role === 'member' ? ('editor' as const) : r.role === 'viewer' ? 'viewer' : 'admin',
          },
        ]
      : [],
  );
}

/**
 * Puts a browser session in an account workspace its user is a member of, or (null) back in
 * Personal. Any other id is a 404, whether or not it exists. Only this session moves.
 */
export async function setCurrentWorkspace(
  sessionId: string,
  userId: string,
  workspaceId: string | null,
): Promise<MyWorkspace | null> {
  const mine = workspaceId
    ? (await listMyWorkspaces(userId)).find((w) => w.id === workspaceId)
    : null;
  if (workspaceId && !mine) throw notFound('Workspace not found');
  await getDb()
    .update(schema.sessions)
    .set({ workspaceId })
    .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, userId)));
  return mine ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function workspaceOf(externalRef: string) {
  const [org] = await getDb()
    .select()
    .from(schema.organizations)
    .where(eq(schema.organizations.externalRef, externalRef));
  if (!org) throw notFound('Workspace not found');
  return org;
}

/** Makes the workspace for `externalRef` if it does not exist, and returns it. Never renames it. */
export async function setWorkspace(input: { externalRef: string; name: string }) {
  if (!input.externalRef.trim() || !input.name.trim())
    throw badRequest('A workspace needs a name and a link');
  const id = crypto.randomUUID();
  await getDb()
    .insert(schema.organizations)
    .values({
      id,
      kind: 'team',
      name: input.name,
      slug: `workspace-${id}`,
      externalRef: input.externalRef,
      state: 'active',
    })
    .onConflictDoNothing();
  return workspaceOf(input.externalRef);
}

/**
 * Makes exactly these people the workspace's members. Anyone else who was in it is
 * deactivated, not removed, and anyone named comes back active in the role given.
 *
 * A person this install does not know yet is left out and returned in `unknown`: one person
 * who is not linked must not stop the rest of an account's members, or its removals, from
 * being applied.
 */
export async function setWorkspaceMembers(
  externalRef: string,
  members: WorkspaceMember[],
): Promise<{ unknown: string[] }> {
  const org = await workspaceOf(externalRef);
  const requested = new Map(members.map((m) => [m.userId, m.role]));
  return getDb().transaction(async (tx) => {
    // An id that is not a UUID cannot be a person here, and must not reach the query.
    const wellFormed = [...requested.keys()].filter((id) => UUID.test(id));
    const known = wellFormed.length
      ? await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(inArray(schema.users.id, wellFormed))
      : [];
    const present = new Set(known.map((u) => u.id));
    const roles = new Map([...requested].filter(([id]) => present.has(id)));
    const ids = [...roles.keys()];
    for (const [userId, role] of roles) {
      await tx
        .insert(schema.memberships)
        .values({ orgId: org.id, userId, role: MEMBERSHIP_ROLE[role] })
        .onConflictDoUpdate({
          target: [schema.memberships.orgId, schema.memberships.userId],
          set: { role: MEMBERSHIP_ROLE[role], deactivatedAt: null },
        });
    }
    await tx
      .update(schema.memberships)
      .set({ deactivatedAt: sql`coalesce(${schema.memberships.deactivatedAt}, now())` })
      .where(
        and(
          eq(schema.memberships.orgId, org.id),
          ids.length ? notInArray(schema.memberships.userId, ids) : undefined,
        ),
      );
    return { unknown: [...requested.keys()].filter((id) => !present.has(id)) };
  });
}

/** Switches the workspace off (`read_only`) or back on (`active`). Nothing is hidden or deleted. */
export async function setWorkspaceState(externalRef: string, state: WorkspaceState) {
  const org = await workspaceOf(externalRef);
  await getDb()
    .update(schema.organizations)
    .set({ state })
    .where(eq(schema.organizations.id, org.id));
}

/**
 * Hands what `from` started in the workspace to `to`, an active admin of it. This is what
 * lets a person be deleted: the guard in front of the cascade (0107) refuses until then. It
 * works whatever the state of `from`'s account (0108). An address `to` already uses elsewhere
 * is not given twice: the handed-over radar, array or agent takes the next free `-2`, `-3`.
 */
export async function reassignWorkspaceContent(externalRef: string, from: string, to: string) {
  const org = await workspaceOf(externalRef);
  if (!UUID.test(from) || !UUID.test(to)) throw badRequest('That is not a person here');
  await getDb().transaction(async (tx) => {
    // The receiver must be an active admin of the workspace whose account is open: since
    // 0108 the database no longer refuses content handed to a closed account.
    const [admin] = await tx
      .select({ userId: schema.memberships.userId })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(
        and(
          eq(schema.memberships.orgId, org.id),
          eq(schema.memberships.userId, to),
          inArray(schema.memberships.role, ['owner', 'admin']),
          sql`${schema.memberships.deactivatedAt} IS NULL`,
          eq(schema.users.state, 'active'),
          sql`omr_account_open(${schema.users.id})`,
        ),
      );
    if (!admin) throw badRequest('Content can only be handed to an active admin of the workspace');
    for (const table of ['radars', 'topics', 'agents'] as const) {
      const t = sql.identifier(table);
      const mine = await tx.execute<{ id: string; slug: string }>(
        sql`SELECT id, slug FROM ${t} WHERE owner_id = ${from}::uuid AND organization_id = ${org.id}::uuid`,
      );
      const slugsOf = async (where: ReturnType<typeof sql>) =>
        new Set(
          (await tx.execute<{ slug: string }>(sql`SELECT slug FROM ${t} WHERE ${where}`)).rows.map(
            (r) => r.slug,
          ),
        );
      const theirs = await slugsOf(sql`owner_id = ${to}::uuid`);
      const here = await slugsOf(sql`organization_id = ${org.id}::uuid`);
      for (const row of mine.rows) {
        let slug = row.slug;
        // Only a clash with what `to` already owns forces a new address.
        for (let n = 2; theirs.has(row.slug) && (theirs.has(slug) || here.has(slug)); n += 1)
          slug = `${row.slug}-${n}`;
        theirs.add(slug);
        here.add(slug);
        await tx.execute(
          sql`UPDATE ${t} SET owner_id = ${to}::uuid, slug = ${slug} WHERE id = ${row.id}::uuid`,
        );
      }
    }
    await tx.execute(
      sql`UPDATE dashboards SET owner_id = ${to}::uuid
          WHERE owner_id = ${from}::uuid AND organization_id = ${org.id}::uuid`,
    );
  });
}
