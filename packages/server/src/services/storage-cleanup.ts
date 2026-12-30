/** Deletes stored objects once nothing references them. */
import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { deleteObjects } from './storage.js';

/**
 * True while any row still points at the stored object `key` names (an SQL expression or a
 * value): an attachment, a captured email's original or payload, or an email capture still in
 * flight. The one definition of "referenced" for everything that decides an object may go.
 */
export function storageKeyReferenced(key: SQL): SQL {
  return sql`(EXISTS (SELECT 1 FROM attachments WHERE object_key = ${key})
    OR EXISTS (SELECT 1 FROM blip_emails WHERE original_key = ${key} OR payload_key = ${key})
    OR EXISTS (SELECT 1 FROM email_capture_receipts WHERE completed_at IS NULL AND
      (email->>'originalKey' = ${key} OR email->>'payloadKey' = ${key}
        OR files @> jsonb_build_array(jsonb_build_object('key', ${key})))))`;
}

/**
 * Runs from the `object-cleanup` outbox job after the referencing rows are gone.
 * `omr_storage_reference_lock` is the advisory lock the reference triggers take
 * (drizzle/0053), so a key re-referenced by a concurrent capture is never deleted.
 */
export async function cleanupStorageKeys(keys: string[]) {
  await getDb().transaction(async (tx) => {
    const sorted = [...new Set(keys)].sort();
    for (const key of sorted) await tx.execute(sql`SELECT omr_storage_reference_lock(${key})`);
    const eligible: string[] = [];
    for (const key of sorted) {
      const refs = await tx.execute<{ referenced: boolean }>(
        sql`SELECT ${storageKeyReferenced(sql`${key}::text`)} AS referenced`,
      );
      if (refs.rows[0]?.referenced === false) eligible.push(key);
    }
    if (eligible.length) await deleteObjects(eligible);
  });
}
