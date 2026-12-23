-- 0057: a tenant's online payment is dated by the ledger's day.
--
-- reserve_payment_intent() (0014) dated the payment CURRENT_DATE, which is UTC here: from 6 or 7 pm US Central that is
-- tomorrow, a day the ledger (gl_today(), 0023) calls the future. This is 0014's function with that one expression changed.
-- Safe to run again. If 0014 is re-applied, re-apply this after it. Payments already recorded are not touched.
-- Undo: re-apply the function from 0014.

CREATE OR REPLACE FUNCTION reserve_payment_intent(
  p_lease_id UUID,
  p_client_request_id UUID,
  p_amount_cents BIGINT,
  p_notes TEXT DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_existing payments%ROWTYPE;
  v_balance_cents BIGINT;
  v_in_flight_cents BIGINT;
  v_available_cents BIGINT;
  v_id UUID;
BEGIN
  IF p_lease_id IS NULL OR p_client_request_id IS NULL THEN
    RAISE EXCEPTION 'reserve_payment_intent: p_lease_id and p_client_request_id are required';
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents <= 0 THEN
    RAISE EXCEPTION 'reserve_payment_intent: p_amount_cents must be a positive integer (got %)', p_amount_cents;
  END IF;

  -- (a) Serialize per lease for the rest of this transaction.
  PERFORM pg_advisory_xact_lock(hashtext(p_lease_id::text), hashtext('reserve_payment_intent'));

  -- (b) Same attempt already reserved?
  SELECT * INTO v_existing FROM payments WHERE client_request_id = p_client_request_id;
  IF FOUND THEN
    IF v_existing.lease_id <> p_lease_id THEN
      RAISE EXCEPTION 'reserve_payment_intent: client_request_id % was already used for lease %',
        p_client_request_id, v_existing.lease_id
        USING ERRCODE = 'unique_violation';
    END IF;
    RETURN jsonb_build_object(
      'outcome', 'existing',
      'payment_id', v_existing.id,
      'stripe_payment_intent_id', v_existing.stripe_payment_intent_id,
      'stripe_status', v_existing.stripe_status,
      'amount_cents', round(v_existing.amount * 100)::bigint,
      'age_seconds', floor(extract(epoch FROM (now() - v_existing.created_at)))::bigint
    );
  END IF;

  -- (c) What can still be paid: ar_ledger balance minus in-flight ACH.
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

  v_available_cents := v_balance_cents - v_in_flight_cents;

  IF v_balance_cents <= 0 THEN
    RETURN jsonb_build_object(
      'outcome', 'no_balance',
      'outstanding_balance_cents', v_balance_cents,
      'in_flight_cents', v_in_flight_cents,
      'available_cents', v_available_cents
    );
  END IF;
  IF p_amount_cents > v_available_cents THEN
    RETURN jsonb_build_object(
      'outcome', 'exceeds_balance',
      'outstanding_balance_cents', v_balance_cents,
      'in_flight_cents', v_in_flight_cents,
      'available_cents', v_available_cents
    );
  END IF;

  -- (d) Reserve. stripe_payment_intent_id stays NULL until Stripe answers.
  INSERT INTO payments (lease_id, payment_date, amount, method, stripe_payment_intent_id, stripe_status, notes, client_request_id)
  VALUES (p_lease_id, (now() AT TIME ZONE 'America/Chicago')::date, p_amount_cents / 100.0, 'ach_stripe', NULL, 'pending', p_notes, p_client_request_id)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'outcome', 'reserved',
    'payment_id', v_id,
    'outstanding_balance_cents', v_balance_cents,
    'in_flight_cents', v_in_flight_cents,
    'available_cents', v_available_cents
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION reserve_payment_intent(UUID, UUID, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reserve_payment_intent(UUID, UUID, BIGINT, TEXT) TO service_role;
