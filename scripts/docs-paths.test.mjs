import assert from 'node:assert/strict';
import { test } from 'node:test';
import { missingPaths, pathOf } from './docs-paths.mjs';

test('every repository path the docs name in backticks exists', () => {
  const missing = missingPaths().map((m) => `${m.file}:${m.line} ${m.path}`);
  assert.deepEqual(missing, [], 'docs name paths that do not exist (node scripts/docs-paths.mjs)');
});

test('a backticked token is a path only when it looks like one', () => {
  assert.equal(
    pathOf('packages/server/src/services/blips.ts:2491'),
    'packages/server/src/services/blips.ts',
  );
  assert.equal(pathOf('docs/MCP.md#tools'), 'docs/MCP.md');
  assert.equal(pathOf('./scripts/check-open-core.mjs'), 'scripts/check-open-core.mjs');
  assert.equal(pathOf('charts/on-my-radar/'), 'charts/on-my-radar/');
  assert.equal(pathOf('blips.ts'), 'blips.ts');
  for (const notAPath of [
    'pnpm --filter @onmyradar/contract build',
    '/api/radars/:id',
    'https://example.com/a.md',
    'smtp://localhost:1025',
    '@onmyradar/server/dist/http.js',
    'services/*.ts',
    '<registry>/on-my-radar/app',
    'radars:read',
    'GITLAB_READ_TOKENS',
    '.env',
    'AGENTS.md',
    '.omr/agent.json',
  ]) {
    assert.equal(pathOf(notAPath), null, notAPath);
  }
});
