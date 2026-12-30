import { eq, sql } from 'drizzle-orm';
import { normalizeEmail } from '@onmyradar/contract';
import { getDb, schema } from '../db/client.js';
import { forbidden } from '../http.js';

export async function accountOpen(userId: string): Promise<boolean> {
  const result = await getDb().execute<{ open: boolean }>(
    sql`SELECT omr_account_open(${userId}::uuid) AS open`,
  );
  return result.rows[0]?.open === true;
}
export async function assertAccountOpen(userId: string): Promise<void> {
  if (!(await accountOpen(userId))) throw forbidden('This account is being closed.');
}
export async function emailOpen(email: string): Promise<boolean> {
  const result = await getDb().execute<{ open: boolean }>(
    sql`SELECT omr_email_open(${normalizeEmail(email)}) AS open`,
  );
  return result.rows[0]?.open === true;
}
/**
 * Send to an address only while the account behind it, if there is one, is open.
 *
 * Checked just before the send and released at once: a provider call takes
 * seconds, and a pooled connection held for it is one every other request
 * waits for. A message already handed to the provider cannot be recalled in
 * either case.
 */
export async function withOpenRecipient(email: string, send: () => Promise<void>): Promise<void> {
  const [user] = await getDb()
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, normalizeEmail(email)))
    .limit(1);
  if (user && !(await accountOpen(user.id))) return;
  await send();
}
