-- 0038: autopay debits this period's monthly auto lines only (audit 2026-12-10, ora-pm #1, HIGH)
--
-- reserve_autopay_payment() (0031) summed EVERY non-voided charge due in the period, but the cron's
-- variance check (server/routes/cron.ts, varianceGuard) reviews only this period's monthly auto lines
-- (source 'auto', MONTHLY_AUTO_TYPES, period_start = the period). A manual charge, an approved CAM
-- true-up or an auto late fee due in the period was therefore debited off-session with no review:
-- $4,000 rent plus a mis-keyed $40,000 manual charge became a $44,000 ACH debit.
--
-- Decision (Gabriel, 2026-12-10): autopay takes rent only. Section (c) now counts only the lines the
-- variance check reviews; everything else stays on the tenant's ledger for manual collection. Every
-- other step -- lock key, existing/balance-forward checks, paid/in-flight terms, balance cap, the
-- reservation insert and the returned shape -- is byte-identical to 0031.
--
-- KNOWN GAP (fails safe, under-collects only; already true under 0031 for older arrears): period_paid
-- still counts every payment dated in the period, so a check for a late fee or a manual charge paid in
-- the period lowers that period's rent debit by the same amount; the shortfall stays on the ledger.
--
-- Deploy order: apply 0038 IMMEDIATELY after the merge that ships the cron change (db-migrate.yml runs only
-- off main), and never merge on days 1-3 of a month, while the billing drain runs. 0038 alone is safe with the
-- old cron (the RPC then debits only lines the old variance check already reviews). The new cron against 0031
-- never over-debits -- it releases any reservation that counts more than its variance check reviewed --
-- but every lease with an extra due is then reserved, released and picked again on each drain call
-- (REFUTE 2026-12-10, C6): missed collections and a 'failed' payments row per call until 0038 lands.

-- PRE-FLIGHT (read-only, against the LIVE database; must return 1 -- 0031 applied, one overload):
--   SELECT count(*) FROM pg_proc WHERE proname = 'reserve_autopay_payment';
-- Re-runnable (CREATE OR REPLACE; the signature and grants are unchanged).

CREATE OR REPLACE FUNCTION reserve_autopay_payment(
  p_lease_id UUID,
  p_period_start DATE,
  p_period_end DATE,
  p_payment_date DATE,
  p_notes TEXT DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_existing payments%ROWTYPE;
  v_bf_as_of DATE;
  v_period_charges_cents BIGINT;
  v_period_paid_cents BIGINT;
  v_period_in_flight_cents BIGINT;
  v_balance_cents BIGINT;
  v_in_flight_cents BIGINT;
  v_amount_cents BIGINT;
  v_request_id UUID;
  v_id UUID;
BEGIN
  IF p_lease_id IS NULL OR p_period_start IS NULL OR p_period_end IS NULL OR p_payment_date IS NULL THEN
    RAISE EXCEPTION 'reserve_autopay_payment: p_lease_id, p_period_start, p_period_end and p_payment_date are required';
  END IF;
  IF p_period_end < p_period_start THEN
    RAISE EXCEPTION 'reserve_autopay_payment: p_period_end (%) is before p_period_start (%)', p_period_end, p_period_start;
  END IF;

  -- (a) Same lock as reserve_payment_intent() — see header.
  PERFORM pg_advisory_xact_lock(hashtext(p_lease_id::text), hashtext('reserve_payment_intent'));

  -- (b) This period already reserved / collected?
  SELECT * INTO v_existing FROM payments
   WHERE lease_id = p_lease_id AND autopay_period = p_period_start;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'outcome', 'existing',
      'payment_id', v_existing.id,
      'stripe_payment_intent_id', v_existing.stripe_payment_intent_id,
      'stripe_status', v_existing.stripe_status,
      'amount_cents', round(v_existing.amount * 100)::bigint
    );
  END IF;

  -- (b2) Balance forward from QuickBooks (0030). Lock the lease row FOR SHARE — the row
  --      apply_balance_forwards() locks FOR UPDATE — so a balance forward cannot be applied between
  --      this check and the reservation. A live one whose as_of reaches this period means the app
  --      cannot see what was paid for the month in QuickBooks: no autopay for it (same policy as the
  --      cron's #99 pre-filter, re-checked here under the lock).
  PERFORM 1 FROM leases WHERE id = p_lease_id FOR SHARE;
  SELECT max(bf.as_of) INTO v_bf_as_of
    FROM balance_forwards bf
   WHERE bf.lease_id = p_lease_id AND bf.voided_at IS NULL;
  IF v_bf_as_of IS NOT NULL AND v_bf_as_of >= p_period_start THEN
    RETURN jsonb_build_object('outcome', 'nothing_due', 'reason', 'balance_forward_covers_period', 'balance_forward_as_of', v_bf_as_of);
  END IF;

  -- (c) Recompute under the lock. 0038: ONLY this period's monthly auto lines -- the lines the cron's
  --     variance check reviews (MONTHLY_AUTO_TYPES in server/routes/cron.ts; the two lists are pinned
  --     equal by tests/db/autopay-rent-only-0038.test.ts). Manual charges, CAM true-ups, late fees and
  --     any other charge stay on the ledger for manual collection; autopay never debits them.
  --     A charge dated on or before a live balance forward's as_of is inside the QuickBooks figure
  --     (already in ar_ledger.balance), so it never counts as this period's charge.
  SELECT round(COALESCE(SUM(c.amount), 0) * 100)::bigint
    INTO v_period_charges_cents
    FROM charges c
   WHERE c.lease_id = p_lease_id
     AND c.voided_at IS NULL
     AND c.source = 'auto'
     AND c.type IN ('rent', 'cam_estimate', 'utility_water', 'utility_gas', 'utility_electric', 'utility_other', 'other')
     AND c.period_start = p_period_start
     AND c.due_date BETWEEN p_period_start AND p_period_end
     AND (v_bf_as_of IS NULL OR c.charge_date > v_bf_as_of);

  SELECT round(COALESCE(SUM(p.amount), 0) * 100)::bigint
    INTO v_period_paid_cents
    FROM payments p
   WHERE p.lease_id = p_lease_id
     AND p.payment_date BETWEEN p_period_start AND p_period_end
     AND (p.autopay_period IS NULL OR p.autopay_period = p_period_start)
     AND ((p.method = 'ach_stripe' AND p.stripe_status = 'succeeded')
          OR p.method IN ('check', 'wire', 'other'));

  SELECT round(COALESCE(SUM(p.amount), 0) * 100)::bigint
    INTO v_period_in_flight_cents
    FROM payments p
   WHERE p.lease_id = p_lease_id
     AND p.payment_date BETWEEN p_period_start AND p_period_end
     AND (p.autopay_period IS NULL OR p.autopay_period = p_period_start)
     AND p.method = 'ach_stripe'
     AND p.stripe_status IN ('pending', 'processing');

  SELECT round(COALESCE(l.balance, 0) * 100)::bigint
    INTO v_balance_cents
    FROM ar_ledger l
   WHERE l.lease_id = p_lease_id;
  v_balance_cents := COALESCE(v_balance_cents, 0);

  SELECT round(COALESCE(SUM(p.amount), 0) * 100)::bigint
    INTO v_in_flight_cents
    FROM payments p
   WHERE p.lease_id = p_lease_id
     AND p.method = 'ach_stripe'
     AND p.stripe_status IN ('pending', 'processing');

  v_amount_cents := LEAST(
    v_period_charges_cents - v_period_paid_cents - v_period_in_flight_cents,
    v_balance_cents - v_in_flight_cents
  );

  -- (d)
  IF v_amount_cents <= 0 THEN
    RETURN jsonb_build_object(
      'outcome', 'nothing_due',
      'period_charges_cents', v_period_charges_cents,
      'period_paid_cents', v_period_paid_cents,
      'period_in_flight_cents', v_period_in_flight_cents,
      'balance_cents', v_balance_cents,
      'in_flight_cents', v_in_flight_cents
    );
  END IF;

  -- (e) Reserve. stripe_payment_intent_id stays NULL until Stripe answers.
  v_request_id := gen_random_uuid();
  INSERT INTO payments (lease_id, payment_date, amount, method, stripe_payment_intent_id, stripe_status,
                        notes, autopay_period, client_request_id)
  VALUES (p_lease_id, p_payment_date, v_amount_cents / 100.0, 'ach_stripe', NULL, 'pending',
          p_notes, p_period_start, v_request_id)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'outcome', 'reserved',
    'payment_id', v_id,
    'client_request_id', v_request_id,
    'amount_cents', v_amount_cents,
    'period_charges_cents', v_period_charges_cents,
    'period_paid_cents', v_period_paid_cents,
    'period_in_flight_cents', v_period_in_flight_cents,
    'balance_cents', v_balance_cents,
    'in_flight_cents', v_in_flight_cents
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION reserve_autopay_payment(UUID, DATE, DATE, DATE, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reserve_autopay_payment(UUID, DATE, DATE, DATE, TEXT) TO service_role;

-- Rollback (reference): re-run 0031's CREATE OR REPLACE FUNCTION block (restores the all-charges
-- section c). The cron's post-reservation check then releases, rather than debits, any lease with
-- extras due in the period.
