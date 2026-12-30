import { describe, expect, it } from 'vitest';
import {
  decodeFeed,
  MAX_FEED_BYTES,
  legacyIdentityText,
  parseFeed,
  parseFeedWithin,
} from './rss-parser.js';

describe('bounded RSS/Atom parsing', () => {
  it('decodes named and numeric HTML entities once without changing fallback dedupe identities', () => {
    const feed = parseFeed(
      `<rss><channel><item><title><![CDATA[News &mdash; today]]></title><description><![CDATA[<p>A&zwnj;B costs &#36;5 &#x2014; &copy; today.</p><p>&lt;img src=x onerror=alert(1)&gt; &amp;lt;b&amp;gt;</p><script>evil()</script>]]></description></item></channel></rss>`,
      'https://feed.test',
    );
    expect(must(feed.entries[0]).title).toBe('News — today');
    expect(must(feed.entries[0]).body).toBe(
      'A\u200cB costs $5 — © today.\n\n<img src=x onerror=alert(1)> &lt;b&gt;',
    );
    const oldIdentity =
      'News &mdash; today\nA&zwnj;B costs &#36;5 &#x2014; &copy; today.\n\n<img src=x onerror=alert(1)> <b>\n';
    expect(must(feed.entries[0]).hash).toBe(createHash('sha256').update(oldIdentity).digest('hex'));
  });
  it('reads RSS CDATA, encoded content, stable GUIDs and dates', () => {
    const feed = parseFeed(
      `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>A &amp; B</title><item><guid>same</guid><title>First</title><link>/post</link><pubDate>Fri, 18 Sep 2026 12:00:00 GMT</pubDate><content:encoded><![CDATA[<p>Hello</p><script>evil()</script>]]></content:encoded></item></channel></rss>`,
      'https://feed.test/rss',
    );
    expect(feed.title).toBe('A & B');
    expect(feed.entries[0]).toMatchObject({
      title: 'First',
      body: 'Hello',
      url: 'https://feed.test/post',
      publishedAt: new Date('2026-09-18T12:00:00Z'),
    });
    const edited = parseFeed(
      '<rss><channel><item><guid>same</guid><title>Edited</title></item></channel></rss>',
      'https://feed.test',
    );
    expect(must(edited.entries[0]).hash).toBe(must(feed.entries[0]).hash);
  });
  it('reads Atom alternate links, nested XHTML and rejects executable link schemes', () => {
    const feed = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><entry><id>x</id><title>Entry</title><link rel="self" href="/self"/><link rel="alternate" href="/article"/><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Hello <b>world</b></p></div></content></entry><entry><title>Unsafe link</title><link href="javascript:alert(1)"/></entry></feed>`,
      'https://atom.test/feed',
    );
    expect(must(feed.entries[0]).url).toBe('https://atom.test/article');
    expect(must(feed.entries[0]).body).toMatch(/Hello\s+world/);
    expect(must(feed.entries[1]).url).toBeNull();
  });
  it('refuses DTDs/entities, malformed XML, excessive nesting and oversized feeds', () => {
    expect(() =>
      parseFeed('<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss/>', 'https://x.test'),
    ).toThrow(/DTD/);
    expect(() => parseFeed('<rss><channel>&unknown;</channel></rss>', 'https://x.test')).toThrow();
    expect(() => parseFeed('<rss><channel></rss>', 'https://x.test')).toThrow();
    expect(() =>
      parseFeed('<rss>' + '<x>'.repeat(49) + '</x>'.repeat(49) + '</rss>', 'https://x.test'),
    ).toThrow(/nesting/);
    expect(() => parseFeed(' '.repeat(MAX_FEED_BYTES + 1), 'https://x.test')).toThrow(/2 MiB/);
    expect(() => parseFeed('<html/>', 'https://x.test')).toThrow(/RSS/);
  });
  it('reads an item that carries a whole HTML page, doctype and all, as text', () => {
    const feed = parseFeed(
      '<rss><channel><item><guid>page</guid><title>Page</title><description><![CDATA[<!DOCTYPE html><html><body><p>Whole page</p></body></html>]]></description></item>' +
        '<item><guid>escaped</guid><title>Escaped</title><description>&lt;!DOCTYPE html&gt;&lt;!ENTITY note&gt; text</description></item></channel></rss>',
      'https://x.test',
    );
    expect(feed.entries.map((e) => e.body)).toEqual(['Whole page', 'text']);
  });
});

describe('the encoding a feed is read in', () => {
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  it('follows the charset of the Content-Type', () => {
    const bytes = latin1('<rss><channel><item><title>Café à Paris</title></item></channel></rss>');
    expect(decodeFeed(bytes, 'application/rss+xml; charset=ISO-8859-1')).toContain('Café à Paris');
    // windows-1252 puts curly quotes where ISO-8859-1 has control codes.
    expect(
      decodeFeed(Buffer.from([0x93, 0x68, 0x69, 0x94]), 'text/xml; charset="windows-1252"'),
    ).toBe('“hi”');
  });
  it('follows the XML declaration when the header names no charset', () => {
    const xml = decodeFeed(
      latin1(
        '<?xml version="1.0" encoding="ISO-8859-1"?><rss><channel><item><title>Naïve</title></item></channel></rss>',
      ),
      'application/rss+xml',
    );
    expect(must(parseFeed(xml, 'https://x.test').entries[0]).title).toBe('Naïve');
  });
  it('lets a byte-order mark and then the header outrank the declaration, and defaults to UTF-8', () => {
    const declaredLatin1 = '<?xml version="1.0" encoding="ISO-8859-1"?><rss>é</rss>';
    expect(decodeFeed(Buffer.from(declaredLatin1, 'utf8'), 'text/xml; charset=utf-8')).toBe(
      declaredLatin1,
    );
    expect(
      decodeFeed(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(declaredLatin1)])),
    ).toBe(declaredLatin1);
    expect(decodeFeed(Buffer.from('<rss>é</rss>'))).toBe('<rss>é</rss>');
    expect(decodeFeed(Buffer.from('<rss>é</rss>'), 'text/xml; charset=no-such-thing')).toBe(
      '<rss>é</rss>',
    );
  });
});

describe('the fallback identity of an item with no id or link', () => {
  it('reads exactly as it always has, so imported items are not imported again', () => {
    // Expected values are the output of the expressions this scan replaced.
    for (const [input, identity] of [
      [
        '<p>One</p><div class="x">Two<br/>Three</div><h2>Four</h2><h7>Five</h7>',
        'One\n\nTwo\nThree\n\nFour\nFive',
      ],
      ['<script>a</script>b<STYLE >c</style >d<script>never closed', 'bdnever closed'],
      ['a < b > c <b>bold</b> <scripts>x</scripts> &amp;lt; &nbsp;end', 'a  c bold x <  end'],
      ['<style>x</script>y</style>z<script src="u"></SCRIPT\n>w', 'zw'],
      ['tail <p unclosed', 'tail <p unclosed'],
    ])
      expect(legacyIdentityText(must(input))).toBe(identity);
  });

  it('takes time in proportion to the text, whatever the text holds', () => {
    const size = 256 * 1024;
    for (const text of [
      '<'.repeat(size),
      '<p '.repeat(size / 3),
      '<script>'.repeat(size / 8),
      '<style>x</script>'.repeat(size / 16),
    ]) {
      const started = performance.now();
      legacyIdentityText(text);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});

describe('reading a feed on its own thread', () => {
  // A document at the size limit: far more work than the deadline below allows,
  // on any machine, so the thread is always still busy when it is stopped.
  const open = '<rss><channel><item><guid>slow</guid><description><![CDATA[<ul>';
  const close = ']]></description></item></channel></rss>';
  const slowFeed = `${open}${'<li>item'.repeat(
    Math.floor((MAX_FEED_BYTES - open.length - close.length) / 8),
  )}${close}`;

  it('returns what parseFeed returns', async () => {
    const xml =
      '<rss><channel><title>Thread</title><item><guid>one</guid><title>First</title><link>/a</link></item></channel></rss>';
    expect(await parseFeedWithin(xml, 'https://feed.test')).toEqual(
      parseFeed(xml, 'https://feed.test'),
    );
  });

  it("gives the owner parseFeed's own reason when the document is refused", async () => {
    await expect(
      parseFeedWithin('<!DOCTYPE rss [<!ENTITY x "y">]><rss/>', 'https://x.test'),
    ).rejects.toThrow(/DTD/);
    await expect(parseFeedWithin('<html/>', 'https://x.test')).rejects.toThrow(/RSS/);
  });

  it('stops a document that takes too long, and the caller goes on meanwhile', async () => {
    expect(Buffer.byteLength(slowFeed)).toBeLessThanOrEqual(MAX_FEED_BYTES);
    let ticks = 0;
    const tick = setInterval(() => (ticks += 1), 20);
    const started = Date.now();
    try {
      await expect(parseFeedWithin(slowFeed, 'https://x.test', 250)).rejects.toThrow(
        'Feed took too long to read',
      );
    } finally {
      clearInterval(tick);
    }
    // Stopped at the deadline, not when the document would have been read.
    expect(Date.now() - started).toBeLessThan(5_000);
    // The caller's own timers kept firing while the document was being read.
    expect(ticks).toBeGreaterThanOrEqual(3);
  }, 20_000);
});
import { createHash } from 'node:crypto';
import { must } from '../errors.js';
