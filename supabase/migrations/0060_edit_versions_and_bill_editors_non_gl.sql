-- 0060: a save cannot undo someone else's change, and a bill remembers who prepared it.
-- "_non_gl": needs request_actor() (0059), which the ledger SQL harness does not have.
--
--   V1. properties, units, tenants and leases get `version`. Every update that changes the row adds one, whoever made
--       it (a form, a job, the portal, SQL). A form sends back the version it opened with; the API updates only that
--       version (server/lib/record-save.ts), so of two people editing one record the second is told instead of
--       silently putting the first one's values back. An update that changes nothing keeps the version.
--   V2. bills.edited_by lists the admins who changed a draft after it was entered. With created_by it says who prepared
--       the bill, so that a manager cannot approve their own (server/lib/bill-approval.ts). It stores a fact and
--       refuses nothing: no bill, posting or payment behaves differently because of it. Bills entered before this
--       migration have an empty list.
--
-- ORDERING: after 0059, and before deploying the code that uses it: the forms send `version` and the bill page reads
-- `edited_by`. The code before this one is unaffected. Re-runnable.
-- Undo: drop the triggers and functions, then the columns.

CREATE OR REPLACE FUNCTION bump_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.version := OLD.version;
  IF NEW IS DISTINCT FROM OLD THEN NEW.version := OLD.version + 1; END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['properties', 'units', 'tenants', 'leases'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1', t);
    -- zz: triggers run in name order, and this one has to see what the others did.
    EXECUTE format('DROP TRIGGER IF EXISTS zz_bump_version ON %I', t);
    EXECUTE format('CREATE TRIGGER zz_bump_version BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION bump_version()', t);
  END LOOP;
END $$;

ALTER TABLE bills ADD COLUMN IF NOT EXISTS edited_by TEXT[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN bills.edited_by IS 'Admins who changed this draft after created_by entered it. Set by a trigger.';

CREATE OR REPLACE FUNCTION bills_note_editor() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE v_by TEXT := lower(request_actor());
BEGIN
  NEW.edited_by := OLD.edited_by;
  IF OLD.status = 'draft' AND NEW.status = 'draft' AND v_by IS NOT NULL AND v_by <> ALL (OLD.edited_by) THEN
    NEW.edited_by := OLD.edited_by || v_by;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bills_note_editor ON bills;
CREATE TRIGGER bills_note_editor BEFORE UPDATE ON bills FOR EACH ROW EXECUTE FUNCTION bills_note_editor();

REVOKE ALL ON FUNCTION bump_version(), bills_note_editor() FROM PUBLIC, anon, authenticated;
-- bills_note_editor runs as the caller, so the API's role has to be able to ask who is calling.
GRANT EXECUTE ON FUNCTION request_actor() TO service_role;
