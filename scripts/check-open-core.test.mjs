import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFile, checkNotice, checkTree } from './check-open-core.mjs';

const NOTICE = readFileSync(new URL('../NOTICE', import.meta.url), 'utf8');
const check = (path, text) => checkFile(path, Buffer.from(text)).map((f) => f.what);

for (const code of [
  "import { frame } from '@roving-studio/sapphire-ui';",
  "import '@roving-studio/sapphire-ui/styles.css';",
  "export * from '@roving-studio/apps';",
  "const m = await import('@roving-studio/apps/registry');",
  'const m = require("@roving-studio/apps");',
  "const m = await import(\n  '@roving-studio/apps'\n);",
  "export {\n  a,\n  b,\n} from\n  '@roving-studio/apps';",
  "const m = require(/* why */ '@roving-studio/apps');",
  "import x from // the frame\n  '@roving-studio/sapphire-ui';",
]) {
  test(`refuses ${code}`, () => {
    assert.equal(check('scripts/x.mjs', code).length, 1);
    assert.equal(check('packages/ui/src/x.tsx', code).length, 1);
  });
}

test('refuses a @roving-studio dependency, by name or by alias, and a registry scope', () => {
  const pkg = (deps) => JSON.stringify({ name: 'x', ...deps });
  assert.equal(
    check('package.json', pkg({ dependencies: { '@roving-studio/apps': '1' } })).length,
    1,
  );
  assert.equal(
    check(
      'packages/ui/package.json',
      pkg({ devDependencies: { ui: 'npm:@roving-studio/sapphire-ui@1' } }),
    ).length,
    1,
  );
  assert.equal(
    check(
      'package.json',
      JSON.stringify({ pnpm: { overrides: { ui: 'npm:@roving-studio/ui@1' } } }),
    ).length,
    1,
  );
  assert.equal(check('.npmrc', '@roving-studio:registry=https://example.test/\n').length, 1);
  assert.deepEqual(check('package.json', pkg({ dependencies: { hono: '4' } })), []);
});

test('refuses proprietary headers, and leaves Apache-2.0 and prose alone', () => {
  assert.equal(check('a.ts', '// Copyright 2026 X. All rights reserved.\n').length, 1);
  assert.equal(check('LICENSE', 'This repository is proprietary and confidential.\n').length, 1);
  assert.equal(check('a.ts', '// SPDX-License-Identifier: LicenseRef-OMR-EE\n').length, 2);
  assert.equal(check('a.ts', '// SPDX-License-Identifier: BUSL-1.1\n').length, 1);
  assert.deepEqual(check('a.ts', '// SPDX-License-Identifier: Apache-2.0\n'), []);
  const deep = `${'x\n'.repeat(40)}// SPDX-License-Identifier: LicenseRef-Roving-Proprietary\n`;
  assert.equal(check('a.ts', deep).length, 2);
  assert.deepEqual(check('oauth.ts', '/** confidential clients are not supported */\n'), []);
  assert.deepEqual(check('docs/x.md', 'Sapphire ships as @roving-studio/sapphire-ui.\n'), []);
});

test('NOTICE must keep the names and logos reserved', () => {
  assert.equal(checkNotice(null).length, 1);
  assert.equal(checkNotice('Copyright 2026\n').length, 1);
  assert.equal(checkNotice('The trademarks and logos may be used under Apache-2.0.').length, 1);
  assert.deepEqual(checkNotice(NOTICE), []);
});

test('walks a tree, skipping node_modules', () => {
  const root = mkdtempSync(join(tmpdir(), 'omr-open-core-'));
  mkdirSync(join(root, 'node_modules/@roving-studio/apps'), { recursive: true });
  writeFileSync(join(root, 'node_modules/@roving-studio/apps/LICENSE'), 'All rights reserved.\n');
  writeFileSync(join(root, 'NOTICE'), NOTICE);
  assert.deepEqual(checkTree(root), []);
  mkdirSync(join(root, 'ee'));
  writeFileSync(join(root, 'ee/LICENSE'), 'All rights reserved.\n');
  assert.deepEqual(
    checkTree(root).map((f) => f.path),
    ['ee/LICENSE'],
  );
});
