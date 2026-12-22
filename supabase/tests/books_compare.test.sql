-- 0048: QuickBooks comparison. Runs after the gl_* suites (scripts/verify-gl-sql.sh), as service_role.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES
  ('48000000-0000-0000-0000-000000000001', 'Compare Test LLC', 'accrual', '2024-01-01'),
  ('48000000-0000-0000-0000-000000000002', 'Compare Other LLC', 'cash', '2024-01-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES
  ('48100000-0000-0000-0000-000000000001', '48000000-0000-0000-0000-000000000001', 'Checking', 'asset'),
  ('48100000-0000-0000-0000-000000000002', '48000000-0000-0000-0000-000000000001', 'Rent', 'income'),
  ('48100000-0000-0000-0000-000000000003', '48000000-0000-0000-0000-000000000001', 'Repairs', 'expense'),
  ('48100000-0000-0000-0000-000000000004', '48000000-0000-0000-0000-000000000001', 'Retained Earnings', 'equity'),
  ('48100000-0000-0000-0000-000000000009', '48000000-0000-0000-0000-000000000002', 'Checking', 'asset');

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
CREATE OR REPLACE FUNCTION pg_temp.must_be(p_label TEXT, p_got TEXT, p_want TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'wrong %: got %, want %', p_label, p_got, p_want; END IF;
  RAISE NOTICE 'ok: %', p_label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.chk(p_end DATE) RETURNS TEXT LANGUAGE sql AS
  $$ SELECT string_agg(coalesce(ok::text, 'null') || ' ' || coalesce(difference_cents::text, 'null'), ';') FROM close_check_quickbooks('48000000-0000-0000-0000-000000000001', p_end) $$;

SET ROLE service_role;
-- 2024: 1,000.00 rent. January 2025: 500.00 rent, 120.00 repairs.
SELECT gl_post_entry('48000000-0000-0000-0000-000000000001', '2024-05-01', 'rent', 'manual', 't', '[{"account_id":"48100000-0000-0000-0000-000000000001","debit_cents":100000},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":100000}]');
SELECT gl_post_entry('48000000-0000-0000-0000-000000000001', '2025-01-05', 'rent', 'manual', 't', '[{"account_id":"48100000-0000-0000-0000-000000000001","debit_cents":50000},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":50000}]');
SELECT gl_post_entry('48000000-0000-0000-0000-000000000001', '2025-01-31', 'repair', 'manual', 't', '[{"account_id":"48100000-0000-0000-0000-000000000003","debit_cents":12000},{"account_id":"48100000-0000-0000-0000-000000000001","credit_cents":12000}]');
CREATE TEMP TABLE before_books AS SELECT count(*) n, sum(debit_cents) d FROM gl_journal_lines;

SELECT pg_temp.must_be('close: nothing imported is null, never true', pg_temp.chk('2025-01-31'), 'null null');
SELECT pg_temp.must_be('close: not a month end is refused', pg_temp.chk('2025-01-30'), 'false null');
SELECT pg_temp.must_fail('Q3 explaining a month that was never imported',
  $q$INSERT INTO qb_difference_explanations (entity_id, month, account_id, amount_cents, document_name, reason, created_by) VALUES ('48000000-0000-0000-0000-000000000001', '2025-01-01', '48100000-0000-0000-0000-000000000001', 5, 'Statement', 'a long enough reason', 't')$q$, '%import the QuickBooks trial balance%');
SELECT pg_temp.must_fail('Q2 an unbalanced trial balance',
  $q$SELECT qb_import_trial_balance('48000000-0000-0000-0000-000000000001', '2025-01-01', 'tb.csv', repeat('a',64), 't', '[{"account_id":"48100000-0000-0000-0000-000000000001","debit_cents":100},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":99}]')$q$, '%does not balance%');
SELECT pg_temp.must_fail('Q2 a trial balance with no lines',
  $q$INSERT INTO qb_trial_balances (entity_id, month, file_name, file_sha256, imported_by) VALUES ('48000000-0000-0000-0000-000000000001', '2025-01-01', 'x', repeat('a',64), 't')$q$, '%does not balance%');
SELECT pg_temp.must_fail('Q2 another company''s account',
  $q$SELECT qb_import_trial_balance('48000000-0000-0000-0000-000000000001', '2025-01-01', 'tb.csv', repeat('a',64), 't', '[{"account_id":"48100000-0000-0000-0000-000000000009","debit_cents":100},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":100}]')$q$, '%qb_trial_balance_lines_account_fk%');
SELECT pg_temp.must_fail('a month that has not ended',
  $q$SELECT qb_import_trial_balance('48000000-0000-0000-0000-000000000001', date_trunc('month', gl_today())::date, 'tb.csv', repeat('a',64), 't', '[]')$q$, '%has not ended yet%');

-- QuickBooks has the repair at 100.00, and prior-year rent in Retained Earnings.
SELECT qb_import_trial_balance('48000000-0000-0000-0000-000000000001', '2025-01-01', 'tb-jan.csv', repeat('a',64), 't',
  '[{"account_id":"48100000-0000-0000-0000-000000000001","debit_cents":140000},{"account_id":"48100000-0000-0000-0000-000000000003","debit_cents":10000},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":50000},{"account_id":"48100000-0000-0000-0000-000000000004","credit_cents":100000}]');
SELECT pg_temp.must_be('prior earnings with no retained earnings account stay unexplained', pg_temp.chk('2025-01-31'), 'false 204000');
INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ('48000000-0000-0000-0000-000000000001', 'retained_earnings', '48100000-0000-0000-0000-000000000004', 't');
SELECT pg_temp.must_be('prior years roll into retained earnings', pg_temp.chk('2025-01-31'), 'false 4000');
SELECT pg_temp.must_be('the detail is plain', (SELECT detail FROM close_check_quickbooks('48000000-0000-0000-0000-000000000001', '2025-01-31')),
  '2 accounts differ from QuickBooks for January 2025 with no full explanation; open QuickBooks compare and explain or fix each one.');
SELECT pg_temp.must_be('close: another month is still null', pg_temp.chk('2025-02-28'), 'null null');
SELECT pg_temp.must_fail('Q2 a line added after the import',
  $q$INSERT INTO qb_trial_balance_lines SELECT id, entity_id, '48100000-0000-0000-0000-000000000004', 5 FROM qb_trial_balances WHERE file_name = 'tb-jan.csv'$q$, '%after it is imported%');
SELECT pg_temp.must_fail('Q2 editing an import', $q$UPDATE qb_trial_balances SET month = '2025-02-01'$q$, '%permission denied%');
SELECT pg_temp.must_fail('Q2 deleting import lines', $q$DELETE FROM qb_trial_balance_lines$q$, '%permission denied%');

SELECT pg_temp.must_fail('Q3 no document',
  $q$INSERT INTO qb_difference_explanations (entity_id, month, account_id, amount_cents, document_name, reason, created_by) VALUES ('48000000-0000-0000-0000-000000000001', '2025-01-01', '48100000-0000-0000-0000-000000000003', 2000, '  ', 'a long enough reason', 't')$q$, '%qb_explanations_document_named%');
SELECT pg_temp.must_fail('Q3 no reason',
  $q$INSERT INTO qb_difference_explanations (entity_id, month, account_id, amount_cents, document_name, reason, created_by) VALUES ('48000000-0000-0000-0000-000000000001', '2025-01-01', '48100000-0000-0000-0000-000000000003', 2000, 'Invoice 88', 'ok', 't')$q$, '%qb_explanations_reason_given%');
INSERT INTO qb_difference_explanations (id, entity_id, month, account_id, amount_cents, document_name, reason, created_by) VALUES
  ('48200000-0000-0000-0000-000000000001', '48000000-0000-0000-0000-000000000001', '2025-01-01', '48100000-0000-0000-0000-000000000003', 1999, 'Invoice 88.pdf', 'QuickBooks left out the trip charge', 't'),
  ('48200000-0000-0000-0000-000000000002', '48000000-0000-0000-0000-000000000001', '2025-01-01', '48100000-0000-0000-0000-000000000001', -2000, 'Invoice 88.pdf', 'QuickBooks left out the trip charge', 't');
SELECT pg_temp.must_be('one cent short is not tied', pg_temp.chk('2025-01-31'), 'false 1');
INSERT INTO qb_difference_explanations (id, entity_id, month, account_id, amount_cents, document_name, reason, created_by) VALUES
  ('48200000-0000-0000-0000-000000000003', '48000000-0000-0000-0000-000000000001', '2025-01-01', '48100000-0000-0000-0000-000000000003', 1, 'Invoice 88.pdf', 'QuickBooks left out the trip charge', 't');
SELECT pg_temp.must_be('explained to the cent is tied', pg_temp.chk('2025-01-31'), 'true 0');
SELECT pg_temp.must_fail('Q3 editing an explanation', $q$UPDATE qb_difference_explanations SET amount_cents = 7 WHERE id = '48200000-0000-0000-0000-000000000003'$q$, '%cannot be edited%');
SELECT pg_temp.must_fail('Q3 deleting an explanation', $q$DELETE FROM qb_difference_explanations$q$, '%permission denied%');
BEGIN;
UPDATE qb_difference_explanations SET withdrawn_by = 't', withdrawn_at = now() WHERE id = '48200000-0000-0000-0000-000000000003';
SELECT pg_temp.must_be('withdrawing locks the company row, so it waits for the close',
  (SELECT (xmax::text::bigint = pg_current_xact_id()::text::bigint)::text FROM gl_entities WHERE id = '48000000-0000-0000-0000-000000000001'), 'true');
COMMIT;
SELECT pg_temp.must_be('a withdrawn explanation no longer counts', pg_temp.chk('2025-01-31'), 'false 1');
SELECT pg_temp.must_fail('Q3 withdrawing twice', $q$UPDATE qb_difference_explanations SET withdrawn_by = 'x', withdrawn_at = now() WHERE id = '48200000-0000-0000-0000-000000000003'$q$, '%already withdrawn%');
SELECT pg_temp.must_fail('Q3 un-withdrawing', $q$UPDATE qb_difference_explanations SET withdrawn_by = NULL, withdrawn_at = NULL WHERE id = '48200000-0000-0000-0000-000000000003'$q$, '%already withdrawn%');

-- A corrected QuickBooks file replaces the earlier one, and explanations that no longer fit show up.
SELECT qb_import_trial_balance('48000000-0000-0000-0000-000000000001', '2025-01-01', 'tb-jan-2.csv', repeat('b',64), 't',
  '[{"account_id":"48100000-0000-0000-0000-000000000001","debit_cents":138000},{"account_id":"48100000-0000-0000-0000-000000000003","debit_cents":12000},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":50000},{"account_id":"48100000-0000-0000-0000-000000000004","credit_cents":100000}]');
SELECT pg_temp.must_be('an out-of-date explanation is not hidden', pg_temp.chk('2025-01-31'), 'false 3999');
-- A numbered insert must not outrank later imports, or hide behind an earlier one.
BEGIN;
WITH t AS (INSERT INTO qb_trial_balances (entity_id, month, file_name, file_sha256, imported_by, import_no) OVERRIDING SYSTEM VALUE
  VALUES ('48000000-0000-0000-0000-000000000001', '2025-01-01', 'numbered.csv', repeat('c',64), 't', 9000000000000) RETURNING id, entity_id)
INSERT INTO qb_trial_balance_lines SELECT t.id, t.entity_id, x.a::uuid, x.n FROM t, (VALUES ('48100000-0000-0000-0000-000000000001', 5), ('48100000-0000-0000-0000-000000000002', -5)) x(a, n);
COMMIT;
SELECT qb_import_trial_balance('48000000-0000-0000-0000-000000000001', '2025-01-01', 'tb-jan-3.csv', repeat('d',64), 't',
  '[{"account_id":"48100000-0000-0000-0000-000000000001","debit_cents":138000},{"account_id":"48100000-0000-0000-0000-000000000003","debit_cents":12000},{"account_id":"48100000-0000-0000-0000-000000000002","credit_cents":50000},{"account_id":"48100000-0000-0000-0000-000000000004","credit_cents":100000}]');
SELECT pg_temp.must_be('the last file imported is the one compared, whatever number an insert carries', pg_temp.chk('2025-01-31'), 'false 3999');
SELECT pg_temp.must_be('Q1 the books did not move', (SELECT (count(*), sum(debit_cents))::text FROM gl_journal_lines), (SELECT (n, d)::text FROM before_books));
SELECT pg_temp.must_be('the status lists every company and month', (SELECT count(*)::text FROM jsonb_array_elements(qb_compare_status('2025-01-01', '2025-03-01')) x WHERE x->>'entity_id' LIKE '48000000%'), '6');
RESET ROLE;
SELECT pg_temp.must_be('every table the close check reads points at gl_entities itself',
  (SELECT count(DISTINCT conrelid)::text FROM pg_constraint WHERE contype = 'f' AND confrelid = 'gl_entities'::regclass
      AND conrelid IN ('qb_trial_balances'::regclass, 'qb_trial_balance_lines'::regclass, 'qb_difference_explanations'::regclass, 'gl_account_roles'::regclass, 'gl_accounts'::regclass, 'gl_journal_entries'::regclass)), '6');
SELECT pg_temp.must_be('the close check is stable', (SELECT provolatile::text FROM pg_proc WHERE proname = 'close_check_quickbooks'), 's');
GRANT USAGE ON SCHEMA public TO anon;
SET ROLE anon;
SELECT pg_temp.must_fail('anon cannot read', 'SELECT * FROM qb_difference_explanations', '%permission denied%');
SELECT pg_temp.must_fail('anon cannot call', $q$SELECT * FROM close_check_quickbooks('48000000-0000-0000-0000-000000000001', '2025-01-31')$q$, '%permission denied%');
RESET ROLE;
DO $$ BEGIN RAISE NOTICE 'books_compare: all checks passed'; END $$;
