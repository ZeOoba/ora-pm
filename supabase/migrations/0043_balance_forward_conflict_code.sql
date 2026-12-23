-- 0043: apply_balance_forwards and balance_forward_insert_guard answer "preview again" with SQLSTATE
-- 23505 instead of 40001.
--
-- Both refuse when the app balance moved since the preview. 0030 and 0032 raised that refusal as
-- serialization_failure (40001). PostgREST reads 40001 as "run the transaction again", so it repeated
-- the call, met the same refusal and never answered.
--
-- unique_violation (23505) is not retried, and dbError (server/lib/api-error.ts) already answers a
-- 'bf: ' message with either code as a 409 showing the message, so any deployed server version works.
--
-- The bodies are 0032's, unchanged apart from that code in one RAISE each. CREATE OR REPLACE keeps
-- the grants and the trigger.
--
-- ORDERING: requires 0032. Re-runnable. If 0030 or 0032 is ever re-applied, re-apply this after it.
-- No stored data is read or changed.

CREATE OR REPLACE FUNCTION apply_balance_forwards(p_as_of DATE, p_source TEXT, p_source_ref TEXT, p_actor TEXT, p_rows JSONB)
  RETURNS SETOF balance_forwards
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r JSONB;
  v_lease UUID;
  v_qb NUMERIC;
  v_expected NUMERIC;
  v_app BIGINT;
  v_entity UUID;
  v_row balance_forwards%ROWTYPE;
  v_seen UUID[] := '{}';
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'bf: apply_balance_forwards must run in READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF p_as_of IS NULL OR p_as_of >= (pg_catalog.now() AT TIME ZONE 'America/Chicago')::date THEN
    RAISE EXCEPTION 'bf: the balance forward date % must be before today', p_as_of USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'bf: balance forwards need the importing user' USING ERRCODE = 'check_violation';
  END IF;
  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array' OR pg_catalog.jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'bf: no balance forward rows given' USING ERRCODE = 'check_violation';
  END IF;

  -- REFUTE-11 D1: take every lease in one global (id) order before the loop, as billing's bulk
  -- upsert does (cron sorts by lease), so the two never deadlock.
  PERFORM 1 FROM leases l WHERE l.id IN (SELECT (e->>'lease_id')::uuid FROM pg_catalog.jsonb_array_elements(p_rows) e) ORDER BY l.id FOR UPDATE;
  FOR r IN SELECT * FROM pg_catalog.jsonb_array_elements(p_rows) LOOP
    v_lease := (r->>'lease_id')::uuid;
    v_qb := (r->>'qb_balance')::numeric;
    v_expected := (r->>'expected_app_balance')::numeric;
    IF v_lease IS NULL OR v_qb IS NULL OR v_expected IS NULL THEN
      RAISE EXCEPTION 'bf: each row needs lease_id, qb_balance and expected_app_balance' USING ERRCODE = 'check_violation';
    END IF;
    IF v_qb <> pg_catalog.round(v_qb, 2) OR v_expected <> pg_catalog.round(v_expected, 2) THEN
      RAISE EXCEPTION 'bf: lease %: amounts must be whole cents', v_lease USING ERRCODE = 'check_violation';
    END IF;
    IF v_lease = ANY (v_seen) THEN
      RAISE EXCEPTION 'bf: lease % appears twice', v_lease USING ERRCODE = 'check_violation';
    END IF;
    v_seen := v_seen || v_lease;

    PERFORM 1 FROM leases WHERE id = v_lease FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'bf: lease % does not exist', v_lease USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM balance_forwards b WHERE b.lease_id = v_lease AND b.voided_at IS NULL) THEN
      RAISE EXCEPTION 'bf: lease % already has a balance forward; void it first', v_lease USING ERRCODE = 'unique_violation';
    END IF;
    -- REFUTE-9 F2/F5 / REFUTE-10 R1: hold the lease's unit and property (one row at a time), so a
    -- move of either waits for this import (and then meets the committed forward) or has committed
    -- and is read here.
    v_entity := gl_lock_lease_entity(v_lease);
    -- R3: serialize with a tie-out of the same entity (gl_confirm_ar_tieout locks it FOR UPDATE).
    IF v_entity IS NOT NULL THEN PERFORM 1 FROM gl_entities WHERE id = v_entity FOR SHARE; END IF;
    IF v_entity IS NOT NULL AND EXISTS (SELECT 1 FROM gl_ar_tieouts t WHERE t.entity_id = v_entity) THEN
      RAISE EXCEPTION 'bf: lease %: its LLC is already tied out in the ledger; a balance forward must be imported before the AR tie-out', v_lease
        USING ERRCODE = 'check_violation';
    END IF;
    -- REFUTE-10 C3: any ACH not yet settled (every in-flight PaymentIntent status, or none).
    IF EXISTS (SELECT 1 FROM payments p WHERE p.lease_id = v_lease AND p.payment_date <= p_as_of AND p.method = 'ach_stripe'
                 AND (p.stripe_status IS NULL OR p.stripe_status NOT IN ('succeeded', 'failed', 'returned', 'canceled', 'disputed'))) THEN
      RAISE EXCEPTION 'bf: lease % has an ACH payment still pending on or before %; wait for it to settle', v_lease, p_as_of
        USING ERRCODE = 'check_violation';
    END IF;
    v_app := balance_forward_app_cents(v_lease, p_as_of);
    IF v_app <> pg_catalog.round(v_expected * 100) THEN
      RAISE EXCEPTION 'bf: lease %: the app balance as of % is now %, not % as previewed; preview again',
        v_lease, p_as_of, (v_app::numeric / 100), v_expected USING ERRCODE = 'unique_violation';
    END IF;
    CONTINUE WHEN pg_catalog.round(v_qb * 100) = v_app;

    INSERT INTO balance_forwards (lease_id, as_of, qb_balance, app_balance, amount, qb_customer, source, source_ref, created_by)
      VALUES (v_lease, p_as_of, v_qb, v_app::numeric / 100, v_qb - v_app::numeric / 100, NULLIF(btrim(r->>'qb_customer'), ''),
              coalesce(p_source, 'qb_ar_aging'), NULLIF(btrim(p_source_ref), ''), btrim(p_actor))
      RETURNING * INTO v_row;
    RETURN NEXT v_row;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION balance_forward_insert_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entity UUID;
  v_ids UUID[];
  v_app BIGINT;
BEGIN
  -- A stale (REPEATABLE READ) snapshot would miss a tie-out committed while this waited.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'bf: balance forwards can only be added in READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  -- REFUTE-10 R1: the lease row first (0030 B3's history guard waits on it), then its chain.
  v_entity := gl_lock_lease_entity(NEW.lease_id);
  IF v_entity IS NOT NULL THEN
    PERFORM 1 FROM gl_entities WHERE id = v_entity FOR SHARE;
    IF EXISTS (SELECT 1 FROM gl_ar_tieouts t WHERE t.entity_id = v_entity) THEN
      RAISE EXCEPTION 'bf: lease %: its LLC is already tied out in the ledger; a balance forward must be imported before the AR tie-out', NEW.lease_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- REFUTE-10 C3: no ACH on or before the date may still be in flight (any writer, not only apply).
  IF EXISTS (SELECT 1 FROM payments p WHERE p.lease_id = NEW.lease_id AND p.payment_date <= NEW.as_of AND p.method = 'ach_stripe'
               AND (p.stripe_status IS NULL OR p.stripe_status NOT IN ('succeeded', 'failed', 'returned', 'canceled', 'disputed'))) THEN
    RAISE EXCEPTION 'bf: lease % has an ACH payment still pending on or before %; wait for it to settle', NEW.lease_id, NEW.as_of
      USING ERRCODE = 'check_violation';
  END IF;
  -- REFUTE-10 C1: record exactly the payments this forward counts, read in one statement with the
  -- balance it is checked against (balance_forward_app_cents' populations).
  SELECT x.ids, x.charged - x.paid INTO v_ids, v_app FROM (
    SELECT (SELECT coalesce(sum(c.amount), 0) FROM charges c
              WHERE c.lease_id = NEW.lease_id AND c.voided_at IS NULL AND c.charge_date <= NEW.as_of) * 100 AS charged,
           coalesce(sum(p.amount), 0) * 100 AS paid,
           coalesce(array_agg(p.id ORDER BY p.id) FILTER (WHERE p.id IS NOT NULL), '{}') AS ids
      FROM payments p
     WHERE p.lease_id = NEW.lease_id AND p.payment_date <= NEW.as_of
       AND (p.method IN ('check', 'wire', 'other') OR (p.method = 'ach_stripe' AND p.stripe_status = 'succeeded'))) x;
  IF v_app <> pg_catalog.round(NEW.app_balance * 100) THEN
    RAISE EXCEPTION 'bf: lease %: the app balance as of % is now %, not %; preview again',
      NEW.lease_id, NEW.as_of, (v_app::numeric / 100), NEW.app_balance USING ERRCODE = 'unique_violation';
  END IF;
  NEW.counted_payment_ids := v_ids;
  RETURN NEW;
END $$;
