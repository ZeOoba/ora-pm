-- 0047: month-end close. Runs after the other suites (scripts/verify-gl-sql.sh); attacks as service_role.
-- Every month used has ended (2026); the test companies' books start 2026-05-01.
\set ON_ERROR_STOP on
SET client_min_messages = notice;

-- The other modules' checks. When their migrations are present their real functions are set aside for
-- this suite and restored at the end, so it tests the close, not them.
BEGIN;
CREATE TABLE close_test_stub (key TEXT PRIMARY KEY, ok BOOLEAN, diff BIGINT, detail TEXT);
GRANT ALL ON close_test_stub TO service_role;
CREATE TABLE close_test_saved AS
  SELECT p.proname::text AS name, pg_get_functiondef(p.oid) AS def FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('close_check_bills', 'close_check_bank', 'close_check_deposits', 'close_check_affiliates', 'close_check_quickbooks');
DO $$ DECLARE r RECORD; BEGIN
  FOR r IN SELECT name FROM close_test_saved LOOP EXECUTE format('DROP FUNCTION public.%I(uuid, date)', r.name); END LOOP;
END $$;
COMMIT;
-- The harness creates these before setting Supabase's default privileges; production grants them all.
GRANT ALL ON charges, payments, leases, units, properties, tenants TO service_role;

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
CREATE OR REPLACE FUNCTION pg_temp.chk(p_entity UUID, p_month DATE, p_key TEXT) RETURNS JSONB LANGUAGE sql AS
  $$ SELECT c.value FROM jsonb_array_elements(gl_close_run_checks(p_entity, p_month)) c WHERE c.value ->> 'key' = p_key $$;
CREATE OR REPLACE FUNCTION pg_temp.want(p_label TEXT, p_entity UUID, p_month DATE, p_key TEXT, p_status TEXT, p_like TEXT DEFAULT '%') RETURNS void LANGUAGE plpgsql AS $$
DECLARE v JSONB := pg_temp.chk(p_entity, p_month, p_key);
BEGIN
  IF v ->> 'status' IS DISTINCT FROM p_status OR v ->> 'detail' NOT LIKE p_like THEN RAISE EXCEPTION 'wrong: % (wanted % / %, got %)', p_label, p_status, p_like, v; END IF;
  RAISE NOTICE 'ok: %', p_label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.hash(p_entity UUID, p_month DATE) RETURNS TEXT LANGUAGE sql AS
  $$ SELECT gl_close_package(p_entity, p_month) ->> 'state_hash' $$;
CREATE OR REPLACE FUNCTION pg_temp.ack_all(p_entity UUID, p_month DATE) RETURNS void LANGUAGE plpgsql AS $$
DECLARE c JSONB;
BEGIN
  FOR c IN SELECT value FROM jsonb_array_elements(gl_close_run_checks(p_entity, p_month)) LOOP
    IF c ->> 'status' = 'needs_reason' THEN PERFORM gl_close_acknowledge(p_entity, p_month, c ->> 'key', c ->> 'fingerprint', 'reviewed', 'books@example.test'); END IF;
  END LOOP;
END $$;
-- A two-line entry by account number suffix: post(company 1-3, date, debit, credit, cents).
CREATE OR REPLACE FUNCTION pg_temp.post(p_n INTEGER, p_date DATE, p_dr TEXT, p_cr TEXT, p_cents BIGINT) RETURNS UUID LANGUAGE sql AS $$
  SELECT gl_post_entry(('c7000000-0000-4000-8000-00000000000' || p_n)::uuid, p_date, 'test', 'manual', 't', jsonb_build_array(
    jsonb_build_object('account_id', 'c7a0000' || p_n || '-0000-4000-8000-0000000000' || p_dr, 'debit_cents', p_cents),
    jsonb_build_object('account_id', 'c7a0000' || p_n || '-0000-4000-8000-0000000000' || p_cr, 'credit_cents', p_cents)))
$$;
CREATE OR REPLACE FUNCTION pg_temp.template(p_dr TEXT, p_cr TEXT, p_start DATE) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('INSERT INTO gl_recurring_templates (entity_id, name, debit_account_id, credit_account_id, monthly_cents, total_cap_cents, start_month, end_month, created_by)
    VALUES (''c7000000-0000-4000-8000-000000000001'', ''x'', %L, %L, 1, 1, %L, %L, ''t'')', 'c7a0000' || p_dr, 'c7a0000' || p_cr, p_start, p_start)
$$;

\set A '\'c7000000-0000-4000-8000-000000000001\''
\set B '\'c7000000-0000-4000-8000-000000000002\''
\set C '\'c7000000-0000-4000-8000-000000000003\''
INSERT INTO gl_entities (id, name, accounting_basis) VALUES (:A, 'Close Accrual LLC', 'accrual'), (:B, 'Close Cash LLC', 'cash'), (:C, 'Close Not Adopted LLC', 'accrual');
INSERT INTO properties (id, name, gl_entity_id) VALUES ('c7100000-0000-4000-8000-000000000001', 'Test Flex A', :A), ('c7100000-0000-4000-8000-000000000002', 'Test Flex B', :B);
INSERT INTO units (id, property_id, suite) VALUES ('c7200000-0000-4000-8000-000000000001', 'c7100000-0000-4000-8000-000000000001', '1'), ('c7200000-0000-4000-8000-000000000002', 'c7100000-0000-4000-8000-000000000002', '1');
INSERT INTO leases (id, unit_id) VALUES ('c7300000-0000-4000-8000-000000000001', 'c7200000-0000-4000-8000-000000000001'), ('c7300000-0000-4000-8000-000000000002', 'c7200000-0000-4000-8000-000000000002');
INSERT INTO gl_accounts (id, entity_id, number, qb_name, account_type)
  SELECT ('c7a0000' || e.n || '-0000-4000-8000-0000000000' || a.k)::uuid, e.id::uuid, a.num, a.nm, a.ty
    FROM (VALUES (1, :A), (2, :B), (3, :C)) e(n, id),
         (VALUES ('01', '1000', 'Operating Cash', 'asset'), ('02', '1200', 'Accounts Receivable', 'asset'), ('03', '1499', 'Undeposited Funds', 'asset'), ('04', '2300', 'Prepaid Rent', 'liability'),
                 ('05', '3000', 'Members Equity', 'equity'), ('06', '4000', 'Rental Income', 'income'), ('07', '6100', 'Insurance Expense', 'expense'), ('08', '1300', 'Prepaid Insurance', 'asset'),
                 ('09', '1590', 'Accumulated Depreciation', 'asset'), ('10', '6200', 'Repairs', 'expense')) a(k, num, nm, ty);
INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by)
  SELECT e.id::uuid, r.role, ('c7a0000' || e.n || '-0000-4000-8000-0000000000' || r.k)::uuid, 't'
    FROM (VALUES (1, :A), (2, :B)) e(n, id), (VALUES ('ar', '02'), ('undeposited_funds', '03'), ('prepaid_rent', '04'), ('rent', '06')) r(role, k);

SET ROLE service_role;
SELECT pg_temp.want('no opening balance blocks', :A, '2026-05-01', 'trial_balance', 'failed', 'No opening balance%');
SELECT gl_post_opening_balance(:A, '2026-05-01', '[{"account_id":"c7a00001-0000-4000-8000-000000000001","debit_cents":500000},{"account_id":"c7a00001-0000-4000-8000-000000000008","debit_cents":100000},{"account_id":"c7a00001-0000-4000-8000-000000000005","credit_cents":600000}]', 't');
SELECT gl_post_opening_balance(:B, '2026-05-01', '[{"account_id":"c7a00002-0000-4000-8000-000000000001","debit_cents":500000},{"account_id":"c7a00002-0000-4000-8000-000000000005","credit_cents":500000}]', 't');
SELECT gl_post_opening_balance(:C, '2026-05-01', '[{"account_id":"c7a00003-0000-4000-8000-000000000001","debit_cents":500000},{"account_id":"c7a00003-0000-4000-8000-000000000005","credit_cents":500000}]', 't');

-- ── Missing and misbehaving module checks fail, never pass, never disappear ────────────────────
SELECT pg_temp.want('a missing check fails: ' || k, :A, '2026-05-01', k, 'failed', '%not installed%') FROM unnest(ARRAY['bills', 'bank', 'deposits', 'affiliates', 'quickbooks']) k;
SELECT pg_temp.must_fail('sign with checks missing', format('SELECT gl_close_sign(%L, ''2026-05-01'', %L, ''owner@example.test'')', :A, pg_temp.hash(:A, '2026-05-01')), 'gl: this month cannot be closed yet. Fix:%Bills%Bank%');
RESET ROLE;
DO $$ DECLARE k TEXT; BEGIN
  FOREACH k IN ARRAY ARRAY['bills', 'bank', 'deposits', 'affiliates', 'quickbooks'] LOOP
    EXECUTE format('CREATE FUNCTION public.close_check_%s(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT) LANGUAGE sql STABLE SET search_path = public, pg_temp AS $f$ SELECT s.ok, s.diff, s.detail FROM close_test_stub s WHERE s.key = %L OR (s.key = ''twice'' AND %L = ''deposits'') $f$', k, k, k);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.close_check_%s(uuid, date) TO service_role', k);
  END LOOP;
END $$;
SET ROLE service_role;
SELECT pg_temp.want('a check returning no row fails', :A, '2026-05-01', 'bank', 'failed', '%could not run%');
INSERT INTO close_test_stub VALUES ('bills', true, 0, 'Bills tie.'), ('bank', false, 1234, 'Checking is not reconciled for May.'), ('deposits', true, 0, 'Tied.'), ('affiliates', true, 0, 'Net to zero.'), ('quickbooks', NULL, NULL, 'No QuickBooks trial balance imported.');
SELECT pg_temp.want('a failing module check is shown as given', :A, '2026-05-01', 'bank', 'failed', 'Checking is not reconciled%');
SELECT pg_temp.want('NULL is not applicable', :A, '2026-05-01', 'quickbooks', 'not_applicable', 'No QuickBooks%');
INSERT INTO close_test_stub VALUES ('twice', true, 0, 'x');
SELECT pg_temp.want('a check returning two rows fails', :A, '2026-05-01', 'deposits', 'failed', '%could not run%');
DELETE FROM close_test_stub WHERE key = 'twice';
RESET ROLE;
CREATE OR REPLACE FUNCTION public.close_check_affiliates(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT) LANGUAGE plpgsql STABLE AS $$ BEGIN RAISE EXCEPTION 'relation secret_table does not exist'; END $$;
SET ROLE service_role;
SELECT pg_temp.want('an erroring check fails without leaking', :A, '2026-05-01', 'affiliates', 'failed', 'This check could not run%');
RESET ROLE;
CREATE OR REPLACE FUNCTION public.close_check_affiliates(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT) LANGUAGE sql STABLE AS $$ SELECT s.ok, s.diff, s.detail FROM close_test_stub s WHERE s.key = 'affiliates' $$;
SET ROLE service_role;
SELECT pg_temp.must_fail('sign while the bank check fails', format('SELECT gl_close_sign(%L, ''2026-05-01'', %L, ''owner@example.test'')', :A, pg_temp.hash(:A, '2026-05-01')), 'gl: this month cannot be closed yet. Fix: %Bank reconciled%');
SELECT pg_temp.must_fail('a blocking check cannot be explained away', format('SELECT gl_close_acknowledge(%L, ''2026-05-01'', ''bank'', %L, ''trust me'', ''x'')', :A, pg_temp.chk(:A, '2026-05-01', 'bank') ->> 'fingerprint'), '%has to be fixed%');
UPDATE close_test_stub SET ok = true, diff = 0, detail = 'Reconciled.' WHERE key = 'bank';

-- ── Tenant activity ────────────────────────────────────────────────────────────────────────────
SELECT pg_temp.want('no tenants yet', :A, '2026-05-01', 'tenant_activity', 'not_applicable', 'No tenant%');
SELECT pg_temp.want('no property assigned is a question, not a pass', :C, '2026-05-01', 'tenant_exceptions', 'needs_reason', 'No property is assigned%');
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES
  ('c7c00000-0000-4000-8000-000000000001', 'c7300000-0000-4000-8000-000000000001', '2026-05-01', '2026-05-01', 'rent', 1000.00),
  ('c7c00000-0000-4000-8000-000000000002', 'c7300000-0000-4000-8000-000000000002', '2026-05-01', '2026-05-01', 'rent', 1000.00);
SELECT pg_temp.want('charges without a tie-out block', :A, '2026-05-01', 'tenant_activity', 'failed', '%tie-out is not confirmed%');
SELECT gl_confirm_ar_tieout(:A, 't'), gl_confirm_ar_tieout(:B, 't');
INSERT INTO payments (id, lease_id, payment_date, amount, method) VALUES
  ('c7d00000-0000-4000-8000-000000000001', 'c7300000-0000-4000-8000-000000000001', '2026-05-04', 1000.00, 'check'),
  ('c7d00000-0000-4000-8000-000000000002', 'c7300000-0000-4000-8000-000000000002', '2026-05-04', 1200.00, 'check');
SELECT pg_temp.want('unposted accrual items', :A, '2026-05-01', 'tenant_activity', 'failed', '2 tenant items are not posted. Post tenant activity through 2026-05-31.');
SELECT pg_temp.want('unposted cash items', :B, '2026-05-01', 'tenant_activity', 'failed', '2 tenant items%');
SELECT gl_post_ar_batch(:A, '2026-05-31', '[{"kind":"charge","source_id":"c7c00000-0000-4000-8000-000000000001"},{"kind":"payment","source_id":"c7d00000-0000-4000-8000-000000000001"}]', 't');
SELECT gl_post_ar_cash_batch(:B, '2026-05-31', '[{"kind":"charge","source_id":"c7c00000-0000-4000-8000-000000000002"},{"kind":"payment","source_id":"c7d00000-0000-4000-8000-000000000002"}]', 't');
SELECT pg_temp.want('accrual activity posted', :A, '2026-05-01', 'tenant_activity', 'passed');
SELECT pg_temp.want('cash activity posted', :B, '2026-05-01', 'tenant_activity', 'passed');
SELECT pg_temp.want('accrual balances tie', :A, '2026-05-01', 'tenant_balances', 'passed', 'Tenants owe $0.00%');
SELECT pg_temp.want('cash credits tie', :B, '2026-05-01', 'tenant_balances', 'passed', 'Tenant credits are $200.00%');
SELECT pg_temp.post(1, '2026-05-20', '02', '06', 1) AS je \gset
SELECT pg_temp.want('one cent posted by hand to receivables is caught', :A, '2026-05-01', 'tenant_balances', 'failed', '%Difference -$0.01%');
SELECT gl_reverse_entry(:'je', '2026-05-20', 'undo', 't');
SELECT pg_temp.post(2, '2026-05-20', '01', '04', 1) AS je \gset
SELECT pg_temp.want('one cent posted by hand to prepaid rent is caught', :B, '2026-05-01', 'tenant_balances', 'failed');
SELECT gl_reverse_entry(:'je', '2026-05-20', 'undo', 't');

-- ── Undeposited funds, account signs ───────────────────────────────────────────────────────────
SELECT pg_temp.want('an old receipt still undeposited', :A, '2026-05-01', 'undeposited_funds', 'needs_reason', '$1,000.00 received more than 7 days%');
-- 1,000.00 from the 4th stays out; 800.00 + 300.00 arrive late and 1,100.00 is deposited: recent
-- receipts are larger than the balance, but no set of them adds to it.
SELECT pg_temp.post(1, '2026-05-28', '03', '06', 80000), pg_temp.post(1, '2026-05-29', '03', '06', 30000), pg_temp.post(1, '2026-05-30', '01', '03', 110000);
SELECT pg_temp.want('an old receipt hidden behind newer deposits', :A, '2026-05-01', 'undeposited_funds', 'needs_reason', '%does not match the last 7 days%');
SELECT pg_temp.post(1, '2026-05-31', '01', '03', 70000);
SELECT pg_temp.want('a balance that recent receipts explain exactly', :A, '2026-05-01', 'undeposited_funds', 'passed', '$300.00 received in the last 7 days%');
SELECT pg_temp.post(1, '2026-05-31', '01', '03', 30000);
SELECT pg_temp.want('deposited', :A, '2026-05-01', 'undeposited_funds', 'passed', 'Every receipt%');
SELECT pg_temp.post(1, '2026-05-15', '07', '09', 500);
SELECT pg_temp.want('accumulated depreciation is a normal credit', :A, '2026-05-01', 'account_signs', 'passed');
SELECT pg_temp.post(1, '2026-05-15', '01', '10', 700);
SELECT pg_temp.want('a credit expense needs a reason', :A, '2026-05-01', 'account_signs', 'needs_reason', '6200 Repairs has a balance on the wrong side%');

-- ── Recurring entries ──────────────────────────────────────────────────────────────────────────
INSERT INTO gl_recurring_templates (id, entity_id, name, debit_account_id, credit_account_id, monthly_cents, total_cap_cents, start_month, end_month, created_by) VALUES
  ('c7f00000-0000-4000-8000-000000000001', :A, 'Insurance', 'c7a00001-0000-4000-8000-000000000007', 'c7a00001-0000-4000-8000-000000000008', 3333, 10000, '2026-05-01', '2026-07-01', 't');
SELECT pg_temp.must_fail('a template on receivables', pg_temp.template('1-0000-4000-8000-000000000002', '1-0000-4000-8000-000000000006', '2026-05-01'), '%kept by their own pages%');
SELECT pg_temp.must_fail('a template with another company''s account', pg_temp.template('2-0000-4000-8000-000000000007', '1-0000-4000-8000-000000000008', '2026-05-01'), '%two active accounts%');
SELECT pg_temp.must_fail('a template before the books start', pg_temp.template('1-0000-4000-8000-000000000007', '1-0000-4000-8000-000000000008', '2026-04-01'), '%before this company%');
SELECT pg_temp.must_fail('a template''s amount is fixed', $q$UPDATE gl_recurring_templates SET monthly_cents = 9999 WHERE id = 'c7f00000-0000-4000-8000-000000000001'$q$, '%terms cannot change%');
SELECT pg_temp.want('a due recurring entry blocks', :A, '2026-05-01', 'recurring_entries', 'failed', 'Insurance is not posted%');
SELECT pg_temp.must_fail('an amount other than the setup''s', $q$SELECT gl_post_recurring_entries('2026-05-01', '[{"template_id":"c7f00000-0000-4000-8000-000000000001","amount_cents":3334}]', 't')$q$, '%must match its setup%');
SELECT pg_temp.must_fail('a recurring row without its posting', format('INSERT INTO gl_recurring_entries (template_id, entity_id, period_start, entry_date, amount_cents, debit_account_id, credit_account_id, posted_by) VALUES (''c7f00000-0000-4000-8000-000000000001'', %L, ''2026-05-01'', ''2026-05-31'', 3333, ''c7a00001-0000-4000-8000-000000000007'', ''c7a00001-0000-4000-8000-000000000008'', ''t'')', :A), '%only together with its journal posting%');
SELECT gl_post_recurring_entries('2026-05-01', '[{"template_id":"c7f00000-0000-4000-8000-000000000001","amount_cents":3333}]', 't');
SELECT pg_temp.must_fail('once per month', $q$SELECT gl_post_recurring_entries('2026-05-01', '[{"template_id":"c7f00000-0000-4000-8000-000000000001","amount_cents":3333}]', 't')$q$, '%gl_recurring_entries_once%');
SELECT pg_temp.must_fail('a posted recurring entry cannot change', $q$UPDATE gl_recurring_entries SET amount_cents = 1 WHERE template_id = 'c7f00000-0000-4000-8000-000000000001'$q$, '%cannot change%');
SELECT pg_temp.must_fail('a void without its reversal', $q$UPDATE gl_recurring_entries SET void_date = '2026-05-31', voided_by = 't', void_reason = 'x' WHERE template_id = 'c7f00000-0000-4000-8000-000000000001'$q$, '%only together with its journal posting%');
SELECT pg_temp.must_fail('a second posting event for one document',
  format($q$SELECT gl_post_document(%L, '2026-05-31', 'again', 'recurring_entry', (SELECT id FROM gl_recurring_entries WHERE template_id = 'c7f00000-0000-4000-8000-000000000001'), 'extra', 't', '[{"account_id":"c7a00001-0000-4000-8000-000000000007","debit_cents":3333},{"account_id":"c7a00001-0000-4000-8000-000000000008","credit_cents":3333}]')$q$, :A), '%does not belong to a recurring entry%');
SELECT pg_temp.want('recurring posted', :A, '2026-05-01', 'recurring_entries', 'passed');
SELECT gl_void_recurring_entry((SELECT id FROM gl_recurring_entries WHERE template_id = 'c7f00000-0000-4000-8000-000000000001'), 'posted too early', 't');
SELECT pg_temp.want('a voided recurring entry is due again', :A, '2026-05-01', 'recurring_entries', 'failed');
SELECT gl_post_recurring_entries('2026-05-01', '[{"template_id":"c7f00000-0000-4000-8000-000000000001","amount_cents":3333}]', 't');
DO $$ BEGIN
  IF gl_account_balance('c7000000-0000-4000-8000-000000000001', 'c7a00001-0000-4000-8000-000000000008', '2026-05-31') <> 100000 - 3333 THEN RAISE EXCEPTION 'wrong: prepaid insurance after post, void, post'; END IF;
  IF gl_recurring_amount('c7f00000-0000-4000-8000-000000000001', '2026-08-01') <> 0 THEN RAISE EXCEPTION 'wrong: posts after its end month'; END IF;
END $$;

-- ── Signing ────────────────────────────────────────────────────────────────────────────────────
SELECT pg_temp.must_fail('sign with an unexplained warning', format('SELECT gl_close_sign(%L, ''2026-05-01'', %L, ''owner@example.test'')', :A, pg_temp.hash(:A, '2026-05-01')), 'gl: give a reason first for: Unusual balances');
SELECT pg_temp.chk(:A, '2026-05-01', 'account_signs') ->> 'fingerprint' AS fp \gset
SELECT gl_close_acknowledge(:A, '2026-05-01', 'account_signs', :'fp', 'supplier refund', 'books@example.test');
SELECT pg_temp.want('acknowledged', :A, '2026-05-01', 'account_signs', 'acknowledged');
SELECT pg_temp.post(1, '2026-05-15', '01', '10', 100);
SELECT pg_temp.want('a changed result needs a new reason', :A, '2026-05-01', 'account_signs', 'needs_reason');
SELECT pg_temp.must_fail('a reason for a result that has changed', format('SELECT gl_close_acknowledge(%L, ''2026-05-01'', ''account_signs'', %L, ''stale'', ''x'')', :A, :'fp'), '%changed since you looked%');
SELECT pg_temp.ack_all(:A, '2026-05-01');
INSERT INTO gl_close_notes (entity_id, period_start, note, created_by) VALUES (:A, '2026-05-01', 'Insurance schedule filed.', 'books@example.test');
SELECT pg_temp.hash(:A, '2026-05-01') AS h \gset
SELECT pg_temp.must_fail('a sign-off without its lock', format('INSERT INTO gl_close_signoffs (entity_id, period_start, state_hash, checks, trial_balance, notes, days_to_close, signed_by) VALUES (%L, ''2026-05-01'', %L, ''[]'', ''{}'', ''[]'', 0, ''x'')', :A, :'h'), '%only together with its lock%');
SELECT pg_temp.must_fail('an entry slipped in between signing and locking', format($q$
  INSERT INTO gl_close_signoffs (entity_id, period_start, state_hash, checks, trial_balance, notes, days_to_close, signed_by) VALUES (%L, '2026-05-01', %L, '[]', '{}', '[]', 0, 'x');
  SELECT pg_temp.post(1, '2026-05-28', '10', '01', 50);
  SELECT gl_lock_period(%L, '2026-04-01', 'x'); SELECT gl_lock_period(%L, '2026-05-01', 'x')$q$, :A, :'h', :A, :A), '%trial balance changed while signing%');
SELECT pg_temp.must_fail('a sign-off that leaves the opening month open', format($q$
  INSERT INTO gl_close_signoffs (entity_id, period_start, state_hash, checks, trial_balance, notes, days_to_close, signed_by) VALUES (%L, '2026-05-01', %L, '[]', '{}', '[]', 0, 'x');
  SELECT gl_lock_period(%L, '2026-05-01', 'x')$q$, :A, :'h', :A), '%the opening balance, must be locked%');
SELECT pg_temp.post(1, '2026-05-28', '05', '01', 50);
SELECT pg_temp.must_fail('sign a state that changed since it was reviewed', format('SELECT gl_close_sign(%L, ''2026-05-01'', %L, ''owner@example.test'')', :A, :'h'), '%something changed since you looked%');
SELECT pg_temp.must_fail('June before May', format('SELECT gl_close_sign(%L, ''2026-06-01'', %L, ''owner@example.test'')', :A, pg_temp.hash(:A, '2026-06-01')), '%Earlier months locked%');
SELECT pg_temp.must_fail('sign a month that has not ended', format('SELECT gl_close_sign(%L, date_trunc(''month'', gl_today())::date, ''x'', ''o'')', :A), '%has not ended%');
SELECT pg_temp.must_fail('sign a month before the books', format('SELECT gl_close_sign(%L, ''2026-04-01'', ''x'', ''o'')', :A), '%do not cover%');

-- ── The older lock: free before adoption, refused after ────────────────────────────────────────
SELECT gl_lock_period(:C, '2026-05-01', 'owner@example.test');
SELECT gl_close_adopt(ARRAY[:C]::uuid[], '2026-06-01', 'owner@example.test');
SELECT pg_temp.must_fail('an adopted company''s month locked without a close', format('SELECT gl_lock_period(%L, ''2026-06-01'', ''owner@example.test'')', :C), '%locked by signing its month-end close%');
SELECT pg_temp.must_fail('the same by direct SQL', format('INSERT INTO gl_periods (entity_id, period_start) VALUES (%L, ''2026-06-01'') ON CONFLICT DO NOTHING; UPDATE gl_periods SET status = ''locked'', locked_at = now(), locked_by = ''x'' WHERE entity_id = %L AND period_start = ''2026-06-01''', :C, :C), '%locked by signing its month-end close%');
SELECT pg_temp.must_fail('adoption cannot be undone', format('UPDATE gl_close_settings SET adopted_from = NULL WHERE entity_id = %L', :C), '%cannot be undone%');
SELECT pg_temp.must_fail('or moved', format('UPDATE gl_close_settings SET adopted_from = ''2026-07-01'' WHERE entity_id = %L', :C), '%cannot be undone%');
SELECT pg_temp.must_fail('or deleted', 'DELETE FROM gl_close_settings', '%permission denied%');

SELECT gl_close_sign(:A, '2026-05-01', pg_temp.hash(:A, '2026-05-01'), 'owner@example.test');
DO $$
DECLARE s gl_close_signoffs%ROWTYPE; v_pkg JSONB;
BEGIN
  SELECT * INTO s FROM gl_close_signoffs WHERE entity_id = 'c7000000-0000-4000-8000-000000000001';
  IF jsonb_array_length(s.checks) <> 14 OR s.days_to_close <> gl_today() - DATE '2026-05-31' OR s.signed_by <> 'owner@example.test'
     OR s.notes -> 0 ->> 'note' <> 'Insurance schedule filed.' OR (s.trial_balance ->> 'debit_cents')::bigint <> (s.trial_balance ->> 'credit_cents')::bigint THEN
    RAISE EXCEPTION 'wrong: the stored sign-off %', to_jsonb(s);
  END IF;
  IF (SELECT count(*) FROM gl_periods WHERE entity_id = s.entity_id AND status = 'locked' AND period_start IN ('2026-04-01', '2026-05-01')) <> 2 THEN RAISE EXCEPTION 'wrong: month and opening month should be locked'; END IF;
  IF (SELECT adopted_from FROM gl_close_settings WHERE entity_id = s.entity_id) <> '2026-05-01' THEN RAISE EXCEPTION 'wrong: the first sign-off adopts the close'; END IF;
  v_pkg := gl_close_package(s.entity_id, '2026-05-01');
  IF v_pkg ->> 'status' <> 'closed' OR v_pkg -> 'checks' <> s.checks OR v_pkg -> 'trial_balance' <> s.trial_balance THEN RAISE EXCEPTION 'wrong: package'; END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(gl_close_history('2026-04-01', '2026-06-01')) h WHERE h.value ->> 'entity_id' = s.entity_id::text AND h.value ->> 'month' = '2026-05-01' AND h.value ->> 'how' = 'closed') THEN RAISE EXCEPTION 'wrong: history'; END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(gl_close_board('2026-05-01')) b WHERE b.value -> 'entity' ->> 'name' = 'Close Not Adopted LLC' AND b.value ->> 'status' = 'locked') THEN RAISE EXCEPTION 'wrong: board'; END IF;
END $$;
SELECT pg_temp.must_fail('sign twice', format('SELECT gl_close_sign(%L, ''2026-05-01'', ''x'', ''o'')', :A), '%already locked%');
SELECT pg_temp.must_fail('post into the closed month', $q$SELECT pg_temp.post(1, '2026-05-28', '10', '01', 50)$q$, '%is locked%');
SELECT pg_temp.must_fail('change a sign-off', 'UPDATE gl_close_signoffs SET signed_by = ''x''', '%permission denied%');
SELECT pg_temp.must_fail('delete a sign-off', 'DELETE FROM gl_close_signoffs', '%permission denied%');
SELECT pg_temp.must_fail('change a reason', 'UPDATE gl_close_acks SET reason = ''other''', '%permission denied%');
SELECT pg_temp.must_fail('a note on a closed month', format('INSERT INTO gl_close_notes (entity_id, period_start, note, created_by) VALUES (%L, ''2026-05-01'', ''late'', ''x'')', :A), '%already locked%');
SELECT pg_temp.must_fail('start a recurring entry in a closed month', pg_temp.template('1-0000-4000-8000-000000000007', '1-0000-4000-8000-000000000008', '2026-05-01'), '%May 2026 is locked%');

-- A void of an entry in the closed month lands in the next open month.
SELECT gl_void_recurring_entry((SELECT id FROM gl_recurring_entries WHERE template_id = 'c7f00000-0000-4000-8000-000000000001' AND void_date IS NULL), 'policy changed', 't');
DO $$ BEGIN
  IF (SELECT max(void_date) FROM gl_recurring_entries WHERE template_id = 'c7f00000-0000-4000-8000-000000000001') <> '2026-06-01' THEN RAISE EXCEPTION 'wrong: void date'; END IF;
  IF gl_recurring_amount('c7f00000-0000-4000-8000-000000000001', '2026-07-01') <> 3333 THEN RAISE EXCEPTION 'wrong: the last month must not catch up missed months'; END IF;
END $$;
SELECT gl_post_recurring_entries('2026-06-01', '[{"template_id":"c7f00000-0000-4000-8000-000000000001","amount_cents":3333}]', 't');
UPDATE gl_recurring_templates SET stopped_by = 't', stop_reason = 'policy cancelled' WHERE id = 'c7f00000-0000-4000-8000-000000000001';
SELECT pg_temp.must_fail('post a stopped template', $q$SELECT gl_post_recurring_entries('2026-07-01', '[{"template_id":"c7f00000-0000-4000-8000-000000000001","amount_cents":3333}]', 't')$q$, '%nothing to post%');
SELECT pg_temp.must_fail('restart a stopped template', $q$UPDATE gl_recurring_templates SET stopped_at = NULL, stopped_by = NULL, stop_reason = NULL WHERE id = 'c7f00000-0000-4000-8000-000000000001'$q$, '%terms cannot change%');

SELECT pg_temp.want('no history yet', :A, '2026-06-01', 'usual_accounts', 'not_applicable', 'Needs two earlier months%');
SELECT pg_temp.post(1, '2026-06-10', '10', '01', 900);
SELECT pg_temp.want('a usual account with nothing this month', :A, '2026-07-01', 'usual_accounts', 'needs_reason', '%used in most recent months%');
DO $$ BEGIN
  IF pg_temp.chk('c7000000-0000-4000-8000-000000000001', '2026-07-01', 'usual_accounts') -> 'items' @> '[{"account":"6200 Repairs","months":2,"last_cents":900}]' IS NOT TRUE THEN RAISE EXCEPTION 'wrong: usual accounts should list repairs'; END IF;
END $$;

BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_temp.must_fail('sign at REPEATABLE READ', format('SELECT gl_close_sign(%L, ''2026-06-01'', ''x'', ''o'')', :A), '%READ COMMITTED%');
ROLLBACK;
RESET ROLE;

DO $$ BEGIN
  IF has_function_privilege('anon', 'gl_close_sign(uuid, date, text, text)', 'EXECUTE') OR has_function_privilege('authenticated', 'gl_close_board(date, uuid[])', 'EXECUTE')
     OR has_table_privilege('authenticated', 'gl_close_signoffs', 'SELECT') OR has_table_privilege('service_role', 'gl_close_signoffs', 'TRIGGER') THEN
    RAISE EXCEPTION 'wrong: close access is too open';
  END IF;
  RAISE NOTICE 'ok: anon and authenticated have no access';
END $$;

-- Restore the other modules' checks.
DO $$ DECLARE r RECORD; k TEXT; BEGIN
  FOREACH k IN ARRAY ARRAY['bills', 'bank', 'deposits', 'affiliates', 'quickbooks'] LOOP EXECUTE format('DROP FUNCTION public.close_check_%s(uuid, date)', k); END LOOP;
  FOR r IN SELECT name, def FROM close_test_saved LOOP
    EXECUTE r.def;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(uuid, date) FROM PUBLIC, anon, authenticated', r.name);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(uuid, date) TO service_role', r.name);
  END LOOP;
END $$;
DROP TABLE close_test_saved, close_test_stub;
DO $$ BEGIN RAISE NOTICE 'books_close: all checks passed'; END $$;
