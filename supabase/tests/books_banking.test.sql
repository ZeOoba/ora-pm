-- 0046: bank accounts, statement lines, matching, reconciliation. As service_role (scripts/verify-gl-sql.sh).
\set ON_ERROR_STOP on
SET client_min_messages = notice;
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
CREATE OR REPLACE FUNCTION pg_temp.eq(p_label TEXT, p_got TEXT, p_want TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'wrong: % is %, expected %', p_label, p_got, p_want; END IF;
END $$;
-- Short ids: bk('e',1) is a fixed uuid.
CREATE OR REPLACE FUNCTION pg_temp.bk(k TEXT, n INT) RETURNS UUID LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('b4' || rpad(encode(convert_to(k, 'UTF8'), 'hex'), 6, '0') || '-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.imp(p_rows JSONB) RETURNS UUID LANGUAGE sql AS $$
  SELECT bank_import_statement(pg_temp.bk('ba', 1), 'statement.csv', 'csv', repeat('a', 64), p_rows,
    (SELECT count(*) FROM bank_transactions WHERE bank_account_id = pg_temp.bk('ba', 1) AND removed_at IS NULL), NULL, NULL, NULL, 'tester') $$;
CREATE OR REPLACE FUNCTION pg_temp.txn(p_date DATE, p_cents BIGINT, p_occ INT DEFAULT 1) RETURNS UUID LANGUAGE sql AS $$
  SELECT id FROM bank_transactions WHERE bank_account_id = pg_temp.bk('ba', 1) AND posted_date = p_date AND amount_cents = p_cents AND occurrence = p_occ AND removed_at IS NULL $$;
CREATE OR REPLACE FUNCTION pg_temp.jl(p_memo TEXT, p_acct UUID) RETURNS UUID LANGUAGE sql AS $$
  SELECT l.id FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE e.memo = p_memo AND l.account_id = p_acct $$;
CREATE OR REPLACE FUNCTION pg_temp.entry(p_date DATE, p_memo TEXT, p_acct UUID, p_net BIGINT, p_other UUID) RETURNS UUID LANGUAGE sql AS $$
  SELECT gl_post_entry(pg_temp.bk('e', 1), p_date, p_memo, 'manual', 'tester', jsonb_build_array(
    jsonb_build_object('account_id', p_acct, 'debit_cents', greatest(p_net, 0), 'credit_cents', greatest(-p_net, 0)),
    jsonb_build_object('account_id', p_other, 'debit_cents', greatest(-p_net, 0), 'credit_cents', greatest(p_net, 0)))) $$;
CREATE OR REPLACE FUNCTION pg_temp.m(p JSONB) RETURNS UUID LANGUAGE sql AS $$ SELECT (bank_apply_matches(pg_temp.bk('ba', 1), jsonb_build_array(p), FALSE, 'tester'))[1] $$;

SET ROLE service_role;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES
  (pg_temp.bk('e', 1), 'Bank Test LLC', 'accrual', '2026-07-01'), (pg_temp.bk('e', 2), 'Other Bank Test LLC', 'cash', '2026-07-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES
  (pg_temp.bk('a', 1), pg_temp.bk('e', 1), 'Checking', 'asset', 'BANK'),
  (pg_temp.bk('a', 2), pg_temp.bk('e', 1), 'Undeposited Funds', 'asset', 'OCASSET'),
  (pg_temp.bk('a', 3), pg_temp.bk('e', 1), 'Accounts Receivable', 'asset', 'AR'),
  (pg_temp.bk('a', 4), pg_temp.bk('e', 1), 'Mortgage', 'liability', 'LTLIAB'),
  (pg_temp.bk('a', 5), pg_temp.bk('e', 1), 'Interest Expense', 'expense', 'EXP'),
  (pg_temp.bk('a', 6), pg_temp.bk('e', 1), 'Tax Escrow', 'asset', 'OASSET'),
  (pg_temp.bk('a', 7), pg_temp.bk('e', 1), 'Equity', 'equity', 'EQUITY'),
  (pg_temp.bk('a', 8), pg_temp.bk('e', 1), 'Repairs', 'expense', 'EXP'),
  (pg_temp.bk('a', 9), pg_temp.bk('e', 1), 'Savings', 'asset', 'BANK'),
  (pg_temp.bk('a', 10), pg_temp.bk('e', 1), 'Payables', 'liability', 'AP'),
  (pg_temp.bk('a', 11), pg_temp.bk('e', 1), 'Bank Fees', 'expense', 'EXP'),
  (pg_temp.bk('a', 21), pg_temp.bk('e', 2), 'Checking', 'asset', 'BANK');
INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES
  (pg_temp.bk('e', 1), 'undeposited_funds', pg_temp.bk('a', 2), 't'), (pg_temp.bk('e', 1), 'ar', pg_temp.bk('a', 3), 't');
INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES (pg_temp.bk('e', 1), 'accounts_payable', pg_temp.bk('a', 10), 't');

-- The books start at 9,200.00: the bank says 10,000.00 and an 800.00 check is outstanding. 500.00 is undeposited.
SELECT gl_post_opening_balance(pg_temp.bk('e', 1), '2026-07-01', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.bk('a', 1), 'debit_cents', 920000), jsonb_build_object('account_id', pg_temp.bk('a', 2), 'debit_cents', 50000),
  jsonb_build_object('account_id', pg_temp.bk('a', 7), 'credit_cents', 970000)), 'tester');

-- ── K1 ──
SELECT pg_temp.must_fail('K1 a full account number', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'Operating', '123456789', '2026-06-30', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 1)), '%bank_accounts_last4_check%');
SELECT pg_temp.must_fail('K1 a full account number in the name', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'Operating 000123456789', '6789', '2026-06-30', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 1)), '%bank_accounts_name_check%');
SELECT pg_temp.must_fail('K1 a liability account', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'X', '1111', '2026-06-30', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 4)), '%needs an asset account%');
SELECT pg_temp.must_fail('K1 another company''s account', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'X', '1111', '2026-06-30', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 21)), '%needs an asset account%');
SELECT pg_temp.must_fail('K1 Undeposited Funds is not a bank', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'X', '1111', '2026-06-30', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 2)), '%something other than bank money%');
SELECT pg_temp.must_fail('K1 a start before the ledger', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'X', '1111', '2026-06-29', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 1)), '%starting statement date%');
INSERT INTO bank_accounts (id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES
  (pg_temp.bk('ba', 1), pg_temp.bk('e', 1), pg_temp.bk('a', 1), 'Operating', '4321', '2026-06-30', 1000000, 'tester');
SELECT pg_temp.must_fail('K1 one bank account per ledger account', format($q$INSERT INTO bank_accounts (entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (%L, %L, 'X', '1111', '2026-06-30', 0, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 1)), '%bank_accounts_account_once%');
SELECT pg_temp.eq('starting difference before listing the check', (SELECT starting_difference_cents::text FROM bank_statement_summary(pg_temp.bk('ba', 1), '2026-07-31', NULL)), '-80000');
INSERT INTO bank_opening_items (id, bank_account_id, item_date, description, check_number, amount_cents, created_by) VALUES
  (pg_temp.bk('oi', 1), pg_temp.bk('ba', 1), '2026-06-28', 'Check 1001 Volt Electric', '1001', -80000, 'tester');
SELECT pg_temp.eq('starting difference', (SELECT starting_difference_cents::text FROM bank_statement_summary(pg_temp.bk('ba', 1), '2026-07-31', NULL)), '0');
SELECT pg_temp.must_fail('a starting item after the start', format($q$INSERT INTO bank_opening_items (bank_account_id, item_date, description, amount_cents, created_by) VALUES (%L, '2026-07-02', 'x', 1, 't')$q$, pg_temp.bk('ba', 1)), '%on or before%');

-- ── Books for July ──
SELECT pg_temp.entry('2026-07-02', 'Rent A', pg_temp.bk('a', 2), 250000, pg_temp.bk('a', 3));
SELECT pg_temp.entry('2026-07-03', 'Rent B', pg_temp.bk('a', 2), 310000, pg_temp.bk('a', 3));
SELECT pg_temp.entry('2026-07-05', 'Check 1002 Greenleaf', pg_temp.bk('a', 1), -45000, pg_temp.bk('a', 8));
SELECT pg_temp.entry('2026-07-29', 'Check 1003 Summit Roofing', pg_temp.bk('a', 1), -123400, pg_temp.bk('a', 8));
SELECT pg_temp.entry('2026-07-10', 'Check 1004 typo', pg_temp.bk('a', 1), -99900, pg_temp.bk('a', 8));
SELECT gl_reverse_entry((SELECT id FROM gl_journal_entries WHERE memo = 'Check 1004 typo'), '2026-07-11', 'Void 1004', 'tester');

-- ── K2 ──
SELECT pg_temp.imp('[{"posted_date":"2026-07-06","amount_cents":610000,"description":"DEPOSIT"},{"posted_date":"2026-07-08","amount_cents":-80000,"description":"CHECK 1001","check_number":"1001"},
  {"posted_date":"2026-07-09","amount_cents":-45000,"description":"CHECK 1002","check_number":"1002"},{"posted_date":"2026-07-15","amount_cents":-750000,"description":"LOAN PMT"},
  {"posted_date":"2026-07-20","amount_cents":-1500,"description":"WIRE FEE"},{"posted_date":"2026-07-20","amount_cents":-1500,"description":"WIRE FEE"}]') AS import1 \gset
SELECT pg_temp.eq('two identical fees are two lines', (SELECT max(occurrence)::text FROM bank_transactions WHERE import_id = :'import1'), '2');
SELECT pg_temp.must_fail('K2 a stale preview', format($q$SELECT bank_import_statement(%L, 'f.csv', 'csv', repeat('a', 64), '[{"posted_date":"2026-07-21","amount_cents":5,"description":"x"}]', 0, NULL, NULL, NULL, 't')$q$, pg_temp.bk('ba', 1)), '%preview again%');
SELECT pg_temp.must_fail('K2 the same line inserted directly', format($q$INSERT INTO bank_transactions (bank_account_id, import_id, posted_date, amount_cents, description) VALUES (%L, %L, '2026-07-06', 610000, 'DEPOSIT')$q$, pg_temp.bk('ba', 1), :'import1'), '%bank_transactions_once%');
SELECT pg_temp.must_fail('K2 a line edited', format($q$UPDATE bank_transactions SET amount_cents = 1 WHERE id = %L$q$, pg_temp.txn('2026-07-06', 610000)), '%cannot be edited%');
SELECT pg_temp.must_fail('K2 a line deleted', format($q$DELETE FROM bank_transactions WHERE id = %L$q$, pg_temp.txn('2026-07-06', 610000)), '%permission denied%');
SELECT pg_temp.must_fail('K2 a line before the start', $q$SELECT pg_temp.imp('[{"posted_date":"2026-06-30","amount_cents":5,"description":"x"}]')$q$, '%dated after%');
SELECT pg_temp.must_fail('K2 a line in the future', $q$SELECT pg_temp.imp('[{"posted_date":"2099-01-01","amount_cents":5,"description":"x"}]')$q$, '%not in the future%');
SELECT pg_temp.must_fail('K1 an account number in a description', $q$SELECT pg_temp.imp('[{"posted_date":"2026-07-21","amount_cents":5,"description":"XFER 000123456789"}]')$q$, '%bank_transactions_text%');

-- ── K3 ──
SELECT pg_temp.must_fail('K3 sides differ by a cent', format($q$WITH m AS (SELECT 1) SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'journal_line_ids', jsonb_build_array(%L)))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.jl('Check 1002 Greenleaf', pg_temp.bk('a', 1))), '%they must be equal%');
SELECT pg_temp.must_fail('K3 a ledger line on another account', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'journal_line_ids', jsonb_build_array(%L)))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.jl('Rent A', pg_temp.bk('a', 2))), '%ledger lines on its own bank account%');
SELECT pg_temp.must_fail('K3 a ledger line that does not exist', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'journal_line_ids', jsonb_build_array(gen_random_uuid())))$q$, pg_temp.txn('2026-07-20', -1500)), '%ledger line not found%');
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-07-08', -80000)), 'opening_item_ids', jsonb_build_array(pg_temp.bk('oi', 1)))) AS m1 \gset
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-07-09', -45000)), 'journal_line_ids', jsonb_build_array(pg_temp.jl('Check 1002 Greenleaf', pg_temp.bk('a', 1))))) AS m2 \gset
SELECT pg_temp.must_fail('K3 a line matched twice', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'journal_line_ids', jsonb_build_array(%L)))$q$, pg_temp.txn('2026-07-09', -45000), pg_temp.jl('Check 1002 Greenleaf', pg_temp.bk('a', 1))), '%already matched%');
SELECT pg_temp.must_fail('K3 a match line added later', format($q$INSERT INTO bank_match_lines (match_id, journal_line_id) VALUES (%L, %L)$q$, :'m2', pg_temp.jl('Check 1003 Summit Roofing', pg_temp.bk('a', 1))), '%cannot be edited%');
SELECT pg_temp.must_fail('K3 half an undo', format($q$UPDATE bank_match_lines SET live = FALSE WHERE match_id = %L$q$, :'m2'), '%undone together%');
SELECT pg_temp.must_fail('K3 the other half', format($q$UPDATE bank_matches SET undone_at = now(), undone_by = 'x', undone_reason = 'x' WHERE id = %L$q$, :'m2'), '%undone together%');
SELECT pg_temp.must_fail('K2 an import with matched lines removed', format($q$SELECT bank_remove_import(%L, 'wrong file', 't')$q$, :'import1'), '%undo its match before removing%');

-- ── K4: a 6,100.00 deposit of Rent A, Rent B and 500.00 of the payments undeposited at the start ──
CREATE TEMP TABLE dep AS SELECT jsonb_build_array(
  jsonb_build_object('journal_line_id', pg_temp.jl('Rent A', pg_temp.bk('a', 2)), 'amount_cents', 250000),
  jsonb_build_object('journal_line_id', pg_temp.jl('Rent B', pg_temp.bk('a', 2)), 'amount_cents', 310000),
  jsonb_build_object('journal_line_id', (SELECT l.id FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE e.source = 'opening_balance' AND l.account_id = pg_temp.bk('a', 2)), 'amount_cents', 50000)) AS s;
SELECT pg_temp.must_fail('K4 a deposit that does not add up', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'sources', (SELECT s - 0 FROM dep)))$q$, pg_temp.txn('2026-07-06', 610000)), '%do not add up%off by 2500.00%');
SELECT pg_temp.must_fail('K4 part of a payment', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'sources', (SELECT jsonb_set(s, '{0,amount_cents}', '249999') FROM dep), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', -1))))$q$, pg_temp.txn('2026-07-06', 610000), pg_temp.bk('a', 11)), '%in full, not in part%');
SELECT pg_temp.must_fail('K4 a ledger line that is not undeposited', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'sources', jsonb_build_array(jsonb_build_object('journal_line_id', %L, 'amount_cents', 250000)), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', -360000))))$q$, pg_temp.txn('2026-07-06', 610000), (SELECT l.id FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE e.memo = 'Rent A' AND l.account_id = pg_temp.bk('a', 3)), pg_temp.bk('a', 11)), '%undeposited payments can go in a deposit%');
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-07-06', 610000)), 'sources', (SELECT s FROM dep))) AS mdep \gset
SELECT pg_temp.eq('Undeposited Funds after the deposit', gl_account_balance(pg_temp.bk('e', 1), pg_temp.bk('a', 2), '2026-07-31')::text, '0');
SELECT pg_temp.eq('open items after the deposit', (SELECT count(*)::text FROM bank_open_items(pg_temp.bk('ba', 1)) WHERE source = 'undeposited'), '0');
SELECT pg_temp.must_fail('K4 a payment deposited twice', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'sources', jsonb_build_array(jsonb_build_object('journal_line_id', %L, 'amount_cents', 250000)), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', 251500))))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.jl('Rent A', pg_temp.bk('a', 2)), pg_temp.bk('a', 11)), '%already in another deposit%');
SELECT pg_temp.must_fail('K4 the deposit entry reversed by hand', $q$SELECT gl_reverse_entry(entry_id, '2026-07-06', 'x', 't') FROM gl_document_postings WHERE doc_type = 'bank_item' LIMIT 1$q$, '%void the document instead%');
SELECT pg_temp.must_fail('K4 the document voided without its match', $q$SELECT gl_void_document('bank_item', doc_id, 'post', 'void', '2026-07-06', 'x', 't') FROM gl_document_postings WHERE doc_type = 'bank_item' LIMIT 1$q$, '%undo the bank match%');
SELECT pg_temp.must_fail('K4 a posted item edited', $q$UPDATE bank_items SET memo = 'x'$q$, '%cannot be edited%');
SELECT pg_temp.must_fail('K4 a hand-made bank_item posting', format($q$SELECT gl_post_document(%L, '2026-07-06', 'x', 'bank_item', gen_random_uuid(), 'post', 't', '[{"account_id":"%s","debit_cents":5},{"account_id":"%s","credit_cents":5}]')$q$, pg_temp.bk('e', 1), pg_temp.bk('a', 1), pg_temp.bk('a', 7)), '%no matching bank item%');
SELECT pg_temp.must_fail('K4 a bank item with no entry', format($q$INSERT INTO bank_items (entity_id, bank_account_id, bank_transaction_id, kind, entry_date, memo, amount_cents, posted_by) VALUES (%L, %L, %L, 'posting', '2026-07-20', 'x', 1, 't')$q$, pg_temp.bk('e', 1), pg_temp.bk('ba', 1), pg_temp.txn('2026-07-20', -1500)), '%must post to the ledger%');

-- ── K5, and a loan payment split ──
SELECT pg_temp.must_fail('K5 posting to receivables', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', 1500))))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.bk('a', 3)), '%kept by its own page%');
SELECT pg_temp.must_fail('K5 posting to payables', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', 1500))))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.bk('a', 10)), '%kept by its own page%');
SELECT pg_temp.must_fail('K4 the same bank account on both sides', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', 1500))))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.bk('a', 1)), '%cannot be the same bank account%');
SELECT pg_temp.must_fail('K4 another company''s account', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', 1500))))$q$, pg_temp.txn('2026-07-20', -1500), pg_temp.bk('a', 21)), '%this company''s chart%');
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-07-15', -750000)), 'memo', 'July loan payment', 'lines', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.bk('a', 4), 'net_cents', 210033), jsonb_build_object('account_id', pg_temp.bk('a', 5), 'net_cents', 439967),
  jsonb_build_object('account_id', pg_temp.bk('a', 6), 'net_cents', 100000)))) AS mloan \gset
SELECT pg_temp.eq('principal', gl_account_balance(pg_temp.bk('e', 1), pg_temp.bk('a', 4), '2026-07-31')::text, '210033');
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-07-20', -1500)), 'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.bk('a', 11), 'net_cents', 1500)))) AS mfee \gset

-- ── K6 ──
SELECT pg_temp.eq('close check before any statement', (SELECT ok::text || '|' || coalesce(difference_cents::text, 'null') FROM close_check_bank(pg_temp.bk('e', 1), '2026-07-31')), 'false|null');
SELECT bank_save_statement(pg_temp.bk('ba', 1), '2026-07-31', 732000, 'tester') AS rec7 \gset
SELECT pg_temp.must_fail('K6 an unmatched bank line', format($q$SELECT bank_freeze_reconciliation(%L, 732000, 't')$q$, :'rec7'), '%1 bank lines%not matched yet%');
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-07-20', -1500, 2)), 'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.bk('a', 11), 'net_cents', 1500)))) AS mfee2 \gset
SELECT bank_save_statement(pg_temp.bk('ba', 1), '2026-07-31', 732001, 'tester');
SELECT pg_temp.must_fail('K6 one cent off', format($q$SELECT bank_freeze_reconciliation(%L, 732001, 't')$q$, :'rec7'), '%7320.00, but the statement says 7320.01%');
SELECT pg_temp.must_fail('K6 frozen by direct SQL while off', format($q$UPDATE bank_reconciliations SET status = 'frozen', frozen_by = 'x', closing_balance_cents = 732000 WHERE id = %L$q$, :'rec7'), '%but the statement says%');
SELECT bank_save_statement(pg_temp.bk('ba', 1), '2026-07-31', 732000, 'tester');
SELECT pg_temp.must_fail('K6 born frozen', format($q$INSERT INTO bank_reconciliations (bank_account_id, statement_date, closing_balance_cents, status, saved_by) VALUES (%L, '2026-07-30', 1, 'frozen', 't')$q$, pg_temp.bk('ba', 1)), '%starts open%');
SELECT pg_temp.eq('agreed but not finished', (SELECT ok::text || '|' || difference_cents || '|' || (detail LIKE '%not finished%') FROM close_check_bank(pg_temp.bk('e', 1), '2026-07-31')), 'false|0|true');
SELECT bank_freeze_reconciliation(:'rec7', 732000, 'tester');
SELECT pg_temp.eq('outstanding check listed; void 1004 cancels itself', (SELECT string_agg(o.kind || ' ' || o.amount_cents, ',') FROM bank_outstanding(pg_temp.bk('ba', 1), '2026-07-31') o), 'outstanding_check -123400');
SELECT pg_temp.eq('month end', (SELECT reconciled || '|' || statement_balance_cents || '|' || book_balance_cents || '|' || outstanding_checks_cents || '|' || unexplained_cents FROM bank_month_end(pg_temp.bk('e', 1), '2026-07-31')), 'true|732000|608600|-123400|0');
SELECT pg_temp.eq('close check passes', (SELECT ok::text || '|' || difference_cents FROM close_check_bank(pg_temp.bk('e', 1), '2026-07-31')), 'true|0');
SELECT pg_temp.must_fail('K6 a frozen reconciliation edited', format($q$UPDATE bank_reconciliations SET closing_balance_cents = 1 WHERE id = %L$q$, :'rec7'), '%reopen it to change it%');
SELECT pg_temp.must_fail('K6 a frozen reconciliation deleted', format($q$DELETE FROM bank_reconciliations WHERE id = %L$q$, :'rec7'), '%is kept%');
SELECT pg_temp.must_fail('K6 a match undone under it', format($q$SELECT bank_undo_match(%L, 'oops', 't')$q$, :'m2'), '%reopen that reconciliation first%');
SELECT pg_temp.must_fail('K6 a line imported under it', $q$SELECT pg_temp.imp('[{"posted_date":"2026-07-31","amount_cents":5,"description":"late"}]')$q$, '%reopen that reconciliation first%');
SELECT pg_temp.must_fail('K6 the starting balance changed under it', format($q$UPDATE bank_accounts SET opening_balance_cents = 5 WHERE id = %L$q$, pg_temp.bk('ba', 1)), '%starting balance cannot change%');
SELECT pg_temp.must_fail('K6 a starting item removed under it', format($q$DELETE FROM bank_opening_items WHERE id = %L$q$, pg_temp.bk('oi', 1)), '%cannot change%');
SELECT pg_temp.must_fail('K6 reopened with no reason', format($q$SELECT bank_reopen_reconciliation(%L, ' ', 't')$q$, :'rec7'), '%give a reason%');

-- August: the outstanding check clears, a payment comes back, and one check clears in two pieces over the month end.
SELECT pg_temp.entry('2026-08-10', 'Return A', pg_temp.bk('a', 2), -250000, pg_temp.bk('a', 3));
SELECT pg_temp.entry('2026-08-30', 'Split transfer', pg_temp.bk('a', 1), -500000, pg_temp.bk('a', 7));
SELECT pg_temp.imp('[{"posted_date":"2026-08-03","amount_cents":-123400,"description":"CHECK 1003"},{"posted_date":"2026-08-10","amount_cents":-250000,"description":"RETURNED ITEM"},
  {"posted_date":"2026-08-31","amount_cents":-300000,"description":"XFER 1"},{"posted_date":"2026-09-01","amount_cents":-200000,"description":"XFER 2"},{"posted_date":"2026-08-31","amount_cents":77,"description":"INTEREST"}]') AS import2 \gset
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-08-03', -123400)), 'journal_line_ids', jsonb_build_array(pg_temp.jl('Check 1003 Summit Roofing', pg_temp.bk('a', 1)))));
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-08-10', -250000)), 'sources', jsonb_build_array(jsonb_build_object('journal_line_id', pg_temp.jl('Return A', pg_temp.bk('a', 2)), 'amount_cents', -250000))));
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-08-31', -300000), pg_temp.txn('2026-09-01', -200000)), 'journal_line_ids', jsonb_build_array(pg_temp.jl('Split transfer', pg_temp.bk('a', 1)))));
SELECT pg_temp.eq('part of the transfer is outstanding, interest is unmatched', (SELECT string_agg(o.kind || ' ' || o.amount_cents, ',' ORDER BY o.kind) FROM bank_outstanding(pg_temp.bk('ba', 1), '2026-08-31') o), 'outstanding_check -200000,unmatched_bank_line 77');
SELECT pg_temp.eq('July''s list is unchanged by August', (SELECT string_agg(o.kind || ' ' || o.amount_cents, ',') FROM bank_outstanding(pg_temp.bk('ba', 1), '2026-07-31') o), 'outstanding_check -123400');

-- August is locked before the interest is posted: it posts September 1 and August still reconciles, listing it.
SELECT gl_lock_period(pg_temp.bk('e', 1), '2026-08-01', 'tester');
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-08-31', 77)), 'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.bk('a', 7), 'net_cents', -77)))) AS mint \gset
SELECT pg_temp.eq('posted in the open month', (SELECT entry_date::text FROM bank_items ORDER BY posted_at DESC, entry_date DESC LIMIT 1), '2026-09-01');
SELECT pg_temp.eq('recorded later', (SELECT recorded_later_cents || '|' || unmatched_count FROM bank_month_end(pg_temp.bk('e', 1), '2026-08-31')), '77|0');
SELECT bank_save_statement(pg_temp.bk('ba', 1), '2026-08-31', 58677, 'tester') AS rec8 \gset
SELECT bank_freeze_reconciliation(:'rec8', 58677, 'tester');
SELECT pg_temp.must_fail('K6 a locked month reopened', format($q$SELECT bank_reopen_reconciliation(%L, 'fix', 't')$q$, :'rec8'), '%August 2026 is locked%');
SELECT pg_temp.must_fail('K6 an earlier one reopened first', format($q$SELECT bank_reopen_reconciliation(%L, 'fix', 't')$q$, :'rec7'), '%reopen the later reconciliation%');
SELECT pg_temp.must_fail('K6 the log edited', $q$UPDATE bank_reconciliation_log SET acted_by = 'x'$q$, '%permission denied%');

-- September: finish, reopen with a reason, undo a posting, then finish again.
SELECT bank_save_statement(pg_temp.bk('ba', 1), '2026-09-30', -141323, 'tester') AS rec9 \gset
SELECT bank_freeze_reconciliation(:'rec9', -141323, 'tester');
SELECT bank_reopen_reconciliation(:'rec9', 'wrong account on a fee', 'tester');
SELECT pg_temp.eq('freeze and reopen are logged', (SELECT string_agg(action || coalesce(':' || reason, ''), ',' ORDER BY acted_at) FROM bank_reconciliation_log WHERE reconciliation_id = :'rec9'), 'frozen,reopened:wrong account on a fee');
SELECT pg_temp.imp('[{"posted_date":"2026-09-10","amount_cents":-2500,"description":"SERVICE CHARGE"},{"posted_date":"2026-09-11","amount_cents":-700,"description":"SERVICE CHARGE"}]') AS import3 \gset
SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(pg_temp.txn('2026-09-10', -2500)), 'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.bk('a', 8), 'net_cents', 2500)))) AS mfee3 \gset
SELECT bank_undo_match(:'mfee3', 'wrong account', 'tester');
SELECT pg_temp.eq('the undone posting nets to zero', gl_account_balance(pg_temp.bk('e', 1), pg_temp.bk('a', 8), '2026-09-30')::text, (45000 + 123400)::text);
SELECT pg_temp.eq('and leaves nothing outstanding', (SELECT string_agg(o.kind || ' ' || o.amount_cents, ',' ORDER BY o.amount_cents) FROM bank_outstanding(pg_temp.bk('ba', 1), '2026-09-30') o), 'unmatched_bank_line -2500,unmatched_bank_line -700');
SELECT pg_temp.must_fail('undone twice', format($q$SELECT bank_undo_match(%L, 'x', 't')$q$, :'mfee3'), '%already undone%');
SELECT pg_temp.eq('lines removed', bank_remove_import(:'import3', 'wrong month', 'tester')::text, '2');
SELECT pg_temp.must_fail('a removed line matched', format($q$SELECT pg_temp.m(jsonb_build_object('transaction_ids', jsonb_build_array(%L), 'lines', jsonb_build_array(jsonb_build_object('account_id', %L, 'net_cents', 700))))$q$, (SELECT id FROM bank_transactions WHERE import_id = :'import3' AND amount_cents = -700), pg_temp.bk('a', 11)), '%its own bank account only%');
SELECT pg_temp.imp('[{"posted_date":"2026-09-10","amount_cents":-2500,"description":"SERVICE CHARGE"}]') AS import4 \gset
SELECT pg_temp.eq('and the line is back once', (SELECT count(*)::text FROM bank_transactions WHERE posted_date = '2026-09-10' AND removed_at IS NULL AND bank_account_id = pg_temp.bk('ba', 1)), '1');

-- Two ledger lines that cancel (a stale check written off by hand) leave the outstanding list together.
SELECT pg_temp.entry('2026-09-12', 'Check 1009 stale', pg_temp.bk('a', 1), -4000, pg_temp.bk('a', 8));
SELECT pg_temp.entry('2026-09-20', 'Write off 1009', pg_temp.bk('a', 1), 4000, pg_temp.bk('a', 8));
SELECT pg_temp.must_fail('an offset of one line', format($q$SELECT pg_temp.m(jsonb_build_object('journal_line_ids', jsonb_build_array(%L)))$q$, pg_temp.jl('Check 1009 stale', pg_temp.bk('a', 1))), '%must be equal%');
SELECT pg_temp.m(jsonb_build_object('journal_line_ids', jsonb_build_array(pg_temp.jl('Check 1009 stale', pg_temp.bk('a', 1)), pg_temp.jl('Write off 1009', pg_temp.bk('a', 1)))));
SELECT pg_temp.eq('offset pair not listed', (SELECT count(*)::text FROM bank_outstanding(pg_temp.bk('ba', 1), '2026-09-30') WHERE kind <> 'unmatched_bank_line'), '0');
SELECT pg_temp.eq('but the check was outstanding in between', (SELECT string_agg(kind || ' ' || amount_cents, ',') FROM bank_outstanding(pg_temp.bk('ba', 1), '2026-09-15') WHERE kind <> 'unmatched_bank_line'), 'outstanding_check -4000');

-- ── Close check ──
SELECT pg_temp.entry('2026-09-05', 'Move to savings', pg_temp.bk('a', 9), 100, pg_temp.bk('a', 7));
SELECT pg_temp.eq('an unregistered bank account fails the close', (SELECT ok::text || '|' || (detail LIKE '%Savings has activity%') FROM close_check_bank(pg_temp.bk('e', 1), '2026-09-30')), 'false|true');
SELECT pg_temp.eq('a company with no activity', (SELECT coalesce(ok::text, 'null') FROM close_check_bank(pg_temp.bk('e', 2), '2026-09-30')), 'null');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES (pg_temp.bk('a', 22), pg_temp.bk('e', 2), 'Cash drawer', 'asset'), (pg_temp.bk('a', 23), pg_temp.bk('e', 2), 'Owner', 'equity');
SELECT gl_post_entry(pg_temp.bk('e', 2), '2026-09-05', 'x', 'manual', 't', jsonb_build_array(jsonb_build_object('account_id', pg_temp.bk('a', 22), 'debit_cents', 5), jsonb_build_object('account_id', pg_temp.bk('a', 23), 'credit_cents', 5)));
SELECT pg_temp.eq('entries but no bank account is not a pass', (SELECT ok::text FROM close_check_bank(pg_temp.bk('e', 2), '2026-09-30')), 'false');

-- ── K7 ──
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_temp.must_fail('K7 a write from an old snapshot', format($q$SELECT bank_lock_account(%L)$q$, pg_temp.bk('ba', 1)), '%READ COMMITTED%');
ROLLBACK;

-- ── K8: nothing the close check reads can change while a close holds the company row ──
DO $$
DECLARE t TEXT; v TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_accounts', 'bank_opening_items', 'bank_transactions', 'bank_matches', 'bank_match_lines', 'bank_reconciliations'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t::regclass AND contype = 'f' AND confrelid = 'gl_entities'::regclass) THEN
      RAISE EXCEPTION 'wrong: % has no foreign key to gl_entities', t;
    END IF;
    EXECUTE format('SELECT string_agg(DISTINCT x.entity_id::text, '','') FROM %I x WHERE x.entity_id IS DISTINCT FROM $1', t) INTO v USING pg_temp.bk('e', 1);
    IF v IS NOT NULL THEN RAISE EXCEPTION 'wrong: % names another company: %', t, v; END IF;
  END LOOP;
  IF (SELECT provolatile FROM pg_proc WHERE oid = 'close_check_bank(uuid, date)'::regprocedure) <> 's' THEN RAISE EXCEPTION 'wrong: close_check_bank is not STABLE'; END IF;
END $$;
-- A row locked by this transaction carries its id in xmax.
CREATE OR REPLACE FUNCTION pg_temp.locks_company(p_label TEXT, p_sql TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  IF (SELECT xmax::text FROM gl_entities WHERE id = pg_temp.bk('e', 1)) <> (pg_current_xact_id()::xid)::text THEN RAISE EXCEPTION 'wrong: % does not hold the company row', p_label; END IF;
END $$;
SELECT pg_temp.locks_company('saving a balance', format($q$UPDATE bank_reconciliations SET closing_balance_cents = closing_balance_cents WHERE id = %L$q$, :'rec9'));
SELECT pg_temp.locks_company('making an account inactive', format($q$UPDATE bank_accounts SET is_active = TRUE WHERE id = %L$q$, pg_temp.bk('ba', 1)));
SELECT pg_temp.locks_company('removing a line', format($q$SELECT bank_remove_import(%L, 'again', 't')$q$, :'import4'));

-- ── Random activity: the outstanding list always explains book minus bank, on every day ──
DO $$
DECLARE
  v_ba UUID := pg_temp.bk('ba', 9); v_e UUID := pg_temp.bk('e', 9); v_a UUID := pg_temp.bk('a', 91); v_x UUID := pg_temp.bk('a', 92);
  v_imp UUID; v_ids UUID[]; v_line UUID; v_net BIGINT; v_d DATE; v_split BIGINT; r RECORD; i INT; v_book BIGINT; v_bank BIGINT; v_sum BIGINT; v_checked INT := 0;
BEGIN
  PERFORM setseed(0.42);
  INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES (v_e, 'Random Bank LLC', 'accrual', '2026-07-01');
  INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES (v_a, v_e, 'Checking', 'asset'), (v_x, v_e, 'Other', 'expense');
  INSERT INTO bank_accounts (id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (v_ba, v_e, v_a, 'Random', '0009', '2026-06-30', 0, 't');
  FOR i IN 1..120 LOOP
    v_net := (floor(random() * 20000) - 10000)::bigint; IF v_net = 0 THEN v_net := 7; END IF;
    v_d := DATE '2026-07-01' + floor(random() * 90)::int;
    PERFORM gl_post_entry(v_e, v_d, 'r' || i, 'manual', 't', jsonb_build_array(
      jsonb_build_object('account_id', v_a, 'debit_cents', greatest(v_net, 0), 'credit_cents', greatest(-v_net, 0)), jsonb_build_object('account_id', v_x, 'debit_cents', greatest(-v_net, 0), 'credit_cents', greatest(v_net, 0))));
    SELECT l.id INTO v_line FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE e.entity_id = v_e AND e.memo = 'r' || i AND l.account_id = v_a;
    IF random() < 0.15 THEN
      PERFORM gl_reverse_entry((SELECT entry_id FROM gl_journal_lines WHERE id = v_line), v_d + 5, 'rev', 't');
      CONTINUE WHEN random() < 0.5;  -- never reached the bank; the other half cleared and stays reversed
    END IF;
    CONTINUE WHEN random() < 0.2;  -- outstanding
    v_split := CASE WHEN random() < 0.3 AND abs(v_net) > 10 THEN v_net / 3 ELSE 0 END;
    v_imp := bank_import_statement(v_ba, 'r.csv', 'csv', repeat('b', 64),
      CASE WHEN v_split = 0 THEN jsonb_build_array(jsonb_build_object('posted_date', greatest(v_d + floor(random() * 20)::int - 4, DATE '2026-07-01'), 'amount_cents', v_net, 'description', 'r' || i))
           ELSE jsonb_build_array(jsonb_build_object('posted_date', v_d + floor(random() * 20)::int, 'amount_cents', v_split, 'description', 'r' || i), jsonb_build_object('posted_date', v_d + floor(random() * 40)::int, 'amount_cents', v_net - v_split, 'description', 'r' || i)) END,
      (SELECT count(*) FROM bank_transactions WHERE bank_account_id = v_ba), NULL, NULL, NULL, 't');
    CONTINUE WHEN random() < 0.15;  -- unmatched
    SELECT array_agg(id) INTO v_ids FROM bank_transactions WHERE import_id = v_imp;
    PERFORM bank_apply_matches(v_ba, jsonb_build_array(jsonb_build_object('transaction_ids', to_jsonb(v_ids), 'journal_line_ids', jsonb_build_array(v_line))), FALSE, 't');
  END LOOP;
  FOR r IN SELECT d::date AS d FROM generate_series('2026-07-01'::timestamp, '2026-11-15'::timestamp, '1 day') d LOOP
    SELECT sum(l.debit_cents - l.credit_cents) INTO v_book FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE l.account_id = v_a AND e.entry_date <= r.d;
    SELECT sum(amount_cents) INTO v_bank FROM bank_transactions WHERE bank_account_id = v_ba AND posted_date <= r.d;
    SELECT sum(CASE WHEN kind IN ('outstanding_check', 'deposit_in_transit') THEN amount_cents ELSE -amount_cents END) INTO v_sum FROM bank_outstanding(v_ba, r.d);
    IF coalesce(v_book, 0) - coalesce(v_bank, 0) <> coalesce(v_sum, 0) THEN
      RAISE EXCEPTION 'wrong: on % book % minus bank % is not explained by %', r.d, v_book, v_bank, v_sum;
    END IF;
    SELECT unexplained_cents - unmatched_cents INTO v_sum FROM bank_statement_summary(v_ba, r.d, coalesce(v_bank, 0));
    IF v_sum <> 0 THEN RAISE EXCEPTION 'wrong: on % the unexplained difference is % beyond the unmatched lines', r.d, v_sum; END IF;
    v_checked := v_checked + 1;
  END LOOP;
  RAISE NOTICE 'books_banking: random activity explained on % of % days', v_checked, v_checked;
END $$;

-- ── Independent review: what the close must not call reconciled ──
CREATE OR REPLACE FUNCTION pg_temp.ent(p_date DATE, p_memo TEXT, p_acct UUID, p_net BIGINT, p_other UUID) RETURNS UUID LANGUAGE sql AS $$
  SELECT gl_post_entry(pg_temp.bk('e', 5), p_date, p_memo, 'manual', 'tester', jsonb_build_array(
    jsonb_build_object('account_id', p_acct, 'debit_cents', greatest(p_net, 0), 'credit_cents', greatest(-p_net, 0)),
    jsonb_build_object('account_id', p_other, 'debit_cents', greatest(-p_net, 0), 'credit_cents', greatest(p_net, 0)))) $$;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES (pg_temp.bk('e', 5), 'Close Attack LLC', 'accrual', '2026-07-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES
  (pg_temp.bk('a', 51), pg_temp.bk('e', 5), 'Checking', 'asset', 'BANK'), (pg_temp.bk('a', 52), pg_temp.bk('e', 5), 'Repairs', 'expense', 'EXP'),
  (pg_temp.bk('a', 53), pg_temp.bk('e', 5), 'Money Market Savings', 'asset', NULL);
INSERT INTO bank_accounts (id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by) VALUES (pg_temp.bk('ba', 5), pg_temp.bk('e', 5), pg_temp.bk('a', 51), 'Operating', '5555', '2026-06-30', 0, 't');
SELECT pg_temp.ent('2026-07-02', 'Paid Volt', pg_temp.bk('a', 51), -50000, pg_temp.bk('a', 52)) AS volt \gset
SELECT bank_import_statement(pg_temp.bk('ba', 5), 'j.csv', 'csv', repeat('c', 64), '[{"posted_date":"2026-07-06","amount_cents":-50000,"description":"CHECK 7"}]', 0, NULL, NULL, NULL, 't');
SELECT bank_apply_matches(pg_temp.bk('ba', 5), jsonb_build_array(jsonb_build_object('transaction_ids', (SELECT jsonb_agg(id) FROM bank_transactions WHERE bank_account_id = pg_temp.bk('ba', 5)),
  'journal_line_ids', (SELECT jsonb_agg(id) FROM gl_journal_lines WHERE entry_id = :'volt' AND account_id = pg_temp.bk('a', 51)))), FALSE, 't');
SELECT bank_save_statement(pg_temp.bk('ba', 5), '2026-07-31', -50000, 't') AS rj \gset
SELECT bank_freeze_reconciliation(:'rj', -50000, 't');
SELECT pg_temp.eq('a clean month passes', (SELECT ok::text FROM close_check_bank(pg_temp.bk('e', 5), '2026-07-31')), 'true');
-- The bank paid this check in July. Voiding it afterwards, dated July, makes cash 500.00 too high; it is not a deposit on its way.
SELECT gl_reverse_entry(:'volt', '2026-07-08', 'Void of a check that cleared', 't') AS rv \gset
SELECT pg_temp.eq('a cleared payment voided afterwards fails the close', (SELECT ok::text || '|' || difference_cents || '|' || (detail LIKE '%Void of a check that cleared%') FROM close_check_bank(pg_temp.bk('e', 5), '2026-07-31')), 'false|50000|true');
SELECT pg_temp.ent('2026-07-08', 'Check 7 as the bank paid it', pg_temp.bk('a', 51), -50000, pg_temp.bk('a', 52)) AS again \gset
SELECT bank_apply_matches(pg_temp.bk('ba', 5), jsonb_build_array(jsonb_build_object('journal_line_ids', (SELECT jsonb_agg(id) FROM gl_journal_lines WHERE entry_id IN (:'rv', :'again') AND account_id = pg_temp.bk('a', 51)))), FALSE, 't');
SELECT pg_temp.eq('put right, it passes again', (SELECT ok::text || '|' || difference_cents FROM close_check_bank(pg_temp.bk('e', 5), '2026-07-31')), 'true|0');
-- A deposit written on July 30 may be on its way; one from July 9 is not.
SELECT pg_temp.ent('2026-07-30', 'Refund due in', pg_temp.bk('a', 51), 1000, pg_temp.bk('a', 52));
SELECT pg_temp.eq('a deposit of the last days is in transit', (SELECT ok::text FROM close_check_bank(pg_temp.bk('e', 5), '2026-07-31')), 'true');
SELECT pg_temp.ent('2026-07-09', 'Refund that never came', pg_temp.bk('a', 51), 2000, pg_temp.bk('a', 52)) AS never \gset
SELECT pg_temp.eq('a deposit that never arrived fails the close', (SELECT ok::text || '|' || difference_cents FROM close_check_bank(pg_temp.bk('e', 5), '2026-07-31')), 'false|2000');
SELECT gl_reverse_entry(:'never', '2026-07-09', 'x', 't');
-- A bank account typed in by hand has no QuickBooks type; it still needs statements.
SELECT pg_temp.ent('2026-07-12', 'To savings', pg_temp.bk('a', 53), 900, pg_temp.bk('a', 52));
SELECT pg_temp.eq('an unregistered bank account without a type fails the close', (SELECT ok::text || '|' || (detail LIKE '%Money Market Savings has activity%') FROM close_check_bank(pg_temp.bk('e', 5), '2026-07-31')), 'false|true');
-- Statements that end mid-month.
SELECT bank_import_statement(pg_temp.bk('ba', 5), 'k.csv', 'csv', repeat('c', 64), '[{"posted_date":"2026-08-03","amount_cents":1000,"description":"REFUND"},{"posted_date":"2026-09-02","amount_cents":-300,"description":"FEE"}]', 1, NULL, NULL, NULL, 't');
SELECT bank_apply_matches(pg_temp.bk('ba', 5), jsonb_build_array(jsonb_build_object('transaction_ids', (SELECT jsonb_agg(id) FROM bank_transactions WHERE bank_account_id = pg_temp.bk('ba', 5) AND amount_cents = 1000),
  'journal_line_ids', (SELECT jsonb_agg(l.id) FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE e.memo = 'Refund due in' AND l.account_id = pg_temp.bk('a', 51)))), FALSE, 't');
SELECT bank_apply_matches(pg_temp.bk('ba', 5), jsonb_build_array(jsonb_build_object('transaction_ids', (SELECT jsonb_agg(id) FROM bank_transactions WHERE bank_account_id = pg_temp.bk('ba', 5) AND amount_cents = -300),
  'lines', jsonb_build_array(jsonb_build_object('account_id', pg_temp.bk('a', 52), 'net_cents', 300)))), FALSE, 't');
SELECT bank_save_statement(pg_temp.bk('ba', 5), '2026-09-15', -49300, 't') AS rmid \gset
SELECT bank_freeze_reconciliation(:'rmid', -49300, 't');
SELECT pg_temp.eq('a statement that runs past the month end does not close the month', (SELECT ok::text || '|' || (detail LIKE '%reconciled through 2026-09-15 without stopping at 2026-08-31%') FROM close_check_bank(pg_temp.bk('e', 5), '2026-08-31')), 'false|true');
SELECT bank_reopen_reconciliation(:'rmid', 'month end first', 't');
SELECT bank_save_statement(pg_temp.bk('ba', 5), '2026-08-31', -49000, 't') AS raug \gset
SELECT bank_freeze_reconciliation(:'raug', -49000, 't');
SELECT bank_freeze_reconciliation(:'rmid', -49300, 't');
SELECT pg_temp.eq('both dates stand', (SELECT string_agg(statement_date || ' ' || opening_balance_cents, ',' ORDER BY statement_date) FROM bank_reconciliations WHERE bank_account_id = pg_temp.bk('ba', 5) AND status = 'frozen'), '2026-07-31 0,2026-08-31 -50000,2026-09-15 -49000');
-- In place of a foreign key to gl_journal_lines: a journal line can never go away under a match.
SELECT pg_temp.must_fail('a matched journal line deleted', format($q$DELETE FROM gl_journal_lines WHERE entry_id = %L$q$, :'volt'), '%');
SELECT pg_temp.must_fail('a matched journal line renumbered', format($q$UPDATE gl_journal_lines SET id = gen_random_uuid() WHERE entry_id = %L$q$, :'volt'), '%');
SELECT pg_temp.eq('every bank reference points at a journal line', (SELECT count(*)::text FROM (SELECT journal_line_id FROM bank_match_lines UNION ALL SELECT journal_line_id FROM bank_item_sources) x WHERE journal_line_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM gl_journal_lines l WHERE l.id = x.journal_line_id)), '0');

-- Access: the API roles see nothing and cannot run anything.
RESET ROLE;
DO $$
DECLARE f TEXT; t TEXT;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'bank\_%' LOOP
    IF has_table_privilege('anon', t, 'SELECT') OR has_table_privilege('authenticated', t, 'INSERT') OR has_table_privilege('service_role', t, 'TRUNCATE') OR has_table_privilege('service_role', t, 'TRIGGER')
       OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = t::regclass) THEN
      RAISE EXCEPTION 'wrong: access on %', t;
    END IF;
  END LOOP;
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'bank\_%' OR p.proname IN ('close_check_bank', 'gl_verify_doc_bank_item')) AND p.prorettype <> 'trigger'::regtype LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN RAISE EXCEPTION 'wrong: execute on %', f; END IF;
  END LOOP;
  RAISE NOTICE 'books_banking: all checks passed';
END $$;
