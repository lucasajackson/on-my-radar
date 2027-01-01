-- Account workspaces (ADR-0035): a team organization that an external owner (an account)
-- can switch on and off, whose members' roles grant on everything in it. This migration is
-- additive and forward-only, and is safe with the previous release still running:
--
--   * Two nullable columns on `organizations`. The previous release never selects them.
--   * `memberships.role` learns one more value, `viewer`. The previous release only reads
--     roles it wrote, and a workspace is the only place a viewer is ever written.
--   * Three BEFORE triggers that do nothing for any row that exists or can be written
--     today: each first asks whether the organization is a workspace, and none is.
--
-- Nothing here changes what anyone can read or write. The grant itself is `access.ts`.

-- ## The workspace marker
-- `state` is NULL for every ordinary organization and 'active' or 'read_only' for a
-- workspace; `external_ref` is the id of the owning account's resource. They are set
-- together or not at all, and only a team organization can be one.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS external_ref text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS state text;
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_workspace_check;
ALTER TABLE organizations ADD CONSTRAINT organizations_workspace_check CHECK (
  (external_ref IS NULL AND state IS NULL)
  OR (external_ref IS NOT NULL AND kind = 'team' AND state IN ('active', 'read_only'))
);
CREATE UNIQUE INDEX IF NOT EXISTS organizations_external_ref_key
  ON organizations (external_ref) WHERE external_ref IS NOT NULL;

ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner', 'admin', 'member', 'guest', 'viewer'));

-- A workspace's members reach its containers by organization, so the lookup needs an index.
CREATE INDEX IF NOT EXISTS radars_org_idx ON radars (organization_id);
CREATE INDEX IF NOT EXISTS topics_org_idx ON topics (organization_id);
CREATE INDEX IF NOT EXISTS agents_org_idx ON agents (organization_id);
CREATE INDEX IF NOT EXISTS dashboards_org_idx ON dashboards (organization_id);

-- ## Slugs are unique per workspace
-- In a personal organization one person's slugs are already unique, and an install
-- organization shares one namespace badly on purpose, so the rule is only for a workspace:
-- no two radars, arrays or agents in it share a slug, whoever started them. The advisory
-- lock serialises two creates of the same slug, which a unique index would do for free if
-- it could be partial on another table's column. The error names a constraint so that
-- `withUniqueSlug` retries it exactly as it retries the per-owner one.
CREATE OR REPLACE FUNCTION omr_workspace_slug_unique() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE taken boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = NEW.organization_id AND state IS NOT NULL) THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'omr-workspace-slug:' || NEW.organization_id::text || ':' || TG_TABLE_NAME || ':' || NEW.slug, 0));
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM %I WHERE organization_id = $1 AND slug = $2 AND id <> $3)', TG_TABLE_NAME)
    INTO taken USING NEW.organization_id, NEW.slug, NEW.id;
  IF taken THEN
    RAISE EXCEPTION 'That address is already used in this workspace'
      USING ERRCODE = '23505', CONSTRAINT = TG_TABLE_NAME || '_workspace_slug_key';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS workspace_slug_unique ON radars;
CREATE TRIGGER workspace_slug_unique BEFORE INSERT OR UPDATE OF slug, organization_id ON radars
  FOR EACH ROW EXECUTE FUNCTION omr_workspace_slug_unique();
DROP TRIGGER IF EXISTS workspace_slug_unique ON topics;
CREATE TRIGGER workspace_slug_unique BEFORE INSERT OR UPDATE OF slug, organization_id ON topics
  FOR EACH ROW EXECUTE FUNCTION omr_workspace_slug_unique();
DROP TRIGGER IF EXISTS workspace_slug_unique ON agents;
CREATE TRIGGER workspace_slug_unique BEFORE INSERT OR UPDATE OF slug, organization_id ON agents
  FOR EACH ROW EXECUTE FUNCTION omr_workspace_slug_unique();

-- ## Deleting a person never deletes what they started in a workspace
-- `owner_id` is `ON DELETE CASCADE` on all four containers, and in a workspace it means
-- "started by", not "belongs to". This guard sits in front of the cascade: a person who
-- started content in a workspace cannot be deleted until it is handed to somebody else
-- (`reassignWorkspaceContent`). Personal content is unaffected, and nothing in a workspace
-- exists yet.
CREATE OR REPLACE FUNCTION omr_users_keep_workspace_content() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM organizations o WHERE o.state IS NOT NULL AND (
      EXISTS (SELECT 1 FROM radars x WHERE x.owner_id = OLD.id AND x.organization_id = o.id)
      OR EXISTS (SELECT 1 FROM topics x WHERE x.owner_id = OLD.id AND x.organization_id = o.id)
      OR EXISTS (SELECT 1 FROM agents x WHERE x.owner_id = OLD.id AND x.organization_id = o.id)
      OR EXISTS (SELECT 1 FROM dashboards x WHERE x.owner_id = OLD.id AND x.organization_id = o.id))
  ) THEN
    RAISE EXCEPTION 'This person started content in a workspace; reassign it before deleting them'
      USING ERRCODE = '23001';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS users_keep_workspace_content ON users;
CREATE TRIGGER users_keep_workspace_content BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION omr_users_keep_workspace_content();

-- ## Who may hold which membership
-- A viewer exists only in a workspace, and a guest never in one (ADR-0035: no guests in v1).
-- `access.ts` reads each outside that rule as no access, and this holds it at the door.
CREATE OR REPLACE FUNCTION omr_membership_role_fits() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE workspace boolean;
BEGIN
  IF NEW.role IN ('viewer', 'guest') THEN
    SELECT state IS NOT NULL INTO workspace FROM organizations WHERE id = NEW.org_id;
    IF (NEW.role = 'viewer') IS DISTINCT FROM workspace THEN
      RAISE EXCEPTION 'A % cannot be a member of this organization', NEW.role USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS membership_role_fits ON memberships;
CREATE TRIGGER membership_role_fits BEFORE INSERT OR UPDATE OF role, org_id ON memberships
  FOR EACH ROW EXECUTE FUNCTION omr_membership_role_fits();
