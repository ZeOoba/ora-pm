-- 0045 with 0044, 0048 and 0049: what the independent review of bills found. Each check failed before its fix.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
BEGIN;
-- The harness's charges table lacks columns the real one has (0002).
ALTER TABLE charges ADD COLUMN IF NOT EXISTS period_start DATE, ADD COLUMN IF NOT EXISTS period_end DATE, ADD COLUMN IF NOT EXISTS source TEXT;
GRANT SELECT, INSERT, UPDATE, DELETE ON charges, payments, leases, units, properties, tenants TO service_role;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES
  ('b9000000-0000-4000-8000-000000000001', 'APR Accrual LLC', 'accrual', '2026-01-01'),
  ('b9000000-0000-4000-8000-000000000002', 'APR Cash LLC', 'cash', '2026-01-01'),
  ('b9000000-0000-4000-8000-000000000003', 'APR Work LLC', 'accrual', '2026-01-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type)
  SELECT ('b9100000-0000-4000-8000-0000000000' || e || a.n)::uuid, ('b9000000-0000-4000-8000-00000000000' || e)::uuid, a.name, a.t, a.q
    FROM generate_series(1, 3) e, (VALUES (1, 'Checking', 'asset', 'BANK'), (2, 'Accounts Payable', 'liability', 'AP'), (3, 'Repairs', 'expense', 'EXP'),
      (4, 'Savings', 'asset', 'BANK'), (5, 'Other Payable', 'liability', 'AP'), (6, 'Equity', 'equity', 'EQUITY')) a(n, name, t, q);
INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ('b9000000-0000-4000-8000-000000000001', 'accounts_payable', 'b9100000-0000-4000-8000-000000000012', 'x'),
  ('b9000000-0000-4000-8000-000000000003', 'accounts_payable', 'b9100000-0000-4000-8000-000000000032', 'x');
INSERT INTO vendors (id, name) VALUES ('b9200000-0000-4000-8000-000000000001', 'APR Sample Electric'), ('b9200000-0000-4000-8000-000000000002', 'APR Other Vendor');
INSERT INTO properties (id, name, gl_entity_id) VALUES ('b9300000-0000-4000-8000-000000000001', 'APR Court', 'b9000000-0000-4000-8000-000000000001'),
  ('b9300000-0000-4000-8000-000000000002', 'APR Yard', 'b9000000-0000-4000-8000-000000000002'), ('b9300000-0000-4000-8000-000000000003', 'APR Works', 'b9000000-0000-4000-8000-000000000003');
INSERT INTO units (id, property_id, suite) VALUES ('b9400000-0000-4000-8000-000000000003', 'b9300000-0000-4000-8000-000000000003', 'A');
INSERT INTO tenants (id, name) VALUES ('b9500000-0000-4000-8000-000000000003', 'APR Tenant');
INSERT INTO leases (id, unit_id, tenant_id) VALUES ('b9600000-0000-4000-8000-000000000003', 'b9400000-0000-4000-8000-000000000003', 'b9500000-0000-4000-8000-000000000003');
COMMIT;

CREATE OR REPLACE FUNCTION pg_temp.must_fail(p_label TEXT, p_sql TEXT, p_like TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE p_like THEN RAISE EXCEPTION '% failed for the wrong reason: %', p_label, SQLERRM; END IF;
    RAISE NOTICE 'ok: %', p_label;
    RETURN;
  END;
  RAISE EXCEPTION 'NOT REFUSED: %', p_label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.eq(p_label TEXT, p_got ANYELEMENT, p_want ANYELEMENT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'wrong: %: got %, want %', p_label, p_got, p_want; END IF;
  RAISE NOTICE 'ok: %', p_label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.ent(e INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('b9000000-0000-4000-8000-00000000000' || e)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.acct(e INT, n INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('b9100000-0000-4000-8000-0000000000' || e || n)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.prop(e INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('b9300000-0000-4000-8000-00000000000' || e)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.bill(e INT, p_no TEXT, p_date DATE, c BIGINT, p_over JSONB DEFAULT '{}', p_line JSONB DEFAULT '{}') RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_save_bill(jsonb_build_object('entity_id', pg_temp.ent(e), 'vendor_id', 'b9200000-0000-4000-8000-000000000001', 'kind', 'bill', 'bill_number', p_no, 'bill_date', p_date, 'due_date', p_date + 30,
    'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(e, 3), 'amount_cents', c) || p_line)) || p_over, 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.pay(e INT, p_date DATE, p_apps JSONB, c BIGINT, p_over JSONB DEFAULT '{}') RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_record_payment(jsonb_build_object('entity_id', pg_temp.ent(e), 'vendor_id', 'b9200000-0000-4000-8000-000000000001', 'payment_date', p_date, 'method', 'ach',
    'account_id', pg_temp.acct(e, 1), 'amount_cents', c, 'applications', p_apps) || p_over, 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.app(b UUID, c BIGINT) RETURNS JSONB LANGUAGE sql AS $$ SELECT jsonb_build_object('bill_id', b, 'amount_cents', c) $$;
CREATE OR REPLACE FUNCTION pg_temp.aging(e INT, d DATE) RETURNS BIGINT LANGUAGE sql AS $$ SELECT x.total_cents FROM jsonb_to_record(ap_aging(pg_temp.ent(e), d)) x(total_cents BIGINT) $$;
CREATE OR REPLACE FUNCTION pg_temp.held(e INT) RETURNS BOOLEAN LANGUAGE sql AS $$ SELECT xmax::text::bigint = pg_current_xact_id()::text::bigint % 4294967296 FROM gl_entities WHERE id = pg_temp.ent(e) $$;

-- Reasons for any warning (other suites leave unassigned properties behind), then the signature.
CREATE OR REPLACE FUNCTION pg_temp.sign(e INT, m DATE) RETURNS void LANGUAGE plpgsql AS $$
DECLARE k RECORD;
BEGIN
  FOR k IN SELECT x ->> 'key' AS key, x ->> 'fingerprint' AS print FROM jsonb_array_elements(gl_close_state(pg_temp.ent(e), m) -> 'checks') x WHERE x ->> 'status' = 'needs_reason' LOOP
    PERFORM gl_close_acknowledge(pg_temp.ent(e), m, k.key, k.print, 'Known, from another test', 'owner@example.test');
  END LOOP;
  PERFORM gl_close_sign(pg_temp.ent(e), m, gl_close_state(pg_temp.ent(e), m) ->> 'state_hash', 'owner@example.test');
END $$;

SET ROLE service_role;

-- ── Account roles wait for a signer (0044) ──
BEGIN;
SELECT pg_temp.eq('nothing holds the company row yet', pg_temp.held(1), FALSE);
UPDATE gl_account_roles SET account_id = pg_temp.acct(1, 5) WHERE entity_id = pg_temp.ent(1);
SELECT pg_temp.eq('changing an account role holds it', pg_temp.held(1), TRUE);
ROLLBACK;
BEGIN;
DELETE FROM gl_account_roles WHERE entity_id = pg_temp.ent(1);
SELECT pg_temp.eq('removing an account role holds it', pg_temp.held(1), TRUE);
ROLLBACK;
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_temp.must_fail('an account role changed on an old snapshot', $q$UPDATE gl_account_roles SET account_id = pg_temp.acct(1, 5) WHERE entity_id = pg_temp.ent(1)$q$, '%READ COMMITTED%');
ROLLBACK;

-- ── A closed month's payables never change, even for documents that post no entry ──
DO $$
DECLARE op UUID; op2 UUID; b UUID; cr UUID; p UUID; v BIGINT;
BEGIN
  PERFORM gl_post_entry(pg_temp.ent(1), '2025-12-31', 'Opening', 'opening_balance', 'x', jsonb_build_array(
    jsonb_build_object('account_id', pg_temp.acct(1, 6), 'debit_cents', 7500), jsonb_build_object('account_id', pg_temp.acct(1, 2), 'credit_cents', 7500)));
  op := pg_temp.bill(1, 'OLD-1', '2025-11-20', 7500, '{"is_opening": true}');
  PERFORM ap_approve_bill(op, 1, FALSE, 'boss');
  PERFORM pg_temp.eq('opening bill counts from the opening date', (SELECT posting_date FROM bills WHERE id = op), '2025-12-31'::date);
  b := pg_temp.bill(1, 'JAN-1', '2026-01-10', 1000);
  PERFORM ap_approve_bill(b, 1, FALSE, 'boss');
  cr := pg_temp.bill(1, 'JAN-CR', '2026-01-11', 400, '{"kind": "credit"}');
  PERFORM ap_approve_bill(cr, 1, FALSE, 'boss');
  PERFORM gl_lock_period(pg_temp.ent(1), '2026-01-01', 'owner');
  v := pg_temp.aging(1, '2026-01-31');
  PERFORM pg_temp.eq('January ties', v, 8100::bigint);
  -- by direct SQL, a void of an opening bill dated back into the closed month
  PERFORM pg_temp.must_fail('direct SQL voids an opening bill inside a closed month', format($q$UPDATE bills SET status = 'void', voided_by = 'x', voided_at = now(), void_date = '2026-01-20', void_reason = 'x' WHERE id = %L$q$, op), '%closed month%');
  PERFORM pg_temp.must_fail('or before the ledger started', format($q$UPDATE bills SET status = 'void', voided_by = 'x', voided_at = now(), void_date = '2025-12-31', void_reason = 'x' WHERE id = %L$q$, op), '%closed month%');
  PERFORM pg_temp.eq('voiding an opening bill after a close is dated in the next open month', ap_void_bill(op, NULL, 'was paid in the old system', 'boss'), '2026-02-01'::date);
  PERFORM pg_temp.eq('January payables are unchanged by the void', pg_temp.aging(1, '2026-01-31'), v);
  op2 := pg_temp.bill(1, 'OLD-2', '2025-11-25', 900, '{"is_opening": true}');
  PERFORM ap_approve_bill(op2, 1, TRUE, 'boss');
  PERFORM pg_temp.eq('an opening bill found after a close counts from the next open month', (SELECT posting_date FROM bills WHERE id = op2), '2026-02-01'::date);
  PERFORM pg_temp.eq('January payables are unchanged by a late opening bill', pg_temp.aging(1, '2026-01-31'), v);
  PERFORM pg_temp.eq('and February shows it', pg_temp.aging(1, '2026-02-01'), 1500::bigint);
  p := pg_temp.pay(1, '2026-01-15', jsonb_build_array(pg_temp.app(op2, 900)), 900);
  PERFORM pg_temp.eq('it can still be paid', ap_open_cents(op2), 0::bigint);
  PERFORM ap_void_payment(p, '2026-02-10', 'x', 'boss');
  PERFORM ap_void_bill(op2, NULL, 'x', 'boss');
  -- a credit applied with no money moving posts no entry, so nothing else refuses the date
  PERFORM pg_temp.must_fail('direct SQL records a no-cash credit inside a closed month', format($q$
    WITH p AS (INSERT INTO bill_payments (id, entity_id, vendor_id, payment_date, posting_date, method, amount_cents, created_by) VALUES ('b9700000-0000-4000-8000-000000000001', pg_temp.ent(1), 'b9200000-0000-4000-8000-000000000001', '2026-01-20', '2026-01-20', 'credit', 0, 'x') RETURNING id)
    SELECT * FROM p$q$), '%do not fit the ledger%');
  p := pg_temp.pay(1, '2026-01-20', jsonb_build_array(pg_temp.app(b, 400), pg_temp.app(cr, 400)), 0, '{"method": "credit", "account_id": null}');
  PERFORM pg_temp.eq('through the function it moves to the open month', (SELECT posting_date FROM bill_payments WHERE id = p), '2026-02-01'::date);
  PERFORM pg_temp.must_fail('direct SQL voids it inside the closed month', format($q$UPDATE bill_payments SET status = 'void', voided_by = 'x', voided_at = now(), void_date = '2026-01-31', void_reason = 'x' WHERE id = %L$q$, p), '%closed month%');
  PERFORM ap_void_payment(p, '2026-02-02', 'x', 'boss');
  -- cash basis: approval posts nothing either
  PERFORM gl_lock_period(pg_temp.ent(2), '2026-01-01', 'owner');
  b := pg_temp.bill(2, 'C-JAN', '2026-01-10', 1000);
  PERFORM pg_temp.must_fail('direct SQL approves a cash-basis bill inside a closed month', format($q$UPDATE bills SET status = 'approved', approved_by = 'x', approved_at = now(), posting_date = '2026-01-10' WHERE id = %L$q$, b), '%do not fit the ledger%');
  PERFORM ap_delete_bill(b);
END $$;

-- ── Another company's property, by direct SQL (its tenants would share the cost) ──
DO $$
DECLARE b UUID;
BEGIN
  b := pg_temp.bill(2, 'C-PROP', '2026-03-10', 1000, '{}', jsonb_build_object('property_id', pg_temp.prop(1), 'category', 'maintenance', 'recoverable', TRUE));
  PERFORM pg_temp.must_fail('direct SQL approves a bill on another company''s property', format($q$UPDATE bills SET status = 'approved', approved_by = 'x', approved_at = now(), posting_date = '2026-03-10' WHERE id = %L$q$, b), '%does not belong to%');
  PERFORM ap_delete_bill(b);
END $$;

-- ── A repeated request must be the same payment ──
DO $$
DECLARE b UUID; cr UUID; p UUID; k JSONB := '{"request_id": "b9800000-0000-4000-8000-000000000001"}';
BEGIN
  b := pg_temp.bill(1, 'REQ-1', '2026-03-10', 5000);
  PERFORM ap_approve_bill(b, 1, TRUE, 'boss');
  cr := pg_temp.bill(1, 'REQ-CR', '2026-03-10', 1000, '{"kind": "credit"}');
  PERFORM ap_approve_bill(cr, 1, TRUE, 'boss');
  p := pg_temp.pay(1, '2026-03-11', jsonb_build_array(pg_temp.app(b, 2000), pg_temp.app(cr, 1000)), 1000, k);
  PERFORM pg_temp.eq('the same request returns the same payment', pg_temp.pay(1, '2026-03-11', jsonb_build_array(pg_temp.app(cr, 1000), pg_temp.app(b, 2000)), 1000, k), p);
  PERFORM pg_temp.must_fail('the same request from another bank account', format($q$SELECT pg_temp.pay(1, '2026-03-11', jsonb_build_array(pg_temp.app(%L, 2000), pg_temp.app(%L, 1000)), 1000, %L)$q$, b, cr, k || jsonb_build_object('account_id', pg_temp.acct(1, 4))), '%already recorded with other details%');
  PERFORM pg_temp.must_fail('the same request by another method', format($q$SELECT pg_temp.pay(1, '2026-03-11', jsonb_build_array(pg_temp.app(%L, 2000), pg_temp.app(%L, 1000)), 1000, %L)$q$, b, cr, k || '{"method": "check", "reference": "77"}'), '%already recorded with other details%');
  PERFORM ap_void_payment(p, '2026-03-12', 'x', 'boss');
  PERFORM pg_temp.must_fail('the same request after a void is not reported as recorded', format($q$SELECT pg_temp.pay(1, '2026-03-11', jsonb_build_array(pg_temp.app(%L, 2000), pg_temp.app(%L, 1000)), 1000, %L)$q$, b, cr, k), '%since been voided%');
END $$;

-- ── Look-alikes ──
DO $$
DECLARE a UUID; b UUID;
BEGIN
  a := pg_temp.bill(1, '000451', '2026-04-10', 1234);
  b := pg_temp.bill(1, '451', '2026-07-10', 1235);
  PERFORM pg_temp.eq('leading zeros are pointed out', (SELECT count(*) FROM ap_bill_warnings(b) WHERE code = 'near_number' AND needs_ack), 1::bigint);
  PERFORM ap_delete_bill(a);
  PERFORM ap_delete_bill(b);
  PERFORM pg_temp.must_fail('one vendor entered twice with other punctuation', $q$INSERT INTO vendors (name) VALUES ('APR  Sample, Electric.')$q$, '%vendors_name_key%');
END $$;

-- ── Work orders: a cost on a bill, and a tenant charged for the work ──
BEGIN; -- rolled back: the work order suite counts its own charges
DO $$
DECLARE w UUID; c UUID; c2 UUID; b UUID; other UUID; v_charge UUID; shared JSONB := jsonb_build_object('property_id', pg_temp.prop(3), 'category', 'maintenance', 'recoverable', TRUE);
  charge TEXT;
BEGIN
  w := wo_create('b9900000-0000-4000-8000-000000000001', NULL, 'b9400000-0000-4000-8000-000000000003', 'b9600000-0000-4000-8000-000000000003', 'Broken light', 'Dock light', NULL, 'electrical', 'low', FALSE, NULL, 'admin@example.com', NULL);
  PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), '{"status":"assigned","vendor_id":"b9200000-0000-4000-8000-000000000001","payer":"tenant"}', NULL, FALSE, 'a');
  PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), '{"status":"in_progress"}', NULL, FALSE, 'a');
  PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), '{"status":"done"}', NULL, FALSE, 'a');
  c := wo_add_cost(w, gen_random_uuid(), 'b9200000-0000-4000-8000-000000000001', '2026-05-02', 30000, 'E-9', 'Fixture', 'a');
  PERFORM pg_temp.must_fail('a cost on a bill that does not exist', format($q$SELECT wo_link_bill(%L, gen_random_uuid(), 'a')$q$, c), '%choose a bill%');
  other := pg_temp.bill(3, 'V-2', '2026-05-03', 30000, '{"vendor_id": "b9200000-0000-4000-8000-000000000002"}');
  PERFORM pg_temp.must_fail('a cost on another vendor''s bill', format($q$SELECT wo_link_bill(%L, %L, 'a')$q$, c, other), '%another vendor%');
  PERFORM ap_delete_bill(other);
  other := pg_temp.bill(2, 'E-9', '2026-05-03', 30000);
  PERFORM pg_temp.must_fail('a cost on another company''s bill', format($q$SELECT wo_link_bill(%L, %L, 'a')$q$, c, other), '%another company%');
  PERFORM ap_delete_bill(other);
  other := pg_temp.bill(3, 'E-8', '2026-05-03', 29999);
  PERFORM pg_temp.must_fail('costs above the bill', format($q$SELECT wo_link_bill(%L, %L, 'a')$q$, c, other), '%more than the bill%');
  PERFORM ap_delete_bill(other);

  charge := format($q$SELECT wo_charge_tenant(%L, %%s, 'b9600000-0000-4000-8000-000000000003', 30000, gl_today(), 'Dock light', NULL, 'a')$q$, w);
  -- shared bill first, charge second
  b := pg_temp.bill(3, 'E-9', '2026-05-03', 30000, '{}', shared);
  PERFORM wo_link_bill(c, b, 'a');
  PERFORM ap_approve_bill(b, 1, TRUE, 'boss');
  PERFORM pg_temp.must_fail('charging a tenant for a cost every tenant shares', format(charge, 1), '%shared with tenants%');
  PERFORM ap_void_bill(b, NULL, 'share it differently', 'boss');
  PERFORM pg_temp.eq('a cost comes off a voided bill onto the new one', (SELECT count(*) FROM work_order_costs WHERE bill_id = b), 1::bigint);
  -- charge first, shared bill second
  EXECUTE format(charge, 1) INTO v_charge;
  b := pg_temp.bill(3, 'E-9', '2026-05-03', 30000, '{}', shared);
  PERFORM pg_temp.eq('an unlinked look-alike is pointed out before approval', (SELECT count(*) FROM ap_bill_warnings(b) WHERE code = 'tenant_charged' AND needs_ack), 1::bigint);
  PERFORM wo_link_bill(c, b, 'a');
  PERFORM pg_temp.must_fail('sharing a cost one tenant was charged for', format($q$SELECT ap_approve_bill(%L, 1, TRUE, 'boss')$q$, b), '%charged for%');
  -- the landlord's share of a split bill may still be shared
  PERFORM ap_save_bill(jsonb_build_object('id', b, 'version', 1, 'entity_id', pg_temp.ent(3), 'vendor_id', 'b9200000-0000-4000-8000-000000000001', 'bill_number', 'E-9', 'bill_date', '2026-05-03', 'lines', jsonb_build_array(
    jsonb_build_object('account_id', pg_temp.acct(3, 3), 'amount_cents', 30000), jsonb_build_object('account_id', pg_temp.acct(3, 3), 'amount_cents', 5000) || shared)), 'clerk');
  PERFORM ap_approve_bill(b, 2, TRUE, 'boss');
  -- linking afterwards is checked too
  -- 0052: not by taking it off a shared bill while the tenant is charged; that hid the charge from the bill's own limit
  PERFORM pg_temp.must_fail('taking a charged cost off its shared bill', format($q$SELECT wo_link_bill(%L, NULL, 'a')$q$, c), '%Void the tenant''s charge first%');
  PERFORM ap_void_bill(b, NULL, 'entered again', 'boss');
  other := pg_temp.bill(3, 'E-10', '2026-05-04', 30000, '{}', shared);
  -- 0052: ticking the box is no longer enough; the person must link the cost or say how the work differs
  PERFORM pg_temp.must_fail('approving a look-alike of charged work', format($q$SELECT ap_approve_bill(%L, 1, TRUE, 'boss')$q$, other), '%say why it is different work%');
  PERFORM wo_mark_different(w, other, 'Second fixture, other dock', 'a');
  PERFORM ap_approve_bill(other, 1, TRUE, 'boss');
  PERFORM pg_temp.must_fail('linking a charged cost to an approved shared bill', format($q$SELECT wo_link_bill(%L, %L, 'a')$q$, c, other), '%charged for%');
  -- a deleted draft lets go of its costs
  c2 := wo_add_cost(w, gen_random_uuid(), NULL, '2026-05-02', 100, NULL, 'Bulb', 'a');
  b := pg_temp.bill(3, 'E-11', '2026-05-05', 100);
  PERFORM wo_link_bill(c2, b, 'a');
  PERFORM ap_delete_bill(b);
  PERFORM pg_temp.eq('no cost points at a bill that is gone', (SELECT bill_id FROM work_order_costs WHERE id = c2), NULL::uuid);
END $$;
ROLLBACK;
RESET ROLE;

-- ── The whole close, with the real bills check (0049 was never run together with it) ──
BEGIN;
DO $$
DECLARE k TEXT;
BEGIN
  -- The other modules' checks are not under test; the bills check is the real one.
  FOREACH k IN ARRAY ARRAY['bank', 'deposits', 'affiliates', 'quickbooks'] LOOP
    EXECUTE format('CREATE OR REPLACE FUNCTION public.close_check_%s(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT) LANGUAGE sql STABLE SET search_path = public, pg_temp AS $f$ SELECT NULL::boolean, NULL::bigint, ''Not part of this test.''::text $f$', k);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.close_check_%s(uuid, date) TO service_role', k);
  END LOOP;
END $$;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES ('b9000000-0000-4000-8000-000000000004', 'APR Close LLC', 'accrual', '2026-01-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES
  (pg_temp.acct(4, 1), pg_temp.ent(4), 'Checking', 'asset', 'BANK'), (pg_temp.acct(4, 2), pg_temp.ent(4), 'Accounts Payable', 'liability', 'AP'), (pg_temp.acct(4, 3), pg_temp.ent(4), 'Repairs', 'expense', 'EXP'), (pg_temp.acct(4, 6), pg_temp.ent(4), 'Equity', 'equity', 'EQUITY');
SET ROLE service_role;
DO $$
DECLARE b UUID; r JSONB; v_month DATE;
  bills_check TEXT := '$[*] ? (@.key == "bills")';
BEGIN
  PERFORM gl_post_entry(pg_temp.ent(4), '2025-12-31', 'Opening', 'opening_balance', 'x', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(4, 1), 'debit_cents', 90000), jsonb_build_object('account_id', pg_temp.acct(4, 6), 'credit_cents', 90000)));
  PERFORM gl_lock_period(pg_temp.ent(4), '2025-12-01', 'owner');
  INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES (pg_temp.ent(4), 'accounts_payable', pg_temp.acct(4, 2), 'x');
  b := pg_temp.bill(4, 'CL-1', '2026-01-20', 4321);
  r := jsonb_path_query_first(gl_close_state(pg_temp.ent(4), '2026-01-01') -> 'checks', bills_check::jsonpath);
  PERFORM pg_temp.eq('a draft bill fails the close', r ->> 'status', 'failed');
  PERFORM pg_temp.must_fail('signing with a draft bill', $q$SELECT gl_close_sign(pg_temp.ent(4), '2026-01-01', gl_close_state(pg_temp.ent(4), '2026-01-01') ->> 'state_hash', 'owner@example.test')$q$, '%Fix: Bills%');
  PERFORM ap_approve_bill(b, 1, FALSE, 'boss');
  r := gl_close_state(pg_temp.ent(4), '2026-01-01');
  PERFORM pg_temp.eq('the approved bill passes it', jsonb_path_query_first(r -> 'checks', bills_check::jsonpath) ->> 'status', 'passed');
  PERFORM pg_temp.sign(4, '2026-01-01');
  -- late January paper: posts in February, and February still ties and closes
  b := pg_temp.bill(4, 'CL-2', '2026-01-25', 777);
  PERFORM pg_temp.eq('a late draft shows under the next month', (SELECT ok FROM close_check_bills(pg_temp.ent(4), '2026-02-28')), FALSE);
  PERFORM ap_approve_bill(b, 1, TRUE, 'boss');
  PERFORM pg_temp.pay(4, '2026-01-28', jsonb_build_array(pg_temp.app(b, 777)), 777);
  PERFORM pg_temp.eq('January still ties after late paper', (SELECT ok FROM close_check_bills(pg_temp.ent(4), '2026-01-31')), TRUE);
  PERFORM pg_temp.eq('January payables as signed', pg_temp.aging(4, '2026-01-31'), 4321::bigint);
  r := gl_close_state(pg_temp.ent(4), '2026-02-01');
  PERFORM pg_temp.eq('February passes', jsonb_path_query_first(r -> 'checks', bills_check::jsonpath) ->> 'status', 'passed');
  PERFORM pg_temp.sign(4, '2026-02-01');
  -- voids after the sign-offs
  PERFORM ap_void_payment((SELECT id FROM bill_payments WHERE entity_id = pg_temp.ent(4)), '2026-02-20', 'x', 'boss');
  PERFORM ap_void_bill(b, '2026-03-01', 'x', 'boss');
  FOR v_month IN SELECT m::date FROM generate_series('2026-01-31'::timestamp, '2026-01-31', '1 month') m UNION ALL VALUES ('2026-02-28'::date), ('2026-03-31'::date) LOOP
    PERFORM pg_temp.eq('ties at ' || v_month || ' after later voids', (SELECT ok FROM close_check_bills(pg_temp.ent(4), v_month)), TRUE);
  END LOOP;
END $$;
RESET ROLE;
ROLLBACK;
DO $$ BEGIN RAISE NOTICE 'books_ap_review: all checks passed'; END $$;
