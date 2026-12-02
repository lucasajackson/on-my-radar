#!/usr/bin/env node
/**
 * The open core's licence line (OMR ADR-0032), checked over a whole tree:
 *
 *   node scripts/check-open-core.mjs [dir]
 *
 * - No `@roving-studio/*` package: not imported, required or re-exported from any source file
 *   (across lines and comments), and not named anywhere in a package.json (dependencies,
 *   overrides, aliases) or an .npmrc. The proprietary Roving packages belong to the hosted
 *   build, which adds them as extensions.
 * - No proprietary licence anywhere in any file: "All rights reserved", "proprietary and
 *   confidential", a `LicenseRef-` licence or an SPDX identifier other than Apache-2.0.
 * - NOTICE still says the licence grants no right to the names and logos.
 *
 * Walks the directory (default: the repository) itself, so it checks a checkout or an exported
 * tree alike, skipping node_modules, .git and build output. Exits 1 with every finding.
 */
/* global console, process */
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.out', '.wrangler', '.turbo']);
const SOURCE = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);

/** These two files spell out what they refuse. */
const SELF = new Set(['scripts/check-open-core.mjs', 'scripts/check-open-core.test.mjs']);

/** Whitespace, newlines and comments, wherever the grammar allows them. */
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;

/** `from '…'`, `import '…'`, `import('…')`, `require('…')`, `export … from '…'`. */
const SPECIFIER = new RegExp(
  String.raw`(?:\bfrom|\bimport${GAP}\(?|\brequire${GAP}\()${GAP}(['"\`])(@roving-studio\/[^'"\`]*)\1`,
  'g',
);

const LICENCE = [
  [/all rights reserved/i, '"All rights reserved"'],
  [/proprietary and confidential/i, '"proprietary and confidential"'],
  [/\bLicenseRef-[\w.-]+/, 'a LicenseRef licence'],
  [/SPDX-License-Identifier:\s*(?!Apache-2\.0\b)\S+/, 'an SPDX licence other than Apache-2.0'],
];

function* walk(dir, root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(join(dir, entry.name), root);
    } else if (entry.isFile()) {
      yield relative(root, join(dir, entry.name)).split('\\').join('/');
    }
  }
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** Findings for one file, given its tree-relative path and its contents. */
export function checkFile(path, bytes) {
  if (SELF.has(path) || bytes.includes(0)) return [];
  const text = bytes.toString('utf8');
  const findings = [];
  text.split('\n').forEach((line, i) => {
    for (const [re, what] of LICENCE) if (re.test(line)) findings.push({ path, line: i + 1, what });
  });
  const base = path.split('/').pop();
  if (base === 'package.json' || base === '.npmrc') {
    for (const m of text.matchAll(/@roving-studio\b/g))
      findings.push({ path, line: lineOf(text, m.index), what: 'names @roving-studio' });
  } else if (SOURCE.has(extname(path))) {
    for (const m of text.matchAll(SPECIFIER))
      findings.push({ path, line: lineOf(text, m.index), what: `imports ${m[2]}` });
  }
  return findings;
}

/** NOTICE must keep the names and logos out of the Apache grant. */
export function checkNotice(text) {
  if (text === null) return [{ path: 'NOTICE', line: 0, what: 'missing' }];
  const reserved =
    /trademarks of LA Jackson & Company/.test(text) &&
    /Apache License 2\.0 does not grant permission to use them/.test(text.replace(/\s+/g, ' ')) &&
    /\blogo\b/.test(text);
  return reserved
    ? []
    : [{ path: 'NOTICE', line: 0, what: 'no longer reserves the names and logos' }];
}

export function checkTree(root) {
  const findings = [];
  for (const path of walk(root, root))
    findings.push(...checkFile(path, readFileSync(join(root, path))));
  let notice = null;
  try {
    notice = readFileSync(join(root, 'NOTICE'), 'utf8');
  } catch {
    // reported below
  }
  findings.push(...checkNotice(notice));
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), '..', '..'));
  const findings = checkTree(root);
  for (const f of findings) console.error(`${f.path}${f.line ? `:${f.line}` : ''}: ${f.what}`);
  if (findings.length) {
    console.error(
      `${findings.length} finding(s): the open core takes no proprietary code (ADR-0032)`,
    );
    process.exit(1);
  }
  console.log(`open core clean: ${root}`);
}
