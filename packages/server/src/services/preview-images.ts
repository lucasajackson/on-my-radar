/**
 * Link-preview images, served from this server.
 *
 * A preview's image is a URL on somebody else's host, chosen by whoever wrote
 * the link's page. Put straight into an `<img>`, every reader's browser would
 * ask that host for it, telling it who read the card and when. Instead the
 * server fetches it, through the same public-address transport as the preview
 * itself, re-encodes it as a small WebP, and keeps the copy; readers get it from
 * here, behind the blip's own read access.
 *
 * Fetched the first time somebody reads the card rather than at capture: a feed
 * imports links by the thousand that nobody may ever open.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { getDb, schema } from '../db/client.js';
import { env } from '../env.js';
import { notFound, type Actor } from '../http.js';
import { logger } from '../logger.js';
import { requireRadarOf } from './access.js';
import { publicRequest } from './public-request.js';
import { IMAGE_DECODE_LIMITS } from './image-decode-limits.js';

export const PREVIEW_IMAGE_LIMITS = {
  ...IMAGE_DECODE_LIMITS,
  /** Largest image read from the host. */
  bytes: 5 * 1024 * 1024,
  /** The copy kept fits inside this square. */
  side: 1200,
  fetchMs: 8_000,
  redirects: 3,
  /** How long an image that could not be read is left before it is tried again. */
  retryMs: 24 * 60 * 60_000,
  /** Fetches and decodes at once in this process (`inFlight`), and how many more may wait. */
  waiting: 64,
} as const;

const READABLE_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'heif']);

/** Where a reader loads a preview's image: versioned by its source, so a new preview is a new URL. */
export function previewImagePath(blipId: string, sourceUrl: string): string {
  const version = createHash('sha256').update(sourceUrl).digest('hex').slice(0, 12);
  return `/api/blips/${blipId}/preview-image?v=${version}`;
}

/** The same image on a published radar, under its public identity. */
export function publicPreviewImagePath(memberPath: string, slug: string, blipId: string): string {
  return memberPath.replace(`/api/blips/${blipId}/`, `/api/public/radars/${slug}/blips/${blipId}/`);
}

/**
 * Kept by the reader's own browser only, and for an hour: the URL changes with
 * the image, and a share withdrawn is not served again past that.
 */
export const PREVIEW_IMAGE_CACHE = 'private, max-age=3600';

export interface PreviewImage {
  bytes: Buffer;
  contentType: string;
}

/** The preview image of a blip `actor` may read, refused as not found otherwise. */
export async function readPreviewImage(actor: Actor, blipId: string): Promise<PreviewImage> {
  const [blip] = await getDb()
    .select({ radarId: schema.blips.radarId, preview: schema.blips.preview })
    .from(schema.blips)
    .where(eq(schema.blips.id, blipId))
    .limit(1);
  if (!blip) throw notFound('Blip not found');
  await requireRadarOf('Blip', blip.radarId, actor, 'read');
  const image = blip.preview?.imageUrl ? await previewImage(blipId, blip.preview.imageUrl) : null;
  if (!image) throw notFound('This blip has no preview image');
  return image;
}

/**
 * The served copy of `sourceUrl`, the image a blip's preview names, or null
 * when there is none to give. The caller has already decided the reader may
 * read the blip.
 */
export async function previewImage(
  blipId: string,
  sourceUrl: string,
): Promise<PreviewImage | null> {
  const [kept] = await getDb()
    .select()
    .from(schema.linkPreviewImages)
    .where(eq(schema.linkPreviewImages.blipId, blipId));
  if (kept && kept.sourceUrl === sourceUrl) {
    if (kept.bytes && kept.contentType) return { bytes: kept.bytes, contentType: kept.contentType };
    if (Date.now() - kept.fetchedAt.getTime() < PREVIEW_IMAGE_LIMITS.retryMs) return null;
  }
  const key = `${blipId}\n${sourceUrl}`;
  let fetching = inProgress.get(key);
  if (!fetching) {
    fetching = inTurn(() => fetchAndKeep(blipId, sourceUrl)).finally(() => inProgress.delete(key));
    inProgress.set(key, fetching);
  }
  return fetching;
}

const inProgress = new Map<string, Promise<PreviewImage | null>>();
let running = 0;
const queue: Array<() => void> = [];

/** At most `inFlight` fetches at once; past `waiting` more, the reader gets no image this time. */
async function inTurn(work: () => Promise<PreviewImage | null>): Promise<PreviewImage | null> {
  if (running >= PREVIEW_IMAGE_LIMITS.inFlight) {
    if (queue.length >= PREVIEW_IMAGE_LIMITS.waiting) return null;
    // A finishing fetch hands its slot straight to the next in line.
    await new Promise<void>((resolve) => queue.push(resolve));
  } else running += 1;
  try {
    return await work();
  } finally {
    const next = queue.shift();
    if (next) next();
    else running -= 1;
  }
}

async function fetchAndKeep(blipId: string, sourceUrl: string): Promise<PreviewImage | null> {
  const image = await fetchImage(sourceUrl).catch((err: unknown) => {
    logger.debug({ err, blipId }, 'preview image could not be read');
    return null;
  });
  const row = {
    blipId,
    sourceUrl,
    contentType: image?.contentType ?? null,
    bytes: image?.bytes ?? null,
    fetchedAt: new Date(),
  };
  // The blip may have gone meanwhile; then there is nothing to keep it for.
  await getDb()
    .insert(schema.linkPreviewImages)
    .values(row)
    .onConflictDoUpdate({ target: schema.linkPreviewImages.blipId, set: row })
    .catch((err: unknown) => logger.debug({ err, blipId }, 'preview image not kept'));
  return image;
}

/** The image at `sourceUrl`, read through the public-address transport and re-encoded. */
async function fetchImage(sourceUrl: string): Promise<PreviewImage | null> {
  let current = new URL(sourceUrl);
  const deadline = Date.now() + PREVIEW_IMAGE_LIMITS.fetchMs;
  for (let hop = 0; hop <= PREVIEW_IMAGE_LIMITS.redirects; hop += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const res = await publicRequest(current, {
      timeoutMs: remaining,
      maxBytes: PREVIEW_IMAGE_LIMITS.bytes + 1,
      headers: {
        'user-agent': `OnMyRadarBot/1.0 (+${env().APP_URL})`,
        accept: 'image/webp,image/png,image/jpeg,image/gif,image/avif',
        'accept-encoding': 'identity',
      },
      wantsBody: (status, headers) =>
        status >= 200 && status < 300 && /^image\//i.test(headers['content-type'] ?? ''),
    });
    if (res.status >= 300 && res.status < 400) {
      if (!res.headers.location) return null;
      current = new URL(res.headers.location, current);
      continue;
    }
    if (res.status < 200 || res.status >= 300) return null;
    if (!/^image\//i.test(res.headers['content-type'] ?? '')) return null;
    if (res.bytes.byteLength === 0 || res.bytes.byteLength > PREVIEW_IMAGE_LIMITS.bytes)
      return null;
    return { bytes: await reencode(res.bytes), contentType: 'image/webp' };
  }
  return null;
}

/**
 * A still raster image as a WebP inside the size square. Anything sharp cannot
 * read as one of the common photo formats (an SVG, a PDF, a TIFF) is refused, and so is an
 * image past the shared decode limits: over 8 megapixels, more than four channels, or more
 * than 8 bits a channel. Nothing of the original file but its first frame's pixels is kept.
 */
async function reencode(bytes: Buffer): Promise<Buffer> {
  const image = sharp(bytes, {
    failOn: 'error',
    limitInputPixels: PREVIEW_IMAGE_LIMITS.pixels,
    limitInputChannels: PREVIEW_IMAGE_LIMITS.channels,
    animated: false,
  });
  try {
    const { format, width, height, depth } = await image.metadata();
    if (!READABLE_FORMATS.has(format)) throw new Error(`unsupported image: ${format}`);
    if (
      !width ||
      !height ||
      width > PREVIEW_IMAGE_LIMITS.dimension ||
      height > PREVIEW_IMAGE_LIMITS.dimension ||
      width * height > PREVIEW_IMAGE_LIMITS.pixels ||
      depth !== 'uchar'
    )
      throw new Error('image outside the decode limits');
    return await image
      .timeout({ seconds: PREVIEW_IMAGE_LIMITS.decodeSeconds })
      .rotate()
      .resize({
        width: PREVIEW_IMAGE_LIMITS.side,
        height: PREVIEW_IMAGE_LIMITS.side,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 75 })
      .toBuffer();
  } finally {
    image.destroy();
  }
}
