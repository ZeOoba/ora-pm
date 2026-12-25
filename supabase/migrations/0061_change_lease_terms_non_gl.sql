-- 0061: change_lease_terms() — change a lease's rent, CAM estimate or (to an earlier date) its end.
-- "_non_gl": reads leases.version (0060), which the ledger SQL harness does not have.
--
-- Rent on a scheduled lease could be changed only by extending the lease or loading an amendment.
--
-- server/lib/lease-change.ts works out which schedule rows to retire and add and runs the billing engine over the
-- result. As in extend_lease() (0042), this function owns what only the database can guarantee: one transaction, the
-- unit-then-lease lock, and that the lease and its rows are still the ones the plan was made from. It posts, changes
-- and voids NO charge or payment.
--
--   - Retired rows are superseded, never edited or deleted. A row continued under new dates (copy_of) keeps its source,
--     type, description and charge_code, so a month already billed keeps its key (0035).
--   - kind 'amendment' adds a lease_amendments row. Its description is visible in the tenant portal, so it holds only
--     the date; what changed goes in `changes`, which the portal does not read. kind 'correction' adds none: the
--     change history (0059) has who, when and the values.
--   - renewals and the lease's own derived critical dates follow the new end and the new rents.
--
-- Outcomes (jsonb 'outcome'): changed_terms · lease_not_found · not_open · stale.
-- Malformed input RAISEs and nothing is written. Every outcome is decided before the first write.
-- ORDERING: after 0060, and before deploying the code that calls it. Adds a function only. Service role only. Re-runnable.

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
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'change_lease_terms: payload must be a json object';
  END IF;
  v_from := (p->>'effective_date')::date;
  v_end := (p->>'end_date')::date;
  IF v_from IS NULL OR v_end IS NULL OR (p->>'lease_id') IS NULL OR (p->>'expected_version') IS NULL
     OR (p->>'base_rent_today') IS NULL OR (p->>'cam_today') IS NULL OR COALESCE(p->>'what_changed', '') = ''
     OR (p->>'kind') IS NULL OR (p->>'kind') NOT IN ('amendment', 'correction')
     OR jsonb_typeof(p->'expected_rent_ids') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'expected_recurring_ids') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p->'supersede_rent') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'supersede_recurring') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p->'insert_rent') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'insert_recurring') IS DISTINCT FROM 'array' THEN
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
            jsonb_build_object('kind', 'terms', 'what_changed', p->>'what_changed', 'previous_end_date', v_l.end_date, 'rent', p->'insert_rent', 'recurring', p->'insert_recurring'));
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

  RETURN jsonb_build_object('outcome', 'changed_terms', 'lease_id', v_l.id, 'end_date', v_end);
END;
$$;

REVOKE EXECUTE ON FUNCTION change_lease_terms(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION change_lease_terms(jsonb) TO service_role;

-- Rollback: DROP FUNCTION IF EXISTS change_lease_terms(jsonb);
