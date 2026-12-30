/**
 * What this server agrees to decode from an image someone else chose: an attachment opened in the
 * image viewer, or the picture a link preview names. One set of limits for every such decode.
 */
export const IMAGE_DECODE_LIMITS = {
  pixels: 8_000_000,
  dimension: 8192,
  /** At most RGBA. */
  channels: 4,
  decodeSeconds: 5,
  /** Decodes at once in this process, per kind of reader. */
  inFlight: 2,
} as const;
