-- 0052: bills paid by another company; work order costs on bills. Runs after the gl_* suites, as service_role.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
CREATE OR REPLACE FUNCTION pg_temp.must_fail(p_label TEXT, p_sql TEXT, p_like TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- What came before must hold on its own, and must not be what fails below.
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;
  BEGIN
    EXECUTE p_sql;
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE p_like THEN RAISE EXCEPTION '% failed for the wrong reason: %', p_label, SQLERRM; END IF;
    RAISE NOTICE 'ok: %', p_label;
    SET CONSTRAINTS ALL DEFERRED;
    RETURN;
  END;
  RAISE EXCEPTION 'NOT REFUSED: %', p_label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.eq(p_label TEXT, p_got ANYELEMENT, p_want ANYELEMENT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'NOT EQUAL %: got %, want %', p_label, p_got, p_want; END IF;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.ent(e INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('c9000000-0000-4000-8000-00000000000' || e)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.acct(e INT, n INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('c9100000-0000-4000-8000-0000000000' || e || n)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.ven(n INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('c9200000-0000-4000-8000-00000000000' || n)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.bal(e INT, n INT, d DATE) RETURNS BIGINT LANGUAGE sql AS $$ SELECT gl_account_balance(pg_temp.ent(e), pg_temp.acct(e, n), d) $$;
CREATE OR REPLACE FUNCTION pg_temp.aging(e INT, d DATE) RETURNS BIGINT LANGUAGE sql AS $$ SELECT x.total_cents FROM jsonb_to_record(ap_aging(pg_temp.ent(e), d)) x(total_cents BIGINT) $$;
CREATE OR REPLACE FUNCTION pg_temp.bill(e INT, p_no TEXT, p_date DATE, c BIGINT, p_line JSONB DEFAULT '{}', p_vendor INT DEFAULT 1) RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_save_bill(jsonb_build_object('entity_id', pg_temp.ent(e), 'vendor_id', pg_temp.ven(p_vendor), 'kind', 'bill', 'bill_number', p_no, 'bill_date', p_date,
    'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(e, 3), 'amount_cents', c, 'tax_box', 'nec') || p_line)), 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.okbill(e INT, p_no TEXT, p_date DATE, c BIGINT) RETURNS UUID LANGUAGE sql AS $$ SELECT ap_approve_bill(pg_temp.bill(e, p_no, p_date, c), 1, TRUE, 'boss') $$;
-- payer 0 = the company that owes it
CREATE OR REPLACE FUNCTION pg_temp.pay(e INT, p_payer INT, p_bill UUID, c BIGINT, p_date DATE, p_over JSONB DEFAULT '{}') RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_record_payment(jsonb_build_object('entity_id', pg_temp.ent(e), 'vendor_id', pg_temp.ven(1), 'payment_date', p_date, 'method', 'ach', 'account_id', pg_temp.acct(CASE p_payer WHEN 0 THEN e ELSE p_payer END, 1),
    'payer_entity_id', CASE WHEN p_payer > 0 THEN pg_temp.ent(p_payer) END, 'amount_cents', c, 'applications', jsonb_build_array(jsonb_build_object('bill_id', p_bill, 'amount_cents', c))) || p_over, 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.owes(a INT, b INT, d DATE) RETURNS BIGINT LANGUAGE sql AS $$
  SELECT coalesce(sum(due_from_cents - due_to_cents), 0)::bigint FROM owner_affiliate_positions(pg_temp.ent(a), d) WHERE counterparty_id = pg_temp.ent(b) $$;
CREATE OR REPLACE FUNCTION pg_temp.repay(p_from INT, p_to INT, c BIGINT, d DATE) RETURNS UUID LANGUAGE sql AS $$
  SELECT owner_record_transfer(gen_random_uuid(), 'intercompany', 'repayment', pg_temp.ent(p_from), pg_temp.acct(p_from, 1), pg_temp.ent(p_to), pg_temp.acct(p_to, 1), d, c, NULL, NULL, NULL, NULL, 't') $$;

BEGIN; -- one transaction, rolled back: later suites count their own rows
ALTER TABLE charges ADD COLUMN IF NOT EXISTS period_start DATE, ADD COLUMN IF NOT EXISTS period_end DATE, ADD COLUMN IF NOT EXISTS source TEXT;
GRANT SELECT, INSERT, UPDATE, DELETE ON charges, payments, leases, units, properties, tenants TO service_role;
-- 1 owes (accrual), 2 pays, 3 owes (cash), 4 and 5 random, 6 has no affiliate accounts, 7 starts later
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) SELECT pg_temp.ent(e), 'BL Company ' || e, CASE WHEN e IN (3, 5) THEN 'cash' ELSE 'accrual' END, CASE e WHEN 7 THEN '2026-06-01' ELSE '2026-01-01' END::date FROM generate_series(1, 7) e;
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type)
  SELECT pg_temp.acct(e, a.n), pg_temp.ent(e), a.name, a.t, a.q FROM generate_series(1, 7) e, (VALUES (1, 'Checking', 'asset', 'BANK'), (2, 'Accounts Payable', 'liability', 'AP'), (3, 'Repairs', 'expense', 'EXP'),
    (4, 'Due From', 'asset', 'OCASSET'), (5, 'Due To', 'liability', 'OCLIAB'), (6, 'Card', 'liability', 'CCARD')) a(n, name, t, q);
INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) SELECT pg_temp.ent(e), r.role, pg_temp.acct(e, r.n), 'x'
  FROM generate_series(1, 7) e, (VALUES ('accounts_payable', 2), ('due_from_affiliates', 4), ('due_to_affiliates', 5)) r(role, n) WHERE e <> 6 OR r.n = 2;
INSERT INTO vendors (id, name) VALUES (pg_temp.ven(1), 'BL Sample Roofing'), (pg_temp.ven(2), 'BL Sample Glass');
INSERT INTO properties (id, name, gl_entity_id) VALUES ('c9300000-0000-4000-8000-000000000001', 'BL Court', pg_temp.ent(1));
INSERT INTO units (id, property_id, suite) VALUES ('c9400000-0000-4000-8000-000000000001', 'c9300000-0000-4000-8000-000000000001', '1');
INSERT INTO tenants (id, name) VALUES ('c9500000-0000-4000-8000-000000000001', 'BL Tenant');
INSERT INTO leases (id, unit_id, tenant_id) VALUES ('c9600000-0000-4000-8000-000000000001', 'c9400000-0000-4000-8000-000000000001', 'c9500000-0000-4000-8000-000000000001');

SET LOCAL statement_timeout = '60s'; -- a date search that never ends must fail, not hang
SET LOCAL ROLE service_role;
DO $$
DECLARE b UUID; b2 UUID; c UUID; p UUID; p2 UUID; r RECORD; v BIGINT;
BEGIN
  -- ── Accrual company's bill, paid by company 2 ──
  b := pg_temp.okbill(1, 'B-1', '2026-02-10', 50000);
  p := pg_temp.pay(1, 2, b, 30000, '2026-02-15', '{"method": "check", "reference": "880"}');
  PERFORM pg_temp.eq('payable falls in the company that owes it', pg_temp.bal(1, 2, '2026-02-15'), -20000::bigint);
  PERFORM pg_temp.eq('aged payables still tie', pg_temp.aging(1, '2026-02-15'), 20000::bigint);
  PERFORM pg_temp.eq('its bank is untouched', pg_temp.bal(1, 1, '2026-02-15'), 0::bigint);
  PERFORM pg_temp.eq('it owes the payer', pg_temp.bal(1, 5, '2026-02-15'), -30000::bigint);
  PERFORM pg_temp.eq('the payer''s bank paid', pg_temp.bal(2, 1, '2026-02-15'), -30000::bigint);
  PERFORM pg_temp.eq('one bank line, in the payer only', (SELECT count(*) FROM gl_document_postings d JOIN gl_journal_lines l ON l.entry_id = d.entry_id JOIN gl_accounts a ON a.id = l.account_id WHERE d.doc_id = p AND a.qb_account_type = 'BANK'), 1::bigint);
  PERFORM pg_temp.eq('no expense in the payer', pg_temp.bal(2, 3, '2026-02-15'), 0::bigint);
  PERFORM pg_temp.eq('and it is owed', pg_temp.bal(2, 4, '2026-02-15'), 30000::bigint);
  FOR r IN SELECT e FROM (VALUES (1), (2)) x(e) LOOP
    PERFORM pg_temp.eq('affiliates check passes for ' || r.e, (SELECT ok FROM close_check_affiliates(pg_temp.ent(r.e), '2026-02-28')), TRUE);
    PERFORM pg_temp.eq('bills check passes for ' || r.e, (SELECT ok FROM close_check_bills(pg_temp.ent(r.e), '2026-02-28')), TRUE);
  END LOOP;
  PERFORM pg_temp.eq('listed under both companies', ((ap_payment_list(pg_temp.ent(2), NULL, 50, 0)) -> 'total')::int, 1);
  PERFORM pg_temp.eq('1099 rows carry the payer', (SELECT x.payer_entity_id FROM jsonb_to_recordset(ap_1099_payments(2026)) x(payment_id UUID, payer_entity_id UUID) WHERE x.payment_id = p), pg_temp.ent(2));

  -- refusals
  PERFORM pg_temp.must_fail('the payer''s check number twice, on its own bill', format($q$SELECT pg_temp.pay(2, 0, %L, 5, '2026-02-16', '{"method": "check", "reference": "880"}')$q$, pg_temp.okbill(2, 'OWN-1', '2026-02-10', 500)), '%already recorded%');
  PERFORM pg_temp.must_fail('paying itself', format($q$SELECT pg_temp.pay(1, 1, %L, 5, '2026-02-16')$q$, b), '%leave out the paying company%');
  PERFORM pg_temp.must_fail('from the owing company''s bank', format($q$SELECT pg_temp.pay(1, 2, %L, 5, '2026-02-16', jsonb_build_object('account_id', pg_temp.acct(1, 1)))$q$, b), '%bill_payments_payer_fk%');
  PERFORM pg_temp.must_fail('from an account that is not a bank', format($q$SELECT pg_temp.pay(1, 2, %L, 5, '2026-02-16', jsonb_build_object('account_id', pg_temp.acct(2, 4)))$q$, b), '%choose a bank account%');
  PERFORM pg_temp.must_fail('a payer with no due from account', format($q$SELECT pg_temp.pay(1, 6, %L, 5, '2026-02-16')$q$, b), '%due from account of BL Company 6%');
  PERFORM pg_temp.must_fail('a payer whose books start later', format($q$SELECT pg_temp.pay(1, 7, %L, 5, '2026-02-16')$q$, b), '%BL Company 7 do not cover%');
  PERFORM pg_temp.must_fail('another company''s bill', format($q$SELECT pg_temp.pay(3, 2, %L, 5, '2026-02-16')$q$, b), '%one vendor and one company%');
  PERFORM pg_temp.must_fail('a refund through another company', $q$SELECT ap_check_payer(pg_temp.ent(1), pg_temp.ent(2), '2026-02-16', -5)$q$, '%refund%');
  -- one side only, by direct SQL
  PERFORM pg_temp.must_fail('voiding only the owing side', format($q$SELECT gl_void_document('bill_payment', %L, 'post', 'void', '2026-02-20', 'x', 'x')$q$, p), '%cannot have a void posting%');
  PERFORM pg_temp.must_fail('voiding only the paying side', format($q$SELECT gl_void_document('bill_payment', %L, 'post_payer', 'void_payer', '2026-02-20', 'x', 'x')$q$, p), '%does not belong%');
  PERFORM pg_temp.must_fail('marking it void with one reversal', format($q$WITH u AS (UPDATE bill_payments SET status = 'void', voided_by = 'x', voided_at = now(), void_date = '2026-02-20', void_reason = 'x' WHERE id = %L RETURNING id)
    SELECT gl_void_document('bill_payment', id, 'post', 'void', '2026-02-20', 'x', 'x') FROM u$q$, p), '%');
  PERFORM pg_temp.must_fail('a payer''s entry on a payment nobody else made', format($q$SELECT gl_post_document(pg_temp.ent(2), '2026-02-16', 'x', 'bill_payment', %L, 'post_payer', 'x', jsonb_build_array(
    jsonb_build_object('account_id', pg_temp.acct(2, 4), 'debit_cents', 5), jsonb_build_object('account_id', pg_temp.acct(2, 1), 'credit_cents', 5)))$q$, pg_temp.pay(1, 0, b, 5, '2026-02-16')), '%does not belong%');
  PERFORM pg_temp.must_fail('changing who paid', format($q$UPDATE bill_payments SET payer_entity_id = pg_temp.ent(3), payer_account_id = pg_temp.acct(3, 1) WHERE id = %L$q$, p), '%cannot be changed%');

  -- repaying, then voiding what was repaid
  p2 := pg_temp.repay(1, 2, 30000, '2026-02-25');
  PERFORM pg_temp.eq('settled by a transfer', pg_temp.owes(1, 2, '2026-02-25'), 0::bigint);
  PERFORM pg_temp.must_fail('repaying more than the bill', $q$SELECT pg_temp.repay(1, 2, 1, '2026-02-26')$q$, '%this repays%');
  PERFORM pg_temp.must_fail('voiding a payment already repaid', format($q$SELECT ap_void_payment(%L, '2026-02-27', 'x', 'boss')$q$, p), '%this repays%');
  PERFORM owner_void_transfer(p2, '2026-02-26', 'x', 'boss');
  PERFORM ap_void_payment(p, '2026-03-02', 'bounced', 'boss');
  FOR r IN SELECT d::date FROM generate_series('2026-02-14'::timestamp, '2026-03-05', '1 day') d LOOP
    PERFORM pg_temp.eq('pair nets to zero on ' || r.d, pg_temp.owes(1, 2, r.d) + pg_temp.owes(2, 1, r.d), 0::bigint);
    PERFORM pg_temp.eq('payables tie on ' || r.d, pg_temp.aging(1, r.d), -pg_temp.bal(1, 2, r.d));
  END LOOP;
  PERFORM pg_temp.eq('nothing owed after the void', pg_temp.owes(1, 2, '2026-03-02'), 0::bigint);
  PERFORM pg_temp.eq('bank back to zero', pg_temp.bal(2, 1, '2026-03-02'), 0::bigint);

  -- ── Cash-basis company: expense when the other company pays ──
  c := pg_temp.okbill(3, 'C-1', '2026-02-10', 7000);
  p := pg_temp.pay(3, 2, c, 7000, '2026-02-12', jsonb_build_object('method', 'credit_card', 'account_id', pg_temp.acct(2, 6), 'request_id', 'c9800000-0000-4000-8000-000000000001'));
  PERFORM pg_temp.eq('expense on the day it was paid', pg_temp.bal(3, 3, '2026-02-12'), 7000::bigint);
  PERFORM pg_temp.eq('owed to the payer', pg_temp.bal(3, 5, '2026-02-12'), -7000::bigint);
  PERFORM pg_temp.eq('on the payer''s card', pg_temp.bal(2, 6, '2026-02-12'), -7000::bigint);
  PERFORM pg_temp.eq('a retry records once', pg_temp.pay(3, 2, c, 7000, '2026-02-12', jsonb_build_object('method', 'credit_card', 'account_id', pg_temp.acct(2, 6), 'request_id', 'c9800000-0000-4000-8000-000000000001')), p);
  PERFORM pg_temp.must_fail('the same request from the owing company', format($q$SELECT pg_temp.pay(3, 0, %L, 7000, '2026-02-12', '{"request_id": "c9800000-0000-4000-8000-000000000001"}')$q$, c), '%already recorded with other details%');

  -- ── A month closed in one company only: both entries move together ──
  b2 := pg_temp.okbill(1, 'B-2', '2026-03-10', 900);
  PERFORM gl_lock_period(pg_temp.ent(2), '2026-03-01', 'owner');
  p := pg_temp.pay(1, 2, b2, 900, '2026-03-20');
  PERFORM pg_temp.eq('both entries on the first day open in both', (SELECT array_agg(DISTINCT e.entry_date) FROM gl_document_postings d JOIN gl_journal_entries e ON e.id = d.entry_id WHERE d.doc_id = p), ARRAY['2026-04-01'::date]);
  PERFORM gl_lock_period(pg_temp.ent(1), '2026-04-01', 'owner');
  PERFORM pg_temp.eq('the void too', ap_void_payment(p, '2026-04-10', 'x', 'boss'), '2026-05-01'::date);
END $$;

-- ── Randomized: payments across two companies against plain sums ──
DO $$
DECLARE i INT; e INT; o INT; b UUID; p UUID; c BIGINT; d DATE; v_owed BIGINT := 0; v_paid BIGINT := 0; r RECORD;
BEGIN
  PERFORM setseed(0.5);
  CREATE TEMP TABLE want (ower INT, payer INT, on_date DATE, cents BIGINT);
  FOR i IN 1..60 LOOP
    e := 4 + (random() < 0.5)::int; o := 9 - e; d := '2026-01-05'::date + (random() * 100)::int; c := 100 + (random() * 50000)::bigint;
    b := pg_temp.okbill(e, 'R-' || i, d, c * 2);
    p := pg_temp.pay(e, o, b, c, d + 3);
    INSERT INTO want VALUES (e, o, d + 3, c);
    IF random() < 0.3 THEN PERFORM ap_void_payment(p, d + 9, 'x', 'boss'); INSERT INTO want VALUES (e, o, d + 9, -c); END IF;
  END LOOP;
  FOR i IN 0..14 LOOP
    d := '2026-01-01'::date + i * 9;
    FOR e IN 4..5 LOOP
      o := 9 - e;
      PERFORM pg_temp.eq('due to on ' || d, -pg_temp.bal(e, 5, d), (SELECT coalesce(sum(cents), 0)::bigint FROM want WHERE ower = e AND on_date <= d));
      PERFORM pg_temp.eq('due from on ' || d, pg_temp.bal(o, 4, d), (SELECT coalesce(sum(cents), 0)::bigint FROM want WHERE payer = o AND on_date <= d));
      PERFORM pg_temp.eq('bank on ' || d, -pg_temp.bal(o, 1, d), (SELECT coalesce(sum(cents), 0)::bigint FROM want WHERE payer = o AND on_date <= d));
    END LOOP;
    PERFORM pg_temp.eq('pair nets to zero on ' || d, pg_temp.owes(4, 5, d) + pg_temp.owes(5, 4, d), 0::bigint);
    PERFORM pg_temp.eq('payables tie on ' || d, pg_temp.aging(4, d), -pg_temp.bal(4, 2, d));
  END LOOP;
  DROP TABLE want;
END $$;

-- ── Work orders: the same repair billed to one tenant and shared with all, without a link ──
DO $$
DECLARE w UUID; w2 UUID; c UUID; b UUID; b2 UUID; v TEXT; shared JSONB := '{"property_id": "c9300000-0000-4000-8000-000000000001", "category": "maintenance", "recoverable": true}'; k INT;
  L TEXT := 'c9600000-0000-4000-8000-000000000001';
BEGIN
  FOR k IN 1..2 LOOP
    w2 := w;
    w := wo_create(gen_random_uuid(), NULL, 'c9400000-0000-4000-8000-000000000001', L::uuid, 'Roof leak ' || k, 'Leak', NULL, 'roof', 'low', FALSE, NULL, 'a@example.com', NULL);
    PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), jsonb_build_object('status', 'assigned', 'vendor_id', pg_temp.ven(1), 'payer', 'tenant'), NULL, FALSE, 'a');
    PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), '{"status":"in_progress"}', NULL, FALSE, 'a');
    PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), '{"status":"done"}', NULL, FALSE, 'a');
  END LOOP;
  -- bill first, tenant second
  c := wo_add_cost(w, gen_random_uuid(), pg_temp.ven(1), '2026-05-02', 42000, NULL, 'Patch', 'a');
  b := pg_temp.bill(1, 'ROOF-7', '2026-05-20', 42000, shared);
  PERFORM ap_approve_bill(b, 1, TRUE, 'boss');
  PERFORM pg_temp.eq('suggested by amount', (SELECT m.why || ' ' || m.state FROM wo_bill_matches(w, NULL) m WHERE m.bill_id = b), 'amount open');
  PERFORM pg_temp.must_fail('charging the tenant for a repair every tenant shares, unlinked', format($q$SELECT wo_charge_tenant(%L, 1, %L, 42000, gl_today(), 'Roof', NULL, 'a')$q$, w, L), '%ROOF-7%every tenant already shares it%');
  PERFORM pg_temp.must_fail('without a reason', format($q$SELECT wo_mark_different(%L, %L, ' ', 'a')$q$, w, b), '%say how%');
  PERFORM wo_link_bill(c, b, 'a');
  PERFORM pg_temp.must_fail('linked, the double charge is refused as before', format($q$SELECT wo_charge_tenant(%L, 1, %L, 42000, gl_today(), 'Roof', NULL, 'a')$q$, w, L), '%shared with tenants%');
  PERFORM pg_temp.must_fail('linked and different at once', format($q$SELECT wo_mark_different(%L, %L, 'no', 'a')$q$, w, b), '%take it off first%');
  PERFORM wo_link_bill(c, NULL, 'a');
  PERFORM wo_mark_different(w, b, 'Other building''s roof', 'a');
  PERFORM pg_temp.eq('the reason is kept in the history', (SELECT count(*) FROM work_order_events WHERE work_order_id = w AND details ->> 'reason' = 'Other building''s roof'), 1::bigint);
  PERFORM wo_charge_tenant(w, 1, L::uuid, 42000, gl_today(), 'Roof', NULL, 'a');
  -- tenant first, bill second: matched by invoice number whatever the amount and date
  PERFORM wo_add_cost(w2, gen_random_uuid(), pg_temp.ven(1), '2026-01-02', 1000, 'roof 9', 'Patch', 'a');
  PERFORM wo_charge_tenant(w2, 1, L::uuid, 1000, gl_today(), 'Roof', NULL, 'a');
  b2 := pg_temp.bill(1, 'ROOF-9', '2026-05-21', 5000, shared);
  PERFORM pg_temp.must_fail('ticking the warning is not enough', format($q$SELECT ap_approve_bill(%L, 1, TRUE, 'boss')$q$, b2), '%say why it is different work%');
  PERFORM pg_temp.must_fail('nor is direct SQL', format($q$UPDATE bills SET status = 'approved', approved_by = 'x', approved_at = now(), posting_date = '2026-05-21' WHERE id = %L$q$, b2), '%say why it is different work%');
  PERFORM wo_mark_different(w2, b2, 'Second visit', 'a');
  PERFORM ap_approve_bill(b2, 1, TRUE, 'boss');
  -- other vendors and unshared bills never get in the way
  PERFORM ap_approve_bill(pg_temp.bill(1, 'G-1', '2026-05-03', 42000, shared, 2), 1, TRUE, 'boss');
  PERFORM ap_approve_bill(pg_temp.bill(1, 'ROOF-10', '2026-05-03', 1000, shared || '{"recoverable": false}'), 1, TRUE, 'boss');
  RAISE NOTICE 'books_bill_links: all checks passed';
END $$;

-- ── The same repair recovered twice: review of 0052 ──
CREATE OR REPLACE FUNCTION pg_temp.done_wo(p_title TEXT) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE w UUID; s TEXT;
BEGIN
  w := wo_create(gen_random_uuid(), NULL, 'c9400000-0000-4000-8000-000000000001', 'c9600000-0000-4000-8000-000000000001', p_title, 'Leak', NULL, 'roof', 'low', FALSE, NULL, 'a@example.com', NULL);
  PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), jsonb_build_object('status', 'assigned', 'vendor_id', pg_temp.ven(1), 'payer', 'tenant'), NULL, FALSE, 'a');
  FOREACH s IN ARRAY ARRAY['in_progress', 'done'] LOOP PERFORM wo_update(w, (SELECT version FROM work_orders WHERE id = w), jsonb_build_object('status', s), NULL, FALSE, 'a'); END LOOP;
  RETURN w;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.cost(w UUID, p_date DATE, c BIGINT, p_no TEXT, p_vendor INT DEFAULT 1) RETURNS UUID LANGUAGE sql AS $$ SELECT wo_add_cost(w, gen_random_uuid(), CASE WHEN p_vendor > 0 THEN pg_temp.ven(p_vendor) END, p_date, c, p_no, 'Patch', 'a') $$;
CREATE OR REPLACE FUNCTION pg_temp.charge(w UUID, c BIGINT) RETURNS UUID LANGUAGE sql AS $$
  SELECT wo_charge_tenant(w, 1 + (SELECT count(*)::int FROM work_order_charges WHERE work_order_id = w), 'c9600000-0000-4000-8000-000000000001', c, gl_today(), 'Roof', 'Estimate', 'a') $$;
CREATE OR REPLACE FUNCTION pg_temp.shared(p_no TEXT, p_date DATE, VARIADIC c BIGINT[]) RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_save_bill(jsonb_build_object('entity_id', pg_temp.ent(1), 'vendor_id', pg_temp.ven(1), 'kind', 'bill', 'bill_number', p_no, 'bill_date', p_date, 'lines',
    (SELECT jsonb_agg(jsonb_build_object('account_id', pg_temp.acct(1, 3), 'amount_cents', x, 'tax_box', 'nec', 'property_id', 'c9300000-0000-4000-8000-000000000001', 'category', 'maintenance', 'recoverable', true)) FROM unnest(c) x)), 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.no_approve(p_label TEXT, b UUID) RETURNS void LANGUAGE sql AS $$
  SELECT pg_temp.must_fail(p_label, format('SELECT ap_approve_bill(%L, (SELECT version FROM bills WHERE id = %L), TRUE, ''boss'')', b, b), '%say why it is different work%') $$;
DO $$
DECLARE w UUID; c UUID; c2 UUID; b UUID; b2 UUID;
BEGIN
  w := pg_temp.done_wo('N'); PERFORM pg_temp.cost(w, '2026-01-02', 1010, 'INV N', 0); PERFORM pg_temp.charge(w, 1010);
  PERFORM pg_temp.no_approve('the same invoice number months later, vendor not named on the cost', pg_temp.shared('INV-N', '2026-05-02', 1010));
  w := pg_temp.done_wo('S'); c := pg_temp.cost(w, '2026-05-02', 21000, NULL); c2 := pg_temp.cost(w, '2026-05-02', 21001, NULL); PERFORM pg_temp.charge(w, 42001);
  PERFORM pg_temp.no_approve('one bill entered as two costs', pg_temp.shared('S-1', '2026-05-03', 42001));
  w := pg_temp.done_wo('L'); PERFORM pg_temp.cost(w, '2026-05-02', 33333, NULL); PERFORM pg_temp.charge(w, 33333);
  b := pg_temp.shared('L-1', '2026-05-03', 30000, 3333);
  PERFORM pg_temp.no_approve('one cost billed on two lines', b);
  -- a stated difference is about the bill as it was
  b := pg_temp.shared('D-1', '2026-05-03', 99999);
  w := pg_temp.done_wo('D'); PERFORM pg_temp.cost(w, '2026-05-02', 5555, NULL); PERFORM pg_temp.charge(w, 5555);
  PERFORM wo_mark_different(w, b, 'Another job', 'a');
  PERFORM ap_save_bill(jsonb_build_object('id', b, 'version', 1, 'entity_id', pg_temp.ent(1), 'vendor_id', pg_temp.ven(1), 'kind', 'bill', 'bill_number', 'D-1', 'bill_date', '2026-05-03', 'lines', jsonb_build_array(jsonb_build_object(
    'account_id', pg_temp.acct(1, 3), 'amount_cents', 5555, 'property_id', 'c9300000-0000-4000-8000-000000000001', 'category', 'maintenance', 'recoverable', true))), 'clerk');
  PERFORM pg_temp.no_approve('a draft edited after it was called different', b);
  PERFORM wo_mark_different(w, b, 'Really another job', 'a');
  PERFORM ap_approve_bill(b, 2, TRUE, 'boss');
  -- charged on an estimate, bill approved, cost entered last
  w := pg_temp.done_wo('E'); PERFORM pg_temp.cost(w, '2026-05-02', 100, NULL); PERFORM pg_temp.charge(w, 6660);
  PERFORM ap_approve_bill(pg_temp.shared('E-1', '2026-05-03', 6660), 1, TRUE, 'boss');
  PERFORM pg_temp.must_fail('adding the shared cost to work a tenant is charged for', format($q$SELECT pg_temp.cost(%L, '2026-05-02', 6660, 'E-1')$q$, w), '%E-1%Void the tenant''s charge first%');
  PERFORM pg_temp.cost(w, '2026-05-02', 7, NULL);
  -- a cost put on some other bill still asks about its look-alike
  w := pg_temp.done_wo('F'); c := pg_temp.cost(w, '2026-05-02', 7770, 'F-1');
  b2 := pg_temp.bill(1, 'F-other', '2026-05-03', 9000); PERFORM wo_link_bill(c, b2, 'a'); PERFORM pg_temp.charge(w, 7770);
  PERFORM pg_temp.no_approve('its real bill, while the cost sits on another draft', pg_temp.shared('F-1', '2026-05-03', 7770));
  -- voiding the charged cost, or taking it off a partly shared bill, would hide it
  w := pg_temp.done_wo('V'); c := pg_temp.cost(w, '2026-05-02', 8181, 'V-1'); PERFORM pg_temp.charge(w, 8181);
  PERFORM pg_temp.must_fail('voiding the cost a tenant is charged for', format($q$SELECT wo_void_cost(%L, %L, 'x', 'a')$q$, w, c), '%void the tenant''s charge%');
  c2 := pg_temp.cost(w, '2026-05-02', 8181, 'V-2'); PERFORM wo_void_cost(w, c, 'Wrong number', 'a');
  w := pg_temp.done_wo('P'); c := pg_temp.cost(w, '2026-05-02', 4440, 'P-1');
  b := ap_save_bill(jsonb_build_object('entity_id', pg_temp.ent(1), 'vendor_id', pg_temp.ven(1), 'kind', 'bill', 'bill_number', 'P-1', 'bill_date', '2026-05-03', 'lines', (SELECT jsonb_agg(jsonb_build_object('account_id', pg_temp.acct(1, 3),
    'amount_cents', 4440, 'property_id', 'c9300000-0000-4000-8000-000000000001', 'category', 'maintenance', 'recoverable', x)) FROM unnest(ARRAY[true, false]) x)), 'clerk');
  PERFORM wo_link_bill(c, b, 'a'); PERFORM ap_approve_bill(b, 1, TRUE, 'boss'); PERFORM pg_temp.charge(w, 4440);
  PERFORM pg_temp.must_fail('taking a charged cost off its shared bill', format($q$SELECT wo_link_bill(%L, NULL, 'a')$q$, c), '%Void the tenant''s charge first%');
  -- affiliates: a paying company that does not exist is refused, not waited for
  PERFORM pg_temp.must_fail('an unknown paying company by direct SQL', $q$INSERT INTO bill_payments (entity_id, vendor_id, payment_date, posting_date, method, payer_entity_id, payer_account_id, amount_cents, created_by)
    VALUES (pg_temp.ent(1), pg_temp.ven(1), '2026-02-15', '2026-02-15', 'ach', 'c90000ff-0000-4000-8000-000000000000', pg_temp.acct(2, 1), 5, 'x')$q$, '%do not fit the ledger%');
END $$;
RESET ROLE;
ROLLBACK;
SET ROLE authenticated;
SELECT pg_temp.must_fail('a signed-in tenant cannot read the reviews', 'SELECT * FROM work_order_bill_reviews', '%permission denied%');
SELECT pg_temp.must_fail('nor the 1099 choice', 'SELECT * FROM tax_1099_choices', '%permission denied%');
RESET ROLE;
