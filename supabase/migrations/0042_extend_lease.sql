-- 0042: extend_lease() — record a lease extension on the existing lease (docs/plans/2026-12-22-lease-extension-plan.md).
--
-- Billing skips a lease past its end date, and nothing could move one: approve_lease_abstract (0033) only creates
-- a new lease, and PUT /leases/:id refuses to run past the rent schedule. An extended tenant stopped being billed.
--
-- server/lib/lease-extension.ts works out which schedule rows to retire and add and checks every affected month
-- with the billing engine. This function owns what only the database can guarantee: one transaction, the per-unit
-- lock (the one 0033 and 0034 take first), and that the lease and its rows are still the ones the plan was made
-- from. It posts, changes and voids NO charge or payment.
--
--   - Retired rows are superseded, never edited or deleted. A row continued under new dates (copy_of) keeps its
--     source, type, description and charge_code, so a month already billed keeps its key (0035).
--   - renewals: the lease is tracked to its new end date and starts a new cycle; what the old cycle held (status,
--     terms, notes) moves into lease_amendments.changes, which the tenant portal does not read.
--   - lease_critical_dates: the lease's own derived expiration and rent-step dates are replaced; notice dates and
--     everything a person or an abstract entered are left alone.
--   - lease_amendments.description is visible in the tenant portal: it holds only the new end date.
--
-- Outcomes (jsonb 'outcome'): extended · lease_not_found · not_active · changed · unit_occupied.
-- Malformed input RAISEs and nothing is written. Every outcome is decided before the first write.
-- Service role only. Re-runnable. Adds a function only; no table or row changes on deploy.

CREATE OR REPLACE FUNCTION extend_lease(p jsonb) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_l leases%ROWTYPE;
  v_unit uuid;
  v_new_end date;
  v_from date;
  v_item jsonb;
  v_n int;
  v_days int;
  v_ids uuid[];
  v_other uuid;
  v_amend uuid;
  v_renewal jsonb;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'extend_lease: payload must be a json object';
  END IF;
  v_new_end := (p->>'new_end_date')::date;
  v_from := (p->>'effective_date')::date;
  IF v_new_end IS NULL OR v_from IS NULL OR (p->>'lease_id') IS NULL OR (p->>'expected_end_date') IS NULL
     OR (p->>'expected_base_rent') IS NULL OR (p->>'expected_cam') IS NULL
     OR (p->>'base_rent_today') IS NULL OR (p->>'cam_today') IS NULL
     OR jsonb_typeof(p->'expected_rent_ids') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'expected_recurring_ids') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p->'supersede_rent') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'supersede_recurring') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p->'insert_rent') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'insert_recurring') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'extend_lease: missing a required field';
  END IF;

  -- ── (1) Lock the unit, then the lease (same order as 0033 and 0034). ───────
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
  IF v_l.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'not_active', 'status', v_l.status);
  END IF;
  IF v_l.unit_id <> v_unit OR v_l.end_date <> (p->>'expected_end_date')::date
     OR v_l.base_rent_monthly <> (p->>'expected_base_rent')::numeric OR v_l.cam_estimate_monthly <> (p->>'expected_cam')::numeric THEN
    RETURN jsonb_build_object('outcome', 'changed', 'end_date', v_l.end_date);
  END IF;
  SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_ids FROM lease_rent_schedule WHERE lease_id = v_l.id AND superseded_at IS NULL;
  IF v_ids IS DISTINCT FROM (SELECT COALESCE(array_agg(x::uuid ORDER BY x::uuid), '{}') FROM jsonb_array_elements_text(p->'expected_rent_ids') x) THEN
    RETURN jsonb_build_object('outcome', 'changed', 'end_date', v_l.end_date);
  END IF;
  SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_ids FROM lease_recurring_charges WHERE lease_id = v_l.id AND superseded_at IS NULL;
  IF v_ids IS DISTINCT FROM (SELECT COALESCE(array_agg(x::uuid ORDER BY x::uuid), '{}') FROM jsonb_array_elements_text(p->'expected_recurring_ids') x) THEN
    RETURN jsonb_build_object('outcome', 'changed', 'end_date', v_l.end_date);
  END IF;
  IF v_new_end <= v_l.end_date OR v_from <= v_l.start_date OR v_from > v_l.end_date + 1 THEN
    RAISE EXCEPTION 'extend_lease: new_end_date or effective_date is out of range';
  END IF;
  SELECT id INTO v_other FROM leases
   WHERE unit_id = v_unit AND id <> v_l.id AND status IN ('active', 'pending') AND start_date <= v_new_end AND end_date >= v_l.start_date
   LIMIT 1;
  IF v_other IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'unit_occupied', 'lease_id', v_other);
  END IF;

  -- ── (3) Writes. Supersede first: the no-overlap guards and 0035's code trigger see only what is left. ──
  UPDATE lease_rent_schedule SET superseded_at = now()
   WHERE lease_id = v_l.id AND superseded_at IS NULL AND id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'supersede_rent') x);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> jsonb_array_length(p->'supersede_rent') THEN
    RAISE EXCEPTION 'extend_lease: a rent row to retire is not an active row of this lease';
  END IF;
  UPDATE lease_recurring_charges SET superseded_at = now()
   WHERE lease_id = v_l.id AND superseded_at IS NULL AND id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'supersede_recurring') x);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> jsonb_array_length(p->'supersede_recurring') THEN
    RAISE EXCEPTION 'extend_lease: a recurring charge to retire is not an active row of this lease';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p->'insert_rent') LOOP
    IF (v_item->>'copy_of') IS NULL THEN
      INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source, note)
      VALUES (v_l.id, (v_item->>'effective_start')::date, (v_item->>'effective_end')::date, (v_item->>'base_rent_monthly')::numeric, 'manual',
              CASE WHEN (v_item->>'effective_start')::date < v_from THEN 'Rent before the extension' ELSE 'Extension to ' || v_new_end END);
    ELSE
      INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, rent_psf_annual, source, abstract_id, note)
      SELECT lease_id, (v_item->>'effective_start')::date, (v_item->>'effective_end')::date, base_rent_monthly, rent_psf_annual, source, abstract_id, note
        FROM lease_rent_schedule WHERE id = (v_item->>'copy_of')::uuid AND lease_id = v_l.id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'extend_lease: the rent row to continue does not exist';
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
        RAISE EXCEPTION 'extend_lease: the recurring charge to continue does not exist';
      END IF;
    END IF;
  END LOOP;

  -- Rent must cover every day from the day before the change to the new end (rows cannot overlap: 0020).
  SELECT COALESCE(sum(LEAST(effective_end, v_new_end) - GREATEST(effective_start, v_from - 1) + 1), 0) INTO v_days
    FROM lease_rent_schedule
   WHERE lease_id = v_l.id AND superseded_at IS NULL AND effective_start <= v_new_end AND effective_end >= v_from - 1;
  IF v_days <> v_new_end - v_from + 2 THEN
    RAISE EXCEPTION 'extend_lease: the rent schedule leaves days without rent';
  END IF;

  UPDATE leases SET end_date = v_new_end, base_rent_monthly = (p->>'base_rent_today')::numeric, cam_estimate_monthly = (p->>'cam_today')::numeric
   WHERE id = v_l.id;

  SELECT jsonb_build_object('status', status, 'expiration_date', expiration_date, 'target_decision_date', target_decision_date, 'proposed_terms', proposed_terms, 'notes', notes)
    INTO v_renewal FROM renewals WHERE lease_id = v_l.id;

  INSERT INTO lease_amendments (lease_id, effective_date, description, changes)
  VALUES (v_l.id, v_from, 'Lease extended to ' || to_char(v_new_end, 'FMMonth FMDD, YYYY'),
          jsonb_build_object('kind', 'extension', 'previous_end_date', v_l.end_date, 'new_end_date', v_new_end, 'rent', p->'insert_rent', 'recurring', p->'insert_recurring', 'previous_renewal', v_renewal))
  RETURNING id INTO v_amend;

  INSERT INTO renewals (lease_id, expiration_date, status) VALUES (v_l.id, v_new_end, 'tracking')
  ON CONFLICT (lease_id) DO UPDATE SET expiration_date = EXCLUDED.expiration_date, status = 'tracking', target_decision_date = NULL,
    proposed_terms = NULL, notes = NULL, updated_at = now();

  DELETE FROM lease_critical_dates
   WHERE lease_id = v_l.id AND source = 'derived' AND (kind = 'expiration' OR (kind = 'rent_step' AND critical_date >= v_from));
  INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source)
  VALUES (v_l.id, v_new_end, 'expiration', 'Lease expiration', 'derived');
  INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source)
  SELECT v_l.id, effective_start, 'rent_step', 'Base rent steps to $' || to_char(base_rent_monthly, 'FM999999990.00') || '/mo', 'derived'
    FROM lease_rent_schedule WHERE lease_id = v_l.id AND superseded_at IS NULL AND effective_start >= v_from;
  IF (p->>'option_notice_date') IS NOT NULL THEN
    INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source)
    VALUES (v_l.id, (p->>'option_notice_date')::date, 'option_notice',
            COALESCE(NULLIF(btrim(p->>'option_notice_description'), ''), 'Renewal option notice deadline'), 'manual');
  END IF;

  RETURN jsonb_build_object('outcome', 'extended', 'lease_id', v_l.id, 'amendment_id', v_amend, 'end_date', v_new_end);
END;
$$;

REVOKE EXECUTE ON FUNCTION extend_lease(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION extend_lease(jsonb) TO service_role;

-- Rollback: DROP FUNCTION IF EXISTS extend_lease(jsonb);
