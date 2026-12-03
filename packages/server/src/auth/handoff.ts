/**
 * Native sign-in handoff (`HANDOFF` in the contract). An identity provider's sign-in a native app
 * started ends in a browser the app cannot read cookies from, so it ends with a one-time code
 * instead of a session: 60 seconds, single use, stored as its HMAC, bound to the app's PKCE
 * challenge. The app trades it once, with the verifier, for its own device session.
 */
import { createHash } from 'node:crypto';
import { HANDOFF, type HandoffClient } from '@onmyradar/contract';
import { and, eq, gt } from 'drizzle-orm';
import { getDb, schema } from '../db/client.js';
import { hashSecret, randomToken, safeEqual } from './crypto.js';

export async function issueHandoffCode(
  userId: string,
  handoff: { client: HandoffClient; challenge: string },
): Promise<string> {
  const code = randomToken();
  await getDb()
    .insert(schema.handoffCodes)
    .values({
      codeHash: hashSecret(code),
      userId,
      client: handoff.client,
      challenge: handoff.challenge,
      expiresAt: new Date(Date.now() + HANDOFF.ttlSeconds * 1000),
    });
  return code;
}

/**
 * The person a code was issued to, or null. The code is spent by the first attempt that names it,
 * right or wrong client or verifier: a code that has been tried is no longer worth guessing at.
 */
export async function redeemHandoffCode(
  code: string,
  client: HandoffClient,
  verifier: string,
): Promise<string | null> {
  const [row] = await getDb()
    .delete(schema.handoffCodes)
    .where(
      and(
        eq(schema.handoffCodes.codeHash, hashSecret(code)),
        gt(schema.handoffCodes.expiresAt, new Date()),
      ),
    )
    .returning();
  if (!row || row.client !== client) return null;
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return safeEqual(challenge, row.challenge) ? row.userId : null;
}
