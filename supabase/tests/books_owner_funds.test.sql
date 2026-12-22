-- 0046: owner funds. Runs after the gl_* suites (scripts/verify-gl-sql.sh), attacks as service_role.
-- Three invented LLCs starting 2026-10-01 ('Own A LLC' accrual, 'Own B LLC' cash, 'Own C LLC' with no opening
-- balance yet) and three members. Amounts are cents.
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
    SET CONSTRAINTS ALL DEFERRED;
    RETURN;
  END;
  RAISE EXCEPTION 'NOT REFUSED: %', p_label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.eq(p_label TEXT, p_got BIGINT, p_want BIGINT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'wrong %: got %, want %', p_label, p_got, p_want; END IF;
  RAISE NOTICE 'ok: % = %', p_label, p_want;
END $$;
-- e entity, c account, 1 member, 2 transfer
CREATE OR REPLACE FUNCTION pg_temp.id(p_ent TEXT, p_what TEXT, p_n INT) RETURNS UUID LANGUAGE sql IMMUTABLE AS
$$ SELECT ('0f' || p_ent || p_what || '0000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.dr(p_ent TEXT, p_n INT) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce(sum(debit_cents - credit_cents), 0)::bigint FROM gl_journal_lines WHERE account_id = pg_temp.id(p_ent, 'c', p_n) $$;
CREATE OR REPLACE FUNCTION pg_temp.shares(a BIGINT, b BIGINT, c BIGINT) RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_agg(jsonb_build_object('member_id', pg_temp.id('0', '1', x.n), 'share_units', x.u)) FROM (VALUES (1, a), (2, b), (3, c)) x(n, u) WHERE x.u > 0 $$;
-- Shorthand: a transfer between two companies, a distribution, a contribution.
CREATE OR REPLACE FUNCTION pg_temp.ic(p_n INT, p_from TEXT, p_to TEXT, p_treat TEXT, p_on DATE, p_cents BIGINT) RETURNS UUID LANGUAGE sql AS $$
  SELECT owner_record_transfer(pg_temp.id('0', '2', p_n), 'intercompany', p_treat, pg_temp.id(p_from, 'e', 1), pg_temp.id(p_from, 'c', 1), pg_temp.id(p_to, 'e', 1), pg_temp.id(p_to, 'c', 1), p_on, p_cents, NULL, NULL, NULL, NULL, 't') $$;
CREATE OR REPLACE FUNCTION pg_temp.dist(p_n INT, p_from TEXT, p_on DATE, p_cents BIGINT, p_splits JSONB, p_reason TEXT) RETURNS UUID LANGUAGE sql AS $$
  SELECT owner_record_transfer(pg_temp.id('0', '2', p_n), 'distribution', NULL, pg_temp.id(p_from, 'e', 1), pg_temp.id(p_from, 'c', 1), NULL, NULL, p_on, p_cents, NULL, NULL, p_splits, p_reason, 't') $$;
-- Every pair of companies nets to zero in the books on every day.
CREATE OR REPLACE FUNCTION pg_temp.pairs(p_label TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE d DATE; r RECORD;
BEGIN
  FOR d IN SELECT x::date FROM generate_series(DATE '2026-09-30', gl_today(), '1 day') x LOOP
    SELECT least(p.entity_id, p.counterparty_id) AS a, greatest(p.entity_id, p.counterparty_id) AS b, sum(p.due_from_cents - p.due_to_cents) AS net INTO r
      FROM owner_affiliate_positions(NULL, d) p GROUP BY 1, 2 HAVING sum(p.due_from_cents - p.due_to_cents) <> 0 LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'wrong pair net % on %: %', p_label, d, r; END IF;
    SELECT * INTO r FROM owner_affiliate_ledger(NULL, d) l WHERE l.due_from_ledger <> l.due_from_detail OR l.due_to_ledger <> l.due_to_detail LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'wrong ledger tie % on %: %', p_label, d, r; END IF;
  END LOOP;
  RAISE NOTICE 'ok: every pair nets to zero every day: %', p_label;
END $$;

-- 1 bank, 2 due from, 3 due to, 4 contributions, 5 distributions, 6 equity, 7 expense, 8 rent
DO $$ DECLARE e TEXT; BEGIN
  FOREACH e IN ARRAY ARRAY['a', 'b', 'c'] LOOP
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES (pg_temp.id(e, 'e', 1), 'Own ' || upper(e) || ' LLC', CASE e WHEN 'b' THEN 'cash' ELSE 'accrual' END);
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) SELECT pg_temp.id(e, 'c', x.n), pg_temp.id(e, 'e', 1), x.nm, x.ty FROM (VALUES
      (1, 'Bank', 'asset'), (2, 'Due From Affiliates', 'asset'), (3, 'Due To Affiliates', 'liability'), (4, 'Contributions', 'equity'), (5, 'Distributions', 'equity'), (6, 'Equity', 'equity'), (7, 'Repairs', 'expense'), (8, 'Rent', 'income')) x(n, nm, ty);
  END LOOP;
  INSERT INTO owner_members (id, name, created_by) VALUES (pg_temp.id('0', '1', 1), 'Member One', 't'), (pg_temp.id('0', '1', 2), 'Member Two', 't'), (pg_temp.id('0', '1', 3), 'Member Three', 't');
END $$;

SET ROLE service_role;
SELECT pg_temp.must_fail('W2 distributions cannot use an expense account', $q$INSERT INTO gl_account_roles VALUES (pg_temp.id('a','e',1), 'member_distributions', pg_temp.id('a','c',7), 't')$q$, '%needs an equity account%');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_affiliates(pg_temp.id('c', 'e', 1), '2026-10-31');
  IF r.ok IS NOT NULL OR r.difference_cents IS NOT NULL THEN RAISE EXCEPTION 'wrong affiliate check for a company with none: %', r; END IF;
END $$;
INSERT INTO gl_account_roles SELECT pg_temp.id(e, 'e', 1), x.r, pg_temp.id(e, 'c', x.n), 't' FROM unnest(ARRAY['a', 'b', 'c']) e, (VALUES ('due_from_affiliates', 2), ('due_to_affiliates', 3), ('member_contributions', 4), ('member_distributions', 5)) x(r, n);

-- Openings: A says B owes it 1,000. B's books say it owes A only 900.
SELECT gl_post_opening_balance(pg_temp.id('a', 'e', 1), '2026-10-01', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('a', 'c', 1), 'debit_cents', 5000000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 2), 'debit_cents', 100000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 6), 'credit_cents', 5100000)), 't') IS NOT NULL AS ok;
SELECT gl_post_opening_balance(pg_temp.id('b', 'e', 1), '2026-10-01', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('b', 'c', 1), 'debit_cents', 2000000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 3), 'credit_cents', 90000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 6), 'credit_cents', 1910000)), 't') IS NOT NULL AS ok;
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_affiliates(pg_temp.id('a', 'e', 1), '2026-10-31');
  IF r.ok IS DISTINCT FROM false OR r.difference_cents <> 100000 THEN RAISE EXCEPTION 'wrong affiliate check with no detail: %', r; END IF;
END $$;
SELECT pg_temp.must_fail('W6 a list that differs from the opening balance', $q$SELECT owner_set_affiliate_openings(pg_temp.id('a','e',1), jsonb_build_array(jsonb_build_object('counterparty_id', pg_temp.id('b','e',1), 'due_from_cents', 99999)), 't')$q$, '%the opening balance holds $1,000.00%');
SELECT owner_set_affiliate_openings(pg_temp.id('a', 'e', 1), jsonb_build_array(jsonb_build_object('counterparty_id', pg_temp.id('b', 'e', 1), 'due_from_cents', 100000)), 't');
SELECT owner_set_affiliate_openings(pg_temp.id('b', 'e', 1), jsonb_build_array(jsonb_build_object('counterparty_id', pg_temp.id('a', 'e', 1), 'due_to_cents', 90000)), 't');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_affiliates(pg_temp.id('a', 'e', 1), '2026-10-31');
  IF r.ok IS DISTINCT FROM false OR r.difference_cents <> 10000 OR r.detail NOT LIKE '%Own B LLC, off by $100.00%' THEN RAISE EXCEPTION 'wrong affiliate check when two books disagree: %', r; END IF;
  SELECT * INTO r FROM close_check_affiliates(pg_temp.id('b', 'e', 1), '2026-10-31');
  IF r.ok IS DISTINCT FROM false OR r.difference_cents <> 10000 THEN RAISE EXCEPTION 'wrong affiliate check from the other side: %', r; END IF;
END $$;
-- B's opening balance is corrected (list cleared first), and the two agree.
SELECT pg_temp.must_fail('W6 the opening balance stays under its list', $q$SELECT gl_reverse_entry((SELECT id FROM gl_journal_entries WHERE entity_id = pg_temp.id('b','e',1) AND source = 'opening_balance'), '2026-09-30', 'x', 't')$q$, '%clear the opening affiliate balances first%');
SELECT owner_set_affiliate_openings(pg_temp.id('b', 'e', 1), '[]', 't');
SELECT gl_reverse_entry((SELECT id FROM gl_journal_entries WHERE entity_id = pg_temp.id('b', 'e', 1) AND source = 'opening_balance'), '2026-09-30', 'x', 't') IS NOT NULL AS ok;
SELECT gl_post_opening_balance(pg_temp.id('b', 'e', 1), '2026-10-01', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('b', 'c', 1), 'debit_cents', 2000000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 3), 'credit_cents', 100000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 6), 'credit_cents', 1900000)), 't') IS NOT NULL AS ok;
SELECT owner_set_affiliate_openings(pg_temp.id('b', 'e', 1), jsonb_build_array(jsonb_build_object('counterparty_id', pg_temp.id('a', 'e', 1), 'due_to_cents', 100000)), 't');
SELECT pg_temp.pairs('openings');

-- Loans and repayments: both sides or neither.
SELECT pg_temp.must_fail('W1 one side cannot post (no opening balance), so neither does', $q$SELECT pg_temp.ic(90, 'a', 'c', 'loan', '2026-10-05', 5000)$q$, '%opening balance of Own C LLC first%');
SELECT pg_temp.eq('nothing was left behind', (SELECT count(*) FROM gl_document_postings WHERE doc_id = pg_temp.id('0', '2', 90)) + (SELECT count(*) FROM owner_transfers WHERE id = pg_temp.id('0', '2', 90)), 0);
SELECT pg_temp.ic(1, 'a', 'b', 'loan', '2026-10-05', 250000);
SELECT pg_temp.ic(1, 'a', 'b', 'loan', '2026-10-05', 250000);
SELECT pg_temp.eq('loan: payer due from', pg_temp.dr('a', 2), 350000);
SELECT pg_temp.eq('loan: receiver due to', pg_temp.dr('b', 3), -350000);
SELECT pg_temp.eq('loan: cash left the payer', pg_temp.dr('a', 1), 4750000);
SELECT pg_temp.eq('loan: cash reached the receiver', pg_temp.dr('b', 1), 2250000);
SELECT pg_temp.must_fail('W5 repaying more than is owed', $q$SELECT pg_temp.ic(91, 'b', 'a', 'repayment', '2026-10-20', 350001)$q$, '%repays $0.01 more%');
SELECT pg_temp.must_fail('W5 repaying the loan before it was made', $q$SELECT pg_temp.ic(91, 'b', 'a', 'repayment', '2026-10-02', 100001)$q$, '%repays $0.01 more%');
SELECT pg_temp.must_fail('W5 repaying in the wrong direction', $q$SELECT pg_temp.ic(91, 'a', 'b', 'repayment', '2026-10-20', 1)$q$, '%repays%');
SELECT pg_temp.ic(2, 'b', 'a', 'repayment', '2026-10-20', 300000);
SELECT pg_temp.eq('after repayment B owes 500', pg_temp.dr('b', 3), -50000);
SELECT pg_temp.must_fail('W5 voiding a loan already repaid', $q$SELECT owner_void_transfer(pg_temp.id('0','2',1), '2026-10-25', 'x', 't')$q$, '%repays%');
SELECT pg_temp.pairs('loans and repayments');
SELECT pg_temp.must_fail('the bank side must be a bank account', $q$SELECT owner_record_transfer(gen_random_uuid(), 'intercompany', 'loan', pg_temp.id('a','e',1), pg_temp.id('a','c',7), pg_temp.id('b','e',1), pg_temp.id('b','c',1), '2026-10-06', 5, NULL, NULL, NULL, NULL, 't')$q$, '%choose the bank account of Own A LLC%');
SELECT pg_temp.must_fail('an account of the wrong company', $q$SELECT owner_record_transfer(gen_random_uuid(), 'intercompany', 'loan', pg_temp.id('a','e',1), pg_temp.id('b','c',1), pg_temp.id('b','e',1), pg_temp.id('b','c',1), '2026-10-06', 5, NULL, NULL, NULL, NULL, 't')$q$, '%owner_transfers_from_fk%');

-- Ownership.
SELECT pg_temp.must_fail('no split without percentages', $q$SELECT pg_temp.dist(92, 'a', '2026-10-10', 100, NULL, NULL)$q$, '%ownership percentages of Own A LLC%');
SELECT pg_temp.must_fail('W4 99.999999 percent', $q$SELECT owner_set_ownership(pg_temp.id('a','e',1), '2020-01-01', pg_temp.shares(33333333, 33333333, 33333333), 't')$q$, '%adds up to 99.999999 percent%');
SELECT owner_set_ownership(pg_temp.id('a', 'e', 1), '2020-01-01', pg_temp.shares(33333333, 33333333, 33333334), 't') IS NOT NULL AS ok;
SELECT owner_set_ownership(pg_temp.id('b', 'e', 1), '2020-01-01', pg_temp.shares(50000000, 50000000, 0), 't') IS NOT NULL AS ok;
SELECT pg_temp.dist(3, 'a', '2026-10-10', 100001, NULL, NULL);
SELECT pg_temp.eq('largest remainder: member three', (SELECT cents FROM owner_transfer_splits WHERE transfer_id = pg_temp.id('0', '2', 3) AND member_id = pg_temp.id('0', '1', 3)), 33334);
SELECT pg_temp.eq('largest remainder: member one (lower id wins the tie)', (SELECT cents FROM owner_transfer_splits WHERE transfer_id = pg_temp.id('0', '2', 3) AND member_id = pg_temp.id('0', '1', 1)), 33334);
SELECT pg_temp.eq('largest remainder: member two', (SELECT cents FROM owner_transfer_splits WHERE transfer_id = pg_temp.id('0', '2', 3) AND member_id = pg_temp.id('0', '1', 2)), 33333);
SELECT pg_temp.eq('W2 distribution is in equity', pg_temp.dr('a', 5), 100001);
SELECT pg_temp.eq('W2 and never in expense or income', pg_temp.dr('a', 7) + pg_temp.dr('a', 8), 0);
SELECT pg_temp.dist(4, 'a', '2026-10-11', 1, NULL, NULL);
SELECT pg_temp.eq('one cent goes to one member', (SELECT count(*) FROM owner_transfer_splits WHERE transfer_id = pg_temp.id('0', '2', 4)), 1);
SELECT pg_temp.must_fail('W3 a different split needs a reason', $q$SELECT pg_temp.dist(93, 'a', '2026-10-12', 100, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0','1',1), 'cents', 100)), NULL)$q$, '%Say why to record it%');
SELECT pg_temp.must_fail('W3 and must add up', $q$SELECT pg_temp.dist(93, 'a', '2026-10-12', 100, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0','1',1), 'cents', 99)), 'tax advance')$q$, '%add up to $0.99, not $1.00%');
SELECT pg_temp.dist(5, 'a', '2026-10-12', 100, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0', '1', 1), 'cents', 100)), 'tax advance');
SELECT pg_temp.must_fail('W4 percentages that would change a recorded split', $q$SELECT owner_set_ownership(pg_temp.id('a','e',1), '2026-10-01', pg_temp.shares(100000000, 0, 0), 't')$q$, '%already split%');
SELECT pg_temp.must_fail('W4 used percentages stay', $q$SELECT owner_remove_ownership((SELECT from_set_id FROM owner_transfers WHERE id = pg_temp.id('0','2',3)))$q$, '%stay on record%');
SELECT owner_set_ownership(pg_temp.id('a', 'e', 1), '2026-11-01', pg_temp.shares(50000000, 50000000, 0), 't') IS NOT NULL AS ok;
SELECT pg_temp.dist(6, 'a', '2026-11-05', 101, NULL, NULL);
SELECT pg_temp.eq('new percentages from their date', (SELECT cents FROM owner_transfer_splits WHERE transfer_id = pg_temp.id('0', '2', 6) AND member_id = pg_temp.id('0', '1', 1)), 51);

-- Equity between companies: one member split on both sides.
SELECT pg_temp.must_fail('W3 equity with different owners needs a reason', $q$SELECT pg_temp.ic(94, 'a', 'b', 'equity', '2026-10-15', 1000)$q$, '%differs from the ownership percentages of Own B LLC%');
SELECT pg_temp.ic(7, 'a', 'b', 'equity', '2026-11-10', 1001);
SELECT pg_temp.eq('equity: payer distributes', pg_temp.dr('a', 5), 100001 + 1 + 100 + 101 + 1001);
SELECT pg_temp.eq('equity: receiver gets a contribution', pg_temp.dr('b', 4), -1001);
SELECT pg_temp.eq('equity leaves due from and due to alone', pg_temp.dr('a', 2) + pg_temp.dr('b', 3), 0);
SELECT owner_record_transfer(pg_temp.id('0', '2', 8), 'contribution', NULL, NULL, NULL, pg_temp.id('b', 'e', 1), pg_temp.id('b', 'c', 1), '2026-11-12', 70000, 'wire', NULL, NULL, NULL, 't');
SELECT owner_void_transfer(pg_temp.id('0', '2', 8), '2026-11-20', 'entered twice', 't');
SELECT pg_temp.must_fail('void once', $q$SELECT owner_void_transfer(pg_temp.id('0','2',8), '2026-11-21', 'x', 't')$q$, '%already void%');
SELECT owner_void_transfer(pg_temp.id('0', '2', 7), '2026-11-21', 'wrong amount', 't');
SELECT pg_temp.eq('a void reverses both companies', pg_temp.dr('a', 5) - (100001 + 1 + 100 + 101) + pg_temp.dr('b', 4), 0);
SELECT pg_temp.ic(9, 'a', 'b', 'equity', '2026-11-22', 2001);

-- The member report equals the equity accounts, company by company.
DO $$ DECLARE r RECORD; n INT := 0; BEGIN
  FOR r IN SELECT l.*, (SELECT coalesce(sum(a.contributions_cents), 0) FROM owner_capital_activity(2026, 2026) a WHERE a.entity_id = l.entity_id) AS c,
                  (SELECT coalesce(sum(a.distributions_cents), 0) FROM owner_capital_activity(2026, 2026) a WHERE a.entity_id = l.entity_id) AS d FROM owner_capital_ledger(2026, 2026) l LOOP
    IF r.c <> r.contributions_cents OR r.d <> r.distributions_cents THEN RAISE EXCEPTION 'wrong capital report: %', r; END IF;
    n := n + 1;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'wrong capital report: % companies', n; END IF;
END $$;
SELECT pg_temp.eq('member one, distributions of A', (SELECT distributions_cents FROM owner_capital_activity(2026, 2026) WHERE entity_id = pg_temp.id('a', 'e', 1) AND member_id = pg_temp.id('0', '1', 1)), 33334 + 100 + 51 + 1001);

-- Direct SQL attacks.
CREATE OR REPLACE FUNCTION pg_temp.half() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO owner_transfers (id, kind, treatment, from_entity_id, from_account_id, to_entity_id, to_account_id, transfer_date, cents, created_by)
    VALUES (pg_temp.id('0', '2', 95), 'intercompany', 'loan', pg_temp.id('a', 'e', 1), pg_temp.id('a', 'c', 1), pg_temp.id('b', 'e', 1), pg_temp.id('b', 'c', 1), '2026-11-20', 500, 'x');
  PERFORM gl_post_document(pg_temp.id('a', 'e', 1), '2026-11-20', 'x', 'owner_transfer', pg_temp.id('0', '2', 95), 'post_from', 't',
    jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('a', 'c', 2), 'debit_cents', 500), jsonb_build_object('account_id', pg_temp.id('a', 'c', 1), 'credit_cents', 500)));
END $$;
SELECT pg_temp.must_fail('W1 half a transfer', 'SELECT pg_temp.half()', '%every company it touches, or in none%');
CREATE OR REPLACE FUNCTION pg_temp.to_expense() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO owner_transfers (id, kind, from_entity_id, from_account_id, from_set_id, transfer_date, cents, created_by)
    VALUES (pg_temp.id('0', '2', 96), 'distribution', pg_temp.id('b', 'e', 1), pg_temp.id('b', 'c', 1), owner_current_set(pg_temp.id('b', 'e', 1), '2026-11-20'), '2026-11-20', 2, 'x');
  INSERT INTO owner_transfer_splits SELECT pg_temp.id('0', '2', 96), s.member_id, s.cents FROM owner_split(2, owner_current_set(pg_temp.id('b', 'e', 1), '2026-11-20')) s;
  PERFORM gl_post_document(pg_temp.id('b', 'e', 1), '2026-11-20', 'x', 'owner_transfer', pg_temp.id('0', '2', 96), 'post_from', 't',
    jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('b', 'c', 7), 'debit_cents', 1), jsonb_build_object('account_id', pg_temp.id('b', 'c', 7), 'debit_cents', 1), jsonb_build_object('account_id', pg_temp.id('b', 'c', 1), 'credit_cents', 2)));
END $$;
SELECT pg_temp.must_fail('W2 a distribution posted to expense', 'SELECT pg_temp.to_expense()', '%does not match its record%');
SELECT pg_temp.must_fail('edit a transfer', $q$UPDATE owner_transfers SET cents = 5 WHERE id = pg_temp.id('0','2',3)$q$, '%cannot change once posted%');
SELECT pg_temp.must_fail('void a row by hand', $q$UPDATE owner_transfers SET voided_on = '2026-11-30', voided_by = 'x', void_reason = 'x' WHERE id = pg_temp.id('0','2',3)$q$, '%every company it touches%');
SELECT pg_temp.must_fail('edit a split', $q$UPDATE owner_transfer_splits SET cents = 5$q$, '%permission denied%');
SELECT pg_temp.must_fail('add to a split', $q$INSERT INTO owner_transfer_splits VALUES (pg_temp.id('0','2',5), pg_temp.id('0','1',2), 5)$q$, '%add up to%');
SELECT pg_temp.must_fail('edit a percentage', $q$UPDATE owner_ownership_shares SET share_units = 5$q$, '%permission denied%');
SELECT pg_temp.must_fail('add a member to a set', $q$INSERT INTO owner_ownership_shares SELECT id, pg_temp.id('0','1',3), 5 FROM owner_ownership_sets WHERE entity_id = pg_temp.id('b','e',1)$q$, '%must be exactly 100%');
SELECT pg_temp.must_fail('delete a transfer', $q$DELETE FROM owner_transfers$q$, '%permission denied%');

-- Locked month on ONE side stops both.
SELECT gl_lock_period(pg_temp.id('b', 'e', 1), '2026-10-01', 't');
SELECT pg_temp.must_fail('an opening affiliate balance stays once either company has a locked month', $q$SELECT owner_set_affiliate_openings(pg_temp.id('a','e',1), '[]', 't')$q$, '%so the opening balance between them stays%');
SELECT pg_temp.must_fail('W1 locked in one company', $q$SELECT pg_temp.ic(97, 'a', 'b', 'loan', '2026-10-28', 700)$q$, '%is locked%');
SELECT pg_temp.eq('and the open company posted nothing', (SELECT count(*) FROM gl_document_postings WHERE doc_id = pg_temp.id('0', '2', 97)), 0);

-- A hand-made due from entry shows up in the close check; a clean company passes.
SELECT * FROM close_check_affiliates(pg_temp.id('a', 'e', 1), '2026-11-30');
DO $$ DECLARE r RECORD; e UUID; BEGIN
  SELECT * INTO r FROM close_check_affiliates(pg_temp.id('a', 'e', 1), '2026-11-30');
  IF r.ok IS DISTINCT FROM true OR r.difference_cents <> 0 THEN RAISE EXCEPTION 'wrong affiliate check when all agrees: %', r; END IF;
  e := gl_post_entry(pg_temp.id('a', 'e', 1), '2026-11-29', 'by hand', 'manual', 't', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('a', 'c', 2), 'debit_cents', 777), jsonb_build_object('account_id', pg_temp.id('a', 'c', 1), 'credit_cents', 777)));
  SELECT * INTO r FROM close_check_affiliates(pg_temp.id('a', 'e', 1), '2026-11-30');
  IF r.ok IS DISTINCT FROM false OR r.difference_cents <> 777 THEN RAISE EXCEPTION 'wrong affiliate check with a hand-made entry: %', r; END IF;
  PERFORM gl_reverse_entry(e, '2026-11-29', 'undo', 't');
END $$;

-- Random: splits against exact arithmetic, and 150 transfers between A and B against a plain running total.
DO $$
DECLARE i INT; a BIGINT; b BIGINT; amt BIGINT; sid UUID; ab BIGINT := 50000; ba BIGINT := 0; k INT; can BOOLEAN; ok INT := 0; no INT := 0;
BEGIN
  PERFORM setseed(0.31);
  FOR i IN 1..100 LOOP
    a := 1 + floor(random() * 49999998); b := 1 + floor(random() * 49999998); amt := 1 + floor(random() * 100000000000);
    INSERT INTO owner_ownership_sets (entity_id, effective_from, created_by) VALUES (pg_temp.id('c', 'e', 1), DATE '2000-01-01' + i, 't') RETURNING id INTO sid;
    INSERT INTO owner_ownership_shares VALUES (sid, pg_temp.id('0', '1', 1), a), (sid, pg_temp.id('0', '1', 2), b), (sid, pg_temp.id('0', '1', 3), 100000000 - a - b);
    -- Adds up exactly, and every member is within one cent of the exact share.
    IF (SELECT sum(cents) FROM owner_split(amt, sid)) <> amt
       OR EXISTS (SELECT 1 FROM owner_split(amt, sid) x JOIN owner_ownership_shares s ON s.set_id = sid AND s.member_id = x.member_id WHERE abs(x.cents - amt::numeric * s.share_units / 100000000) >= 1) THEN
      RAISE EXCEPTION 'wrong split of %', amt;
    END IF;
  END LOOP;
  FOR i IN 1..150 LOOP
    k := floor(random() * 4); amt := 1 + floor(random() * 40000);
    can := k < 2 OR (k = 2 AND ab >= amt) OR (k = 3 AND ba >= amt);
    BEGIN
      PERFORM pg_temp.ic(1000 + i, CASE WHEN k IN (0, 3) THEN 'a' ELSE 'b' END, CASE WHEN k IN (0, 3) THEN 'b' ELSE 'a' END, CASE WHEN k < 2 THEN 'loan' ELSE 'repayment' END, gl_today(), amt);
      IF NOT can THEN RAISE EXCEPTION 'wrong: repayment of % allowed', amt; END IF;
      IF k = 0 THEN ab := ab + amt; ELSIF k = 1 THEN ba := ba + amt; ELSIF k = 2 THEN ab := ab - amt; ELSE ba := ba - amt; END IF;
      ok := ok + 1;
    EXCEPTION WHEN check_violation THEN
      IF can THEN RAISE; END IF;
      no := no + 1;
    END;
  END LOOP;
  PERFORM pg_temp.eq('random: B owes A', pg_temp.dr('a', 2), ab);
  PERFORM pg_temp.eq('random: A owes B', -pg_temp.dr('a', 3), ba);
  PERFORM pg_temp.eq('random: the same in B''s books', pg_temp.dr('b', 2) - pg_temp.dr('b', 3), ab + ba);
  RAISE NOTICE 'ok: random transfers: % recorded, % refused', ok, no;
END $$;
SELECT pg_temp.pairs('after the random run');
RESET ROLE;
SELECT pg_temp.eq('no API role can read or call anything here', (SELECT count(*) FROM pg_proc p, unnest(ARRAY['anon', 'authenticated']) r
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'owner\_%' AND has_function_privilege(r, p.oid, 'EXECUTE'))
  + (SELECT count(*) FROM pg_tables t, unnest(ARRAY['anon', 'authenticated']) r WHERE t.schemaname = 'public' AND t.tablename LIKE 'owner\_%' AND has_table_privilege(r, 'public.' || t.tablename, 'SELECT')), 0);
DO $$ BEGIN RAISE NOTICE 'books_owner_funds: all checks passed'; END $$;
