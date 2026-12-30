#!/usr/bin/env node
/**
 * Lists the repository paths the documentation names in backticks that do not exist.
 *
 *   node scripts/docs-paths.mjs     prints each one with the file and line naming it
 *
 * scripts/docs-paths.test.mjs runs the same scan in CI, so a change that moves or deletes a
 * file updates the docs that point at it in the same change.
 *
 * What is scanned: `docs/` (except the ADRs, which record a decision with the files of its
 * day), the repository's own top-level Markdown, `charts/` and `agent-setup/`. Fenced code is
 * skipped: it shows commands and output, not references.
 *
 * A backticked token counts as a path when it contains a `/` or is a file name with a known
 * extension, and has no spaces, wildcards or placeholders. URLs, URL paths (a leading `/`) and
 * the exceptions below are skipped. A trailing `:line` or `#anchor` is ignored. A path is found
 * when it exists from the repository root, from the document's folder, from a package or its
 * `src/` (`services/blips.ts`), as `packages/<name>/src/<rest>` (`contract/anchor.ts`), or as
 * the tail of any file in the repository (`components/storage.md`, `blips.ts`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SCANNED = ['docs', 'charts', 'agent-setup'];
const NOT_SCANNED = [join('docs', 'architecture', 'adr')];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.out', 'coverage', '.claude']);
const EXTENSIONS =
  /\.(md|ts|tsx|mts|mjs|cjs|js|jsx|json|sql|sh|yml|yaml|css|html|txt|toml|conf|tpl|swift|png|svg)$/;

/** Names that are not files of this repository, though they look like paths. */
const NOT_HERE = [
  // The operator's and the person's own files.
  /^\.env$/,
  /^~\//,
  // What agent setup writes into a person's own project (`agent-setup/`, docs/AGENT_REPO.md).
  /^\.omr\//,
  /^(AGENTS|CLAUDE|GEMINI)\.md$/,
  /^docs\/AGENT-BRIEF\.md$/, // a repository's mirror of an agent brief
  /^\.(cursor|gemini|windsurf|claude|codex|github\/agents)\//,
  // The iOS client's own repository, which vendors the contract snapshot.
  /^on-my-radar-ios\//,
  /\.swift$/,
  /^(Packages\/OMRContract|Tests\/OMRContractTests)\b/,
  /^(contract\/)?contract-snapshot\.json$/,
  // Files a run writes: the phone suite's report, the load test's results, an export's parts.
  /^(report|results|fixtures|k6-summary|build|identity-provenance|email-content)\.(json|md)$/,
  /^marketplace\.json$/,
  // What a route serves (`/api/public/radars/:slug/card.svg`).
  /^card\.svg$/,
];

/** Files another change may add; naming one before it exists is allowed. */
const OPTIONAL = new Set(['docs/UI-EXTENSIONS.md']);

/** Planned files a design document names on purpose: document → names. */
const PLANNED = {
  'docs/UI-CONTRACT.md': new Set(['copy.ts', 'surfaces.ts', 'icons.ts']),
};

function walk(dir, visit) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      visit(path, true);
      walk(path, visit);
    } else visit(path, false);
  }
}

function scannedDocuments() {
  const out = readdirSync(ROOT)
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(ROOT, name));
  for (const dir of SCANNED) {
    walk(join(ROOT, dir), (path, isDir) => {
      const rel = relative(ROOT, path);
      if (!isDir && path.endsWith('.md') && !NOT_SCANNED.some((d) => rel.startsWith(d + sep))) {
        out.push(path);
      }
    });
  }
  return out;
}

/** The candidate path inside one backticked span, or null when it is not a path. */
export function pathOf(token) {
  let t = token.trim();
  if (!t || /[\s*<>{}$|"'`,;()[\]=…]/.test(t)) return null;
  if (/^[a-z][\w+.-]*:\/\//i.test(t) || t.startsWith('/') || t.startsWith('@')) return null;
  t = t.replace(/#.*$/, '').replace(/(:\d+(-\d+)?)+$/, '');
  if (!t.includes('/') && !EXTENSIONS.test(t)) return null;
  if (!EXTENSIONS.test(t) && !t.endsWith('/')) return null;
  if (NOT_HERE.some((re) => re.test(t))) return null;
  return t.replace(/^\.\//, '');
}

/** Every backticked path in the scanned documents that resolves to nothing. */
export function missingPaths() {
  const files = [];
  walk(ROOT, (path, isDir) => files.push(relative(ROOT, path) + (isDir ? '/' : '')));
  const packages = readdirSync(join(ROOT, 'packages')).filter((name) =>
    statSync(join(ROOT, 'packages', name)).isDirectory(),
  );
  function exists(path, docDir) {
    if (existsSync(join(ROOT, path)) || existsSync(join(docDir, path))) return true;
    for (const name of packages) {
      if (existsSync(join(ROOT, 'packages', name, path))) return true;
      if (existsSync(join(ROOT, 'packages', name, 'src', path))) return true;
    }
    // A built file (`dist/worker.js`) stands for its source.
    const source = path.replace(/^dist\//, '').replace(/\.js$/, '.ts');
    if (source !== path && exists(source, docDir)) return true;
    const [first, ...rest] = path.split('/');
    if (rest.length && packages.includes(first)) {
      if (existsSync(join(ROOT, 'packages', first, 'src', ...rest))) return true;
    }
    return files.some((f) => f.endsWith('/' + path));
  }

  const missing = [];
  for (const file of scannedDocuments()) {
    const rel = relative(ROOT, file);
    let fenced = false;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*(```|~~~)/.test(line)) {
          fenced = !fenced;
          return;
        }
        if (fenced) return;
        for (const match of line.matchAll(/`([^`\n]+)`/g)) {
          const path = pathOf(match[1]);
          if (!path || OPTIONAL.has(path) || PLANNED[rel]?.has(path)) continue;
          if (!exists(path, dirname(file))) missing.push({ file: rel, line: i + 1, path });
        }
      });
  }
  return missing;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const missing = missingPaths();
  for (const m of missing) console.log(`${m.file}:${m.line}  ${m.path}`);
  console.log(`${missing.length} missing`);
  process.exitCode = missing.length ? 1 : 0;
}
