-- 0059: who changed what, and a team that always has an owner.
-- "_non_gl": needs tables the ledger SQL harness does not have.
--
-- Until now an edit to a tenant, lease, unit or property overwrote the old value and kept no trace, and units and
-- properties were deleted outright. The database now writes one record_changes row for every insert, update and delete
-- on the tables below, whatever made the change (a form, lease intake, a company data load, the monthly job, SQL).
--
--   H1. A trigger writes it, in the same transaction: a change and its record are kept or lost together.
--   H2. `changes` holds only what differs, as {column: {from, to}}. A deleted row keeps all its values. An update that
--       changes nothing writes nothing.
--   H3. `actor` is the signed-in admin's email. The API sends it as the x-ora-actor header (server/lib/actor.ts) and
--       PostgREST exposes request headers to the transaction. NULL = no signed-in admin: a scheduled job, the tenant
--       portal or SQL. Only the service role can write these tables, so nobody else can put a name here.
--   H4. Insert-only: a row can never be changed or removed.
--   H5. It stores and decides nothing about money: no amount, charge or posting reads this table.
--
-- Team: admin_users (0018) gains one rule. The last owner cannot be demoted or removed, or nobody could manage roles.
--
-- Values are personal and commercial data: RLS on, no policies, no grant to anon or authenticated.
-- ORDERING: apply before deploying the code that uses it (the History and Team pages read it). Existing pages do not.
-- Re-runnable. Undo: drop the triggers, the functions and the table; the history is lost, so export it first.

CREATE TABLE IF NOT EXISTS record_changes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor TEXT,
  table_name TEXT NOT NULL,
  record_id UUID NOT NULL,
  -- The property of a unit, the lease of a rent step or a recurring charge: its page shows these changes too.
  parent_id UUID,
  action TEXT NOT NULL CONSTRAINT record_changes_action CHECK (action IN ('insert', 'update', 'delete')),
  -- What the record was called then: a deleted one has no page left to look it up on.
  label TEXT NOT NULL,
  changes JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS record_changes_record_idx ON record_changes (record_id, id DESC);
CREATE INDEX IF NOT EXISTS record_changes_parent_idx ON record_changes (parent_id, id DESC) WHERE parent_id IS NOT NULL;
COMMENT ON TABLE record_changes IS 'Every change to a tenant, lease, unit, property or team role: who, when, from what, to what. Insert-only.';

ALTER TABLE record_changes ENABLE ROW LEVEL SECURITY;
-- H4 for the API's own key too: Supabase grants it everything on a new table.
REVOKE ALL ON record_changes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON record_changes TO service_role;

DROP TRIGGER IF EXISTS record_changes_immutable ON record_changes;
CREATE TRIGGER record_changes_immutable BEFORE UPDATE OR DELETE ON record_changes FOR EACH ROW EXECUTE FUNCTION gl_reject_change();
DROP TRIGGER IF EXISTS record_changes_no_truncate ON record_changes;
CREATE TRIGGER record_changes_no_truncate BEFORE TRUNCATE ON record_changes FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

-- H3. A setting is '' rather than NULL once a pooled connection has used it. An unreadable one gives no name: the
-- history must never be the reason a change is refused.
CREATE OR REPLACE FUNCTION request_actor() RETURNS TEXT
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN NULLIF(btrim(NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'x-ora-actor'), '');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- H1, H2. SECURITY DEFINER: the row is written whatever role made the change, and no role is granted INSERT.
CREATE OR REPLACE FUNCTION record_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old JSONB := CASE WHEN TG_OP = 'INSERT' THEN '{}' ELSE to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP = 'DELETE' THEN '{}' ELSE to_jsonb(NEW) END;
  v_row JSONB := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  v_changes JSONB;
  v_lease UUID;
  v_label TEXT;
BEGIN
  SELECT jsonb_object_agg(key, jsonb_build_object('from', o.value, 'to', n.value)) INTO v_changes
    FROM jsonb_each(v_old) o FULL JOIN jsonb_each(v_new) n USING (key)
   WHERE COALESCE(o.value, 'null') IS DISTINCT FROM COALESCE(n.value, 'null') AND key NOT IN ('id', 'created_at');
  IF v_changes IS NULL AND TG_OP = 'UPDATE' THEN RETURN NULL; END IF;

  IF TG_TABLE_NAME = 'units' THEN
    v_label := concat_ws(', ', (SELECT p.name FROM properties p WHERE p.id = (v_row->>'property_id')::uuid), 'suite ' || (v_row->>'suite'));
  ELSIF TG_TABLE_NAME IN ('leases', 'lease_rent_schedule', 'lease_recurring_charges') THEN
    v_lease := (CASE WHEN TG_TABLE_NAME = 'leases' THEN v_row->>'id' ELSE v_row->>'lease_id' END)::uuid;
    IF TG_TABLE_NAME = 'leases' THEN
      SELECT concat_ws(', ', (SELECT t.name FROM tenants t WHERE t.id = (v_row->>'tenant_id')::uuid),
                             (SELECT 'suite ' || u.suite FROM units u WHERE u.id = (v_row->>'unit_id')::uuid)) INTO v_label;
    ELSE
      SELECT concat_ws(', ', t.name, 'suite ' || u.suite) INTO v_label
        FROM leases l LEFT JOIN tenants t ON t.id = l.tenant_id LEFT JOIN units u ON u.id = l.unit_id WHERE l.id = v_lease;
    END IF;
  ELSE
    v_label := COALESCE(v_row->>'name', v_row->>'email');
  END IF;

  INSERT INTO record_changes (actor, table_name, record_id, parent_id, action, label, changes)
  VALUES (request_actor(), TG_TABLE_NAME, (v_row->>'id')::uuid,
          CASE TG_TABLE_NAME WHEN 'units' THEN (v_row->>'property_id')::uuid
                             WHEN 'lease_rent_schedule' THEN v_lease WHEN 'lease_recurring_charges' THEN v_lease END,
          lower(TG_OP), COALESCE(NULLIF(v_label, ''), 'Unnamed'), COALESCE(v_changes, '{}'));
  RETURN NULL;
END;
$$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['properties', 'units', 'tenants', 'leases', 'lease_rent_schedule', 'lease_recurring_charges', 'admin_users'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_record_change', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION record_change()', t || '_record_change', t);
  END LOOP;
END $$;

-- Team. The lock makes two owners who remove each other at the same moment take turns.
CREATE OR REPLACE FUNCTION admin_users_keep_owner() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.role = 'owner' AND (TG_OP = 'DELETE' OR NEW.role <> 'owner') THEN
    PERFORM pg_advisory_xact_lock(hashtext('admin_users_owner'));
    IF NOT EXISTS (SELECT 1 FROM admin_users WHERE role = 'owner' AND id <> OLD.id) THEN
      RAISE EXCEPTION 'bf: The team needs at least one owner. Make someone else an owner first.' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
DROP TRIGGER IF EXISTS admin_users_keep_owner ON admin_users;
CREATE TRIGGER admin_users_keep_owner BEFORE UPDATE OR DELETE ON admin_users FOR EACH ROW EXECUTE FUNCTION admin_users_keep_owner();
COMMENT ON TABLE admin_users IS 'Each admin''s role. ADMIN_EMAILS still decides who may sign in; a role is enforced only when ADMIN_ROLES_ENFORCED is on (server/lib/admin-permissions.ts).';

REVOKE ALL ON FUNCTION record_change(), admin_users_keep_owner(), request_actor() FROM PUBLIC, anon, authenticated;
