-- 0052: a tenant's paper check, wire or other manual payment returned by the bank.
--
-- Until now every payment that was not an online (ACH) one counted as collected for ever, so a bounced
-- check could not be recorded: the tenant's balance stayed too low and the bank's line had no match.
--
-- DESIGN. A manual payment moves ONCE from "no status" to stripe_status = 'returned', with the bank's
-- date in payments.returned_on; who, why, when and the fee are in payment_returns.
--   * Why the existing status column, although the name says Stripe: it already is the one settlement
--     state every rule asks for (gl_payment_counts(method, status), the planners, statements), and
--     'returned' already means exactly this for ACH. A separate table or flag would leave every reader
--     that is not changed silently counting the check; here an unchanged reader that asks
--     gl_payment_counts is right without being touched. NULL still means "recorded", so no row changes.
--   * Why returned_on: status_changed_at is server time and cannot be chosen (0028), but the bank's date
--     is a fact a person enters. ACH keeps using status_changed_at; returned_on stays NULL for it.
--   * Why payment_returns: tenants may read their own payments row (0004); the reason and the staff
--     email must not be on it.
--
-- A returned check is two events, not a payment that never was: the money came in on payment_date (the
-- deposit is on the bank statement, often with other checks) and went out on returned_on. So both post,
-- and nothing before returned_on changes:
--   gl_payment_counts      does it count today
--   gl_payment_counts_on   did it count at the end of a day (a manual payment: until returned_on)
--   gl_payment_received    did money ever come in (posts its 'payment')
--   gl_payment_returned    did it go back (posts its 'payment_return')
--   gl_payment_ended_on    the day it went back
-- For ACH each of these is word for word the rule it replaces.
--
-- Rules, enforced in the database (direct service_role SQL included):
--   P1. Only NULL → 'returned', together with returned_on, from payment_date to today; nothing else on the
--       row may change in the same statement. Final: a returned payment cannot change or be deleted.
--       (Recorded by mistake: record the same payment again, dated the return date, and void the fee. Paid again:
--       record a new payment.) Nothing in the app does this by itself.
--   P2. Never an ACH payment (the processor's webhook does those), nor a deposit applied to rent (no bank).
--   P3. Not dated inside a settled opening position: on or before a live QuickBooks balance forward that
--       counted the payment, or before the ledger start once the tenant tie-out counted it. Both figures
--       already say what the old books knew; a second change would double it. The message gives the first day.
--   P4. payments and payment_returns agree, checked at commit. payment_returns is insert-only.
--   P5. A return dated in a locked month posts on the first day of the next open one (0028's rule).
--   P6. The bank's fee is an ordinary 'other' charge, at most one per return, due no earlier than today.
--
-- A deposit already paid back (cash companies). The deposit left the account when it was refunded; when the
-- check that paid it comes back, the lease is short, and 0046 S3 stops the whole tenant-activity run. Now a
-- person says once, on the payment, that the tenant owes it back and in which asset account that is kept
-- (deposit_owed_back). From then on the run itself posts, as deposit records:
--   owed_back        Dr that account / Cr deposits, for exactly what the lease is short, on the day it is
--   owed_back_paid   Dr deposits / Cr that account, as the tenant's payments make it good
--   O1. On every date the amount owed back = what the lease would be short without it. Never more, never less.
--   O2. It covers money paid out (refunds, a transfer to a new owner) only. A deposit used for damages never
--       became cash, so on a cash company that income is not earned: void that record and bill the damages,
--       with the void dated no later than the day the return posts (deposit_void_by). Already voided on a later
--       day: the return is dated that day or later. The same for the void of a refund nobody has decided on, and of a
--       deposit applied to rent, whose payment goes with it.
--   The decision is asked for whenever deposit money already left the lease; the run posts nothing if the
--   deposit turns out not to be short. Without the decision the run stops as before, for ACH too. An accrual company needs none of
--   this: the return puts the amount back in receivables. A deposit applied to rent needs none either:
--   the money left pays the oldest charge, so the rent becomes unpaid again.
--
-- REPLACED FUNCTIONS. Others are still finishing 0043, 0048 and 0049, so this file does not paste copies of
-- older functions over theirs. It edits the function that is in the database: each edit below names the exact
-- text it replaces and how often it must occur, and the migration fails if the text is not there. Everything
-- outside those fragments is untouched, which is the proof that no other protection is lost.
--
-- ORDERING: requires 0023, 0028–0030, 0032, 0043, 0045, 0046, 0048 (and 0038 where the app's own tables
-- exist). Re-runnable. If an earlier migration that defines one of these functions is run again by hand,
-- run this one after it. Functions are SECURITY INVOKER with search_path = public, pg_temp.

-- ── Columns and records ────────────────────────────────────────────────────────────────────────
ALTER TABLE payments ADD COLUMN IF NOT EXISTS returned_on DATE;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_returned_on_manual;
ALTER TABLE payments ADD CONSTRAINT payments_returned_on_manual
  CHECK ((returned_on IS NOT NULL) = (method <> 'ach_stripe' AND stripe_status IS NOT DISTINCT FROM 'returned') AND (returned_on IS NULL OR returned_on >= payment_date));
CREATE INDEX IF NOT EXISTS payments_returned_on_idx ON payments (returned_on) WHERE returned_on IS NOT NULL;
COMMENT ON COLUMN payments.returned_on IS 'Check, wire or other payment: the day the bank returned it (0052). ACH returns use status_changed_at.';

-- No foreign keys to payments and charges, as in 0046: a returned payment cannot be deleted (P1), the check at
-- commit reads both rows, and 0030's own refusal to truncate those tables stays the one that answers.
CREATE TABLE IF NOT EXISTS payment_returns (
  payment_id UUID PRIMARY KEY,
  entity_id UUID REFERENCES gl_entities(id),
  returned_on DATE NOT NULL,
  reason TEXT NOT NULL CONSTRAINT payment_returns_reason_nonempty CHECK (btrim(reason) <> ''),
  fee_charge_id UUID UNIQUE,
  recorded_by TEXT NOT NULL CONSTRAINT payment_returns_by_nonempty CHECK (btrim(recorded_by) <> ''),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deposit_owed_back (
  payment_id UUID PRIMARY KEY,
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  lease_id UUID NOT NULL REFERENCES leases(id),
  account_id UUID NOT NULL,
  approved_by TEXT NOT NULL CONSTRAINT deposit_owed_back_by_nonempty CHECK (btrim(approved_by) <> ''),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT deposit_owed_back_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);
CREATE INDEX IF NOT EXISTS deposit_owed_back_lease_idx ON deposit_owed_back (lease_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_returns', 'deposit_owed_back'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION gl_reject_change()', t || '_immutable', t);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate()', t || '_no_truncate', t);
  END LOOP;
END $$;

-- 0046's kinds plus the two the run writes.
ALTER TABLE deposit_events DROP CONSTRAINT IF EXISTS deposit_events_kind_check;
ALTER TABLE deposit_events ADD CONSTRAINT deposit_events_kind_check CHECK (kind IN (
  'opening', 'received', 'interest', 'refunded', 'applied_rent', 'applied_damages', 'transferred_lease', 'transferred_owner', 'owed_back', 'owed_back_paid'));
ALTER TABLE deposit_events DROP CONSTRAINT IF EXISTS deposit_events_account_when;
ALTER TABLE deposit_events ADD CONSTRAINT deposit_events_account_when CHECK (
  (account_id IS NOT NULL) = (kind IN ('received', 'interest', 'refunded', 'applied_damages', 'transferred_owner', 'owed_back', 'owed_back_paid')));

-- ── The five questions ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_payment_counts(p_method TEXT, p_status TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT CASE WHEN p_method = 'ach_stripe' THEN p_status = 'succeeded' ELSE p_status IS DISTINCT FROM 'returned' END $$;

-- NULL p_as_of asks about today. An ACH payment is judged by its current status, as before.
CREATE OR REPLACE FUNCTION gl_payment_counts_on(p_method TEXT, p_status TEXT, p_returned_on DATE, p_as_of DATE) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT gl_payment_counts(p_method, p_status) OR (p_method <> 'ach_stripe' AND coalesce(p_returned_on > p_as_of, false)) $$;

CREATE OR REPLACE FUNCTION gl_payment_received(p_method TEXT, p_status TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT CASE WHEN p_method = 'ach_stripe' THEN p_status = 'succeeded' ELSE true END $$;

CREATE OR REPLACE FUNCTION gl_payment_returned(p_method TEXT, p_status TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT coalesce(p_status = 'returned' OR (p_method = 'ach_stripe' AND p_status = 'failed'), false) $$;

CREATE OR REPLACE FUNCTION gl_payment_ended_on(p_returned_on DATE, p_changed_at TIMESTAMPTZ) RETURNS DATE
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT coalesce(p_returned_on, gl_central_date(p_changed_at)) $$;

-- ── ar_ledger: 0030's view; a returned check, wire or other payment is no longer paid ──────────
CREATE OR REPLACE VIEW ar_ledger WITH (security_invoker = true) AS
WITH charge_totals AS (
  SELECT lease_id, COALESCE(SUM(amount), 0) AS total_charged
  FROM charges
  WHERE voided_at IS NULL
  GROUP BY lease_id
),
payment_totals AS (
  SELECT lease_id,
    COALESCE(SUM(CASE
      WHEN method = 'ach_stripe' AND stripe_status = 'succeeded' THEN amount
      WHEN method IN ('check', 'wire', 'other') AND COALESCE(stripe_status, '') <> 'returned' THEN amount
      ELSE 0
    END), 0) AS total_paid
  FROM payments
  GROUP BY lease_id
),
forwards AS (
  SELECT lease_id, amount AS balance_forward, as_of AS balance_forward_as_of
  FROM balance_forwards
  WHERE voided_at IS NULL
)
SELECT
  l.id AS lease_id,
  l.tenant_id,
  l.unit_id,
  t.name AS tenant_name,
  u.property_id,
  u.suite,
  COALESCE(ct.total_charged, 0) AS total_charged,
  COALESCE(pt.total_paid, 0) AS total_paid,
  COALESCE(ct.total_charged, 0) - COALESCE(pt.total_paid, 0) + COALESCE(bf.balance_forward, 0) AS balance,
  p.name AS property_name,
  COALESCE(bf.balance_forward, 0) AS balance_forward,
  bf.balance_forward_as_of
FROM leases l
JOIN tenants t ON t.id = l.tenant_id
JOIN units u ON u.id = l.unit_id
JOIN properties p ON p.id = u.property_id
LEFT JOIN charge_totals ct ON ct.lease_id = l.id
LEFT JOIN payment_totals pt ON pt.lease_id = l.id
LEFT JOIN forwards bf ON bf.lease_id = l.id;
ALTER VIEW ar_ledger SET (security_invoker = true);

-- ── Edits to functions of 0028–0048 (see REPLACED FUNCTIONS above) ─────────────────────────────
DO $migration$
DECLARE
  e RECORD;
  v_def TEXT;
  v_fn REGPROCEDURE;
  v_old INTEGER;
  v_new INTEGER;
BEGIN
  FOR e IN SELECT * FROM (VALUES
    -- Accrual run and its verifier: a returned check posts its payment, then its return on the bank's date.
    -- A manual payment the tie-out did not count was returned before the books start: it never posts.
    (1, 'gl_check_ar_posting(uuid)', 1,
      $o$IF NOT gl_payment_counts(v_p.method, v_p.stripe_status) THEN$o$,
      $n$IF NOT gl_payment_received(v_p.method, v_p.stripe_status) THEN$n$),
    (2, 'gl_check_ar_posting(uuid)', 1,
      $o$IF NOT FOUND OR v_item.counted OR v_item.cents <> v_cents THEN$o$,
      $n$IF NOT FOUND OR v_item.counted OR v_item.cents <> v_cents OR v_p.method <> 'ach_stripe' THEN$n$),
    (3, 'gl_check_ar_posting(uuid)', 1,
      $o$v_item.cents <> v_cents OR v_p.method <> 'ach_stripe' OR v_p.stripe_status NOT IN ('failed', 'returned') THEN$o$,
      $n$v_item.cents <> v_cents OR NOT gl_payment_returned(v_p.method, v_p.stripe_status) THEN$n$),
    (4, 'gl_check_ar_posting(uuid)', 1,
      $o$AND (v_p.method <> 'ach_stripe' OR v_p.stripe_status NOT IN ('failed', 'returned')) THEN$o$,
      $n$AND NOT gl_payment_returned(v_p.method, v_p.stripe_status) THEN$n$),
    (5, 'gl_check_ar_posting(uuid)', 2, $o$gl_central_date(v_p.status_changed_at)$o$, $n$gl_payment_ended_on(v_p.returned_on, v_p.status_changed_at)$n$),
    (6, 'gl_post_ar_batch(uuid,date,jsonb,text)', 2, $o$gl_central_date(v_p.status_changed_at)$o$, $n$gl_payment_ended_on(v_p.returned_on, v_p.status_changed_at)$n$),
    -- Cash run and its verifier: the same.
    (10, 'gl_check_ar_cash_event(uuid)', 1,
      $o$IF NOT gl_payment_counts(v_p.method, v_p.stripe_status) THEN$o$,
      $n$IF NOT gl_payment_received(v_p.method, v_p.stripe_status) THEN$n$),
    (11, 'gl_check_ar_cash_event(uuid)', 1,
      $o$AND (v_item.source_id IS NULL OR v_item.counted) THEN$o$,
      $n$AND (v_item.source_id IS NULL OR v_item.counted OR v_p.method <> 'ach_stripe') THEN$n$),
    (12, 'gl_check_ar_cash_event(uuid)', 1,
      $o$IF v_base IS NULL OR v_p.method <> 'ach_stripe' OR v_p.stripe_status NOT IN ('failed', 'returned') THEN$o$,
      $n$IF v_base IS NULL OR NOT gl_payment_returned(v_p.method, v_p.stripe_status) THEN$n$),
    (13, 'gl_check_ar_cash_event(uuid)', 1, $o$gl_central_date(v_p.status_changed_at)$o$, $n$gl_payment_ended_on(v_p.returned_on, v_p.status_changed_at)$n$),
    (14, 'gl_post_ar_cash_batch(uuid,date,jsonb,text)', 1, $o$gl_central_date(v_p.status_changed_at)$o$, $n$gl_payment_ended_on(v_p.returned_on, v_p.status_changed_at)$n$),
    -- ... and what a tenant owes back on a refunded deposit follows every event of the run.
    (15, 'gl_post_ar_cash_batch(uuid,date,jsonb,text)', 1,
      $o$  -- Surface any failure from this call, then restore deferral (REFUTE D5).$o$,
      $n$  -- 0052 O1: leases where a person recorded that the tenant owes a refunded deposit back.
  PERFORM deposit_settle_owed_back(p_entity_id, x.lease_id, true, p_posted_by)
    FROM (SELECT DISTINCT o.lease_id FROM deposit_owed_back o WHERE o.entity_id = p_entity_id ORDER BY o.lease_id) x;

  -- Surface any failure from this call, then restore deferral (REFUTE D5).$n$),
    -- Tie-out: a check returned on or before that date is not in the opening balance.
    (20, 'gl_payment_counted_as_of(text,text,timestamptz,date)', 1,
      $o$WHEN p_method <> 'ach_stripe' THEN true$o$,
      $n$WHEN p_method <> 'ach_stripe' THEN p_status IS DISTINCT FROM 'returned' OR coalesce(gl_central_date(p_changed_at) > p_as_of, false)$n$),
    (21, 'gl_payment_counted_on(uuid,text,text,timestamptz,date)', 1,
      $o$IF p_method <> 'ach_stripe' THEN RETURN true; END IF;$o$,
      $n$IF p_method <> 'ach_stripe' THEN
    RETURN gl_payment_counts_on(p_method, p_status, (SELECT p.returned_on FROM payments p WHERE p.id = p_id), p_as_of);
  END IF;$n$),
    (22, 'gl_ar_tieout_source(uuid,date)', 1,
      $o$ELSE p.id = ANY (bf.counted_payment_ids) END$o$,
      $n$ELSE p.id = ANY (bf.counted_payment_ids) AND (p.method = 'ach_stripe' OR gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, p_as_of)) END$n$),
    -- Balance forwards: what the app's balance was on the date, so a check returned later still counted.
    (30, 'balance_forward_app_cents(uuid,date)', 1,
      $o$AND (p.method IN ('check', 'wire', 'other') OR (p.method$o$,
      $n$AND ((p.method IN ('check', 'wire', 'other') AND gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, p_as_of)) OR (p.method$n$),
    (31, 'balance_forward_insert_guard()', 1,
      $o$AND (p.method IN ('check', 'wire', 'other') OR (p.method$o$,
      $n$AND ((p.method IN ('check', 'wire', 'other') AND gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, NEW.as_of)) OR (p.method$n$),
    -- Autopay: a returned check did not pay this period.
    (35, 'reserve_autopay_payment(uuid,date,date,date,text)', 1,
      $o$OR p.method IN ('check', 'wire', 'other'));$o$,
      $n$OR (p.method IN ('check', 'wire', 'other') AND p.stripe_status IS DISTINCT FROM 'returned'));$n$),
    -- Bank matching: a returned check was deposited AND sent back, two bank lines, so neither line of it hides
    -- the other. (A failed ACH payment never reached the bank; its pair still leaves the list.)
    (40, 'bank_open_items(uuid)', 1,
      $o$   WHERE NOT EXISTS (SELECT 1 FROM ufo r WHERE r.line_no = u.line_no AND (r.reverses_entry_id = u.entry_id OR r.entry_id = u.reverses_entry_id))$o$,
      $n$   WHERE (p.method <> 'ach_stripe' OR NOT EXISTS (SELECT 1 FROM ufo r WHERE r.line_no = u.line_no AND (r.reverses_entry_id = u.entry_id OR r.entry_id = u.reverses_entry_id)))$n$),
    (41, 'bank_open_items(uuid)', 1,
      $o$     AND NOT EXISTS (SELECT 1 FROM ufo r WHERE r.payment_id = u.payment_id AND r.net = -u.net)$o$,
      $n$     AND (p.method <> 'ach_stripe' OR NOT EXISTS (SELECT 1 FROM ufo r WHERE r.payment_id = u.payment_id AND r.net = -u.net))$n$),
    -- Deposits: collected until the day the check came back.
    (50, 'deposit_unpaid(uuid,date,uuid)', 1,
      $o$gl_payment_counts(p.method, p.stripe_status)$o$,
      $n$gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, p_as_of)$n$),
    (51, 'deposit_tenant_owes(uuid,date)', 1,
      $o$gl_payment_counts(p.method, p.stripe_status)$o$,
      $n$gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, p_as_of)$n$),
    (52, 'deposit_unposted_reversals(uuid,uuid)', 1,
      $o$WHERE p.method = 'ach_stripe' AND p.stripe_status IN ('failed', 'returned')$o$,
      $n$WHERE gl_payment_returned(p.method, p.stripe_status)$n$),
    (53, 'deposit_unposted_reversals(uuid,uuid)', 1,
      $o$gl_central_date(p.status_changed_at)$o$,
      $n$gl_payment_ended_on(p.returned_on, p.status_changed_at)$n$),
    (54, 'close_check_deposits(uuid,date)', 1,
      $o$AND gl_payment_counts(p.method, p.stripe_status)$o$,
      $n$AND gl_payment_received(p.method, p.stripe_status)$n$),
    (55, 'deposit_movements(uuid,uuid)', 1,
      $o$CASE WHEN d.kind IN ('opening', 'received', 'interest') THEN 1 ELSE -1 END$o$,
      $n$CASE WHEN d.kind IN ('opening', 'received', 'interest', 'owed_back') THEN 1 ELSE -1 END$n$),
    (56, 'deposit_event_lines(uuid)', 1,
      $o$IF v.kind IN ('received', 'interest') THEN$o$,
      $n$IF v.kind IN ('received', 'interest', 'owed_back') THEN$n$),
    (57, 'deposit_check_event(uuid,boolean)', 1,
      $o$    ELSIF v.kind NOT IN ('interest') THEN$o$,
      $n$    ELSIF v.kind NOT IN ('interest', 'owed_back', 'owed_back_paid') THEN$n$),
    (58, 'deposit_check_event(uuid,boolean)', 1,
      $o$  IF v.account_id IS NOT NULL THEN
    SELECT account_type$o$,
      $n$  IF v.kind IN ('owed_back', 'owed_back_paid') THEN
    IF g.accounting_basis <> 'cash' OR NOT EXISTS (SELECT 1 FROM deposit_owed_back o WHERE o.lease_id = v.lease_id AND o.entity_id = v.entity_id AND o.account_id = v.account_id) THEN
      RAISE EXCEPTION 'gl: record on the returned payment that the tenant owes the deposit back (Payments)' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF v.account_id IS NOT NULL THEN
    SELECT account_type$n$),
    (63, 'deposit_events_guard()', 1,
      $o$  IF OLD.kind = 'opening' AND NEW.voided_on IS NOT NULL$o$,
      $n$  IF OLD.kind IN ('owed_back', 'owed_back_paid') THEN
    RAISE EXCEPTION 'gl: this follows the returned payment by itself and cannot be voided. If the refund never left the bank, void the refund' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.kind = 'opening' AND NEW.voided_on IS NOT NULL$n$),
    (59, 'deposit_assert_lease(uuid,uuid)', 1,
      $o$if the opening list put it on another lease, record it as moved from that lease',$o$,
      $n$if the opening list put it on another lease, record it as moved from that lease; if the check or online payment that paid it was returned after the refund, open that payment under Payments and record that the tenant owes the deposit back',$n$),
    (60, 'deposit_assert_lease(uuid,uuid)', 1,
      $o$deposit_usd(v_bal), v_on USING ERRCODE = 'check_violation';
  END IF;$o$,
      $n$deposit_usd(v_bal), v_on USING ERRCODE = 'check_violation';
  END IF;
  -- 0052 O1
  IF EXISTS (SELECT 1 FROM deposit_events WHERE lease_id = p_lease_id AND kind IN ('owed_back', 'owed_back_paid'))
     AND EXISTS (SELECT 1 FROM deposit_owed_back_by_day(p_entity_id, p_lease_id) d WHERE d.owed <> GREATEST(0, -d.raw)) THEN
    RAISE EXCEPTION 'gl: what % owes back on the deposit must equal what the deposit is short on every day. Post tenant activity, then try again', deposit_lease_label(p_lease_id) USING ERRCODE = 'check_violation';
  END IF;$n$),
    (61, 'deposit_record(uuid,uuid,text,date,bigint,uuid,uuid,text,text,text,text)', 1,
      $o$  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify IMMEDIATE;$o$,
      $n$  PERFORM deposit_settle_owed_back(v_entity, x.id, false, p_by) FROM (SELECT DISTINCT o.lease_id AS id FROM deposit_owed_back o WHERE o.lease_id IN (p_lease_id, p_to_lease_id)) x;
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify IMMEDIATE;$n$),
    (62, 'deposit_void(uuid,date,text,text)', 1,
      $o$  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify IMMEDIATE;$o$,
      $n$  PERFORM deposit_settle_owed_back(v.entity_id, x.id, false, p_by) FROM (SELECT DISTINCT o.lease_id AS id FROM deposit_owed_back o WHERE o.lease_id IN (v.lease_id, v.to_lease_id)) x;
  SET CONSTRAINTS deposit_events_check, gl_journal_lines_deposit_check, gl_document_postings_verify IMMEDIATE;$n$),
    -- Month-end close: what is still to post, and what tenants owed at month end.
    (70, 'gl_close_ar_pending(uuid,date)', 2,
      $o$gl_central_date(p.status_changed_at) AS status_on$o$,
      $n$gl_payment_ended_on(p.returned_on, p.status_changed_at) AS status_on$n$),
    (71, 'gl_close_ar_pending(uuid,date)', 2,
      $o$gl_payment_counts(p.method, p.stripe_status) IS TRUE AS received$o$,
      $n$(gl_payment_received(p.method, p.stripe_status) AND (p.method = 'ach_stripe' OR i.counted IS DISTINCT FROM false)) IS TRUE AS received$n$),
    (72, 'gl_close_ar_pending(uuid,date)', 2,
      $o$COALESCE(p.method = 'ach_stripe' AND p.stripe_status IN ('failed', 'returned'), false) AS failed$o$,
      $n$gl_payment_returned(p.method, p.stripe_status) AS failed$n$),
    (73, 'gl_close_tenant_balance(uuid,date)', 1,
      $o$AND (gl_payment_counts(p.method, p.stripe_status) IS TRUE$o$,
      $n$AND (gl_payment_counts_on(p.method, p.stripe_status, p.returned_on, p_month_end) IS TRUE$n$),
    (74, 'gl_close_tenant_balance(uuid,date)', 1,
      $o$COALESCE(gl_central_date(p.status_changed_at), CASE$o$,
      $n$COALESCE(gl_payment_ended_on(p.returned_on, p.status_changed_at), CASE$n$),
    -- The receipts the close waits for: as in bank matching (40), neither line of a returned check hides the other.
    (75, 'gl_close_receipts_waiting(uuid,uuid,date)', 1,
      $o$       AND NOT EXISTS (SELECT 1 FROM uf r WHERE r.line_no = u.line_no AND r.net = -u.net AND (r.reverses_entry_id = u.entry_id OR r.entry_id = u.reverses_entry_id))$o$,
      $n$       AND (EXISTS (SELECT 1 FROM gl_ar_postings g JOIN payments p ON p.id = g.source_id WHERE g.entry_id = u.entry_id AND g.kind LIKE 'payment%' AND p.method <> 'ach_stripe')
            OR NOT EXISTS (SELECT 1 FROM uf r WHERE r.line_no = u.line_no AND r.net = -u.net AND (r.reverses_entry_id = u.entry_id OR r.entry_id = u.reverses_entry_id)))$n$),
    -- A check that came back this month is this month's activity, whenever it was received.
    (76, 'gl_close_unassigned(date)', 1,
      $o$AND y.payment_date >= p_month AND y.payment_date < (p_month + interval '1 month')::date)$o$,
      $n$AND ((y.payment_date >= p_month AND y.payment_date < (p_month + interval '1 month')::date) OR (y.returned_on >= p_month AND y.returned_on < (p_month + interval '1 month')::date)))$n$),
    -- O2: the void must not come after the return posts, or the days between stay short for good. (A refund a person
    -- already decided the tenant owes back is covered day by day.)
    (77, 'deposit_void(uuid,date,text,text)', 1,
      $o$  IF v.payment_id IS NOT NULL THEN
    PERFORM 1 FROM payments WHERE id = v.payment_id FOR UPDATE;$o$,
      $n$  IF v.kind NOT IN ('received', 'interest') AND NOT (v.kind IN ('refunded', 'transferred_owner') AND EXISTS (SELECT 1 FROM deposit_owed_back o WHERE o.lease_id = v.lease_id))
     AND p_void_date > deposit_void_by(v.entity_id, v.lease_id, v.event_date) THEN
    RAISE EXCEPTION 'gl: a payment behind this deposit was returned and is not in the books yet. Post tenant activity first, then try your date again. If that is refused, record that the tenant owes it back. Date this void % or earlier only if it happened then', deposit_void_by(v.entity_id, v.lease_id, v.event_date) USING ERRCODE = 'check_violation';
  END IF;
  IF v.payment_id IS NOT NULL THEN
    PERFORM 1 FROM payments WHERE id = v.payment_id FOR UPDATE;$n$)
  ) AS x(n, sig, times, old_text, new_text) ORDER BY x.n LOOP
    v_fn := to_regprocedure('public.' || e.sig);
    -- The ledger's own test schema has no autopay; the app always does.
    CONTINUE WHEN v_fn IS NULL AND e.sig LIKE 'reserve\_autopay%' AND to_regprocedure('public.reserve_payment_intent(uuid,uuid,bigint,text)') IS NULL;
    IF v_fn IS NULL THEN
      RAISE EXCEPTION '0052 edit %: function % does not exist', e.n, e.sig;
    END IF;
    v_def := pg_get_functiondef(v_fn);
    v_new := (length(v_def) - length(replace(v_def, e.new_text, ''))) / length(e.new_text);
    CONTINUE WHEN v_new = e.times;  -- already applied
    v_old := (length(v_def) - length(replace(v_def, e.old_text, ''))) / length(e.old_text);
    IF v_old <> e.times OR v_new <> 0 THEN
      RAISE EXCEPTION '0052 edit %: % no longer reads as expected (found % of %). Compare it with this migration before going on', e.n, e.sig, v_old, e.times;
    END IF;
    EXECUTE replace(v_def, e.old_text, e.new_text);
  END LOOP;
END;
$migration$;

-- The last day a refund, use or move of a deposit can be voided: the day its returned payment will post
-- (NULL: no returned payment is waiting, cash companies only).
CREATE OR REPLACE FUNCTION deposit_void_by(p_entity_id UUID, p_lease_id UUID, p_event_date DATE) RETURNS DATE
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT min(gl_first_open_date(p_entity_id, GREATEST(r.on_date, p_event_date)))
    FROM deposit_unposted_reversals(p_entity_id, p_lease_id) r WHERE EXISTS (SELECT 1 FROM payments p WHERE p.id = r.source_id)
$$;

-- ── Recording a return ─────────────────────────────────────────────────────────────────────────
-- P3: the first day a payment's return can be dated, and why it is later than the payment (NULL: it is not).
CREATE OR REPLACE FUNCTION payment_return_earliest(p_payment_id UUID, OUT earliest DATE, OUT why TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_p payments%ROWTYPE;
  v_bf DATE;
  v_start DATE;
  v_void DATE;
BEGIN
  SELECT * INTO v_p FROM payments WHERE id = p_payment_id;
  earliest := v_p.payment_date;
  SELECT g.ledger_start_date INTO v_start FROM gl_ar_tieout_items i JOIN gl_entities g ON g.id = i.entity_id WHERE i.kind = 'payment' AND i.source_id = p_payment_id AND i.counted;
  IF v_start > earliest THEN
    earliest := v_start;
    why := 'The company''s books started on ' || v_start || ' with this payment counted as received. Use ' || v_start || ' or later, and give the bank''s own date in the reason.';
  END IF;
  SELECT b.as_of INTO v_bf FROM balance_forwards b WHERE b.lease_id = v_p.lease_id AND b.voided_at IS NULL AND v_p.payment_date <= b.as_of;
  IF v_bf + 1 > earliest THEN
    earliest := v_bf + 1;
    why := 'The balance brought over from QuickBooks already settles this tenant''s account through ' || v_bf || '. If QuickBooks had the return by then, it is already in that balance and there is nothing to record. If not, use '
      || (v_bf + 1) || ' or later, and give the bank''s own date in the reason.';
  END IF;
  -- O2: what this payment's deposit was used for, or its refund, is already void. Before that day the deposit would
  -- be short, and with the refund void there is nothing left for the tenant to owe back.
  SELECT max(d.voided_on) INTO v_void FROM deposit_events d JOIN gl_entities g ON g.id = d.entity_id AND g.accounting_basis = 'cash'
   WHERE d.lease_id = v_p.lease_id AND d.kind IN ('refunded', 'transferred_owner', 'applied_rent', 'applied_damages', 'transferred_lease') AND d.voided_on > gl_first_open_date(d.entity_id, GREATEST(d.event_date, v_p.payment_date));
  IF v_void > earliest AND (SELECT u.total FROM deposit_unpaid(v_p.lease_id, gl_today(), p_payment_id) u) > 0 THEN
    earliest := v_void;
    why := 'The deposit this payment paid was refunded, used or moved, and that record was voided on ' || v_void || '. Use ' || v_void || ' or later, and give the bank''s own date in the reason.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION payments_return_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entity UUID;
  v_first DATE;
  v_why TEXT;
  v_free TEXT[] := ARRAY['stripe_status', 'returned_on', 'status_changed_at'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method <> 'ach_stripe' AND (NEW.stripe_status = 'returned' OR NEW.returned_on IS NOT NULL) THEN
      RAISE EXCEPTION 'gl: record the payment as received first, then record that the bank returned it' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- P1: final.
  IF OLD.method <> 'ach_stripe' AND OLD.stripe_status = 'returned' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'gl: this payment was returned by the bank on %; it stays on file', OLD.returned_on USING ERRCODE = 'restrict_violation';
    END IF;
    IF (NEW.id, NEW.lease_id, NEW.payment_date, NEW.amount, NEW.method, NEW.stripe_status, NEW.returned_on, NEW.idempotency_key)
       IS DISTINCT FROM (OLD.id, OLD.lease_id, OLD.payment_date, OLD.amount, OLD.method, OLD.stripe_status, OLD.returned_on, OLD.idempotency_key) THEN
      RAISE EXCEPTION 'gl: this payment was returned by the bank on %; that is final. If the tenant paid again, record a new payment', OLD.returned_on USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.method = 'ach_stripe' OR (NEW.stripe_status IS DISTINCT FROM 'returned' AND NEW.returned_on IS NULL) THEN
    RETURN NEW;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record a returned payment only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  -- A close being signed, a tie-out and a balance forward import each hold one of these; wait, then read.
  v_entity := gl_lock_lease_entity(NEW.lease_id);
  PERFORM 1 FROM gl_entities WHERE id = v_entity FOR SHARE;
  IF NEW.stripe_status IS DISTINCT FROM 'returned' OR NEW.returned_on IS NULL
     OR (to_jsonb(NEW) OPERATOR(pg_catalog.-) v_free) IS DISTINCT FROM (to_jsonb(OLD) OPERATOR(pg_catalog.-) v_free) THEN
    RAISE EXCEPTION 'gl: a returned payment needs the date the bank returned it, and nothing else on it may change' USING ERRCODE = 'check_violation';
  END IF;
  -- P2
  IF OLD.idempotency_key LIKE 'deposit-apply:%' THEN
    RAISE EXCEPTION 'gl: this is a security deposit used for rent, not money from the bank. Correct it under Security deposits' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.returned_on < NEW.payment_date OR NEW.returned_on > gl_today() THEN
    RAISE EXCEPTION 'gl: the bank returned this payment between % (when it was received) and today, not on %', NEW.payment_date, NEW.returned_on USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.earliest, x.why INTO v_first, v_why FROM payment_return_earliest(NEW.id) x;
  IF NEW.returned_on < v_first THEN
    RAISE EXCEPTION 'gl: %', v_why USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS payments_return_guard ON payments;
CREATE TRIGGER payments_return_guard BEFORE INSERT OR UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION payments_return_guard();

-- P4
CREATE OR REPLACE FUNCTION payment_return_checked() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID := CASE WHEN TG_TABLE_NAME = 'payments' THEN (to_jsonb(NEW) OPERATOR(pg_catalog.->>) 'id'::text) ELSE (to_jsonb(NEW) OPERATOR(pg_catalog.->>) 'payment_id'::text) END::uuid;
  v_on DATE;
  v_r payment_returns%ROWTYPE;
BEGIN
  SELECT returned_on INTO v_on FROM payments WHERE id = v_id;
  SELECT * INTO v_r FROM payment_returns WHERE payment_id = v_id;
  IF v_on IS DISTINCT FROM v_r.returned_on THEN
    RAISE EXCEPTION 'gl: a returned payment and the record of who returned it and why are written together' USING ERRCODE = 'check_violation';
  END IF;
  IF v_r.payment_id IS NOT NULL AND v_r.entity_id IS DISTINCT FROM (SELECT gl_lease_entity(lease_id) FROM payments WHERE id = v_id)
     AND TG_TABLE_NAME = 'payment_returns' THEN
    RAISE EXCEPTION 'gl: this payment belongs to another company' USING ERRCODE = 'check_violation';
  END IF;
  IF v_r.fee_charge_id IS NOT NULL AND TG_TABLE_NAME = 'payment_returns'
     AND NOT EXISTS (SELECT 1 FROM charges c JOIN payments p ON p.id = v_id AND p.lease_id = c.lease_id WHERE c.id = v_r.fee_charge_id AND c.type = 'other') THEN
    RAISE EXCEPTION 'gl: the returned payment fee must be a charge on the same lease' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS payments_return_recorded ON payments;
CREATE CONSTRAINT TRIGGER payments_return_recorded AFTER UPDATE OF stripe_status, returned_on ON payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.returned_on IS NOT NULL AND OLD.returned_on IS NULL) EXECUTE FUNCTION payment_return_checked();
DROP TRIGGER IF EXISTS payment_returns_recorded ON payment_returns;
CREATE CONSTRAINT TRIGGER payment_returns_recorded AFTER INSERT ON payment_returns
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payment_return_checked();

-- ── A deposit paid back before its check bounced (cash companies) ──────────────────────────────
-- Running balances of one lease's deposit: without the owed-back records, those records alone, and the
-- money that left (refunds and transfers to a new owner).
CREATE OR REPLACE FUNCTION deposit_owed_back_by_day(p_entity_id UUID, p_lease_id UUID)
RETURNS TABLE (moved_on DATE, raw BIGINT, owed BIGINT, paid_out BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT d.moved_on, (sum(d.raw) OVER w)::bigint, (sum(d.owed) OVER w)::bigint, (sum(d.paid_out) OVER w)::bigint FROM (
    SELECT m.moved_on,
           coalesce(sum(m.cents) FILTER (WHERE m.what NOT IN ('owed_back', 'owed_back_paid')), 0) AS raw,
           coalesce(sum(m.cents) FILTER (WHERE m.what IN ('owed_back', 'owed_back_paid')), 0) AS owed,
           coalesce(sum(-m.cents) FILTER (WHERE m.what IN ('refunded', 'void_refunded', 'transferred_owner', 'void_transferred_owner')), 0) AS paid_out
      FROM deposit_movements(p_entity_id, p_lease_id) m GROUP BY m.moved_on) d
  WINDOW w AS (ORDER BY d.moved_on)
$$;

-- O1, O2: brings the owed-back records to exactly what the lease is short, day by day. Does nothing for a
-- lease no person has decided on. p_may_grow: only the tenant-activity run (a returned payment) can make the
-- tenant owe more; a refund of money that is not there stays refused (0046 S3).
CREATE OR REPLACE FUNCTION deposit_settle_owed_back(p_entity_id UUID, p_lease_id UUID, p_may_grow BOOLEAN, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct UUID;
  r RECORD;
  v_done BIGINT := 0;
  v_delta BIGINT;
  v_id UUID;
  v_kind TEXT;
  v_n INTEGER := 0;
BEGIN
  SELECT o.account_id INTO v_acct FROM deposit_owed_back o WHERE o.entity_id = p_entity_id AND o.lease_id = p_lease_id ORDER BY o.approved_at, o.payment_id LIMIT 1;
  IF v_acct IS NULL THEN RETURN 0; END IF;
  FOR r IN SELECT * FROM deposit_owed_back_by_day(p_entity_id, p_lease_id) d ORDER BY d.moved_on LOOP
    v_delta := GREATEST(0, -r.raw) - r.owed - v_done;
    IF NOT p_may_grow AND v_done + v_delta > 0 THEN
      RAISE EXCEPTION 'gl: this would leave the deposit of % at -% on %. A deposit cannot go below zero', deposit_lease_label(p_lease_id), deposit_usd(v_done + v_delta), r.moved_on USING ERRCODE = 'check_violation';
    END IF;
    IF -r.raw > GREATEST(0, r.paid_out) THEN
      RAISE EXCEPTION 'gl: % of the deposit of % was used for damages or moved to another lease, but the payment behind it was returned, so that money never came in. Void that record first (Books, Security deposits), dated the day it was recorded (or the first day of the next open month, if that month is closed), and bill damages to the tenant as a charge',
        deposit_usd(-r.raw - GREATEST(0, r.paid_out)), deposit_lease_label(p_lease_id) USING ERRCODE = 'check_violation';
    END IF;
    CONTINUE WHEN v_delta = 0;
    v_id := gen_random_uuid();
    v_kind := CASE WHEN v_delta > 0 THEN 'owed_back' ELSE 'owed_back_paid' END;
    INSERT INTO deposit_events (id, entity_id, lease_id, kind, event_date, cents, account_id, created_by)
      VALUES (v_id, p_entity_id, p_lease_id, v_kind, r.moved_on, abs(v_delta), v_acct, p_by);
    PERFORM gl_post_document(p_entity_id, r.moved_on,
      CASE WHEN v_delta > 0 THEN 'Refunded deposit owed back, its payment was returned: ' ELSE 'Refunded deposit owed back, now settled: ' END || deposit_lease_label(p_lease_id),
      'deposit_event', v_id, 'post', p_by,
      (SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', x.debit_cents, 'credit_cents', x.credit_cents) ORDER BY x.line_no) FROM deposit_event_lines(v_id) x));
    v_done := v_done + v_delta;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- What the page tells the person (cash companies; no row otherwise). paid_out_cents: deposit money that left
-- this lease (refunds, transfers to a new owner), so a decision is needed. short_cents: about what the
-- deposit will be short once this payment no longer counts, and used_cents: the part of that which was used or
-- moved, not paid out (O2). The last two follow deposit_unpaid's order and today's rows; the run is exact.
CREATE OR REPLACE FUNCTION deposit_short_without(p_payment_id UUID) RETURNS TABLE (paid_out_cents BIGINT, short_cents BIGINT, used_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH p AS (
    SELECT p.lease_id, g.id AS entity_id FROM payments p JOIN gl_entities g ON g.id = gl_lease_entity(p.lease_id) AND g.accounting_basis = 'cash' WHERE p.id = p_payment_id
  ), ev AS (
    SELECT coalesce(sum(m.cents), 0) AS net,
           GREATEST(0, coalesce(sum(-m.cents) FILTER (WHERE m.what IN ('refunded', 'void_refunded', 'transferred_owner', 'void_transferred_owner')), 0)) AS paid_out
      FROM p CROSS JOIN LATERAL deposit_movements(p.entity_id, p.lease_id) m
     WHERE m.what NOT LIKE 'billed%' AND m.what NOT IN ('owed_back', 'owed_back_paid')
  ), dep AS (
    SELECT coalesce(sum(gl_exact_cents(c.amount)), 0) AS billed FROM p JOIN charges c ON c.lease_id = p.lease_id WHERE c.type = 'security_deposit' AND c.voided_at IS NULL AND c.charge_date <= gl_today()
  ), s AS (
    SELECT dep.billed, ev.paid_out, GREATEST(0, u.total - dep.billed - ev.net) AS short
      FROM p CROSS JOIN ev CROSS JOIN dep CROSS JOIN LATERAL deposit_unpaid(p.lease_id, gl_today(), p_payment_id) u
  )
  SELECT CASE WHEN s.billed > 0 THEN s.paid_out ELSE 0 END::bigint, s.short::bigint, GREATEST(0, s.short - s.paid_out)::bigint FROM s
$$;

-- A person's decision that the tenant owes a refunded deposit back. Used by record_payment_return, and on its
-- own for a payment already returned or failed (an ACH one).
CREATE OR REPLACE FUNCTION deposit_owe_back(p_payment_id UUID, p_account_id UUID, p_by TEXT) RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_p payments%ROWTYPE;
  v_entity UUID;
  v_out BIGINT;
  v_other UUID;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record deposits only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT * INTO v_p FROM payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'gl: payment not found' USING ERRCODE = 'no_data_found'; END IF;
  v_entity := gl_lock_lease_entity(v_p.lease_id);
  PERFORM 1 FROM gl_entities WHERE id = v_entity FOR UPDATE;
  SELECT * INTO v_p FROM payments WHERE id = p_payment_id FOR SHARE;
  IF NOT gl_payment_returned(v_p.method, v_p.stripe_status) THEN
    RAISE EXCEPTION 'gl: this payment has not been returned' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM deposit_owed_back WHERE payment_id = p_payment_id) THEN
    RAISE EXCEPTION 'gl: it is already recorded that the tenant owes this deposit back' USING ERRCODE = 'unique_violation';
  END IF;
  SELECT d.paid_out_cents INTO v_out FROM deposit_short_without(p_payment_id) d;
  IF coalesce(v_out, 0) = 0 THEN
    RAISE EXCEPTION 'gl: no deposit billed to this tenant was refunded, so there is nothing for them to owe back' USING ERRCODE = 'check_violation';
  END IF;
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'gl: % of this tenant''s deposit was already refunded. Choose the account that shows what they owe back', deposit_usd(v_out) USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_accounts a WHERE a.id = p_account_id AND a.entity_id = v_entity AND a.account_type = 'asset' AND a.is_active)
     OR EXISTS (SELECT 1 FROM gl_ar_accounts a WHERE a.entity_id = v_entity AND a.account_id = p_account_id AND a.role IN ('ar', 'undeposited_funds'))
     OR EXISTS (SELECT 1 FROM gl_account_roles a WHERE a.entity_id = v_entity AND a.account_id = p_account_id)
     OR EXISTS (SELECT 1 FROM bank_accounts b WHERE b.entity_id = v_entity AND b.account_id = p_account_id) THEN
    RAISE EXCEPTION 'gl: choose an asset account for what the tenant owes back, such as Due from tenants (not a bank account, receivables, undeposited funds or an affiliate account)' USING ERRCODE = 'check_violation';
  END IF;
  SELECT account_id INTO v_other FROM deposit_owed_back WHERE lease_id = v_p.lease_id AND account_id <> p_account_id LIMIT 1;
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'gl: what this tenant owes back is already kept in %; use the same account', (SELECT qb_name FROM gl_accounts WHERE id = v_other) USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO deposit_owed_back (payment_id, entity_id, lease_id, account_id, approved_by) VALUES (p_payment_id, v_entity, v_p.lease_id, p_account_id, p_by);
END;
$$;

-- The one action. p_fee_cents: the bank's fee, billed to the tenant (NULL: none). p_owe_back_account_id: only
-- when a cash company already refunded the deposit this payment paid.
CREATE OR REPLACE FUNCTION record_payment_return(
  p_payment_id UUID, p_returned_on DATE, p_reason TEXT, p_fee_cents BIGINT, p_owe_back_account_id UUID, p_by TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_p payments%ROWTYPE;
  v_entity UUID;
  v_fee UUID;
  v_fee_date DATE;
  v_fee_due DATE;
  v_what TEXT;
  v_out BIGINT;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'gl: say why the bank returned this payment' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_p FROM payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'gl: payment not found' USING ERRCODE = 'no_data_found'; END IF;
  -- Lease, company, payment: the order every other writer uses.
  v_entity := gl_lock_lease_entity(v_p.lease_id);
  PERFORM 1 FROM gl_entities WHERE id = v_entity FOR UPDATE;
  SELECT * INTO v_p FROM payments WHERE id = p_payment_id FOR UPDATE;
  IF v_p.method = 'ach_stripe' THEN
    RAISE EXCEPTION 'gl: an online payment is marked returned by itself when the bank returns it' USING ERRCODE = 'check_violation';
  END IF;
  IF v_p.stripe_status = 'returned' THEN
    RAISE EXCEPTION 'gl: this payment is already recorded as returned on %', v_p.returned_on USING ERRCODE = 'unique_violation';
  END IF;
  UPDATE payments SET stripe_status = 'returned', returned_on = p_returned_on WHERE id = p_payment_id;

  IF p_fee_cents IS NOT NULL THEN
    IF p_fee_cents <= 0 THEN RAISE EXCEPTION 'gl: the fee must be more than zero' USING ERRCODE = 'check_violation'; END IF;
    v_what := CASE v_p.method WHEN 'check' THEN coalesce('Returned check fee, check ' || NULLIF(btrim(to_jsonb(v_p) OPERATOR(pg_catalog.->>) 'check_number'::text), ''), 'Returned check fee') ELSE 'Returned payment fee' END;
    -- Never before the ledger start once the tenants are tied out: such a charge would be in no books.
    v_fee_date := GREATEST(p_returned_on, (SELECT g.ledger_start_date FROM gl_entities g JOIN gl_ar_tieouts t ON t.entity_id = g.id WHERE g.id = v_entity));
    -- Due from the day it is billed: a return found weeks later must not make it overdue at once.
    v_fee_due := GREATEST(v_fee_date, gl_today());
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.charges'::regclass AND attname = 'period_start' AND NOT attisdropped) THEN
      EXECUTE 'INSERT INTO public.charges (lease_id, charge_date, due_date, period_start, period_end, type, amount, description, source, idempotency_key)
               VALUES ($1, $2, $6, $2, $2, ''other'', $3, $4, ''manual'', $5) RETURNING id' INTO v_fee
        USING v_p.lease_id, v_fee_date, p_fee_cents::numeric / 100, v_what, 'returned-fee:' || p_payment_id::text, v_fee_due;
    ELSE  -- the ledger's own test schema
      INSERT INTO charges (lease_id, charge_date, due_date, type, amount, description, idempotency_key)
        VALUES (v_p.lease_id, v_fee_date, v_fee_due, 'other', p_fee_cents::numeric / 100, v_what, 'returned-fee:' || p_payment_id::text) RETURNING id INTO v_fee;
    END IF;
  END IF;

  INSERT INTO payment_returns (payment_id, entity_id, returned_on, reason, fee_charge_id, recorded_by)
    VALUES (p_payment_id, v_entity, p_returned_on, btrim(p_reason), v_fee, p_by);

  SELECT d.paid_out_cents INTO v_out FROM deposit_short_without(p_payment_id) d;
  IF v_out > 0 THEN
    PERFORM deposit_owe_back(p_payment_id, p_owe_back_account_id, p_by);
  END IF;
  SET CONSTRAINTS payments_return_recorded, payment_returns_recorded IMMEDIATE;
  SET CONSTRAINTS payments_return_recorded, payment_returns_recorded DEFERRED;
  RETURN jsonb_build_object('payment_id', p_payment_id, 'returned_on', p_returned_on, 'fee_charge_id', v_fee, 'deposit_owed_back', coalesce(v_out > 0, false), 'entity_id', v_entity);
END;
$$;

-- What the page shows before the person decides. problem: why it cannot be recorded (NULL: it can).
CREATE OR REPLACE FUNCTION payment_return_preview(p_payment_id UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_p payments%ROWTYPE;
  v_ent gl_entities%ROWTYPE;
  v_first DATE;
  v_why TEXT;
  v_short RECORD;
  v_problem TEXT;
BEGIN
  SELECT * INTO v_p FROM payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_ent FROM gl_entities WHERE id = gl_lease_entity(v_p.lease_id);
  SELECT x.earliest, x.why INTO v_first, v_why FROM payment_return_earliest(p_payment_id) x;
  SELECT * INTO v_short FROM deposit_short_without(p_payment_id);
  v_problem := CASE
    WHEN v_p.method = 'ach_stripe' THEN 'An online payment is marked returned by itself when the bank returns it.'
    WHEN v_p.stripe_status = 'returned' THEN 'Already recorded as returned on ' || v_p.returned_on || '.'
    WHEN v_p.idempotency_key LIKE 'deposit-apply:%' THEN 'This is a security deposit used for rent, not money from the bank. Correct it under Security deposits.'
    WHEN v_first > gl_today() THEN v_why END;
  RETURN jsonb_build_object(
    'payment_id', v_p.id, 'lease', deposit_lease_label(v_p.lease_id), 'payment_date', v_p.payment_date, 'amount_cents', gl_exact_cents(v_p.amount), 'method', v_p.method, 'check_number', to_jsonb(v_p) OPERATOR(pg_catalog.->>) 'check_number'::text,
    'status', v_p.stripe_status, 'returned_on', v_p.returned_on, 'entity_id', v_ent.id, 'company', v_ent.name, 'accounting_basis', v_ent.accounting_basis,
    'earliest', v_first, 'earliest_why', v_why, 'today', gl_today(), 'problem', v_problem,
    'locked_through', (SELECT max(period_start) FROM gl_periods WHERE entity_id = v_ent.id AND status = 'locked'),
    'deposit_paid_out_cents', coalesce(v_short.paid_out_cents, 0), 'deposit_short_cents', coalesce(v_short.short_cents, 0), 'deposit_used_cents', coalesce(v_short.used_cents, 0),
    'owed_back_recorded', EXISTS (SELECT 1 FROM deposit_owed_back WHERE payment_id = v_p.id),
    'owed_back_account_id', (SELECT o.account_id FROM deposit_owed_back o WHERE o.entity_id = v_ent.id ORDER BY (o.lease_id = v_p.lease_id) DESC, o.approved_at DESC LIMIT 1));
END;
$$;

-- ── Access (0043's pattern) ────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
  f RECORD;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_returns', 'deposit_owed_back'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('REVOKE UPDATE, DELETE, TRIGGER, TRUNCATE, REFERENCES ON %I FROM service_role', t);
    IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
      EXECUTE format('REVOKE MAINTAIN ON %I FROM service_role', t);
    END IF;
  END LOOP;
  FOR f IN SELECT p.oid::regprocedure::text AS sig FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
              'gl_payment_counts', 'gl_payment_counts_on', 'gl_payment_received', 'gl_payment_returned', 'gl_payment_ended_on',
              'deposit_void_by', 'payment_return_earliest', 'payments_return_guard', 'payment_return_checked', 'deposit_owed_back_by_day', 'deposit_settle_owed_back',
              'deposit_short_without', 'deposit_owe_back', 'record_payment_return', 'payment_return_preview') LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f.sig || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f.sig || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE payment_returns IS 'Who recorded that the bank returned a check, wire or other payment, when and why. One per payment, insert-only.';
COMMENT ON TABLE deposit_owed_back IS 'A person''s decision that a tenant owes a refunded deposit back because the payment behind it was returned (cash companies).';

-- Rollback (reference): with no returned manual payment recorded, re-run the functions and view above from their
-- own migrations, then drop the two tables, the triggers and payments.returned_on.
