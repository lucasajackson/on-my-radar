/**
 * The first path segment of every page the web client draws, which the server serves as the
 * client's shell rather than a route of its own. The server refuses an extension root route
 * under any of these (`packages/server/src/app.ts`); `packages/ui/src/extensions.test.tsx`
 * fails when the router and this list disagree.
 */
export const SPA_ROOT_SEGMENTS: readonly string[] = [
  'admin',
  'array',
  'arrays',
  'connect',
  'help',
  'invite',
  'login',
  'notifications',
  'r',
  'radar',
  'radars',
  'repo',
  'search',
  'settings',
  'support',
  't',
  'topic',
  'topics',
  'waiting',
];
