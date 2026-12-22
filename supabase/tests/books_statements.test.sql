-- Financial statements (server/routes/gl-reports.ts) add no tables or functions. This checks what
-- they rely on in 0042's gl_account_months, on real Postgres, as service_role.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES ('5a000000-0000-0000-0000-000000000001', 'Statement Test LLC', 'accrual', '2026-02-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES
  ('5a100000-0000-0000-0000-000000000001', '5a000000-0000-0000-0000-000000000001', 'Checking', 'asset', 'BANK'),
  ('5a100000-0000-0000-0000-000000000002', '5a000000-0000-0000-0000-000000000001', 'Rental Income', 'income', 'INC'),
  ('5a100000-0000-0000-0000-000000000003', '5a000000-0000-0000-0000-000000000001', 'Contributions', 'equity', 'EQUITY');
SET ROLE service_role;
DO $$
DECLARE
  e CONSTANT UUID := '5a000000-0000-0000-0000-000000000001';
  c CONSTANT TEXT := '5a100000-0000-0000-0000-000000000001';
  r CONSTANT TEXT := '5a100000-0000-0000-0000-000000000002';
  q CONSTANT TEXT := '5a100000-0000-0000-0000-000000000003';
  v UUID; d DATE; whole TEXT; split TEXT; n INT;
BEGIN
  v := gl_post_opening_balance(e, '2026-02-01', jsonb_build_array(jsonb_build_object('account_id', c, 'debit_cents', 999), jsonb_build_object('account_id', q, 'credit_cents', 999)), 'tester');
  PERFORM gl_reverse_entry(v, '2026-01-31', 'wrong file', 'tester');
  PERFORM gl_post_opening_balance(e, '2026-02-01', jsonb_build_array(jsonb_build_object('account_id', c, 'debit_cents', 5000), jsonb_build_object('account_id', q, 'credit_cents', 3000), jsonb_build_object('account_id', r, 'credit_cents', 2000)), 'tester');
  FOREACH d IN ARRAY ARRAY['2026-02-01', '2026-02-14', '2026-02-15', '2026-02-28', '2026-03-01']::date[] LOOP
    PERFORM gl_post_entry(e, d, 'rent', 'manual', 'tester', jsonb_build_array(jsonb_build_object('account_id', c, 'debit_cents', 100), jsonb_build_object('account_id', r, 'credit_cents', 100)));
  END LOOP;

  -- Splitting a range at any day gives the same totals: each entry is in exactly one part.
  SELECT string_agg(account_id || ':' || dr || ':' || cr, ',' ORDER BY account_id) INTO whole
    FROM (SELECT account_id, sum(debit_cents) dr, sum(credit_cents) cr FROM gl_account_months(e, '2000-01-01', '2026-03-31') GROUP BY 1) x;
  SELECT string_agg(account_id || ':' || dr || ':' || cr, ',' ORDER BY account_id) INTO split
    FROM (SELECT account_id, sum(debit_cents) dr, sum(credit_cents) cr FROM (
      SELECT * FROM gl_account_months(e, '2000-01-01', '2026-02-14') UNION ALL SELECT * FROM gl_account_months(e, '2026-02-15', '2026-03-31')) y GROUP BY 1) x;
  IF whole IS DISTINCT FROM split OR whole IS NULL THEN RAISE EXCEPTION 'books_statements: split totals % differ from %', split, whole; END IF;
  RAISE NOTICE 'ok: books_statements split ranges add up';

  -- Both sides agree in every range, and an opening balance reversed on its own date leaves nothing.
  IF EXISTS (SELECT 1 FROM (SELECT sum(debit_cents) dr, sum(credit_cents) cr FROM gl_account_months(e, '2026-02-14', '2026-02-15')) x WHERE dr IS DISTINCT FROM cr OR dr <> 200) THEN
    RAISE EXCEPTION 'books_statements: a range is not balanced';
  END IF;
  IF (SELECT sum(debit_cents - credit_cents) FROM gl_account_months(e, '2000-01-01', '2026-01-31') WHERE account_id = c::uuid) <> 5000 THEN
    RAISE EXCEPTION 'books_statements: opening cash is not the live opening balance';
  END IF;
  RAISE NOTICE 'ok: books_statements ranges balance; a reversed opening balance nets to zero';

  -- One row per account and month (the route pages on that), never beyond the month or company.
  SELECT count(*) INTO n FROM gl_account_months(e, '2000-01-01', '2100-12-31');
  IF n <> (SELECT count(DISTINCT (account_id, month)) FROM gl_account_months(e, '2000-01-01', '2100-12-31')) OR n <> 7 THEN
    RAISE EXCEPTION 'books_statements: expected 7 account-months, got %', n;
  END IF;
  -- The account-detail route names this foreign key in its embedded select.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_journal_lines_entry_fk' AND conrelid = 'gl_journal_lines'::regclass) THEN
    RAISE EXCEPTION 'books_statements: foreign key gl_journal_lines_entry_fk is missing';
  END IF;
  RAISE NOTICE 'ok: books_statements one row per account and month';
END $$;
RESET ROLE;
