-- What somebody started in an account workspace belongs to the workspace (ADR-0035), so it
-- must not depend on their account. Closing an account fences that person's own content
-- (0057: lookups require the owner's account open, and a write to the rows of a closed
-- account is refused). This migration lifts both for rows in a workspace and for nothing
-- else: a personal row behaves exactly as before. Additive, re-runnable, and safe with the
-- previous release running, which never sees a workspace.

CREATE OR REPLACE FUNCTION omr_workspace_org(org uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM organizations WHERE id = org AND state IS NOT NULL)
$$;

-- A container's owner counts as open, or the container lives in a workspace.
CREATE OR REPLACE FUNCTION omr_container_open(owner uuid, org uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT omr_account_open(owner) OR omr_workspace_org(org)
$$;

-- 0057's owner resolution, with one change: a container in a workspace names no owner, so
-- neither it nor anything that hangs off it is fenced by its starter's account.
CREATE OR REPLACE FUNCTION omr_closure_container_owners(table_name text, row_data jsonb) RETURNS uuid[]
LANGUAGE plpgsql AS $$
DECLARE owners uuid[] := '{}'; parent record; parent_data jsonb;
BEGIN
  IF table_name IN ('radars','topics','agents','dashboards','integrations')
     AND NOT omr_workspace_org((row_data->>'organization_id')::uuid) THEN
    owners := array_append(owners, (row_data->>'owner_id')::uuid);
  END IF;
  FOR parent IN
    SELECT a.attname AS column_name, p.relname AS parent_table
    FROM pg_constraint c
    JOIN pg_class t ON t.oid=c.conrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_class p ON p.oid=c.confrelid
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
    JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=c.confkey[1]
    WHERE c.contype='f' AND n.nspname='public' AND t.relname=table_name
      AND cardinality(c.conkey)=1 AND b.attname='id'
      AND p.relname IN ('radars','topics','agents','dashboards','blips','agent_memories',
        'agent_briefs','integrations','helpdesk_requests','notifications',
        'radar_subscriptions','radar_feeds','radar_webhooks')
  LOOP
    IF row_data->>parent.column_name IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT to_jsonb(p) FROM public.%I p WHERE id=$1', parent.parent_table)
      INTO parent_data USING (row_data->>parent.column_name)::uuid;
    IF parent_data IS NOT NULL THEN
      owners := owners || omr_closure_container_owners(parent.parent_table, parent_data);
    END IF;
  END LOOP;
  RETURN owners;
END $$;

-- 0057's writer guard, with one change: the `owner_id` column of a row in a workspace is not
-- asserted open, so content can be handed on from a starter whose account is closed.
CREATE OR REPLACE FUNCTION omr_closure_writer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb := to_jsonb(NEW); old_data jsonb; affected uuid[]; column_name text; account_id uuid;
BEGIN
  IF TG_OP='UPDATE' THEN old_data := to_jsonb(OLD); END IF;
  affected := omr_closure_container_owners(TG_TABLE_NAME, data);
  IF TG_OP='UPDATE' THEN
    affected := affected || omr_closure_container_owners(TG_TABLE_NAME, old_data);
  END IF;
  FOREACH column_name IN ARRAY coalesce(TG_ARGV, ARRAY[]::text[]) LOOP
    IF TG_OP='INSERT' OR column_name='owner_id' OR data->>column_name IS DISTINCT FROM old_data->>column_name THEN
      IF column_name='owner_id' AND omr_workspace_org((data->>'organization_id')::uuid) THEN CONTINUE; END IF;
      affected := array_append(affected, (data->>column_name)::uuid);
    END IF;
  END LOOP;
  FOR account_id IN SELECT DISTINCT x FROM unnest(affected) x WHERE x IS NOT NULL ORDER BY x LOOP
    PERFORM omr_assert_account_open(account_id);
  END LOOP;
  RETURN NEW;
END $$;
