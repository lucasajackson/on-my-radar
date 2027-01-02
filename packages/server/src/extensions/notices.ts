/**
 * Telling the installed extensions what a person was just told (`ServerExtension.onNotice`). The
 * callers are the places that write it: the notification fan-out, a paused outbound webhook and a
 * proposed prompt change. Each calls this last in its own transaction.
 */
import { logger } from '../logger.js';
import { slots, type NoticeTx, type PersonNotice } from './registry.js';

/**
 * One listener and one notice at a time, each in a savepoint of its own: a listener that throws, or
 * whose statement fails, loses what it wrote and nothing else. With none registered this runs no
 * statement. The log names the notice and never its words, which an error's message can quote.
 */
export async function announce(tx: NoticeTx, notices: readonly PersonNotice[]): Promise<void> {
  for (const { extension, value: listener } of slots('onNotice'))
    for (const notice of notices)
      try {
        await tx.transaction((savepoint) => listener(savepoint, notice));
      } catch (err) {
        const { name, code } = { name: 'unknown', code: undefined, ...causeOf(err) };
        logger.error(
          { extension, key: notice.key, kind: notice.kind, error: name, code },
          'an extension could not take a notice; what it is about is unaffected',
        );
      }
}

/** The error's name and the database's code for it, which a query builder keeps on `cause`. */
function causeOf(err: unknown): { name?: string; code?: unknown } {
  if (!(err instanceof Error)) return {};
  const from = err.cause instanceof Error ? err.cause : err;
  return { name: from.name, code: (from as { code?: unknown }).code };
}
