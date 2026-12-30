-- Link-preview images served from this server (services/preview-images.ts): the image a preview
-- names, fetched once through the public-address transport and re-encoded, so a reader's browser
-- never asks the third-party host for it. One row per blip; `source_url` is the preview image it
-- was made from, so a changed preview is fetched again. `bytes` is null when the image could not
-- be read; `fetched_at` says when to try again.
--
-- Rolling-safe: additive. An old pod never reads it. Re-runnable.
-- Rollback: DROP TABLE link_preview_images.
CREATE TABLE IF NOT EXISTS link_preview_images (
  blip_id uuid PRIMARY KEY REFERENCES blips(id) ON DELETE CASCADE,
  source_url text NOT NULL,
  content_type text,
  bytes bytea,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((bytes IS NULL) = (content_type IS NULL))
);
