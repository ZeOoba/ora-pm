-- Financial statements (server/routes/gl-reports.ts) read
-- gl_account_totals (0051). This checks it against 0044's gl_account_months, on real Postgres, as service_role.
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

  -- 0051: one call returns the same totals as a separate read of each part, a day either side of a cut.
  SELECT string_agg(x.a || ':' || x.s || ':' || x.dr || ':' || x.cr, ',' ORDER BY x.a, x.s) INTO whole
    FROM (SELECT t.v ->> 0 AS a, t.v ->> 1 AS s, t.v ->> 2 AS dr, t.v ->> 3 AS cr FROM jsonb_array_elements(gl_account_totals(ARRAY[e], ARRAY['2000-01-01', '2026-02-15', '2026-03-01']::date[], '2026-03-31')) AS t(v)) x;
  SELECT string_agg(y.account_id || ':' || y.s || ':' || y.dr || ':' || y.cr, ',' ORDER BY y.account_id::text, y.s) INTO split FROM (
    SELECT p.s, m.account_id, sum(m.debit_cents) AS dr, sum(m.credit_cents) AS cr
      FROM (VALUES (1, '2000-01-01'::date, '2026-02-14'::date), (2, '2026-02-15', '2026-02-28'), (3, '2026-03-01', '2026-03-31')) p(s, f, t), gl_account_months(e, p.f, p.t) m GROUP BY 1, 2) y;
  IF whole IS DISTINCT FROM split OR whole IS NULL THEN RAISE EXCEPTION 'books_statements: gl_account_totals % differs from %', whole, split; END IF;
  IF gl_account_totals(ARRAY[gen_random_uuid()], ARRAY['2000-01-01']::date[], '2026-03-31') <> '[]'::jsonb THEN RAISE EXCEPTION 'books_statements: an unknown company has totals'; END IF;
  FOR n IN 1..5 LOOP
    BEGIN
      PERFORM gl_account_totals(ARRAY[e], CASE n WHEN 1 THEN ARRAY['2026-03-01', '2026-02-01']::date[] WHEN 2 THEN ARRAY['2026-02-01', '2026-02-01']::date[] WHEN 3 THEN ARRAY['2026-02-01', NULL]::date[] WHEN 4 THEN ARRAY[]::date[] ELSE ARRAY['2026-04-01']::date[] END, '2026-03-31');
      RAISE EXCEPTION 'books_statements: NOT REFUSED bad cuts %', n USING ERRCODE = 'raise_exception';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  IF has_function_privilege('authenticated', 'gl_account_totals(uuid[], date[], date)', 'EXECUTE') OR has_function_privilege('anon', 'gl_account_totals(uuid[], date[], date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'books_statements: gl_account_totals is open to the browser';
  END IF;
  RAISE NOTICE 'ok: books_statements gl_account_totals agrees with separate reads and refuses bad periods';
END $$;
RESET ROLE;
