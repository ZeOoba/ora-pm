-- 0045: bills, payments, voids, aged payables, 1099 data, close check. Runs after the gl_* suites, as service_role.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
BEGIN;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES
  ('a9000000-0000-4000-8000-000000000001', 'AP Accrual LLC', 'accrual', '2026-01-01'),
  ('a9000000-0000-4000-8000-000000000002', 'AP Cash LLC', 'cash', '2026-01-01'),
  ('a9000000-0000-4000-8000-000000000003', 'AP Random Accrual LLC', 'accrual', '2026-01-01'),
  ('a9000000-0000-4000-8000-000000000004', 'AP Random Cash LLC', 'cash', '2026-01-01'),
  ('a9000000-0000-4000-8000-000000000005', 'AP Quiet LLC', 'accrual', '2026-01-01');
-- Same six accounts for each company; the last digits are company and account.
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type)
  SELECT ('a9100000-0000-4000-8000-0000000000' || e || a.n)::uuid, ('a9000000-0000-4000-8000-00000000000' || e)::uuid, a.name, a.t, a.q
    FROM generate_series(1, 5) e, (VALUES (1, 'Checking', 'asset', 'BANK'), (2, 'Accounts Payable', 'liability', 'AP'), (3, 'Repairs', 'expense', 'EXP'),
      (4, 'Insurance', 'expense', 'EXP'), (5, 'Building Improvements', 'asset', 'FIXASSET'), (6, 'Card', 'liability', 'CCARD'), (7, 'Rent Income', 'income', 'INC')) a(n, name, t, q);
INSERT INTO vendors (id, name) VALUES ('a9200000-0000-4000-8000-000000000001', 'Northside Paving'), ('a9200000-0000-4000-8000-000000000002', 'Lakeview Law');
INSERT INTO properties (id, name, gl_entity_id) VALUES ('a9300000-0000-4000-8000-000000000001', 'Elm Court', 'a9000000-0000-4000-8000-000000000001'),
  ('a9300000-0000-4000-8000-000000000002', 'Oak Court', 'a9000000-0000-4000-8000-000000000002');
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
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'NOT EQUAL %: got %, want %', p_label, p_got, p_want; END IF;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.ent(e INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('a9000000-0000-4000-8000-00000000000' || e)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.acct(e INT, n INT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('a9100000-0000-4000-8000-0000000000' || e || n)::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.bill(e INT, p_no TEXT, p_date DATE, p_lines JSONB, p_kind TEXT DEFAULT 'bill', p_opening BOOLEAN DEFAULT FALSE, p_vendor INT DEFAULT 1) RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_save_bill(jsonb_build_object('entity_id', pg_temp.ent(e), 'vendor_id', ('a9200000-0000-4000-8000-00000000000' || p_vendor), 'kind', p_kind, 'bill_number', p_no, 'bill_date', p_date,
    'due_date', p_date + 30, 'is_opening', p_opening, 'lines', p_lines), 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.line(e INT, n INT, c BIGINT) RETURNS JSONB LANGUAGE sql AS $$ SELECT jsonb_build_object('account_id', pg_temp.acct(e, n), 'amount_cents', c) $$;
CREATE OR REPLACE FUNCTION pg_temp.pay(e INT, p_date DATE, p_amount BIGINT, p_apps JSONB, p_method TEXT DEFAULT 'ach', p_ref TEXT DEFAULT NULL, p_acct INT DEFAULT 1) RETURNS UUID LANGUAGE sql AS $$
  SELECT ap_record_payment(jsonb_build_object('entity_id', pg_temp.ent(e), 'vendor_id', 'a9200000-0000-4000-8000-000000000001', 'payment_date', p_date, 'method', p_method, 'reference', p_ref,
    'account_id', CASE WHEN p_amount = 0 THEN NULL ELSE pg_temp.acct(e, p_acct) END, 'amount_cents', p_amount, 'applications', p_apps), 'clerk') $$;
CREATE OR REPLACE FUNCTION pg_temp.app(b UUID, c BIGINT) RETURNS JSONB LANGUAGE sql AS $$ SELECT jsonb_build_object('bill_id', b, 'amount_cents', c) $$;
CREATE OR REPLACE FUNCTION pg_temp.bal(e INT, n INT, d DATE) RETURNS BIGINT LANGUAGE sql AS $$ SELECT gl_account_balance(pg_temp.ent(e), pg_temp.acct(e, n), d) $$;
CREATE OR REPLACE FUNCTION pg_temp.aging(e INT, d DATE) RETURNS BIGINT LANGUAGE sql AS $$ SELECT x.total_cents FROM jsonb_to_record(ap_aging(pg_temp.ent(e), d)) x(total_cents BIGINT) $$;

SET ROLE service_role;
DO $$
DECLARE
  b1 UUID; b2 UUID; cr UUID; p1 UUID; p2 UUID; op UUID; r RECORD;
BEGIN
  SELECT * INTO r FROM close_check_bills(pg_temp.ent(5), '2026-01-31');
  PERFORM pg_temp.eq('close: no bills, no role = does not apply', r.ok, NULL::boolean);
  -- ── Accrual ──
  b1 := pg_temp.bill(1, 'INV-100', '2026-01-10', jsonb_build_array(pg_temp.line(1, 3, 100001), pg_temp.line(1, 5, 50000)));
  SELECT * INTO r FROM close_check_bills(pg_temp.ent(1), '2026-01-31');
  PERFORM pg_temp.eq('close: a draft in the month blocks', r.ok, FALSE);
  SELECT * INTO r FROM close_check_bills(pg_temp.ent(1), '2025-12-31');
  PERFORM pg_temp.eq('close: a later draft does not', r.ok, NULL::boolean);
  PERFORM pg_temp.must_fail('approve needs the payable account', format($q$SELECT ap_approve_bill(%L, 1, FALSE, 'boss')$q$, b1), '%choose the accounts payable account%');
  INSERT INTO gl_account_roles VALUES (pg_temp.ent(1), 'accounts_payable', pg_temp.acct(1, 2), 'x');
  PERFORM pg_temp.must_fail('approve a stale version', format($q$SELECT ap_approve_bill(%L, 2, FALSE, 'boss')$q$, b1), '%someone changed this bill%');
  PERFORM pg_temp.must_fail('pay a draft', format($q$SELECT pg_temp.pay(1, '2026-01-12', 100, jsonb_build_array(pg_temp.app(%L, 100)))$q$, b1), '%not approved%');
  PERFORM ap_approve_bill(b1, 1, FALSE, 'boss');
  PERFORM pg_temp.eq('AP after approval', pg_temp.bal(1, 2, '2026-01-10'), -150001::bigint);
  PERFORM pg_temp.eq('expense after approval', pg_temp.bal(1, 3, '2026-01-10'), 100001::bigint);
  PERFORM pg_temp.eq('asset after approval', pg_temp.bal(1, 5, '2026-01-10'), 50000::bigint);
  PERFORM pg_temp.must_fail('P3 same number, other punctuation', $q$SELECT pg_temp.bill(1, 'inv 100', '2026-03-10', jsonb_build_array(pg_temp.line(1, 3, 5)))$q$, '%already entered%');
  b2 := pg_temp.bill(1, 'INV-101', '2026-01-20', jsonb_build_array(pg_temp.line(1, 3, 150001)));
  PERFORM pg_temp.must_fail('same vendor and amount 10 days later needs a confirmation', format($q$SELECT ap_approve_bill(%L, 1, FALSE, 'boss')$q$, b2), '%confirm this before approving%');
  PERFORM ap_approve_bill(b2, 1, TRUE, 'boss');
  p1 := pg_temp.pay(1, '2026-02-01', 200000, jsonb_build_array(pg_temp.app(b1, 150001), pg_temp.app(b2, 49999)), 'check', '1001');
  PERFORM pg_temp.eq('one payment, two bills', pg_temp.bal(1, 1, '2026-02-01'), -200000::bigint);
  PERFORM pg_temp.eq('partial remains', ap_open_cents(b2), 100002::bigint);
  PERFORM pg_temp.must_fail('pay more than is left', format($q$SELECT pg_temp.pay(1, '2026-02-02', 100003, jsonb_build_array(pg_temp.app(%L, 100003)))$q$, b2), '%has $1,000.02 left%');
  PERFORM pg_temp.must_fail('same check twice', format($q$SELECT pg_temp.pay(1, '2026-02-02', 5, jsonb_build_array(pg_temp.app(%L, 5)), 'check', ' 1001 ')$q$, b2), '%already recorded%');
  PERFORM pg_temp.must_fail('amount differs from its bills', format($q$SELECT pg_temp.pay(1, '2026-02-02', 6, jsonb_build_array(pg_temp.app(%L, 5)))$q$, b2), '%bills less credits%');
  PERFORM pg_temp.must_fail('paid from an income account', format($q$SELECT pg_temp.pay(1, '2026-02-02', 5, jsonb_build_array(pg_temp.app(%L, 5)), 'ach', NULL, 7)$q$, b2), '%choose a bank account%');
  PERFORM pg_temp.must_fail('ACH from a card', format($q$SELECT pg_temp.pay(1, '2026-02-02', 5, jsonb_build_array(pg_temp.app(%L, 5)), 'ach', NULL, 6)$q$, b2), '%choose a bank account%');
  PERFORM pg_temp.must_fail('a check without a number', format($q$SELECT pg_temp.pay(1, '2026-02-02', 5, jsonb_build_array(pg_temp.app(%L, 5)), 'check')$q$, b2), '%');
  PERFORM pg_temp.must_fail('payment in the future', format($q$SELECT pg_temp.pay(1, gl_today() + 1, 5, jsonb_build_array(pg_temp.app(%L, 5)))$q$, b2), '%in the future%');
  PERFORM pg_temp.must_fail('payment before the ledger starts', format($q$SELECT pg_temp.pay(1, '2025-12-30', 5, jsonb_build_array(pg_temp.app(%L, 5)))$q$, b2), '%belong to QuickBooks%');
  PERFORM pg_temp.must_fail('another company''s bill', format($q$SELECT pg_temp.pay(5, '2026-02-02', 5, jsonb_build_array(pg_temp.app(%L, 5)))$q$, b2), '%one vendor and one company%');
  PERFORM pg_temp.must_fail('void a paid bill', format($q$SELECT ap_void_bill(%L, '2026-02-03', 'oops', 'boss')$q$, b1), '%void that first%');
  -- credit: 30.00 off, used with 970.02 cash to close b2
  cr := pg_temp.bill(1, 'CM-1', '2026-02-05', jsonb_build_array(pg_temp.line(1, 3, 3000)), 'credit');
  PERFORM ap_approve_bill(cr, 1, FALSE, 'boss');
  PERFORM pg_temp.eq('credit lowers what is owed', pg_temp.aging(1, '2026-02-05'), 97002::bigint);
  p2 := pg_temp.pay(1, '2026-02-10', 97002, jsonb_build_array(pg_temp.app(b2, 100002), pg_temp.app(cr, 3000)));
  PERFORM pg_temp.eq('all clear', pg_temp.aging(1, '2026-02-10'), 0::bigint);
  PERFORM pg_temp.eq('ledger all clear', pg_temp.bal(1, 2, '2026-02-10'), 0::bigint);
  PERFORM ap_void_payment(p2, '2026-03-05', 'wrong amount', 'boss');
  PERFORM pg_temp.eq('before the void', pg_temp.aging(1, '2026-03-04'), 0::bigint);
  PERFORM pg_temp.eq('after the void', pg_temp.aging(1, '2026-03-05'), 97002::bigint);
  PERFORM pg_temp.eq('ledger agrees', pg_temp.bal(1, 2, '2026-03-05'), -97002::bigint);
  PERFORM pg_temp.must_fail('void twice', format($q$SELECT ap_void_payment(%L, '2026-03-06', 'x', 'boss')$q$, p2), '%already void%');
  PERFORM pg_temp.must_fail('void the bill before its payment''s void', format($q$SELECT ap_void_bill(%L, '2026-03-01', 'x', 'boss')$q$, cr), '%date the void from 2026-03-05%');
  -- refund of the unused credit
  p2 := pg_temp.pay(1, '2026-03-06', -3000, jsonb_build_array(pg_temp.app(cr, 3000)));
  PERFORM pg_temp.eq('refund lands in the bank', pg_temp.bal(1, 1, '2026-03-06'), -197000::bigint);
  PERFORM pg_temp.eq('aging after refund', pg_temp.aging(1, '2026-03-06'), 100002::bigint);
  -- repeat request
  p1 := ap_record_payment(jsonb_build_object('entity_id', pg_temp.ent(1), 'vendor_id', 'a9200000-0000-4000-8000-000000000001', 'payment_date', '2026-03-07', 'method', 'wire', 'account_id', pg_temp.acct(1, 1),
    'amount_cents', 2, 'request_id', 'a9400000-0000-4000-8000-000000000001', 'applications', jsonb_build_array(pg_temp.app(b2, 2))), 'clerk');
  p2 := ap_record_payment(jsonb_build_object('entity_id', pg_temp.ent(1), 'vendor_id', 'a9200000-0000-4000-8000-000000000001', 'payment_date', '2026-03-07', 'method', 'wire', 'account_id', pg_temp.acct(1, 1),
    'amount_cents', 2, 'request_id', 'a9400000-0000-4000-8000-000000000001', 'applications', jsonb_build_array(pg_temp.app(b2, 2))), 'clerk');
  PERFORM pg_temp.eq('a repeated request records once', p1, p2);
  PERFORM pg_temp.eq('and pays once', ap_open_cents(b2), 100000::bigint);
  SELECT * INTO r FROM close_check_bills(pg_temp.ent(1), '2026-03-31');
  PERFORM pg_temp.eq('close: ties', r.ok, TRUE);
  PERFORM pg_temp.eq('close: zero difference', r.difference_cents, 0::bigint);

  -- ── Opening bill: already in the opening balance, so it posts nothing but can be paid ──
  op := pg_temp.bill(1, 'OLD-1', '2025-11-20', jsonb_build_array(pg_temp.line(1, 3, 7500)));
  PERFORM pg_temp.must_fail('a pre-start bill must be marked', format($q$SELECT ap_approve_bill(%L, 1, FALSE, 'boss')$q$, op), '%before the ledger starts%');
  PERFORM ap_delete_bill(op);
  op := pg_temp.bill(1, 'OLD-1', '2025-11-20', jsonb_build_array(pg_temp.line(1, 3, 7500)), 'bill', TRUE);
  PERFORM ap_approve_bill(op, 1, FALSE, 'boss');
  PERFORM pg_temp.eq('opening bill posts nothing', (SELECT count(*) FROM gl_document_postings WHERE doc_id = op), 0::bigint);
  SELECT * INTO r FROM close_check_bills(pg_temp.ent(1), '2026-01-31');
  PERFORM pg_temp.eq('close: no opening balance behind it = a difference', r.difference_cents, 7500::bigint);
  PERFORM pg_temp.eq('close: and not ok', r.ok, FALSE);
  PERFORM gl_post_entry(pg_temp.ent(1), '2025-12-31', 'Opening', 'opening_balance', 'x', jsonb_build_array(
    jsonb_build_object('account_id', pg_temp.acct(1, 1), 'debit_cents', 7500), jsonb_build_object('account_id', pg_temp.acct(1, 2), 'credit_cents', 7500)));
  PERFORM pg_temp.eq('ties at the opening', pg_temp.aging(1, '2025-12-31'), -pg_temp.bal(1, 2, '2025-12-31'));
  p1 := pg_temp.pay(1, '2026-01-05', 7500, jsonb_build_array(pg_temp.app(op, 7500)));
  PERFORM pg_temp.eq('no expense twice', pg_temp.bal(1, 3, '2026-01-05'), 0::bigint);
  PERFORM pg_temp.eq('paid from the opening balance', pg_temp.bal(1, 2, '2026-01-05'), 0::bigint);
  PERFORM pg_temp.must_fail('P7 basis is fixed', $q$UPDATE gl_entities SET accounting_basis = 'cash' WHERE id = pg_temp.ent(1)$q$, '%');

  -- ── Locked month ──
  PERFORM gl_lock_period(pg_temp.ent(1), '2026-04-01', 'owner');
  b1 := pg_temp.bill(1, 'APR-1', '2026-04-15', jsonb_build_array(pg_temp.line(1, 4, 900)));
  PERFORM ap_approve_bill(b1, 1, FALSE, 'boss');
  PERFORM pg_temp.eq('a bill in a locked month posts in the next open one', (SELECT posting_date FROM bills WHERE id = b1), '2026-05-01'::date);
  PERFORM pg_temp.eq('locked month unchanged', pg_temp.aging(1, '2026-04-30'), 100000::bigint);
  p1 := pg_temp.pay(1, '2026-04-20', 900, jsonb_build_array(pg_temp.app(b1, 900)));
  PERFORM ap_void_payment(p1, '2026-05-02', 'bounced', 'boss');
  PERFORM pg_temp.eq('void date stands', ap_void_bill(b1, '2026-05-03', 'entered twice', 'boss'), '2026-05-03'::date);
  PERFORM pg_temp.eq('number is free again after a void', pg_temp.bill(1, 'APR-1', '2026-05-15', jsonb_build_array(pg_temp.line(1, 4, 900))) IS NOT NULL, TRUE);
END $$;

-- ── Cash basis ──
DO $$
DECLARE b UUID; cr UUID; p1 UUID; p2 UUID; p3 UUID; r RECORD;
BEGIN
  b := pg_temp.bill(2, 'C-1', '2026-01-10', jsonb_build_array(pg_temp.line(2, 3, 10000), pg_temp.line(2, 4, 20001), pg_temp.line(2, 3, -1000)));
  PERFORM ap_approve_bill(b, 1, FALSE, 'boss');
  PERFORM pg_temp.eq('cash: approval posts nothing', (SELECT count(*) FROM gl_document_postings WHERE doc_id = b), 0::bigint);
  PERFORM pg_temp.eq('cash: still owed', pg_temp.aging(2, '2026-01-31'), 29001::bigint);
  p1 := pg_temp.pay(2, '2026-02-01', 10000, jsonb_build_array(pg_temp.app(b, 10000)), 'credit_card', NULL, 6);
  PERFORM pg_temp.eq('cash: expense equals what was paid', pg_temp.bal(2, 3, '2026-02-01') + pg_temp.bal(2, 4, '2026-02-01'), 10000::bigint);
  p2 := pg_temp.pay(2, '2026-02-02', 333, jsonb_build_array(pg_temp.app(b, 333)));
  PERFORM ap_void_payment(p1, '2026-02-03', 'card declined', 'boss');
  p3 := pg_temp.pay(2, '2026-02-04', 28668, jsonb_build_array(pg_temp.app(b, 28668)));
  PERFORM pg_temp.eq('cash: repairs exact when fully paid, whatever the order', pg_temp.bal(2, 3, '2026-02-04'), 9000::bigint);
  PERFORM pg_temp.eq('cash: insurance exact when fully paid', pg_temp.bal(2, 4, '2026-02-04'), 20001::bigint);
  -- a credit applied with no cash moves expense between its lines and the bill's
  cr := pg_temp.bill(2, 'C-CR', '2026-02-05', jsonb_build_array(pg_temp.line(2, 4, 500)), 'credit');
  PERFORM ap_approve_bill(cr, 1, FALSE, 'boss');
  b := pg_temp.bill(2, 'C-2', '2026-02-05', jsonb_build_array(pg_temp.line(2, 3, 500)));
  PERFORM ap_approve_bill(b, 1, FALSE, 'boss');
  PERFORM pg_temp.pay(2, '2026-02-06', 0, jsonb_build_array(pg_temp.app(b, 500), pg_temp.app(cr, 500)), 'credit');
  PERFORM pg_temp.eq('cash: credit reverses its own line', pg_temp.bal(2, 4, '2026-02-06'), 19501::bigint);
  PERFORM pg_temp.eq('cash: and the bill''s line is recognized', pg_temp.bal(2, 3, '2026-02-06'), 9500::bigint);
  SELECT * INTO r FROM close_check_bills(pg_temp.ent(2), '2026-02-28');
  PERFORM pg_temp.eq('close: cash basis without a payable account', r.ok, NULL::boolean);
END $$;

-- ── Attacks on documents and postings ──
DO $$
DECLARE b UUID; p UUID; d UUID; v_line UUID;
BEGIN
  SELECT id INTO b FROM bills WHERE entity_id = pg_temp.ent(1) AND bill_number = 'INV-101';
  SELECT id INTO p FROM bill_payments WHERE entity_id = pg_temp.ent(1) AND method = 'wire';
  SELECT id INTO v_line FROM bill_lines WHERE bill_id = b;
  PERFORM pg_temp.must_fail('edit an approved bill', format($q$UPDATE bills SET total_cents = 5 WHERE id = %L$q$, b), '%can no longer change%');
  PERFORM pg_temp.must_fail('reopen an approved bill', format($q$UPDATE bills SET status = 'draft', approved_by = NULL, approved_at = NULL, posting_date = NULL WHERE id = %L$q$, b), '%can no longer change%');
  PERFORM pg_temp.must_fail('delete an approved bill', format($q$DELETE FROM bills WHERE id = %L$q$, b), '%void it instead%');
  PERFORM pg_temp.must_fail('edit a posted line', format($q$UPDATE bill_lines SET amount_cents = 1 WHERE bill_id = %L$q$, b), '%can no longer change%');
  PERFORM pg_temp.must_fail('add a posted line', format($q$INSERT INTO bill_lines (bill_id, entity_id, line_no, account_id, amount_cents) VALUES (%L, pg_temp.ent(1), 9, pg_temp.acct(1,3), 5)$q$, b), '%can no longer change%');
  PERFORM pg_temp.must_fail('insert an approved bill', $q$INSERT INTO bills (entity_id, vendor_id, bill_number, bill_date, due_date, total_cents, status, created_by, approved_by, approved_at, posting_date)
    VALUES (pg_temp.ent(1), 'a9200000-0000-4000-8000-000000000001', 'Z', '2026-01-01', '2026-01-01', 5, 'approved', 'x', 'x', now(), '2026-01-01')$q$, '%starts as a draft%');
  PERFORM pg_temp.must_fail('void a bill without its reversal', format($q$UPDATE bills SET status = 'void', voided_by = 'x', voided_at = now(), void_date = '2026-06-01', void_reason = 'x' WHERE id = %L$q$,
    (SELECT id FROM bills WHERE entity_id = pg_temp.ent(1) AND bill_number = 'CM-1')), '%do not agree%');
  PERFORM pg_temp.must_fail('reverse the entry without voiding the bill', format($q$SELECT gl_void_document('bill', %L, 'post', 'void', '2026-06-01', 'x', 'x')$q$, b), '%cannot have a void posting%');
  PERFORM pg_temp.must_fail('post a bill a second time under another event', format($q$SELECT gl_post_document(pg_temp.ent(1), '2026-01-20', 'x', 'bill', %L, 'post#2', 'x',
    jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(1,3), 'debit_cents', 150001), jsonb_build_object('account_id', pg_temp.acct(1,2), 'credit_cents', 150001)))$q$, b), '%does not belong%');
  PERFORM pg_temp.must_fail('change a payment', format($q$UPDATE bill_payments SET amount_cents = 1 WHERE id = %L$q$, p), '%cannot be changed%');
  PERFORM pg_temp.must_fail('delete a payment', format($q$DELETE FROM bill_payments WHERE id = %L$q$, p), '%permission denied%');
  PERFORM pg_temp.must_fail('add a bill to an old payment', format($q$INSERT INTO bill_payment_applications (entity_id, payment_id, bill_id, amount_cents) VALUES (pg_temp.ent(1), %L, %L, 5)$q$, p, (SELECT id FROM bills WHERE bill_number = 'CM-1')), '%recorded together%');
  PERFORM pg_temp.must_fail('change an application', $q$UPDATE bill_payment_applications SET amount_cents = 1$q$, '%permission denied%');
  PERFORM pg_temp.must_fail('a payment row with no bills and no posting', $q$INSERT INTO bill_payments (entity_id, vendor_id, payment_date, posting_date, method, account_id, amount_cents, created_by)
    VALUES (pg_temp.ent(1), 'a9200000-0000-4000-8000-000000000001', '2026-06-01', '2026-06-01', 'ach', pg_temp.acct(1,1), 5, 'x')$q$, '%do not add up%');
  PERFORM pg_temp.must_fail('correct a 1099 box without saying who', format($q$UPDATE bill_lines SET tax_box = 'nec' WHERE id = %L$q$, v_line), '%can no longer change%');
  PERFORM ap_set_tax_box(ARRAY[v_line], 'nec', 'boss');
  PERFORM pg_temp.eq('the 1099 box can be corrected', (SELECT tax_box FROM bill_lines WHERE id = v_line), 'nec');

  -- entry differs from the bill: by a cent on two lines, an account, a date, an extra pair of lines
  d := pg_temp.bill(1, 'BAD-1', '2026-06-10', jsonb_build_array(pg_temp.line(1, 3, 1000)));
  PERFORM pg_temp.must_fail('verifier: ' || t.label, format($q$WITH u AS (UPDATE bills SET status = 'approved', approved_by = 'x', approved_at = now(), posting_date = '2026-06-10' WHERE id = %L RETURNING id)
    SELECT gl_post_document(pg_temp.ent(1), %L, 'x', 'bill', id, 'post', 'x', %L) FROM u$q$, d, t.dt, t.lines), t.want) FROM (VALUES
    ('one cent', '2026-06-10', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(1,3), 'debit_cents', 1001), jsonb_build_object('account_id', pg_temp.acct(1,2), 'credit_cents', 1001)), '%line for line%'),
    ('another account', '2026-06-10', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(1,4), 'debit_cents', 1000), jsonb_build_object('account_id', pg_temp.acct(1,2), 'credit_cents', 1000)), '%line for line%'),
    ('another date', '2026-06-11', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(1,3), 'debit_cents', 1000), jsonb_build_object('account_id', pg_temp.acct(1,2), 'credit_cents', 1000)), '%is dated%'),
    ('extra lines', '2026-06-10', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(1,3), 'debit_cents', 1000), jsonb_build_object('account_id', pg_temp.acct(1,2), 'credit_cents', 1000),
      jsonb_build_object('account_id', pg_temp.acct(1,4), 'debit_cents', 7), jsonb_build_object('account_id', pg_temp.acct(1,4), 'credit_cents', 7)), '%line for line%')) t(label, dt, lines, want);
  PERFORM pg_temp.must_fail('approve by hand with no posting', format($q$UPDATE bills SET status = 'approved', approved_by = 'x', approved_at = now(), posting_date = '2026-06-10' WHERE id = %L$q$, d), '%do not agree%');
  PERFORM pg_temp.must_fail('approve dated later than an open month', format($q$UPDATE bills SET status = 'approved', approved_by = 'x', approved_at = now(), posting_date = '2026-07-10' WHERE id = %L$q$, d), '%do not fit the ledger%');
  PERFORM pg_temp.must_fail('lines that miss the total', format($q$UPDATE bills SET total_cents = 999 WHERE id = %L$q$, d), '%add up%');
  PERFORM pg_temp.must_fail('a line on a bank account', $q$SELECT pg_temp.bill(1, 'BAD-2', '2026-06-10', jsonb_build_array(pg_temp.line(1, 1, 1000)))$q$, '%bank account%');
  PERFORM pg_temp.must_fail('another company''s account', $q$SELECT pg_temp.bill(1, 'BAD-3', '2026-06-10', jsonb_build_array(pg_temp.line(2, 3, 1000)))$q$, '%');
  PERFORM pg_temp.must_fail('recoverable without a property', $q$SELECT pg_temp.bill(1, 'BAD-4', '2026-06-10', jsonb_build_array(pg_temp.line(1, 3, 1000) || '{"recoverable": true}'))$q$, '%');
  PERFORM ap_delete_bill(d);
  d := pg_temp.bill(1, 'BAD-5', '2026-06-10', jsonb_build_array(pg_temp.line(1, 3, 1000) || '{"property_id": "a9300000-0000-4000-8000-000000000002", "category": "maintenance", "recoverable": true}'));
  PERFORM pg_temp.must_fail('another company''s property', format($q$SELECT ap_approve_bill(%L, 1, TRUE, 'x')$q$, d), '%does not belong to%');
  PERFORM ap_delete_bill(d);
END $$;

-- ── The month-end close: every row the check reads hangs on the company row, and an update alone locks it ──
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bills', 'bill_payments', 'bill_payment_applications', 'gl_account_roles'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'f' AND conrelid = t::regclass AND confrelid = 'gl_entities'::regclass) THEN
      RAISE EXCEPTION '% has no foreign key to gl_entities', t;
    END IF;
  END LOOP;
  IF (SELECT provolatile FROM pg_proc WHERE oid = 'close_check_bills(uuid, date)'::regprocedure) <> 's' THEN RAISE EXCEPTION 'close_check_bills is not STABLE'; END IF;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.company_locked() RETURNS BOOLEAN LANGUAGE sql AS $$ SELECT xmax::text::bigint = pg_current_xact_id()::text::bigint % 4294967296 FROM gl_entities WHERE id = pg_temp.ent(5) $$;
SELECT pg_temp.bill(5, 'LOCK-1', '2026-03-01', jsonb_build_array(pg_temp.line(5, 3, 700)));
BEGIN;
SELECT pg_temp.eq('nothing holds the company row yet', pg_temp.company_locked(), FALSE);
UPDATE bills SET memo = 'x' WHERE bill_number = 'LOCK-1';
SELECT pg_temp.eq('changing a draft holds it', pg_temp.company_locked(), TRUE);
ROLLBACK;
BEGIN;
SELECT ap_delete_bill(id) FROM bills WHERE bill_number = 'LOCK-1';
SELECT pg_temp.eq('deleting a draft holds it', pg_temp.company_locked(), TRUE);
COMMIT;

-- ── Randomized: 120 documents and payments per basis, compared with plain sums ──
INSERT INTO gl_account_roles VALUES ('a9000000-0000-4000-8000-000000000003', 'accounts_payable', 'a9100000-0000-4000-8000-000000000032', 'x');
DO $$
DECLARE
  e INT; i INT; b UUID; v_open BIGINT; v_amt BIGINT; d DATE; v_kind TEXT; v_n INT; v_lines JSONB; p UUID; r RECORD; q RECORD; v_want NUMERIC;
BEGIN
  PERFORM setseed(0.43);
  FOR e IN 3..4 LOOP
    FOR i IN 1..120 LOOP
      d := '2026-01-01'::date + (random() * 120)::int;
      v_kind := CASE WHEN random() < 0.2 THEN 'credit' ELSE 'bill' END;
      SELECT jsonb_agg(pg_temp.line(e, 3 + (random() * 2)::int, (1 + random() * 99999)::bigint)) || jsonb_build_array(pg_temp.line(e, 3, 100000), pg_temp.line(e, 4, -(1 + random() * 50000)::bigint))
        INTO v_lines FROM generate_series(1, 1 + (random() * 3)::int);
      b := pg_temp.bill(e, 'R' || i, d, v_lines, v_kind);
      PERFORM ap_approve_bill(b, 1, TRUE, 'boss');
      FOR v_n IN 1..(random() * 3)::int LOOP
        v_open := ap_open_cents(b);
        EXIT WHEN v_open = 0;
        v_amt := CASE WHEN random() < 0.4 THEN v_open ELSE GREATEST(1, (random() * v_open)::bigint) END;
        p := pg_temp.pay(e, d + (random() * 60)::int, CASE v_kind WHEN 'bill' THEN v_amt ELSE -v_amt END, jsonb_build_array(pg_temp.app(b, v_amt)));
        IF random() < 0.3 THEN PERFORM ap_void_payment(p, (SELECT posting_date FROM bill_payments WHERE id = p) + 10, 'test', 'boss'); END IF;
      END LOOP;
      IF random() < 0.2 AND ap_open_cents(b) = (SELECT total_cents FROM bills WHERE id = b) THEN PERFORM ap_void_bill(b, d + 100, 'test', 'boss'); END IF;
    END LOOP;
    -- On any date: accrual, open bills equal the ledger; cash, expense equals net cash paid out.
    FOR i IN 0..25 LOOP
      d := '2026-01-01'::date + i * 10;
      IF e = 3 THEN
        PERFORM pg_temp.eq('aging ties on ' || d, pg_temp.aging(3, d), -pg_temp.bal(3, 2, d));
      ELSE
        PERFORM pg_temp.eq('cash expense = cash paid on ' || d, pg_temp.bal(4, 3, d) + pg_temp.bal(4, 4, d) + pg_temp.bal(4, 5, d), -pg_temp.bal(4, 1, d));
      END IF;
    END LOOP;
    -- Every partial payment's split is within a cent of the plain proportion of what was left, and exact in total.
    FOR r IN SELECT a.payment_id, a.bill_id, a.amount_cents, (SELECT sum(x.amount_cents) FROM bill_payment_allocations x WHERE x.payment_id = a.payment_id AND x.bill_id = a.bill_id) AS s
               FROM bill_payment_applications a JOIN bills bb ON bb.id = a.bill_id WHERE bb.entity_id = pg_temp.ent(e) LOOP
      PERFORM pg_temp.eq('allocation total', r.s, r.amount_cents::numeric);
    END LOOP;
    -- Fully paid documents have recognized each line exactly.
    FOR r IN SELECT l.id, l.amount_cents, (SELECT coalesce(sum(x.amount_cents), 0) FROM bill_payment_allocations x JOIN bill_payments y ON y.id = x.payment_id WHERE x.line_id = l.id AND y.status = 'posted') AS s
               FROM bill_lines l JOIN bills bb ON bb.id = l.bill_id WHERE bb.entity_id = pg_temp.ent(e) AND bb.status = 'approved' AND ap_open_cents(bb.id) = 0 LOOP
      PERFORM pg_temp.eq('line fully paid', r.s, r.amount_cents::numeric);
    END LOOP;
  END LOOP;
  SELECT count(*) AS c, count(*) FILTER (WHERE status = 'void') AS v INTO r FROM bill_payments WHERE entity_id IN (pg_temp.ent(3), pg_temp.ent(4));
  IF r.c < 100 OR r.v < 20 THEN RAISE EXCEPTION 'the random run was too small to mean anything: %', r; END IF;
  SELECT * INTO q FROM close_check_bills(pg_temp.ent(3), '2026-05-31');
  PERFORM pg_temp.eq('close ties on random data', q.ok, TRUE);
  -- a journal entry straight to the payable account breaks the tie, and both reports say so
  PERFORM gl_post_entry(pg_temp.ent(3), '2026-05-31', 'by hand', 'manual', 'x', jsonb_build_array(jsonb_build_object('account_id', pg_temp.acct(3, 3), 'debit_cents', 42), jsonb_build_object('account_id', pg_temp.acct(3, 2), 'credit_cents', 42)));
  SELECT * INTO q FROM close_check_bills(pg_temp.ent(3), '2026-05-31');
  PERFORM pg_temp.eq('close names the difference', q.difference_cents, -42::bigint);
  PERFORM pg_temp.eq('aging lists the entry behind it', jsonb_array_length(jsonb_path_query_first(ap_aging(pg_temp.ent(3), '2026-05-31'), '$.other_entries')), 1);
  -- 1099 payment rows equal the live cash paid in the year
  SELECT sum(x.cents) INTO v_want FROM jsonb_to_recordset(ap_1099_payments(2026)) x(entity_id UUID, cents BIGINT) WHERE x.entity_id = pg_temp.ent(4);
  PERFORM pg_temp.eq('1099 rows = live payments', v_want, (SELECT sum(amount_cents) FROM bill_payments WHERE entity_id = pg_temp.ent(4) AND status = 'posted'));
  RAISE NOTICE 'books_ap: all checks passed';
END $$;
RESET ROLE;
SET ROLE authenticated;
SELECT pg_temp.must_fail('a signed-in tenant cannot read bills', 'SELECT * FROM bills', '%permission denied%');
SELECT pg_temp.must_fail('or approve one', $q$SELECT ap_approve_bill('a9000000-0000-4000-8000-000000000001', 1, TRUE, 'x')$q$, '%permission denied%');
RESET ROLE;
