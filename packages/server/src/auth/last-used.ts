/**
 * `last_used_at` is for a person asking "is this session or token still in use?", which a
 * minute's precision answers as well as a millisecond's. Writing it on every request would
 * make every call an UPDATE of the same row, in the same hot path as the authentication.
 */
const LAST_USED_RESOLUTION_MS = 60_000;

export const staleUse = (last: Date | null, now: Date) =>
  last === null || now.getTime() - last.getTime() > LAST_USED_RESOLUTION_MS;

export const staleBefore = (now: Date) => new Date(now.getTime() - LAST_USED_RESOLUTION_MS);
