/**
 * The extension API: everything a build that is not the open core may import from this
 * package, as `@onmyradar/server/extension`. `extensions/registry.ts` says what an extension
 * is and what the seam does and does not hold.
 *
 * Anything not exported here is the core's own and may change in any release. The `dist/*`
 * paths stay importable for now, so a build can move to this entry one import at a time.
 */

// Booting the core with extensions, and the seam's types.
export { startServer } from './boot.js';
export { startWorker } from './worker-boot.js';
export type {
  ExtensionHooks,
  ExtensionRoute,
  ExtensionTool,
  LoginMethod,
  NoticeTx,
  PersonNotice,
  ServerExtension,
  SignInCopy,
  WorkerLane,
} from './extensions/registry.js';
export { extensionSettings } from './extensions/registry.js';
export type { ExportTablePolicy } from './services/account-export-tables.js';
export { delegateAdmin } from './http.js';

// Settings, the database and logging.
export { env, loadEnv } from './env.js';
export { closeDb, getDb, getPool, schema, type Db } from './db/client.js';
export { runMigrations } from './db/migrate.js';
export { logger } from './logger.js';

// Requests: who is asking, refusals, and reading input.
export {
  ApiError,
  badRequest,
  conflict,
  forbidden,
  liveActor,
  notFound,
  readJson,
  readQuery,
  requireActor,
  requireAdmin,
  requireIntegration,
  type Actor,
  type AppEnv,
  type Ctx,
} from './http.js';

// People, sign-in and sessions.
export { accessPolicyFor, activateUser, findUserByEmail } from './auth/accounts.js';
export { hashSecret, newApiToken, newIntegrationToken, tokenPrefix } from './auth/crypto.js';
export { SESSION_COOKIE, createSession, revokeSession } from './auth/session.js';
export { signInWithIdentity, type NativeHandoff } from './routes/auth.js';
export { adminRoutes } from './routes/admin.js';

// Access and audit.
export {
  assertHumanDecision,
  getRadarAccess,
  requireEnrolledRadar,
  requireRadar,
  requireScope,
  type HelpdeskAccess,
  type IntegrationRow,
} from './services/access.js';
export { auditRow, recordAudit } from './services/audit.js';

// MCP results, and the fence on a client's words.
export { ok } from './mcp/result.js';
export {
  clientStatusOf,
  fenceClientField,
  fenceClientSupplied,
  fenceClientText,
  shownAtSql,
  threadClocks,
} from './services/client-facing.js';

// Radars, blips and what follows from them.
export {
  createRadar,
  createSmartRadar,
  deleteRadar,
  listMembers,
  listRadars,
  setVisibility,
  shareRadar,
  updateRadar,
} from './services/radars.js';
export { createBlip, deleteBlip, getBlip, radarStream, updateBlip } from './services/blips.js';
export {
  enqueueNotificationEvent,
  notificationCounts,
  setRadarLevel,
} from './services/notifications.js';
export {
  createSubscription,
  enqueueSubscriptionEvent,
  kickSubscriptionDeliveries,
} from './services/subscriptions.js';
export {
  decryptSubscriptionSecret,
  encryptSubscriptionSecret,
  signSubscription,
  verifySubscription,
} from './services/subscription-signing.js';
export { drainOne } from './services/outbox.js';

// Small helpers.
export { decodeCursor, encodeCursor, isCursorTimestamp, isCursorUuid } from './services/cursor.js';
export { isUniqueViolation } from './services/slugs.js';
export {
  UnsafeOutboundUrlError,
  publicRequest,
  unsafeUrlMessage,
  vetPublicUrl,
} from './services/public-request.js';
