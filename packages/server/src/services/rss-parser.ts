import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { convert } from 'html-to-text';
import { SaxesParser } from 'saxes';
import { must } from '../errors.js';

export const MAX_FEED_BYTES = 2 * 1024 * 1024;
export interface FeedEntry {
  hash: string;
  title: string;
  body: string;
  url: string | null;
  publishedAt: Date | null;
}
export interface ParsedFeed {
  title: string | null;
  entries: FeedEntry[];
}

/** What rss-parser-worker.ts receives as workerData. */
export interface FeedParserWorkerData {
  xml: string;
  base: string;
}
/** What rss-parser-worker.ts posts back: the feed, or why it could not be read. */
export type FeedParserWorkerResult = { feed: ParsedFeed } | { error: string };

// Generous: an ordinary feed at the size limit reads in seconds, and the
// deadline is there for the document that would otherwise never finish.
const PARSE_DEADLINE_MS = 60_000;

/**
 * `parseFeed` on a disposable thread, stopped at a deadline.
 *
 * A feed is up to 2 MiB of somebody else's markup, read by parsers this project
 * does not own, and how long a document keeps them busy is the document's
 * choice. On a thread of its own the process that polls goes on with everything
 * else meanwhile, and a document that is not read in time is a failed poll like
 * any other. The thread is the same disposable kind email-parser.ts uses.
 */
export async function parseFeedWithin(
  xml: string,
  base: string,
  deadlineMs = PARSE_DEADLINE_MS,
): Promise<ParsedFeed> {
  const source = import.meta.url.endsWith('.ts');
  const url = new URL(
    source ? './rss-parser-worker.ts' : './rss-parser-worker.js',
    import.meta.url,
  );
  const options = {
    workerData: { xml, base } satisfies FeedParserWorkerData,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
    execArgv: [],
  };
  // Source runs use tsx's explicit import API; deployed workers execute built JS directly.
  const worker = source
    ? new Worker(
        `require(${JSON.stringify(createRequire(import.meta.url).resolve('tsx/esm/api'))}).tsImport(${JSON.stringify(url.href)}, ${JSON.stringify(import.meta.url)})`,
        { ...options, eval: true },
      )
    : new Worker(url, options);
  let deadline: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ParsedFeed>((resolve, reject) => {
      const unreadable = () => reject(new Error('Feed could not be read'));
      deadline = setTimeout(() => reject(new Error('Feed took too long to read')), deadlineMs);
      worker.once('error', unreadable);
      worker.once('exit', unreadable);
      worker.once('message', (result: FeedParserWorkerResult) => {
        if ('error' in result) reject(new Error(result.error));
        else resolve(result.feed);
      });
    });
  } finally {
    clearTimeout(deadline);
    await worker.terminate();
  }
}

/**
 * Replace every tag that `open` begins, up to the first `>` after it.
 *
 * One pass, left to right: each step starts where the last one ended, so the
 * cost follows the text's length whatever the text holds.
 */
function replaceTags(value: string, open: RegExp, replacement: string): string {
  const parts: string[] = [];
  let kept = 0;
  for (let match = open.exec(value); match; match = open.exec(value)) {
    const end = value.indexOf('>', open.lastIndex);
    // No tag closes after this point, so none of the remaining ones can either.
    if (end === -1) break;
    parts.push(value.slice(kept, match.index), replacement);
    kept = open.lastIndex = end + 1;
  }
  parts.push(value.slice(kept));
  return parts.join('');
}

/** Remove each `<script>` and `<style>` element, up to its own closing tag. */
function dropScriptAndStyle(value: string): string {
  const parts: string[] = [];
  let kept = 0;
  const open = /<(script|style)\b/gi;
  // A name with no closing tag ahead has none ahead of any later opening either.
  const unclosed = new Set<string>();
  for (let match = open.exec(value); match; match = open.exec(value)) {
    const name = must(match[1]).toLowerCase();
    if (unclosed.has(name)) continue;
    const tagEnd = value.indexOf('>', open.lastIndex);
    if (tagEnd === -1) break;
    const close = new RegExp(`</${name}\\s*>`, 'gi');
    close.lastIndex = tagEnd + 1;
    if (!close.exec(value)) {
      unclosed.add(name);
      continue;
    }
    parts.push(value.slice(kept, match.index));
    kept = open.lastIndex = close.lastIndex;
  }
  parts.push(value.slice(kept));
  return parts.join('');
}

export function legacyIdentityText(value: string): string {
  // Keep the fallback identity stable for already imported items without GUIDs
  // or URLs. Presentation improvements must not make those entries import again.
  const withoutCode = dropScriptAndStyle(value);
  const withBreaks = replaceTags(withoutCode, /<\/?(?:p|div|br|li|h[1-6])\b/gi, '\n');
  return replaceTags(withBreaks, /</g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim();
}
function plain(value: string): string {
  // Decode HTML entities while extracting feed content, never in the Markdown
  // renderer. Encoded markup is text rather than a second HTML parsing pass.
  return convert(value, {
    wordwrap: false,
    preserveNewlines: true,
    limits: { maxInputLength: MAX_FEED_BYTES },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'h1', options: { uppercase: false } },
      { selector: 'h2', options: { uppercase: false } },
      { selector: 'h3', options: { uppercase: false } },
    ],
  }).trim();
}
function link(value: string, base: string): string | null {
  if (!value.trim()) return null;
  try {
    const url = new URL(value.trim(), base);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      ? url.toString().slice(0, 2048)
      : null;
  } catch {
    return null;
  }
}

/** Strict XML, no DTD/custom entities, fixed byte and nesting limits. */
export function parseFeed(xml: string, base: string): ParsedFeed {
  if (Buffer.byteLength(xml) > MAX_FEED_BYTES) throw new Error('Feed exceeds the 2 MiB limit');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new Error('Feed DTDs and custom entities are not supported');
  const parser = new SaxesParser({ xmlns: true });
  const stack: Array<{ name: string; text: string }> = [];
  const entries: FeedEntry[] = [];
  let title: string | null = null;
  let item: Record<string, string> | null = null;
  let itemDepth = 0;
  let root = '';
  parser.on('doctype', () => {
    throw new Error('Feed DTDs are not supported');
  });
  parser.on('opentag', (tag) => {
    if (stack.length >= 48) throw new Error('Feed XML nesting exceeds the limit');
    const name = tag.local.toLowerCase();
    stack.push({ name, text: '' });
    if (stack.length === 1) root = name;
    if (
      (root === 'rss' && name === 'item' && stack.length === 3) ||
      (root === 'feed' && name === 'entry' && stack.length === 2)
    ) {
      item = {};
      itemDepth = stack.length;
    }
    if (item && name === 'link' && stack.length === itemDepth + 1) {
      const attrs = Object.values(tag.attributes);
      const href = attrs.find((a) => a.local === 'href')?.value;
      const rel = attrs.find((a) => a.local === 'rel')?.value;
      if (href && (!rel || rel === 'alternate') && !item['link']) item['link'] = href;
    }
  });
  const text = (value: string) => {
    const node = stack[stack.length - 1];
    if (node) node.text += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const node = stack.pop();
    if (!node) return;
    if (item && stack.length === itemDepth) {
      item[node.name] ??= node.text;
    } else if (item && stack.length === itemDepth - 1) {
      const entryTitle = plain(item['title'] ?? '').slice(0, 300);
      const rawBody =
        item['encoded'] ?? item['content'] ?? item['description'] ?? item['summary'] ?? '';
      const body = plain(rawBody).slice(0, 90_000);
      const url = link(item['link'] ?? '', base);
      const rawDate = item['published'] ?? item['pubdate'] ?? item['updated'] ?? item['date'];
      const date = rawDate ? new Date(rawDate) : null;
      const publishedAt = date && Number.isFinite(date.getTime()) ? date : null;
      const identity =
        item['id']?.trim() ||
        item['guid']?.trim() ||
        url ||
        `${legacyIdentityText(item['title'] ?? '').slice(0, 300)}\n${legacyIdentityText(rawBody).slice(0, 90_000)}\n${rawDate ?? ''}`;
      if (entryTitle || body || url)
        entries.push({
          hash: createHash('sha256').update(identity).digest('hex'),
          title: entryTitle,
          body,
          url,
          publishedAt,
        });
      if (entries.length > 20_000) throw new Error('Feed exceeds the 20,000 entry document limit');
      item = null;
    } else if (
      !item &&
      node.name === 'title' &&
      !title &&
      ((root === 'rss' && stack.length === 2) || (root === 'feed' && stack.length === 1))
    ) {
      title = plain(node.text).slice(0, 300) || null;
    }
    const parent = stack[stack.length - 1];
    // Preserve nested XHTML text without copying complete items into their parent.
    if (parent && item && stack.length > itemDepth) parent.text += ` ${node.text}`;
  });
  parser.write(xml).close();
  if (root !== 'rss' && root !== 'feed')
    throw new Error('That URL did not return an RSS 2.0 or Atom feed');
  return { title, entries };
}
