-- The current workspace of a browser session (ADR-0035). Additive and safe with the previous
-- release running: one nullable column that release never selects or writes. NULL is Personal,
-- which is what every existing session is. A workspace that is deleted sends the session back
-- to Personal. One exception: the previous release's account export refuses a column it does not
-- know, so an export started during the rollout fails until the new release is serving.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES organizations (id) ON DELETE SET NULL;
