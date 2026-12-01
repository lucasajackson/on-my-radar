/** The core's worker entrypoint: the worker with no extensions (`worker-boot.ts`). */
import { logger } from './logger.js';
import { startWorker } from './worker-boot.js';

startWorker([]).catch((err: unknown) => {
  logger.error({ err }, 'worker failed to start');
  process.exit(1);
});
