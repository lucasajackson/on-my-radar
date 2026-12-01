/** The core's process entrypoint: the server with no extensions (`boot.ts`). */
import { startServer } from './boot.js';
import { env } from './env.js';
import { logger } from './logger.js';

startServer([]).catch((err: unknown) => {
  // env() may itself throw here, so build the message defensively.
  logger.error({ err }, 'failed to start');
  process.exit(1);
});

export { env };
