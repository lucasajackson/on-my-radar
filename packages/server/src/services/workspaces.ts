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
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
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
 */
export async function setWorkspaceMembers(externalRef: string, members: WorkspaceMember[]) {
  const org = await workspaceOf(externalRef);
  const roles = new Map(members.map((m) => [m.userId, m.role]));
  const ids = [...roles.keys()];
  await getDb().transaction(async (tx) => {
    const known = ids.length
      ? await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(inArray(schema.users.id, ids))
      : [];
    if (known.length !== ids.length) throw badRequest('A member is not a person here');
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
 * lets a person be deleted: the guard in front of the cascade (0107) refuses until then.
 */
export async function reassignWorkspaceContent(externalRef: string, from: string, to: string) {
  const org = await workspaceOf(externalRef);
  await getDb().transaction(async (tx) => {
    const [admin] = await tx
      .select({ userId: schema.memberships.userId })
      .from(schema.memberships)
      .where(
        and(
          eq(schema.memberships.orgId, org.id),
          eq(schema.memberships.userId, to),
          inArray(schema.memberships.role, ['owner', 'admin']),
          sql`${schema.memberships.deactivatedAt} IS NULL`,
        ),
      );
    if (!admin) throw badRequest('Content can only be handed to an admin of the workspace');
    for (const table of ['radars', 'topics', 'agents', 'dashboards']) {
      await tx.execute(
        sql`UPDATE ${sql.identifier(table)} SET owner_id = ${to}::uuid
            WHERE owner_id = ${from}::uuid AND organization_id = ${org.id}::uuid`,
      );
    }
  });
}
