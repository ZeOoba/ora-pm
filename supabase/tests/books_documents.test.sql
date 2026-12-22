-- 0043: document postings. Runs after the gl_* suites (scripts/verify-gl-sql.sh), as service_role.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
BEGIN;
-- A test-only document type whose verifier compares the entry with test_docs.
CREATE TABLE test_docs (id UUID PRIMARY KEY, cents BIGINT NOT NULL);
GRANT ALL ON test_docs TO service_role;
CREATE FUNCTION gl_verify_doc_test_doc(p_posting_id UUID) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_want BIGINT; v_got BIGINT;
BEGIN
  SELECT d.cents INTO v_want FROM gl_document_postings p JOIN test_docs d ON d.id = p.doc_id WHERE p.id = p_posting_id;
  SELECT sum(l.debit_cents) INTO v_got FROM gl_document_postings p JOIN gl_journal_lines l ON l.entry_id = p.entry_id WHERE p.id = p_posting_id;
  IF v_got IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'gl: test_doc entry is % cents, document is %', v_got, v_want USING ERRCODE = 'check_violation';
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION gl_verify_doc_test_doc(UUID) TO service_role;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES ('d0000000-0000-0000-0000-000000000001', 'Doc Test LLC', 'accrual', '2026-01-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES
  ('d1000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'Checking', 'asset'),
  ('d1000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000001', 'AP', 'liability'),
  ('d1000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'Repairs', 'expense');
INSERT INTO test_docs VALUES ('d2000000-0000-0000-0000-000000000001', 12345), ('d2000000-0000-0000-0000-000000000002', 500);
COMMIT;

-- Runs p_sql in a subtransaction, forcing the deferred checks, and asserts it fails with p_like.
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

SET ROLE service_role;
SELECT gl_post_document('d0000000-0000-0000-0000-000000000001', '2026-02-03', 'doc 1', 'test_doc', 'd2000000-0000-0000-0000-000000000001', 'post', 'tester',
  '[{"account_id":"d1000000-0000-0000-0000-000000000003","debit_cents":12345},{"account_id":"d1000000-0000-0000-0000-000000000002","credit_cents":12345}]');

SELECT pg_temp.must_fail('D2 a document event posts once',
  $q$SELECT gl_post_document('d0000000-0000-0000-0000-000000000001', '2026-02-03', 'again', 'test_doc', 'd2000000-0000-0000-0000-000000000001', 'post', 'tester',
  '[{"account_id":"d1000000-0000-0000-0000-000000000003","debit_cents":12345},{"account_id":"d1000000-0000-0000-0000-000000000002","credit_cents":12345}]')$q$, '%gl_document_postings_once%');
SELECT pg_temp.must_fail('D3 an entry that differs from its document by one cent',
  $q$SELECT gl_post_document('d0000000-0000-0000-0000-000000000001', '2026-02-03', 'wrong', 'test_doc', 'd2000000-0000-0000-0000-000000000002', 'post', 'tester',
  '[{"account_id":"d1000000-0000-0000-0000-000000000003","debit_cents":501},{"account_id":"d1000000-0000-0000-0000-000000000002","credit_cents":501}]')$q$, '%document is 500%');
SELECT pg_temp.must_fail('D3 a type with no verifier',
  $q$SELECT gl_post_document('d0000000-0000-0000-0000-000000000001', '2026-02-03', 'x', 'no_such_type', 'd2000000-0000-0000-0000-000000000002', 'post', 'tester',
  '[{"account_id":"d1000000-0000-0000-0000-000000000003","debit_cents":500},{"account_id":"d1000000-0000-0000-0000-000000000002","credit_cents":500}]')$q$, '%has no verifier%');
SELECT pg_temp.must_fail('D1 a document entry with no document',
  $q$WITH e AS (INSERT INTO gl_journal_entries (entity_id, entry_date, memo, source, posted_by) VALUES ('d0000000-0000-0000-0000-000000000001', '2026-02-03', 'loose', 'document', 'x') RETURNING id)
     SELECT id FROM e$q$, '%');
SELECT pg_temp.must_fail('D4 a document entry reversed by hand',
  $q$SELECT gl_reverse_entry(entry_id, '2026-02-04', 'by hand', 'tester') FROM gl_document_postings WHERE doc_id = 'd2000000-0000-0000-0000-000000000001'$q$, '%void the document instead%');
SELECT pg_temp.must_fail('D5 links are immutable', $q$UPDATE gl_document_postings SET posted_by = 'x'$q$, '%permission denied%');
SELECT pg_temp.must_fail('D7 start date is fixed after a document posts',
  $q$UPDATE gl_entities SET ledger_start_date = '2025-01-01' WHERE id = 'd0000000-0000-0000-0000-000000000001'$q$, '%has posted entries%');
SELECT pg_temp.must_fail('a void before the original date',
  $q$SELECT gl_void_document('test_doc', 'd2000000-0000-0000-0000-000000000001', 'post', 'void', '2026-02-01', 'v', 'tester')$q$, '%a void is dated%');
SELECT pg_temp.must_fail('D6 role needs the right account type',
  $q$INSERT INTO gl_account_roles VALUES ('d0000000-0000-0000-0000-000000000001', 'accounts_payable', 'd1000000-0000-0000-0000-000000000001', 'x')$q$, '%needs an liability account%');
INSERT INTO gl_account_roles VALUES ('d0000000-0000-0000-0000-000000000001', 'accounts_payable', 'd1000000-0000-0000-0000-000000000002', 'x');
SELECT pg_temp.must_fail('D6 a used role account is fixed',
  $q$DELETE FROM gl_account_roles WHERE entity_id = 'd0000000-0000-0000-0000-000000000001'$q$, '%can no longer change%');

-- D6: the role's account keeps the type it was chosen for, even before anything posts to it, and an account
-- whose balance one page keeps has no second keeper (their month-end checks could then never both agree).
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('d1000000-0000-0000-0000-000000000004', 'd0000000-0000-0000-0000-000000000001', 'Due to', 'liability'),
  ('d1000000-0000-0000-0000-000000000005', 'd0000000-0000-0000-0000-000000000001', 'Prepaid rent', 'liability'), ('d1000000-0000-0000-0000-000000000006', 'd0000000-0000-0000-0000-000000000001', 'Members', 'equity');
INSERT INTO gl_account_roles VALUES ('d0000000-0000-0000-0000-000000000001', 'due_to_affiliates', 'd1000000-0000-0000-0000-000000000004', 'x');
INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ('d0000000-0000-0000-0000-000000000001', 'prepaid_rent', 'd1000000-0000-0000-0000-000000000005', 'x');
SELECT pg_temp.must_fail('D6 a role account changes type', $q$UPDATE gl_accounts SET account_type = 'income' WHERE id = 'd1000000-0000-0000-0000-000000000004'$q$, '%chosen as the due to affiliates account%');
SELECT pg_temp.must_fail('D6 a tenant role account changes type', $q$UPDATE gl_accounts SET account_type = 'income' WHERE id = 'd1000000-0000-0000-0000-000000000005'$q$, '%chosen as the prepaid rent account%');
SELECT pg_temp.must_fail('D6 due to on the payables account',
  $q$UPDATE gl_account_roles SET account_id = 'd1000000-0000-0000-0000-000000000002' WHERE entity_id = 'd0000000-0000-0000-0000-000000000001' AND role = 'due_to_affiliates'$q$, '%already the accounts payable account%');
SELECT pg_temp.must_fail('D6 due to on the prepaid rent account',
  $q$UPDATE gl_account_roles SET account_id = 'd1000000-0000-0000-0000-000000000005' WHERE entity_id = 'd0000000-0000-0000-0000-000000000001' AND role = 'due_to_affiliates'$q$, '%already the prepaid rent account%');
SELECT pg_temp.must_fail('D6 prepaid rent on the due to account',
  $q$UPDATE gl_ar_accounts SET account_id = 'd1000000-0000-0000-0000-000000000004' WHERE entity_id = 'd0000000-0000-0000-0000-000000000001' AND role = 'prepaid_rent'$q$, '%already the due to affiliates account%');
-- One equity account may serve contributions and distributions, as in a small QuickBooks file.
INSERT INTO gl_account_roles VALUES ('d0000000-0000-0000-0000-000000000001', 'member_contributions', 'd1000000-0000-0000-0000-000000000006', 'x'), ('d0000000-0000-0000-0000-000000000001', 'member_distributions', 'd1000000-0000-0000-0000-000000000006', 'x');

SELECT gl_void_document('test_doc', 'd2000000-0000-0000-0000-000000000001', 'post', 'void', '2026-03-01', 'voided', 'tester');
SELECT pg_temp.must_fail('a document is voided once',
  $q$SELECT gl_void_document('test_doc', 'd2000000-0000-0000-0000-000000000001', 'post', 'void#2', '2026-03-02', 'v', 'tester')$q$, '%');
DO $$
BEGIN
  IF gl_account_balance('d0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000003', '2026-02-28') <> 12345
     OR gl_account_balance('d0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000003', '2026-03-31') <> 0
     OR (SELECT count(*) FROM gl_account_months('d0000000-0000-0000-0000-000000000001', '2026-01-01', '2026-12-31')) <> 4 THEN
    RAISE EXCEPTION 'balances after posting and voiding are wrong';
  END IF;
  RAISE NOTICE 'books_documents: all checks passed';
END $$;
RESET ROLE;
