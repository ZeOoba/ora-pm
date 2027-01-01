-- 0062: change_lease_terms() can add and remove free rent, and the change history covers concessions.
-- "_non_gl": reads leases.version (0060), which the ledger SQL harness does not have.
--
-- A lease can give free base rent in later months. Billing has always honored that (lease_concessions, 0020), but a
-- row could come only from an approved lease abstract, and a $0 rent is refused.
--
--   F1. change_lease_terms() (0061) takes three more keys: insert_concessions and supersede_concessions (free rent to
--       add, and ids to retire) and expected_concession_ids (the active rows the plan was made from). It adds and
--       retires only base rent waived in full. A retired row is kept. Everything else is as in 0061; a call without
--       the three keys behaves as before.
--   F2. lease_critical_dates follows: one 'concession_end' per active concession, as lease approval writes them.
--   F3. record_changes (0059) also records lease_concessions. record_change() is otherwise unchanged.
--
-- It posts, changes and voids NO charge or payment.
-- ORDERING: after 0061, and BEFORE deploying the code that uses it: 0061 would ignore the new keys, so free rent would
-- be reported as saved and not be. The code before this one is unaffected. Re-runnable.

CREATE OR REPLACE FUNCTION change_lease_terms(p jsonb) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_l leases%ROWTYPE;
  v_unit uuid;
  v_from date;
  v_end date;
  v_item jsonb;
  v_n int;
  v_days int;
  v_ids uuid[];
  v_free jsonb;
  v_unfree jsonb;
  v_start date;
  v_stop date;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'change_lease_terms: payload must be a json object';
  END IF;
  v_from := (p->>'effective_date')::date;
  v_end := (p->>'end_date')::date;
  v_free := COALESCE(p->'insert_concessions', '[]');
  v_unfree := COALESCE(p->'supersede_concessions', '[]');
  IF v_from IS NULL OR v_end IS NULL OR (p->>'lease_id') IS NULL OR (p->>'expected_version') IS NULL
     OR (p->>'base_rent_today') IS NULL OR (p->>'cam_today') IS NULL OR COALESCE(p->>'what_changed', '') = ''
     OR (p->>'kind') IS NULL OR (p->>'kind') NOT IN ('amendment', 'correction')
     OR jsonb_typeof(p->'expected_rent_ids') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'expected_recurring_ids') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p->'supersede_rent') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'supersede_recurring') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p->'insert_rent') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'insert_recurring') IS DISTINCT FROM 'array'
     OR jsonb_typeof(v_free) <> 'array' OR jsonb_typeof(v_unfree) <> 'array'
     OR (jsonb_typeof(p->'expected_concession_ids') IS DISTINCT FROM 'array'
         AND (p ? 'expected_concession_ids' OR v_free <> '[]' OR v_unfree <> '[]')) THEN
    RAISE EXCEPTION 'change_lease_terms: missing a required field';
  END IF;

  -- ── (1) Lock the unit, then the lease (same order as 0033, 0034 and 0042). ──
  SELECT unit_id INTO v_unit FROM leases WHERE id = (p->>'lease_id')::uuid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'lease_not_found');
  END IF;
  PERFORM 1 FROM units WHERE id = v_unit FOR UPDATE;
  SELECT * INTO v_l FROM leases WHERE id = (p->>'lease_id')::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'lease_not_found');
  END IF;

  -- ── (2) Still the lease the plan was made from? ────────────────────────────
  IF v_l.status NOT IN ('active', 'pending') THEN
    RETURN jsonb_build_object('outcome', 'not_open', 'status', v_l.status);
  END IF;
  IF v_l.version <> (p->>'expected_version')::int OR v_l.unit_id <> v_unit THEN
    RETURN jsonb_build_object('outcome', 'stale');
  END IF;
  SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_ids FROM lease_rent_schedule WHERE lease_id = v_l.id AND superseded_at IS NULL;
  IF v_ids IS DISTINCT FROM (SELECT COALESCE(array_agg(x::uuid ORDER BY x::uuid), '{}') FROM jsonb_array_elements_text(p->'expected_rent_ids') x) THEN
    RETURN jsonb_build_object('outcome', 'stale');
  END IF;
  SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_ids FROM lease_recurring_charges WHERE lease_id = v_l.id AND superseded_at IS NULL;
  IF v_ids IS DISTINCT FROM (SELECT COALESCE(array_agg(x::uuid ORDER BY x::uuid), '{}') FROM jsonb_array_elements_text(p->'expected_recurring_ids') x) THEN
    RETURN jsonb_build_object('outcome', 'stale');
  END IF;
  IF p ? 'expected_concession_ids' THEN
    SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_ids FROM lease_concessions WHERE lease_id = v_l.id AND superseded_at IS NULL;
    IF v_ids IS DISTINCT FROM (SELECT COALESCE(array_agg(x::uuid ORDER BY x::uuid), '{}') FROM jsonb_array_elements_text(p->'expected_concession_ids') x) THEN
      RETURN jsonb_build_object('outcome', 'stale');
    END IF;
  END IF;
  IF v_end > v_l.end_date OR v_end < v_l.start_date OR v_from < v_l.start_date OR v_from > v_end THEN
    RAISE EXCEPTION 'change_lease_terms: end_date or effective_date is out of range';
  END IF;

  -- ── (3) Writes. Supersede first: the no-overlap guards see only what is left. ──
  UPDATE lease_rent_schedule SET superseded_at = now()
   WHERE lease_id = v_l.id AND superseded_at IS NULL AND id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'supersede_rent') x);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> jsonb_array_length(p->'supersede_rent') THEN
    RAISE EXCEPTION 'change_lease_terms: a rent row to retire is not an active row of this lease';
  END IF;
  UPDATE lease_recurring_charges SET superseded_at = now()
   WHERE lease_id = v_l.id AND superseded_at IS NULL AND id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'supersede_recurring') x);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> jsonb_array_length(p->'supersede_recurring') THEN
    RAISE EXCEPTION 'change_lease_terms: a recurring charge to retire is not an active row of this lease';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p->'insert_rent') LOOP
    IF (v_item->>'copy_of') IS NULL THEN
      INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source, note)
      VALUES (v_l.id, (v_item->>'effective_start')::date, (v_item->>'effective_end')::date, (v_item->>'base_rent_monthly')::numeric, 'manual',
              CASE WHEN (v_item->>'effective_start')::date < v_from THEN 'Rent before the change' WHEN p->>'kind' = 'correction' THEN 'Correction' ELSE 'Lease amendment' END);
    ELSE
      INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, rent_psf_annual, source, abstract_id, note)
      SELECT lease_id, (v_item->>'effective_start')::date, (v_item->>'effective_end')::date, base_rent_monthly, rent_psf_annual, source, abstract_id, note
        FROM lease_rent_schedule WHERE id = (v_item->>'copy_of')::uuid AND lease_id = v_l.id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'change_lease_terms: the rent row to continue does not exist';
      END IF;
    END IF;
  END LOOP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p->'insert_recurring') LOOP
    IF (v_item->>'copy_of') IS NULL THEN
      INSERT INTO lease_recurring_charges (lease_id, type, description, amount_monthly, effective_start, effective_end, source)
      VALUES (v_l.id, 'cam_estimate', 'CAM Estimate', (v_item->>'amount_monthly')::numeric, (v_item->>'effective_start')::date, (v_item->>'effective_end')::date, 'manual');
    ELSE
      INSERT INTO lease_recurring_charges (lease_id, type, charge_code, description, amount_monthly, effective_start, effective_end, source, abstract_id, clause_ref)
      SELECT lease_id, type, charge_code, description, amount_monthly, (v_item->>'effective_start')::date, (v_item->>'effective_end')::date, source, abstract_id, clause_ref
        FROM lease_recurring_charges WHERE id = (v_item->>'copy_of')::uuid AND lease_id = v_l.id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'change_lease_terms: the recurring charge to continue does not exist';
      END IF;
    END IF;
  END LOOP;

  -- Free rent: base rent waived in full, and nothing else, is all this function adds or retires.
  UPDATE lease_concessions SET superseded_at = now()
   WHERE lease_id = v_l.id AND superseded_at IS NULL AND charge_type = 'rent' AND kind = 'full_waiver'
     AND id IN (SELECT x::uuid FROM jsonb_array_elements_text(v_unfree) x);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> jsonb_array_length(v_unfree) THEN
    RAISE EXCEPTION 'change_lease_terms: a concession to retire is not active free rent of this lease';
  END IF;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_free) LOOP
    v_start := (v_item->>'period_start')::date;
    v_stop := (v_item->>'period_end')::date;
    IF v_start IS NULL OR v_stop IS NULL OR v_stop < v_start OR v_start < v_from OR v_stop > v_end THEN
      RAISE EXCEPTION 'change_lease_terms: a free rent period is out of range';
    END IF;
    -- 0020's guard compares rows of one charge_type only; 'all' covers rent as well.
    IF EXISTS (SELECT 1 FROM lease_concessions WHERE lease_id = v_l.id AND superseded_at IS NULL AND charge_type IN ('rent', 'all')
                 AND period_start <= v_stop AND period_end >= v_start) THEN
      RAISE EXCEPTION 'change_lease_terms: rent is already free or reduced in that period';
    END IF;
    -- Billing adds the reason to the line of a month that is only partly free, and the tenant sees it.
    INSERT INTO lease_concessions (lease_id, charge_type, period_start, period_end, kind, value, reason, source)
    VALUES (v_l.id, 'rent', v_start, v_stop, 'full_waiver', NULL, 'Free rent', 'manual');
  END LOOP;

  -- A lease billed from a schedule needs rent on every day from the change to the end (rows cannot overlap: 0020).
  IF EXISTS (SELECT 1 FROM lease_rent_schedule WHERE lease_id = v_l.id)
     OR EXISTS (SELECT 1 FROM lease_recurring_charges WHERE lease_id = v_l.id)
     OR EXISTS (SELECT 1 FROM lease_concessions WHERE lease_id = v_l.id) THEN
    SELECT COALESCE(sum(LEAST(effective_end, v_end) - GREATEST(effective_start, v_from) + 1), 0) INTO v_days
      FROM lease_rent_schedule
     WHERE lease_id = v_l.id AND superseded_at IS NULL AND effective_start <= v_end AND effective_end >= v_from;
    IF v_days <> v_end - v_from + 1 THEN
      RAISE EXCEPTION 'change_lease_terms: the rent schedule leaves days without rent';
    END IF;
  END IF;

  UPDATE leases SET end_date = v_end, base_rent_monthly = (p->>'base_rent_today')::numeric, cam_estimate_monthly = (p->>'cam_today')::numeric
   WHERE id = v_l.id;

  IF p->>'kind' = 'amendment' THEN
    INSERT INTO lease_amendments (lease_id, effective_date, description, changes)
    VALUES (v_l.id, v_from, 'Lease amended, effective ' || to_char(v_from, 'FMMonth FMDD, YYYY'),
            jsonb_build_object('kind', 'terms', 'what_changed', p->>'what_changed', 'previous_end_date', v_l.end_date, 'rent', p->'insert_rent', 'recurring', p->'insert_recurring')
              || CASE WHEN v_free = '[]' AND v_unfree = '[]' THEN '{}' ELSE jsonb_build_object('free_rent', jsonb_build_object('added', v_free, 'removed', v_unfree)) END);
  END IF;

  IF v_end <> v_l.end_date THEN
    INSERT INTO renewals (lease_id, expiration_date, status) VALUES (v_l.id, v_end, 'tracking')
    ON CONFLICT (lease_id) DO UPDATE SET expiration_date = EXCLUDED.expiration_date, updated_at = now();
    DELETE FROM lease_critical_dates WHERE lease_id = v_l.id AND source = 'derived' AND kind = 'expiration';
    INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source)
    VALUES (v_l.id, v_end, 'expiration', 'Lease expiration', 'derived');
  END IF;
  DELETE FROM lease_critical_dates WHERE lease_id = v_l.id AND source = 'derived' AND kind = 'rent_step' AND critical_date >= v_from;
  INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source)
  SELECT v_l.id, effective_start, 'rent_step', 'Base rent steps to $' || to_char(base_rent_monthly, 'FM999999990.00') || '/mo', 'derived'
    FROM lease_rent_schedule WHERE lease_id = v_l.id AND superseded_at IS NULL AND effective_start >= v_from AND effective_start > v_l.start_date;

  IF v_free <> '[]' OR v_unfree <> '[]' THEN
    -- Same rows lease approval writes (server/lib/lease-approve.ts).
    DELETE FROM lease_critical_dates WHERE lease_id = v_l.id AND source = 'derived' AND kind = 'concession_end';
    INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source)
    SELECT v_l.id, period_end, 'concession_end', 'Concession ends: ' || reason, 'derived'
      FROM lease_concessions WHERE lease_id = v_l.id AND superseded_at IS NULL;
  END IF;

  RETURN jsonb_build_object('outcome', 'changed_terms', 'lease_id', v_l.id, 'end_date', v_end);
END;
$$;

REVOKE EXECUTE ON FUNCTION change_lease_terms(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION change_lease_terms(jsonb) TO service_role;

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
  ELSIF TG_TABLE_NAME IN ('leases', 'lease_rent_schedule', 'lease_recurring_charges', 'lease_concessions') THEN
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
                             WHEN 'lease_rent_schedule' THEN v_lease WHEN 'lease_recurring_charges' THEN v_lease
                             WHEN 'lease_concessions' THEN v_lease END,
          lower(TG_OP), COALESCE(NULLIF(v_label, ''), 'Unnamed'), COALESCE(v_changes, '{}'));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS lease_concessions_record_change ON lease_concessions;
CREATE TRIGGER lease_concessions_record_change AFTER INSERT OR UPDATE OR DELETE ON lease_concessions FOR EACH ROW EXECUTE FUNCTION record_change();

-- Rollback: run 0061 again, drop the trigger lease_concessions_record_change, and run record_change() from 0059 again.
-- Free rent already saved stays and keeps billing as free.
