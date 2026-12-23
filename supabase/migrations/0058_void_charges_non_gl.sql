-- 0058: a person takes a charge off a tenant's account in the app.
-- "_non_gl": needs tables the ledger SQL harness does not have.
--
-- Until now a void (0016) was two columns set by hand in the database. The meaning does not change here: a voided
-- charge leaves the balance, statements, aging, the portal, autopay and late fees (all of them read voided_at IS NULL),
-- and the next receivables posting reverses it on the void date, or on the first day of the next month that is not
-- locked (0028, 0029). Nothing is deleted, no amount changes, no money moves.
--
--   V1. charge_void_preview says what would happen and void_charges does it, from the same function. void_charges
--       takes its locks first, then compares the token the person saw with the state now: anything different refuses.
--   V2. One lease at a time, all or nothing.
--   V3. The void is dated now. Who, when and why are kept in charge_voids, one row per charge, insert-only. (0004
--       means tenants to read their own charges row, so the staff email is not on it. The reason stays there, because
--       0028 prints it, but no tenant's login may read that column.)
--   V4. It is final. The ledger already makes it so once the charge is posted (0028); a void made here is final at once,
--       so that charge_voids and the charge never disagree. A corrected amount is a new charge.
--   V5. Refused: already voided; a repair charged from a work order; a shared-cost (CAM) true-up; dated on or before a
--       live QuickBooks balance forward; an online or automatic payment still in flight on the lease; a deposit charge
--       when that would leave a deposit that was refunded or used without the money behind it (0047 S3 would stop the
--       company's whole posting run).
--   V6. It is never billed again by itself: the row stays, so its idempotency key stays taken, and the monthly run (any
--       month it can catch up), the late-fee job and the unbilled-lease check all treat a taken key as handled.
--   V7. Late fees that would not have been charged without it are offered, never included by themselves. Rule: on the
--       fee's day, what was 30 days or more past due (the job's own rule) is no more than what these charges (and the fees already offered)
--       made up of it. It looks at automatic fees and at the payments dated before that day.
--
-- Locks: the lease's payment lock (0014), lease, company, charges by id: the order 0038 and 0053 use.
-- ORDERING: after 0053 and 0055. Re-runnable. Undo: drop the functions, the triggers and the table, and GRANT SELECT ON charges TO anon, authenticated; voids made stay.

CREATE TABLE IF NOT EXISTS charge_voids (
  charge_id UUID PRIMARY KEY REFERENCES charges(id),
  batch_id UUID NOT NULL,
  lease_id UUID NOT NULL REFERENCES leases(id),
  reason TEXT NOT NULL CONSTRAINT charge_voids_reason CHECK (btrim(reason) <> '' AND length(reason) <= 500),
  voided_by TEXT NOT NULL CONSTRAINT charge_voids_by CHECK (btrim(voided_by) <> ''),
  voided_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS charge_voids_lease_idx ON charge_voids (lease_id);
COMMENT ON TABLE charge_voids IS 'Who voided a charge in the app, when and why. One per charge, insert-only.';

-- V3: the record says what the charge says.
CREATE OR REPLACE FUNCTION charge_void_matches() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM charges c WHERE c.id = NEW.charge_id AND c.lease_id = NEW.lease_id AND c.voided_at = NEW.voided_at AND c.void_reason = NEW.reason) THEN
    RAISE EXCEPTION 'gl: a voided charge and the record of who voided it are written together' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS charge_voids_match ON charge_voids;
CREATE TRIGGER charge_voids_match BEFORE INSERT ON charge_voids FOR EACH ROW EXECUTE FUNCTION charge_void_matches();
DROP TRIGGER IF EXISTS charge_voids_immutable ON charge_voids;
CREATE TRIGGER charge_voids_immutable BEFORE UPDATE OR DELETE ON charge_voids FOR EACH ROW EXECUTE FUNCTION gl_reject_change();
DROP TRIGGER IF EXISTS charge_voids_no_truncate ON charge_voids;
CREATE TRIGGER charge_voids_no_truncate BEFORE TRUNCATE ON charge_voids FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

-- V4
CREATE OR REPLACE FUNCTION charge_void_final() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (NEW.voided_at, NEW.void_reason, NEW.amount, NEW.lease_id) IS DISTINCT FROM (OLD.voided_at, OLD.void_reason, OLD.amount, OLD.lease_id)
     AND EXISTS (SELECT 1 FROM charge_voids v WHERE v.charge_id = OLD.id) THEN
    RAISE EXCEPTION 'gl: this charge was voided and that is final. Add a new charge instead' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS charges_void_final ON charges;
CREATE TRIGGER charges_void_final BEFORE UPDATE ON charges FOR EACH ROW WHEN (OLD.voided_at IS NOT NULL) EXECUTE FUNCTION charge_void_final();

-- V1. p_charge_ids: what the person chose. p_fee_ids: the offered late fees they ticked.
CREATE OR REPLACE FUNCTION charge_void_preview(p_charge_ids UUID[], p_fee_ids UUID[]) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ids UUID[];
  v_fees UUID[];
  v_all UUID[];
  v_lease UUID;
  v_n INTEGER;
  v_l RECORD;
  v_g gl_entities%ROWTYPE;
  v_tied BOOLEAN := false;
  v_today DATE := gl_today();
  v_bf DATE;
  v_before BIGINT;
  v_removed BIGINT;
  v_paid BIGINT;
  v_charges JSONB;
  v_offered JSONB := '[]';
  v_offered_ids UUID[] := '{}';
  v_problems JSONB := '[]';
  v_notes JSONB := '[]';
  f RECORD;
  v_part BIGINT;
  v_past BIGINT;
  v_flight BIGINT;
  v_out BIGINT;
  v_held BIGINT;
  v_drop BIGINT;
  r JSONB;
BEGIN
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids FROM unnest(p_charge_ids) x WHERE x IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}') INTO v_fees FROM unnest(p_fee_ids) x WHERE x IS NOT NULL AND NOT x = ANY (v_ids);
  IF coalesce(cardinality(v_ids), 0) = 0 THEN
    RAISE EXCEPTION 'gl: choose at least one charge' USING ERRCODE = 'check_violation';
  END IF;
  v_all := v_ids || v_fees;
  IF cardinality(v_all) > 200 THEN
    RAISE EXCEPTION 'gl: void at most 200 charges at a time' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), count(DISTINCT c.lease_id), min(c.lease_id::text)::uuid INTO v_n, v_part, v_lease FROM charges c WHERE c.id = ANY (v_all);
  IF v_n <> cardinality(v_all) THEN
    RAISE EXCEPTION 'gl: charge not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_part <> 1 THEN
    RAISE EXCEPTION 'gl: these charges are on different leases. Void one tenant''s charges at a time' USING ERRCODE = 'check_violation';
  END IF;

  SELECT l.status, l.end_date, t.name AS tenant, u.suite, p.name AS property, p.gl_entity_id INTO v_l
    FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id LEFT JOIN tenants t ON t.id = l.tenant_id WHERE l.id = v_lease;
  SELECT * INTO v_g FROM gl_entities WHERE id = v_l.gl_entity_id;
  v_tied := EXISTS (SELECT 1 FROM gl_ar_tieouts t WHERE t.entity_id = v_g.id);
  SELECT b.as_of INTO v_bf FROM balance_forwards b WHERE b.lease_id = v_lease AND b.voided_at IS NULL;
  SELECT round(a.balance * 100)::bigint INTO v_before FROM ar_ledger a WHERE a.lease_id = v_lease;

  -- Each charge: what payments had paid of it (oldest due first, 0029's order), and how it leaves the books.
  WITH item AS (
    SELECT c.id, c.due_date, c.type, gl_exact_cents(c.amount) AS amt, 0 AS bf FROM charges c WHERE c.lease_id = v_lease AND c.voided_at IS NULL
    UNION ALL
    SELECT b.id, b.as_of, 'balance_forward', gl_exact_cents(b.amount), 1 FROM balance_forwards b WHERE b.lease_id = v_lease AND b.voided_at IS NULL AND b.amount > 0
  ), cash AS (
    SELECT coalesce((SELECT sum(gl_exact_cents(p.amount)) FROM payments p WHERE p.lease_id = v_lease AND gl_payment_counts(p.method, p.stripe_status)), 0)
         - coalesce((SELECT sum(gl_exact_cents(b.amount)) FROM balance_forwards b WHERE b.lease_id = v_lease AND b.voided_at IS NULL AND b.amount < 0), 0) AS total
  ), ord AS (
    SELECT item.id, item.amt, coalesce(sum(item.amt) OVER (ORDER BY item.due_date, gl_ar_cash_priority(item.type), item.bf, item.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before FROM item
  ), one AS (
    SELECT c.id, c.type, c.charge_date, c.due_date, c.period_start, c.period_end, c.description, c.source, c.voided_at, c.idempotency_key, gl_exact_cents(c.amount) AS cents, c.id = ANY (v_fees) AS is_fee,
           coalesce(GREATEST(0, LEAST(o.amt, (SELECT total FROM cash) - o.before)), 0)::bigint AS paid,
           coalesce((SELECT e.entry_date FROM gl_ar_postings x JOIN gl_journal_entries e ON e.id = x.entry_id WHERE x.kind = 'charge' AND x.source_id = c.id),
                    (SELECT x.alloc_date FROM gl_ar_cash_events x WHERE x.kind = 'charge' AND x.source_id = c.id)) AS posted_on,
           (SELECT i.counted FROM gl_ar_tieout_items i WHERE i.kind = 'charge' AND i.source_id = c.id) AS counted,
           EXISTS (SELECT 1 FROM work_order_charges w WHERE w.charge_id = c.id) OR coalesce(c.idempotency_key LIKE 'work\_order:%', false) AS from_work_order,
           c.type = 'cam_true_up' OR coalesce(c.idempotency_key LIKE 'cam\_true\_up:%', false) AS from_cam
      FROM charges c LEFT JOIN ord o ON o.id = c.id WHERE c.id = ANY (v_all)
  ), book AS (
    SELECT one.*, CASE
        WHEN v_g.id IS NULL THEN 'no_company'
        WHEN posted_on IS NOT NULL THEN 'posted'
        WHEN counted THEN 'opening'
        WHEN NOT v_tied THEN 'not_started'
        WHEN charge_date < v_g.ledger_start_date THEN 'outside'
        ELSE 'not_posted' END AS books,
      CASE WHEN v_g.id IS NOT NULL AND (posted_on IS NOT NULL OR counted) THEN gl_first_open_date(v_g.id, GREATEST(v_today, coalesce(posted_on, v_g.ledger_start_date))) END AS comes_off
      FROM one
  )
  SELECT jsonb_agg(jsonb_build_object('id', id, 'type', type, 'charge_date', charge_date, 'due_date', due_date, 'period_start', period_start, 'period_end', period_end, 'description', description,
           'source', source, 'amount_cents', cents, 'paid_cents', paid, 'late_fee_offered', is_fee, 'books', books, 'posted_on', posted_on, 'comes_off', comes_off,
           'problem', CASE
             WHEN voided_at IS NOT NULL THEN jsonb_build_object('message', 'Already voided on ' || to_char(gl_central_date(voided_at), 'FMMonth FMDD, YYYY') || '.')
             WHEN from_work_order THEN jsonb_build_object('message', 'This repair was charged from a work order. Void it on that work order, under Work orders, so the two stay together.', 'page', '/work-orders')
             WHEN from_cam THEN jsonb_build_object('message', 'This is the shared-cost (CAM) true-up of a yearly reconciliation. It cannot be voided on its own, because the reconciliation would stay billed with nothing behind it. See CAM.', 'page', '/cam')
             WHEN charge_date <= v_bf THEN jsonb_build_object('message', 'It is dated on or before ' || to_char(v_bf, 'FMMonth FMDD, YYYY') || ', the date of the balance brought over from QuickBooks, which already settles it. Void that balance forward first, then bring it over again.', 'page', '/books/balance-forward')
           END) ORDER BY charge_date, id),
         coalesce(sum(cents) FILTER (WHERE voided_at IS NULL), 0), coalesce(sum(paid), 0)
    INTO v_charges, v_removed, v_paid FROM book;

  -- V7
  FOR f IN SELECT c.id, c.charge_date, gl_exact_cents(c.amount) AS cents, c.charge_date - 30 AS cut FROM charges c
            WHERE c.lease_id = v_lease AND c.type = 'late_fee' AND c.source = 'auto' AND c.voided_at IS NULL AND NOT c.id = ANY (v_ids) AND (v_bf IS NULL OR c.charge_date > v_bf)
            ORDER BY c.charge_date, c.id LOOP
    SELECT coalesce(sum(gl_exact_cents(c.amount)), 0) INTO v_part FROM charges c WHERE c.id = ANY (v_ids || v_offered_ids) AND c.voided_at IS NULL AND c.due_date <= f.cut;
    CONTINUE WHEN v_part = 0;
    SELECT coalesce((SELECT sum(gl_exact_cents(c.amount)) FROM charges c WHERE c.lease_id = v_lease AND c.voided_at IS NULL AND c.due_date <= f.cut), 0)
         + coalesce((SELECT sum(gl_exact_cents(b.amount)) FROM balance_forwards b WHERE b.lease_id = v_lease AND b.voided_at IS NULL AND b.as_of <= CASE WHEN b.amount > 0 THEN f.cut ELSE f.charge_date END), 0)
         - coalesce((SELECT sum(gl_exact_cents(p.amount)) FROM payments p WHERE p.lease_id = v_lease AND p.payment_date < f.charge_date AND gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, f.charge_date)), 0)
      INTO v_past;
    CONTINUE WHEN v_past <= 0 OR v_past > v_part;
    v_offered_ids := v_offered_ids || f.id;
    v_offered := v_offered || jsonb_build_object('id', f.id, 'charge_date', f.charge_date, 'amount_cents', f.cents, 'ticked', f.id = ANY (v_fees));
  END LOOP;
  IF NOT v_fees <@ v_offered_ids THEN
    RAISE EXCEPTION 'gl: a late fee you ticked does not come from these charges any more. Look again before you confirm' USING ERRCODE = 'unique_violation';
  END IF;

  -- Refusals that belong to the lease, not to one charge.
  SELECT sum(gl_exact_cents(p.amount)) INTO v_flight FROM payments p
   WHERE p.lease_id = v_lease AND p.method = 'ach_stripe' AND coalesce(p.stripe_status, 'pending') NOT IN ('succeeded', 'failed', 'returned', 'canceled', 'disputed');
  IF v_flight IS NOT NULL THEN
    v_problems := v_problems || jsonb_build_object('message', 'An online or automatic payment of ' || deposit_usd(v_flight) || ' from this tenant is still on its way, and it may be paying these charges. Wait until it has cleared or failed, usually within a week.', 'page', '/payments');
  END IF;
  SELECT coalesce(sum((x->>'amount_cents')::bigint) FILTER (WHERE x->>'books' IN ('posted', 'opening')), 0), coalesce(sum((x->>'paid_cents')::bigint), 0) INTO v_drop, v_part
    FROM jsonb_array_elements(v_charges) x WHERE x->>'type' = 'security_deposit' AND x->>'problem' IS NULL;
  IF v_g.accounting_basis = 'cash' THEN v_drop := v_part; END IF;
  IF v_drop > 0 AND EXISTS (SELECT 1 FROM deposit_events d WHERE d.lease_id = v_lease AND d.voided_on IS NULL AND d.kind IN ('refunded', 'applied_rent', 'applied_damages', 'transferred_lease', 'transferred_owner')) THEN
    SELECT coalesce(sum(m.cents), 0) INTO v_held FROM deposit_movements(v_g.id, v_lease) m;
    IF v_held < v_drop THEN
      v_problems := v_problems || jsonb_build_object('message', 'Part of this tenant''s deposit was already refunded, used or moved, so this deposit charge cannot come off: the books would show less than nothing held. Void that record first, under Books, Security deposits. If tenant activity has not been posted lately, post it and try again.', 'page', '/books/deposits');
    END IF;
  END IF;

  -- 0053: the payment behind a refunded deposit came back, so on a cash basis none of this charge is paid and the check above passes,
  -- but this charge is what asks the tenant for that money.
  IF v_drop = 0 AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_charges) x WHERE x->>'type' = 'security_deposit' AND x->'problem' = 'null')
     AND EXISTS (SELECT 1 FROM deposit_owed_back o WHERE o.lease_id = v_lease) -- that decision stays on record after the refund itself is voided
     AND EXISTS (SELECT 1 FROM deposit_events d WHERE d.lease_id = v_lease AND d.voided_on IS NULL AND d.kind IN ('refunded', 'applied_rent', 'applied_damages', 'transferred_lease', 'transferred_owner')) THEN
    v_problems := v_problems || jsonb_build_object('message', 'This tenant''s deposit was refunded and the payment behind it came back, so the tenant owes that deposit back. This charge is what asks for it, so it cannot come off.', 'page', '/books/deposits');
  END IF;

  -- What a person should know, though it does not stop them.
  IF v_part > 0 THEN
    v_notes := v_notes || to_jsonb('The tenant paid ' || deposit_usd(v_part) || ' of this deposit. Once the charge is off, that money is no longer held as a deposit: it pays what else they owe, and the rest is a credit.');
  END IF;
  IF v_l.status IN ('active', 'pending') AND v_l.end_date >= v_today THEN
    v_notes := v_notes || to_jsonb('This lease is still ' || v_l.status || ' in the app, so monthly billing goes on charging it for the coming months. If the tenant has left, end the lease too.'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM charges c JOIN cam_reconciliations r ON r.lease_id = c.lease_id AND r.reconciliation_year BETWEEN extract(year FROM c.period_start) AND extract(year FROM c.period_end)
              WHERE c.id = ANY (v_ids) AND c.type = 'cam_estimate') THEN
    v_notes := v_notes || to_jsonb('A shared-cost (CAM) reconciliation for that year already counted an estimate you are voiding. A draft must be calculated again before it is approved. One already billed does not change by itself, so check it under CAM.'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM cam_cost_settlements s WHERE s.charge_id = ANY (v_all) AND s.undone_at IS NULL) THEN
    v_notes := v_notes || to_jsonb('One of these charges settled a change in shared costs. That notice comes back under CAM.'::text);
  END IF;

  r := jsonb_build_object(
    'lease_id', v_lease, 'lease', deposit_lease_label(v_lease), 'property', v_l.property, 'lease_status', v_l.status, 'today', v_today,
    'entity_id', v_g.id, 'company', v_g.name, 'accounting_basis', v_g.accounting_basis,
    'charges', v_charges, 'late_fees', v_offered, 'problems', v_problems, 'notes', v_notes,
    'balance_before_cents', v_before, 'balance_after_cents', v_before - v_removed, 'voided_cents', v_removed, 'paid_cents', v_paid,
    'can_void', v_problems = '[]' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_charges) x WHERE x->'problem' <> 'null'));
  RETURN r || jsonb_build_object('token', md5(r::text));
END;
$$;

CREATE OR REPLACE FUNCTION void_charges(p_charge_ids UUID[], p_fee_ids UUID[], p_token TEXT, p_reason TEXT, p_by TEXT) RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_all UUID[];
  v_lease UUID;
  v_now JSONB;
  v_bad TEXT;
  v_reason TEXT := btrim(coalesce(p_reason, ''));
  v_batch UUID := gen_random_uuid();
  v_after BIGINT;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: void charges only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF v_reason = '' OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'gl: say why, in up to 500 characters' USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_all FROM unnest(p_charge_ids || p_fee_ids) x WHERE x IS NOT NULL;
  SELECT c.lease_id INTO v_lease FROM charges c WHERE c.id = v_all[1];
  IF v_lease IS NULL THEN RAISE EXCEPTION 'gl: charge not found' USING ERRCODE = 'no_data_found'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_lease::text), hashtext('reserve_payment_intent'));
  PERFORM 1 FROM gl_entities WHERE id = gl_lock_lease_entity(v_lease) FOR UPDATE;
  PERFORM 1 FROM charges WHERE lease_id = v_lease AND id = ANY (v_all) ORDER BY id FOR UPDATE;

  v_now := charge_void_preview(p_charge_ids, p_fee_ids);
  IF EXISTS (SELECT 1 FROM charges c WHERE c.id = ANY (v_all) AND c.voided_at IS NOT NULL) THEN
    RAISE EXCEPTION 'gl: % already voided. Nothing was changed', CASE WHEN cardinality(v_all) = 1 THEN 'this charge is' ELSE 'one of these charges is' END USING ERRCODE = 'unique_violation';
  END IF;
  SELECT x->'problem'->>'message' INTO v_bad FROM jsonb_array_elements(v_now->'charges') x WHERE x->'problem' <> 'null' LIMIT 1;
  v_bad := coalesce(v_bad, v_now->'problems'->0->>'message');
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'gl: %', v_bad USING ERRCODE = 'check_violation'; END IF;
  IF p_token IS DISTINCT FROM v_now->>'token' THEN
    RAISE EXCEPTION 'gl: something about this tenant''s account changed since you looked. Nothing was voided. Check the new figures, then confirm again' USING ERRCODE = 'unique_violation';
  END IF;

  UPDATE charges SET voided_at = now(), void_reason = v_reason WHERE id = ANY (v_all);
  INSERT INTO charge_voids (charge_id, batch_id, lease_id, reason, voided_by, voided_at) SELECT x, v_batch, v_lease, v_reason, p_by, now() FROM unnest(v_all) x;
  SELECT round(a.balance * 100)::bigint INTO v_after FROM ar_ledger a WHERE a.lease_id = v_lease;
  IF v_after IS DISTINCT FROM (v_now->>'balance_after_cents')::bigint THEN
    RAISE EXCEPTION 'void_charges: the balance is % cents, not % as previewed', v_after, v_now->>'balance_after_cents';
  END IF;
  RETURN jsonb_build_object('batch_id', v_batch, 'voided', cardinality(v_all), 'lease_id', v_lease, 'entity_id', v_now->'entity_id', 'balance_cents', v_after);
END;
$$;

-- ── Access (0044's pattern) ────────────────────────────────────────────────────────────────────
-- V3: the page tells staff the tenant is not told why. The app reads as service_role; anyone else signed in may read
-- every column of charges but void_reason (and only the rows 0004 allows). A column added later is not readable until granted.
DO $$ BEGIN
  REVOKE SELECT ON charges FROM PUBLIC, anon, authenticated;
  EXECUTE 'GRANT SELECT (' || (SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) FROM pg_attribute
    WHERE attrelid = 'public.charges'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'void_reason') || ') ON charges TO authenticated';
END $$;

ALTER TABLE charge_voids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON charge_voids FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON charge_voids TO service_role;
REVOKE UPDATE, DELETE, TRIGGER, TRUNCATE, REFERENCES ON charge_voids FROM service_role;
DO $$
DECLARE f TEXT;
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON charge_voids FROM service_role';
  END IF;
  FOREACH f IN ARRAY ARRAY['charge_void_matches()', 'charge_void_final()', 'charge_void_preview(uuid[], uuid[])', 'void_charges(uuid[], uuid[], text, text, text)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;
