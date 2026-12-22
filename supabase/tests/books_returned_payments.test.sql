-- 0052: a check, wire or other payment returned by the bank. Attacks as service_role.
-- Two invented LLCs, both starting 2026-10-01: 'Ret Accrual LLC' (a) and 'Ret Cash LLC' (b).
\set ON_ERROR_STOP on
SET client_min_messages = notice;
GRANT ALL ON properties, units, tenants, leases, charges, payments TO service_role;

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
CREATE OR REPLACE FUNCTION pg_temp.eq(p_label TEXT, p_got NUMERIC, p_want NUMERIC) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'wrong %: got %, want %', p_label, p_got, p_want; END IF;
  RAISE NOTICE 'ok: % = %', p_label, p_want;
END $$;
-- Ids: 'ec' + company + kind. Leases b, accounts c, properties d, units a, tenants f, entities e, charges 1, payments 2.
CREATE OR REPLACE FUNCTION pg_temp.id(p_ent TEXT, p_what TEXT, p_n INT) RETURNS UUID LANGUAGE sql IMMUTABLE AS
$$ SELECT ('ec' || p_ent || p_what || '0000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
-- Debit-positive ledger balance on a day, straight from the journal.
CREATE OR REPLACE FUNCTION pg_temp.dr(p_ent TEXT, p_n INT, p_on DATE DEFAULT gl_today()) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id WHERE l.account_id = pg_temp.id(p_ent, 'c', p_n) AND e.entry_date <= p_on $$;
CREATE OR REPLACE FUNCTION pg_temp.chg(p_ent TEXT, p_lease INT, p_n INT, p_on DATE, p_type TEXT, p_amt NUMERIC) RETURNS void LANGUAGE sql AS
$$ INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id(p_ent, '1', p_n), pg_temp.id(p_ent, 'b', p_lease), p_on, p_on, p_type, p_amt) $$;
CREATE OR REPLACE FUNCTION pg_temp.pay(p_ent TEXT, p_lease INT, p_n INT, p_on DATE, p_amt NUMERIC, p_method TEXT DEFAULT 'check') RETURNS void LANGUAGE sql AS
$$ INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES (pg_temp.id(p_ent, '2', p_n), pg_temp.id(p_ent, 'b', p_lease), p_on, p_amt, p_method, CASE p_method WHEN 'ach_stripe' THEN 'succeeded' END) $$;
CREATE OR REPLACE FUNCTION pg_temp.ret(p_ent TEXT, p_n INT, p_on DATE, p_fee BIGINT DEFAULT NULL, p_acct INT DEFAULT NULL) RETURNS JSONB LANGUAGE sql AS
$$ SELECT record_payment_return(pg_temp.id(p_ent, '2', p_n), p_on, 'Insufficient funds', p_fee, CASE WHEN p_acct IS NOT NULL THEN pg_temp.id(p_ent, 'c', p_acct) END, 'tester') $$;
CREATE OR REPLACE FUNCTION pg_temp.owes(p_ent TEXT, p_lease INT) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT (balance * 100)::bigint FROM ar_ledger WHERE lease_id = pg_temp.id(p_ent, 'b', p_lease) $$;
-- What one lease owes back, from the journal lines of its deposit records on account 10.
CREATE OR REPLACE FUNCTION pg_temp.due(p_ent TEXT, p_lease INT, p_on DATE DEFAULT gl_today()) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint FROM deposit_events d JOIN gl_document_postings p ON p.doc_type = 'deposit_event' AND p.doc_id = d.id
     JOIN gl_journal_entries e ON e.id = p.entry_id JOIN gl_journal_lines l ON l.entry_id = e.id
    WHERE d.lease_id = pg_temp.id(p_ent, 'b', p_lease) AND l.account_id = pg_temp.id(p_ent, 'c', 10) AND e.entry_date <= p_on $$;
CREATE OR REPLACE FUNCTION pg_temp.held(p_ent TEXT, p_lease INT, p_on DATE DEFAULT gl_today()) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce((SELECT held_cents FROM deposit_balances(pg_temp.id(p_ent, 'e', 1), p_on) WHERE lease_id = pg_temp.id(p_ent, 'b', p_lease)), 0) $$;
-- Posts whatever the close still lists, in the run's order, until nothing is left. So the close's list and the
-- posting verifiers must agree on every item, kind and date.
CREATE OR REPLACE FUNCTION pg_temp.run(p_ent TEXT, p_through DATE DEFAULT gl_today()) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE v_items JSONB; v_cash BOOLEAN := (SELECT accounting_basis = 'cash' FROM gl_entities WHERE id = pg_temp.id(p_ent, 'e', 1)); n INT := 0; v_round INT := 0;
BEGIN
  LOOP
    SELECT jsonb_agg(jsonb_build_object('kind', q.kind, 'source_id', q.source_id) ORDER BY q.item_date,
             CASE q.kind WHEN 'charge' THEN 0 WHEN 'payment' THEN 1 WHEN 'payment_return' THEN 3 WHEN 'payment_return_pre' THEN 3 ELSE 2 END, q.source_id)
      INTO v_items FROM gl_close_ar_pending(pg_temp.id(p_ent, 'e', 1), p_through) q;
    EXIT WHEN v_items IS NULL;
    v_round := v_round + 1;
    IF v_round > 5 THEN RAISE EXCEPTION 'the close keeps listing: %', v_items; END IF;
    n := n + jsonb_array_length(v_items);
    IF v_cash THEN PERFORM gl_post_ar_cash_batch(pg_temp.id(p_ent, 'e', 1), p_through, v_items, 'tester');
    ELSE PERFORM gl_post_ar_batch(pg_temp.id(p_ent, 'e', 1), p_through, v_items, 'tester'); END IF;
    SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED;
  END LOOP;
  RETURN n;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.ties(p_label TEXT, p_ent TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE d DATE; r RECORD; v_e UUID := pg_temp.id(p_ent, 'e', 1); v_cash BOOLEAN := (SELECT accounting_basis = 'cash' FROM gl_entities WHERE id = v_e);
BEGIN
  FOR d IN SELECT x::date FROM generate_series(DATE '2026-09-30', gl_today(), '1 day') x LOOP
    SELECT * INTO r FROM deposit_tieout(v_e, d);
    IF r.difference_cents <> 0 THEN RAISE EXCEPTION 'wrong deposit tie % on %: register % ledger %', p_label, d, r.register_cents, r.ledger_cents; END IF;
    IF EXISTS (SELECT 1 FROM deposit_balances(v_e, d) WHERE held_cents < 0) THEN RAISE EXCEPTION 'wrong: negative deposit % on %', p_label, d; END IF;
  END LOOP;
  FOR d IN SELECT DISTINCT (date_trunc('month', x) + interval '1 month' - interval '1 day')::date FROM generate_series(DATE '2026-10-01', gl_today(), '1 day') x LOOP
    SELECT * INTO r FROM gl_close_check_tenant_balances(v_e, d);
    IF r.ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'wrong tenant tie % on %: %', p_label, d, r.detail; END IF;
    SELECT * INTO r FROM close_check_deposits(v_e, d);
    IF r.ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'wrong deposit check % on %: %', p_label, d, r.detail; END IF;
  END LOOP;
  IF NOT v_cash AND pg_temp.dr(p_ent, 2) <> (SELECT sum(balance * 100) FROM ar_ledger a JOIN properties p ON p.id = a.property_id WHERE p.gl_entity_id = v_e) THEN
    RAISE EXCEPTION 'wrong: receivables % differ from what tenants owe, %', pg_temp.dr(p_ent, 2), p_label;
  END IF;
  RAISE NOTICE 'ok: every day ties: %', p_label;
END $$;

-- Accounts: 1 bank, 2 AR, 3 undeposited, 4 deposits, 5 prepaid, 6 equity, 7 rent, 8 other income, 9 damage income, 10 due from tenants, 11 second bank-like asset
INSERT INTO tenants (id, name) VALUES (pg_temp.id('a', 'f', 1), 'Birch Metalworks'), (pg_temp.id('b', 'f', 1), 'Alder Signs');
DO $$
DECLARE e TEXT; n INT;
BEGIN
  FOREACH e IN ARRAY ARRAY['a', 'b'] LOOP
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES (pg_temp.id(e, 'e', 1), CASE e WHEN 'a' THEN 'Ret Accrual LLC' ELSE 'Ret Cash LLC' END, CASE e WHEN 'a' THEN 'accrual' ELSE 'cash' END);
    INSERT INTO properties (id, name, gl_entity_id) VALUES (pg_temp.id(e, 'd', 1), 'Ret Park ' || e, pg_temp.id(e, 'e', 1));
    INSERT INTO units (id, property_id, suite) VALUES (pg_temp.id(e, 'a', 1), pg_temp.id(e, 'd', 1), '20');
    FOR n IN 1..20 LOOP
      INSERT INTO leases (id, unit_id, tenant_id) VALUES (pg_temp.id(e, 'b', n), pg_temp.id(e, 'a', 1), pg_temp.id(e, 'f', 1));
    END LOOP;
    INSERT INTO gl_accounts (id, entity_id, number, qb_name, account_type)
      SELECT pg_temp.id(e, 'c', x.n), pg_temp.id(e, 'e', 1), x.n::text, x.nm, x.ty FROM (VALUES
        (1, 'Bank', 'asset'), (2, 'Receivables', 'asset'), (3, 'Undeposited', 'asset'), (4, 'Deposits Held', 'liability'), (5, 'Prepaid', 'liability'),
        (6, 'Equity', 'equity'), (7, 'Rent', 'income'), (8, 'Other Income', 'income'), (9, 'Damage Income', 'income'), (10, 'Due From Tenants', 'asset'), (11, 'Other Asset', 'asset')) x(n, nm, ty);
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by)
      SELECT pg_temp.id(e, 'e', 1), x.r, pg_temp.id(e, 'c', x.n), 't' FROM (VALUES ('ar', 2), ('undeposited_funds', 3), ('security_deposit', 4), ('prepaid_rent', 5), ('rent', 7), ('other', 8)) x(r, n);
    INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES (pg_temp.id(e, 'e', 1), 'deposits_held', pg_temp.id(e, 'c', 4), 't');
  END LOOP;
END $$;

SET ROLE service_role;

-- ═══ Before the books start ═════════════════════════════════════════════════════════════════════
-- Lease 1: September rent 1,000 paid by check in September, returned after the start.
-- Lease 2: the same, but returned on Sep 20, before the start, and recorded before the tie-out: 1,000 is open.
SELECT pg_temp.chg(e, l, l, '2026-09-01', 'rent', 1000), pg_temp.pay(e, l, l, '2026-09-05', 1000) FROM unnest(ARRAY['a', 'b']) e, generate_series(1, 2) l;
SELECT pg_temp.ret('a', 2, '2026-09-20') ->> 'returned_on', pg_temp.ret('b', 2, '2026-09-20') ->> 'returned_on';
SELECT pg_temp.eq('the balance is open again', pg_temp.owes('a', 2), 100000);
SELECT pg_temp.eq('counted to the day before it came back', (gl_payment_counts_on('check', 'returned', '2026-09-20', '2026-09-19') AND NOT gl_payment_counts_on('check', 'returned', '2026-09-20', '2026-09-20'))::int, 1);
SELECT gl_post_opening_balance(pg_temp.id('a', 'e', 1), '2026-10-01', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.id('a', 'c', 1), 'debit_cents', 500000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 2), 'debit_cents', 100000),
  jsonb_build_object('account_id', pg_temp.id('a', 'c', 6), 'credit_cents', 600000)), 't') IS NOT NULL AS posted;
SELECT gl_post_opening_balance(pg_temp.id('b', 'e', 1), '2026-10-01', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.id('b', 'c', 1), 'debit_cents', 500000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 6), 'credit_cents', 500000)), 't') IS NOT NULL AS posted;
SELECT pg_temp.eq('the tie-out sees the 1,000 a bounced check left open', gl_confirm_ar_tieout(pg_temp.id('a', 'e', 1), 't'), 100000);
SELECT gl_confirm_ar_tieout(pg_temp.id('b', 'e', 1), 't');
SELECT pg_temp.eq('nothing posts for a check returned before the start', pg_temp.run('a') + pg_temp.run('b'), 0);
SELECT pg_temp.must_fail('nor when it is asked for by hand, accrual', $q$SELECT gl_post_ar_batch(pg_temp.id('a','e',1), gl_today(), jsonb_build_array(jsonb_build_object('kind','payment','source_id',pg_temp.id('a','2',2))), 't')$q$, '%opening balance%');
SELECT pg_temp.must_fail('nor when it is asked for by hand, cash', $q$SELECT gl_post_ar_cash_batch(pg_temp.id('b','e',1), gl_today(), jsonb_build_array(jsonb_build_object('kind','payment','source_id',pg_temp.id('b','2',2))), 't')$q$, '%tie-out snapshot%');

SELECT pg_temp.must_fail('P3 a return inside the settled opening balance', $q$SELECT pg_temp.ret('a', 1, '2026-09-25')$q$, '%books started on 2026-10-01%Use 2026-10-01 or later%');
SELECT pg_temp.ret('a', 1, '2026-10-03') ->> 'returned_on', pg_temp.ret('b', 1, '2026-10-03') ->> 'returned_on';
SELECT pg_temp.eq('pre-start: one posting each', pg_temp.run('a') + pg_temp.run('b'), 2);
SELECT pg_temp.eq('accrual: receivables up from the return date', pg_temp.dr('a', 2, '2026-10-03') - pg_temp.dr('a', 2, '2026-10-02'), 100000);
SELECT pg_temp.eq('accrual: undeposited waits for the bank''s negative line', pg_temp.dr('a', 3), -100000);
SELECT pg_temp.eq('cash: rent counted before the start is given back', pg_temp.dr('b', 7), 100000);
SELECT pg_temp.ties('pre-start, accrual', 'a'); SELECT pg_temp.ties('pre-start, cash', 'b');

-- ═══ One action, final, never by the way ════════════════════════════════════════════════════════
SELECT pg_temp.chg('a', 3, 3, '2026-10-01', 'rent', 700), pg_temp.pay('a', 3, 3, '2026-10-05', 700), pg_temp.pay('a', 3, 4, '2026-10-06', 50, 'ach_stripe');
SELECT pg_temp.must_fail('P1 a payment born returned', $q$INSERT INTO payments (lease_id, payment_date, amount, method, stripe_status, returned_on) VALUES (pg_temp.id('a','b',3), '2026-10-05', 1, 'check', 'returned', '2026-10-06')$q$, '%as received first%');
SELECT pg_temp.must_fail('P1 the status without a date', $q$UPDATE payments SET stripe_status = 'returned' WHERE id = pg_temp.id('a','2',3)$q$, '%needs the date%');
SELECT pg_temp.must_fail('P1 a date without the status', $q$UPDATE payments SET returned_on = '2026-10-08' WHERE id = pg_temp.id('a','2',3)$q$, '%needs the date%');
SELECT pg_temp.must_fail('P1 with another change', $q$UPDATE payments SET stripe_status = 'returned', returned_on = '2026-10-08', amount = 1 WHERE id = pg_temp.id('a','2',3)$q$, '%nothing else%');
SELECT pg_temp.must_fail('P4 without the record of who and why', $q$UPDATE payments SET stripe_status = 'returned', returned_on = '2026-10-08' WHERE id = pg_temp.id('a','2',3)$q$, '%written together%');
SELECT pg_temp.must_fail('P4 the record without the return', $q$INSERT INTO payment_returns (payment_id, entity_id, returned_on, reason, recorded_by) VALUES (pg_temp.id('a','2',3), pg_temp.id('a','e',1), '2026-10-08', 'x', 'x')$q$, '%written together%');
SELECT pg_temp.must_fail('P1 before it was received', $q$SELECT pg_temp.ret('a', 3, '2026-10-04')$q$, '%when it was received%');
SELECT pg_temp.must_fail('P1 in the future', $q$SELECT pg_temp.ret('a', 3, gl_today() + 1)$q$, '%and today%');
SELECT pg_temp.must_fail('no date', $q$SELECT pg_temp.ret('a', 3, NULL)$q$, '%needs the date%');
SELECT pg_temp.must_fail('no reason', $q$SELECT record_payment_return(pg_temp.id('a','2',3), '2026-10-08', ' ', NULL, NULL, 't')$q$, '%say why%');
SELECT pg_temp.must_fail('a fee of zero', $q$SELECT pg_temp.ret('a', 3, '2026-10-08', 0)$q$, '%more than zero%');
SELECT pg_temp.must_fail('P2 an ACH payment', $q$SELECT pg_temp.ret('a', 4, '2026-10-08')$q$, '%online payment%');
SELECT pg_temp.must_fail('P2 a returned date on an ACH payment', $q$UPDATE payments SET stripe_status = 'returned', returned_on = '2026-10-08' WHERE id = pg_temp.id('a','2',4)$q$, '%payments_returned_on_manual%');
SELECT pg_temp.must_fail('unknown payment', $q$SELECT record_payment_return(gen_random_uuid(), '2026-10-08', 'x', NULL, NULL, 't')$q$, '%payment not found%');
-- Recorded before anything of it posted: the payment and its return both reach the ledger, on their own days.
SELECT pg_temp.ret('a', 3, '2026-10-08', 3500) ->> 'fee_charge_id' IS NOT NULL AS fee_billed;
SELECT pg_temp.must_fail('a deposit that was never refunded', $q$SELECT deposit_owe_back(pg_temp.id('a','2',3), pg_temp.id('a','c',10), 't')$q$, '%nothing for them to owe back%');
SELECT pg_temp.must_fail('twice', $q$SELECT pg_temp.ret('a', 3, '2026-10-09')$q$, '%already recorded as returned on 2026-10-08%');
SELECT pg_temp.must_fail('P1 undone', $q$UPDATE payments SET stripe_status = NULL, returned_on = NULL WHERE id = pg_temp.id('a','2',3)$q$, '%that is final%');
SELECT pg_temp.must_fail('P1 turned into an ACH payment', $q$UPDATE payments SET method = 'ach_stripe', stripe_status = 'succeeded', returned_on = NULL WHERE id = pg_temp.id('a','2',3)$q$, '%that is final%');
SELECT pg_temp.must_fail('P1 deleted', $q$DELETE FROM payments WHERE id = pg_temp.id('a','2',3)$q$, '%stays on file%');
SELECT pg_temp.must_fail('P4 the record changed', $q$UPDATE payment_returns SET reason = 'x' WHERE payment_id = pg_temp.id('a','2',3)$q$, '%');
SELECT pg_temp.must_fail('P4 the record deleted', $q$DELETE FROM payment_returns WHERE payment_id = pg_temp.id('a','2',3)$q$, '%');
SELECT pg_temp.eq('the tenant owes the rent and the fee', pg_temp.owes('a', 3), 70000 + 3500 - 5000);
SELECT pg_temp.run('a');
SELECT pg_temp.eq('received Oct 5: rent paid', pg_temp.dr('a', 2, '2026-10-05'), 200000);
SELECT pg_temp.eq('unchanged through Oct 7 but for the ACH', pg_temp.dr('a', 2, '2026-10-07'), 200000 - 5000);
SELECT pg_temp.eq('open again Oct 8, with the fee', pg_temp.dr('a', 2, '2026-10-08'), 200000 - 5000 + 70000 + 3500);
SELECT pg_temp.must_fail('its return posts once', $q$SELECT gl_post_ar_batch(pg_temp.id('a','e',1), gl_today(), jsonb_build_array(jsonb_build_object('kind','payment_return','source_id',pg_temp.id('a','2',3))), 't')$q$, '%');
SELECT pg_temp.must_fail('no return for a check that was not returned', $q$SELECT pg_temp.pay('a', 3, 5, '2026-10-20', 10); SELECT gl_post_ar_batch(pg_temp.id('a','e',1), gl_today(), jsonb_build_array(jsonb_build_object('kind','payment','source_id',pg_temp.id('a','2',5)), jsonb_build_object('kind','payment_return','source_id',pg_temp.id('a','2',5))), 't')$q$, '%has not failed or been returned%');
SELECT pg_temp.ties('accrual, one bounced check', 'a');

-- ═══ Locked months: June-style bounce found late ════════════════════════════════════════════════
SELECT pg_temp.chg('a', 4, 6, '2026-10-01', 'rent', 900), pg_temp.pay('a', 4, 6, '2026-10-10', 900);
SELECT pg_temp.run('a');
CREATE TEMP TABLE frozen AS SELECT gl_close_trial_balance(pg_temp.id('a', 'e', 1), '2026-10-31') AS tb;
SELECT gl_lock_period(pg_temp.id('a', 'e', 1), '2026-09-01', 't'), gl_lock_period(pg_temp.id('a', 'e', 1), '2026-10-01', 't');
SELECT pg_temp.ret('a', 6, '2026-10-15', 2500) ->> 'returned_on';
SELECT pg_temp.run('a');
SELECT pg_temp.eq('P5 a return dated in a locked month posts on Nov 1', (SELECT count(*) FROM gl_ar_postings g JOIN gl_journal_entries e ON e.id = g.entry_id WHERE g.source_id = pg_temp.id('a', '2', 6) AND g.kind = 'payment_return' AND e.entry_date = '2026-11-01'), 1);
SELECT pg_temp.eq('the locked month is untouched', (SELECT (tb = gl_close_trial_balance(pg_temp.id('a', 'e', 1), '2026-10-31'))::int FROM frozen), 1);
SELECT pg_temp.eq('November ties', (SELECT ok::int FROM gl_close_check_tenant_balances(pg_temp.id('a', 'e', 1), '2026-11-30')), 1);
SELECT pg_temp.eq('nothing left to post', (SELECT ok::int FROM gl_close_check_tenant_activity(pg_temp.id('a', 'e', 1), '2026-11-30')), 1);

-- ═══ A check in a deposit with others, then the bank's negative line ════════════════════════════
INSERT INTO bank_accounts (id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, created_by)
  VALUES (pg_temp.id('a', '9', 1), pg_temp.id('a', 'e', 1), pg_temp.id('a', 'c', 1), 'Ret Checking', '0001', '2026-10-31', 500000, 't');
SELECT pg_temp.pay('a', 5, 11, '2026-11-03', 100), pg_temp.pay('a', 5, 12, '2026-11-03', 200), pg_temp.pay('a', 5, 13, '2026-11-03', 300);
SELECT pg_temp.run('a');
-- Recorded before the deposit is matched: the check must still be offered, or the deposit never adds up.
SELECT pg_temp.ret('a', 12, '2026-11-06') ->> 'returned_on';
SELECT pg_temp.run('a');
SELECT pg_temp.eq('all three checks are offered for the deposit', (SELECT sum(amount_cents) FROM bank_open_items(pg_temp.id('a', '9', 1)) WHERE item_date = '2026-11-03'), 60000);
SELECT pg_temp.eq('and the return for the bank''s negative line', (SELECT amount_cents FROM bank_open_items(pg_temp.id('a', '9', 1)) WHERE item_date = '2026-11-06'), -20000);
SELECT bank_import_statement(pg_temp.id('a', '9', 1), 'nov.csv', 'csv', repeat('a', 64), jsonb_build_array(
  jsonb_build_object('posted_date', '2026-11-04', 'amount_cents', 60000, 'description', 'DEPOSIT'),
  jsonb_build_object('posted_date', '2026-11-06', 'amount_cents', -20000, 'description', 'RETURNED ITEM')), 0, NULL, NULL, NULL, 't') IS NOT NULL AS imported;
DO $$
DECLARE v_acct UUID := pg_temp.id('a', '9', 1); r RECORD; v JSONB := '[]';
BEGIN
  FOR r IN SELECT t.id, t.amount_cents, (SELECT jsonb_agg(jsonb_build_object('journal_line_id', i.item_id, 'amount_cents', i.amount_cents)) FROM bank_open_items(v_acct) i
                   WHERE i.source = 'undeposited' AND i.item_date = CASE WHEN t.amount_cents > 0 THEN DATE '2026-11-03' ELSE DATE '2026-11-06' END) AS src
             FROM bank_transactions t WHERE t.bank_account_id = v_acct LOOP
    v := v || jsonb_build_array(jsonb_build_object('transaction_ids', jsonb_build_array(r.id), 'sources', r.src, 'lines', '[]'::jsonb, 'memo', 'Bank line', 'reason', 'test'));
  END LOOP;
  PERFORM bank_apply_matches(v_acct, v, false, 't');
END $$;
SELECT pg_temp.eq('both bank lines are matched', (SELECT count(*) FROM bank_lines(pg_temp.id('a', '9', 1), NULL, NULL) WHERE match_id IS NOT NULL), 2);
SELECT pg_temp.eq('the bank holds the two good checks', pg_temp.dr('a', 1) - 500000, 40000);
SELECT pg_temp.eq('nothing of this deposit is left undeposited', (SELECT count(*) FROM bank_open_items(pg_temp.id('a', '9', 1)) WHERE item_date BETWEEN '2026-11-02' AND '2026-11-30'), 0);

-- ═══ Rent and deposit in one check ══════════════════════════════════════════════════════════════
SELECT pg_temp.chg(e, 6, 20, '2026-11-01', 'security_deposit', 1000), pg_temp.chg(e, 6, 21, '2026-11-01', 'rent', 800), pg_temp.pay(e, 6, 20, '2026-11-02', 1800) FROM unnest(ARRAY['a', 'b']) e;
SELECT pg_temp.run('a'), pg_temp.run('b');
CREATE TEMP TABLE before_ret AS SELECT pg_temp.dr('b', 7) AS rent_b, pg_temp.dr('a', 7) AS rent_a, pg_temp.dr('a', 2) AS ar_a, pg_temp.dr('b', 3) AS uf_b;
SELECT pg_temp.eq('cash: the deposit is held', pg_temp.held('b', 6), 100000);
SELECT pg_temp.ret('a', 20, '2026-11-09') ->> 'returned_on', pg_temp.ret('b', 20, '2026-11-09') ->> 'returned_on';
SELECT pg_temp.must_fail('no refund of money that came back, before the run', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('b','b',6), 'refunded', gl_today(), 1, pg_temp.id('b','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%Post tenant activity first%');
SELECT pg_temp.must_fail('nor on an accrual company', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',6), 'refunded', gl_today(), 1, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%only $0.00 of the deposit%');
SELECT pg_temp.run('a'), pg_temp.run('b');
SELECT pg_temp.eq('cash: no deposit is held now', pg_temp.held('b', 6), 0);
SELECT pg_temp.eq('cash: it was held until then', pg_temp.held('b', 6, '2026-11-08'), 100000);
SELECT pg_temp.eq('cash: the rent is not income', pg_temp.dr('b', 7) - rent_b, 80000) FROM before_ret;
SELECT pg_temp.eq('cash: undeposited funds back out in full', pg_temp.dr('b', 3) - uf_b, -180000) FROM before_ret;
SELECT pg_temp.eq('accrual: rent stays earned', pg_temp.dr('a', 7) - rent_a, 0) FROM before_ret;
SELECT pg_temp.eq('accrual: all of it is receivable', pg_temp.dr('a', 2) - ar_a, 180000) FROM before_ret;
SELECT pg_temp.eq('accrual: billed, not collected', (SELECT uncollected_cents FROM deposit_balances(pg_temp.id('a', 'e', 1), gl_today()) WHERE lease_id = pg_temp.id('a', 'b', 6)), 100000);
SELECT pg_temp.eq('accrual: it was collected on Nov 8', (SELECT uncollected_cents FROM deposit_balances(pg_temp.id('a', 'e', 1), '2026-11-08') WHERE lease_id = pg_temp.id('a', 'b', 6)), 0);
SELECT pg_temp.ties('cash, rent and deposit', 'b');

-- ═══ The deposit was refunded first ═════════════════════════════════════════════════════════════
-- Accrual: the return itself puts it in receivables.
SELECT pg_temp.chg(e, 7, 30, '2026-11-01', 'security_deposit', 1000), pg_temp.pay(e, 7, 30, '2026-11-02', 1000) FROM unnest(ARRAY['a', 'b']) e;
SELECT pg_temp.run('a'), pg_temp.run('b');
SELECT deposit_record(pg_temp.id(e, '3', 30), pg_temp.id(e, 'b', 7), 'refunded', '2026-11-12', 100000, pg_temp.id(e, 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS refunded FROM unnest(ARRAY['a', 'b']) e;
SELECT pg_temp.eq('accrual asks for no account', (payment_return_preview(pg_temp.id('a', '2', 30)) ->> 'deposit_paid_out_cents')::bigint, 0);
SELECT pg_temp.eq('cash says what is owed back', (payment_return_preview(pg_temp.id('b', '2', 30)) ->> 'deposit_short_cents')::bigint, 100000);
SELECT pg_temp.ret('a', 30, '2026-11-14') ->> 'returned_on';
SELECT pg_temp.run('a');
SELECT pg_temp.eq('accrual: the tenant owes the refund back', pg_temp.owes('a', 7), 100000);
-- Cash: a person must say where it is kept, and only a sensible account will do.
SELECT pg_temp.must_fail('cash without the decision', $q$SELECT pg_temp.ret('b', 30, '2026-11-14')$q$, '%$1,000.00 of this tenant''s deposit was already refunded. Choose the account%');
SELECT pg_temp.must_fail('kept in income', $q$SELECT pg_temp.ret('b', 30, '2026-11-14', NULL, 7)$q$, '%choose an asset account%');
SELECT pg_temp.must_fail('kept in undeposited funds', $q$SELECT pg_temp.ret('b', 30, '2026-11-14', NULL, 3)$q$, '%choose an asset account%');
SELECT pg_temp.must_fail('kept in another company', $q$SELECT record_payment_return(pg_temp.id('b','2',30), '2026-11-14', 'NSF', NULL, pg_temp.id('a','c',10), 't')$q$, '%choose an asset account%');
SELECT pg_temp.eq('nothing was recorded by the refused tries', (SELECT count(*) FROM payments WHERE id = pg_temp.id('b', '2', 30) AND stripe_status IS NULL), 1);
SELECT pg_temp.must_fail('owed back with no decision on file', $q$INSERT INTO deposit_events (entity_id, lease_id, kind, event_date, cents, account_id, created_by) VALUES (pg_temp.id('b','e',1), pg_temp.id('b','b',7), 'owed_back', '2026-11-14', 5, pg_temp.id('b','c',10), 'x')$q$, '%written together%');
SELECT pg_temp.eq('recorded', (pg_temp.ret('b', 30, '2026-11-14', NULL, 10) ->> 'deposit_owed_back')::boolean::int, 1);
SELECT pg_temp.run('b');
SELECT pg_temp.eq('cash: due from the tenant', pg_temp.dr('b', 10), 100000);
SELECT pg_temp.eq('cash: from the day of the return', pg_temp.dr('b', 10, '2026-11-13'), 0);
SELECT pg_temp.eq('cash: no deposit held, none missing', pg_temp.held('b', 7), 0);
SELECT pg_temp.eq('cash: the app agrees', pg_temp.owes('b', 7), 100000);
SELECT pg_temp.ties('cash, refunded then returned', 'b');
SELECT pg_temp.must_fail('it cannot be voided by hand', $q$SELECT deposit_void((SELECT id FROM deposit_events WHERE lease_id = pg_temp.id('b','b',7) AND kind = 'owed_back'), gl_today(), 'x', 't')$q$, '%follows the returned payment by itself%');
SELECT pg_temp.must_fail('nor refunded again', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('b','b',7), 'refunded', gl_today(), 1, pg_temp.id('b','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%cannot go below zero%');
SELECT pg_temp.must_fail('decided twice', $q$SELECT deposit_owe_back(pg_temp.id('b','2',30), pg_temp.id('b','c',10), 't')$q$, '%already recorded that the tenant owes%');
-- The tenant pays 400, then the rest and 50 more.
SELECT pg_temp.pay('b', 7, 31, '2026-11-20', 400); SELECT pg_temp.run('b');
SELECT pg_temp.eq('cash: 600 is still due', pg_temp.dr('b', 10), 60000);
SELECT pg_temp.pay('b', 7, 32, '2026-11-25', 650); SELECT pg_temp.run('b');
SELECT pg_temp.eq('cash: settled', pg_temp.dr('b', 10), 0);
SELECT pg_temp.eq('cash: the tenant has a credit', pg_temp.owes('b', 7), -5000);
SELECT pg_temp.ties('cash, paid back', 'b');
BEGIN;  -- the refund check is voided after all: then the deposit is truly held again
SELECT deposit_void(pg_temp.id('b', '3', 30), gl_today(), 'never cashed', 't') IS NOT NULL AS ok;
SELECT pg_temp.eq('cash: refund voided, deposit held', pg_temp.held('b', 7), 100000);
SELECT pg_temp.eq('cash: nothing due', pg_temp.dr('b', 10), 0);
ROLLBACK;

-- Refund dated AFTER the return (nobody knew yet), repaid in between by date: each day is still exact.
SELECT pg_temp.chg('b', 8, 40, '2026-11-01', 'security_deposit', 500), pg_temp.pay('b', 8, 40, '2026-11-02', 500); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 40), pg_temp.id('b', 'b', 8), 'refunded', '2026-11-20', 50000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT pg_temp.ret('b', 40, '2026-11-10', NULL, 10) ->> 'returned_on'; SELECT pg_temp.run('b');
SELECT pg_temp.eq('nothing owed back before the refund', pg_temp.due('b', 8, '2026-11-19'), 0);
SELECT pg_temp.eq('owed back from the refund', pg_temp.due('b', 8, '2026-11-20'), 50000);
SELECT pg_temp.pay('b', 8, 41, '2026-11-15', 500); SELECT pg_temp.run('b');
SELECT pg_temp.eq('paid before the refund: nothing owed back', pg_temp.due('b', 8), 0);
SELECT pg_temp.ties('cash, refund after the return', 'b');
BEGIN;  -- voiding the refund while it is owed back clears it
SELECT pg_temp.chg('b', 9, 45, '2026-11-01', 'security_deposit', 500), pg_temp.pay('b', 9, 45, '2026-11-02', 500); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 45), pg_temp.id('b', 'b', 9), 'refunded', '2026-11-05', 50000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT pg_temp.ret('b', 45, '2026-11-10', NULL, 10) ->> 'returned_on'; SELECT pg_temp.run('b');
SELECT pg_temp.eq('due', pg_temp.due('b', 9), 50000);
SELECT deposit_void(pg_temp.id('b', '3', 45), '2026-11-30', 'refund stopped', 't') IS NOT NULL AS ok;
SELECT pg_temp.eq('cleared by the void', pg_temp.due('b', 9), 0);
SELECT pg_temp.eq('and nothing held', pg_temp.held('b', 9), 0);
SELECT pg_temp.ties('cash, refund voided', 'b');
ROLLBACK;

-- Applied to rent: the money left pays the deposit first, so the rent is unpaid again and nothing is short.
SELECT pg_temp.chg('b', 10, 50, '2026-11-01', 'security_deposit', 1000), pg_temp.pay('b', 10, 50, '2026-11-02', 1000), pg_temp.chg('b', 10, 51, '2026-11-05', 'rent', 600); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 50), pg_temp.id('b', 'b', 10), 'applied_rent', '2026-11-10', 60000, NULL, NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok; SELECT pg_temp.run('b');
SELECT pg_temp.must_fail('P2 a deposit used for rent is not a check', $q$SELECT record_payment_return((SELECT payment_id FROM deposit_events WHERE id = pg_temp.id('b','3',50)), gl_today(), 'x', NULL, NULL, 't')$q$, '%security deposit used for rent%');
SELECT pg_temp.eq('nothing owed back', (pg_temp.ret('b', 50, '2026-11-15') ->> 'deposit_owed_back')::boolean::int, 0); SELECT pg_temp.run('b');
SELECT pg_temp.eq('the tenant owes 1,000', pg_temp.owes('b', 10), 100000);
SELECT pg_temp.eq('held', pg_temp.held('b', 10), 0);
SELECT pg_temp.ties('cash, applied then returned', 'b');

-- Used for damages: no money came in, so on a cash company that income goes away first (O2).
SELECT pg_temp.chg('b', 11, 60, '2026-11-01', 'security_deposit', 1000), pg_temp.pay('b', 11, 60, '2026-11-02', 1000); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 60), pg_temp.id('b', 'b', 11), 'applied_damages', '2026-11-12', 30000, pg_temp.id('b', 'c', 9), NULL, NULL, NULL, NULL, 't') IS NOT NULL
   AND deposit_record(pg_temp.id('b', '3', 61), pg_temp.id('b', 'b', 11), 'refunded', '2026-11-12', 70000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT pg_temp.eq('the page says so beforehand', (payment_return_preview(pg_temp.id('b', '2', 60)) ->> 'deposit_used_cents')::bigint, 30000);
SELECT pg_temp.ret('b', 60, '2026-11-15', NULL, 10) ->> 'returned_on';
SELECT pg_temp.eq('the tenant owes it all at once', pg_temp.owes('b', 11), 100000);
SELECT pg_temp.must_fail('O2 damages', $q$SELECT pg_temp.run('b')$q$, '%$300.00 of the deposit of Alder Signs%was used for damages%Void that record first%');
SELECT deposit_void(pg_temp.id('b', '3', 60), '2026-11-12', 'the check bounced', 't') IS NOT NULL AS ok;
SELECT pg_temp.run('b');
SELECT pg_temp.eq('no damage income without money', pg_temp.dr('b', 9), 0);
SELECT pg_temp.eq('due from the tenant', pg_temp.dr('b', 10), 70000);
SELECT pg_temp.ties('cash, damages', 'b');

-- ACH: without a person's decision the run stops exactly as before; with it, the same path.
SELECT pg_temp.chg('b', 12, 70, '2026-11-01', 'security_deposit', 1000), pg_temp.pay('b', 12, 70, '2026-11-02', 1000, 'ach_stripe'); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 70), pg_temp.id('b', 'b', 12), 'refunded', '2026-11-12', 100000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT pg_temp.must_fail('not before it failed', $q$SELECT deposit_owe_back(pg_temp.id('b','2',70), pg_temp.id('b','c',10), 't')$q$, '%has not been returned%');
UPDATE payments SET stripe_status = 'returned' WHERE id = pg_temp.id('b', '2', 70);
SELECT pg_temp.must_fail('ACH: the run still stops by itself', $q$SELECT pg_temp.run('b')$q$, '%cannot go below zero%Payments and record that the tenant owes the deposit back%');
SELECT deposit_owe_back(pg_temp.id('b', '2', 70), pg_temp.id('b', 'c', 10), 't');
SELECT pg_temp.must_fail('one account per tenant', $q$SELECT pg_temp.chg('b', 12, 71, '2026-11-20', 'security_deposit', 5); SELECT pg_temp.pay('b', 12, 71, '2026-11-20', 5); SELECT pg_temp.ret('b', 71, '2026-11-21', NULL, 11)$q$, '%already kept in Due From Tenants%');
SELECT pg_temp.run('b');
SELECT pg_temp.eq('ACH: due from the tenant', pg_temp.dr('b', 10), 70000 + 100000);
SELECT pg_temp.ties('cash, ACH', 'b');

-- ═══ Balance forward from QuickBooks ════════════════════════════════════════════════════════════
RESET ROLE;
INSERT INTO gl_entities (id, name, accounting_basis) VALUES (pg_temp.id('c', 'e', 1), 'Ret Forward LLC', 'accrual');
INSERT INTO properties (id, name, gl_entity_id) VALUES (pg_temp.id('c', 'd', 1), 'Ret Park c', pg_temp.id('c', 'e', 1));
INSERT INTO units (id, property_id, suite) VALUES (pg_temp.id('c', 'a', 1), pg_temp.id('c', 'd', 1), '30');
INSERT INTO leases (id, unit_id, tenant_id) SELECT pg_temp.id('c', 'b', n), pg_temp.id('c', 'a', 1), pg_temp.id('a', 'f', 1) FROM generate_series(1, 4) n;
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) SELECT pg_temp.id('c', 'c', x.n), pg_temp.id('c', 'e', 1), x.nm, x.ty FROM (VALUES (1, 'Bank', 'asset'), (2, 'AR', 'asset'), (3, 'UF', 'asset'), (6, 'Equity', 'equity'), (7, 'Rent', 'income')) x(n, nm, ty);
INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) SELECT pg_temp.id('c', 'e', 1), x.r, pg_temp.id('c', 'c', x.n), 't' FROM (VALUES ('ar', 2), ('undeposited_funds', 3), ('rent', 7)) x(r, n);
SET ROLE service_role;
-- Lease 1: returned AFTER the forward date, recorded BEFORE the import. QuickBooks (0 owed on Aug 31) counted the check.
-- Lease 2: returned before that date: QuickBooks and the app both show it open.
-- Lease 3: forward first, return later, still before the ledger start. Lease 4: return after the start.
SELECT pg_temp.chg('c', l, l, '2026-08-01', 'rent', 1000), pg_temp.pay('c', l, l, '2026-08-05', 1000) FROM generate_series(1, 4) l;
SELECT pg_temp.ret('c', 1, '2026-09-03') ->> 'returned_on', pg_temp.ret('c', 2, '2026-08-20') ->> 'returned_on';
SELECT pg_temp.eq('the app balance on Aug 31 still counts it', balance_forward_app_cents(pg_temp.id('c', 'b', 1), '2026-08-31'), 0);
SELECT pg_temp.eq('and not the one already back', balance_forward_app_cents(pg_temp.id('c', 'b', 2), '2026-08-31'), 100000);
SELECT count(*) FROM apply_balance_forwards('2026-08-31', NULL, NULL, 't', jsonb_build_array(
  jsonb_build_object('lease_id', pg_temp.id('c', 'b', 1), 'qb_balance', 10, 'expected_app_balance', 0), jsonb_build_object('lease_id', pg_temp.id('c', 'b', 2), 'qb_balance', 1010, 'expected_app_balance', 1000),
  jsonb_build_object('lease_id', pg_temp.id('c', 'b', 3), 'qb_balance', 10, 'expected_app_balance', 0), jsonb_build_object('lease_id', pg_temp.id('c', 'b', 4), 'qb_balance', 10, 'expected_app_balance', 0)));
SELECT pg_temp.eq('lease 1 owes the check and the forward', pg_temp.owes('c', 1), 101000);
SELECT pg_temp.must_fail('P3 inside the QuickBooks balance', $q$SELECT pg_temp.ret('c', 3, '2026-08-31')$q$, '%settles this tenant''s account through 2026-08-31%2026-09-01 or later%');
SELECT pg_temp.ret('c', 3, '2026-09-10') ->> 'returned_on';
SELECT gl_post_opening_balance(pg_temp.id('c', 'e', 1), '2026-10-01', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('c', 'c', 2), 'debit_cents', 101000 * 3 + 1000), jsonb_build_object('account_id', pg_temp.id('c', 'c', 6), 'credit_cents', 101000 * 3 + 1000)), 't') IS NOT NULL AS ok;
SELECT pg_temp.eq('the tie-out is what tenants owed on Sep 30', gl_confirm_ar_tieout(pg_temp.id('c', 'e', 1), 't'), 304000);
SELECT pg_temp.ret('c', 4, '2026-10-02') ->> 'returned_on'; SELECT pg_temp.run('c');
SELECT pg_temp.eq('receivables = what tenants owe', pg_temp.dr('c', 2), pg_temp.owes('c', 1) + pg_temp.owes('c', 2) + pg_temp.owes('c', 3) + pg_temp.owes('c', 4));
SELECT pg_temp.eq('that is 4,040', pg_temp.dr('c', 2), 404000);

-- ═══ Found in review ════════════════════════════════════════════════════════════════════════════
-- The fee is new money owed from today, whatever day the bank returned the check: a due date weeks back would
-- make it overdue, and draw a late fee, before anybody had billed it.
SELECT pg_temp.pay('a', 17, 80, '2026-11-02', 100); SELECT pg_temp.ret('a', 80, '2026-11-05', 3500) ->> 'returned_on';
SELECT pg_temp.eq('the fee is charged on the bank''s date', (SELECT count(*) FROM charges WHERE idempotency_key = 'returned-fee:' || pg_temp.id('a', '2', 80) AND charge_date = '2026-11-05'), 1);
SELECT pg_temp.eq('and due no earlier than today', (SELECT count(*) FROM charges WHERE idempotency_key = 'returned-fee:' || pg_temp.id('a', '2', 80) AND due_date >= gl_today()), 1);
-- The close names both bank lines of a returned check until they are matched, on both bases, as bank matching does.
SELECT pg_temp.pay('b', 17, 80, '2026-11-02', 100); SELECT pg_temp.ret('b', 80, '2026-11-05') ->> 'returned_on';
CREATE TEMP TABLE waiting_before AS SELECT e, jsonb_array_length(gl_close_receipts_waiting(pg_temp.id(e, 'e', 1), pg_temp.id(e, 'c', 3), '2026-11-30')) AS n FROM unnest(ARRAY['a', 'b']) e;
SELECT pg_temp.run('a'), pg_temp.run('b');
SELECT pg_temp.eq('the close still waits for the check and its return, company ' || e, jsonb_array_length(gl_close_receipts_waiting(pg_temp.id(e, 'e', 1), pg_temp.id(e, 'c', 3), '2026-11-30')) - n, 2) FROM waiting_before;
-- A property no company owns: a check that came back this month is activity of this month too.
RESET ROLE;
INSERT INTO properties (id, name) VALUES (pg_temp.id('d', 'd', 1), 'Ret Orphan Park');
INSERT INTO units (id, property_id, suite) VALUES (pg_temp.id('d', 'a', 1), pg_temp.id('d', 'd', 1), '40');
INSERT INTO leases (id, unit_id, tenant_id) VALUES (pg_temp.id('d', 'b', 1), pg_temp.id('d', 'a', 1), pg_temp.id('a', 'f', 1));
SET ROLE service_role;
SELECT pg_temp.pay('d', 1, 1, '2026-10-28', 100);
SELECT pg_temp.eq('nothing happened there in November', (SELECT count(*) FROM jsonb_array_elements(gl_close_unassigned('2026-11-01')) x WHERE x.value ->> 'id' = pg_temp.id('d', 'd', 1)::text), 0);
SELECT pg_temp.ret('d', 1, '2026-11-04') ->> 'returned_on';
SELECT pg_temp.eq('the return did', (SELECT count(*) FROM jsonb_array_elements(gl_close_unassigned('2026-11-01')) x WHERE x.value ->> 'id' = pg_temp.id('d', 'd', 1)::text), 1);
SELECT pg_temp.eq('and October still counts the check', (SELECT count(*) FROM jsonb_array_elements(gl_close_unassigned('2026-10-01')) x WHERE x.value ->> 'id' = pg_temp.id('d', 'd', 1)::text), 1);
SELECT pg_temp.eq('nor in December', (SELECT count(*) FROM jsonb_array_elements(gl_close_unassigned('2026-12-01')) x WHERE x.value ->> 'id' = pg_temp.id('d', 'd', 1)::text), 0);
-- O2, the date of the void. Voided later than the return posts, the deposit would be short in between for ever: the
-- void cannot be made twice, so no run of this company could post again.
SELECT pg_temp.chg('b', 18, 81, '2026-10-01', 'security_deposit', 1000), pg_temp.pay('b', 18, 81, '2026-10-02', 1000); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 81), pg_temp.id('b', 'b', 18), 'applied_damages', '2026-10-12', 30000, pg_temp.id('b', 'c', 9), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
BEGIN;
SELECT pg_temp.ret('b', 81, '2026-10-20') ->> 'deposit_owed_back';
SELECT pg_temp.must_fail('O2 a void after the return', $q$SELECT deposit_void(pg_temp.id('b','3',81), '2026-10-21', 'x', 't')$q$, '%Date this void 2026-10-20 or earlier%');
SELECT deposit_void(pg_temp.id('b', '3', 81), '2026-10-20', 'the check bounced', 't') IS NOT NULL AS ok; SELECT pg_temp.run('b');
SELECT pg_temp.ties('cash, damages voided on the day of the return', 'b');
ROLLBACK;
BEGIN;  -- both in a closed month: the return posts on the first open day, so the void must be that day
SELECT gl_lock_period(pg_temp.id('b', 'e', 1), '2026-09-01', 't'), gl_lock_period(pg_temp.id('b', 'e', 1), '2026-10-01', 't');
SELECT pg_temp.ret('b', 81, '2026-10-20') ->> 'deposit_owed_back';
SELECT pg_temp.must_fail('O2 a void after the first open day', $q$SELECT deposit_void(pg_temp.id('b','3',81), '2026-11-05', 'x', 't')$q$, '%Date this void 2026-11-01 or earlier%');
SELECT deposit_void(pg_temp.id('b', '3', 81), '2026-11-01', 'the check bounced', 't') IS NOT NULL AS ok; SELECT pg_temp.run('b');
SELECT pg_temp.ties('cash, damages in a closed month', 'b');
ROLLBACK;
BEGIN;  -- voided first, on a later day, then the return: it cannot be dated before the void
SELECT deposit_void(pg_temp.id('b', '3', 81), '2026-11-20', 'the check bounced', 't') IS NOT NULL AS ok;
SELECT pg_temp.must_fail('O2 a return before a void already made', $q$SELECT pg_temp.ret('b', 81, '2026-10-20')$q$, '%voided on 2026-11-20%Use 2026-11-20 or later%');
SELECT pg_temp.eq('the page starts there', (payment_return_preview(pg_temp.id('b', '2', 81)) ->> 'earliest' = '2026-11-20')::int, 1);
SELECT pg_temp.ret('b', 81, '2026-11-20') ->> 'returned_on'; SELECT pg_temp.run('b');
SELECT pg_temp.ties('cash, damages voided first', 'b');
ROLLBACK;
-- The wrong payment was picked: the same payment recorded again on the return date puts every day right.
SELECT pg_temp.chg('b', 19, 82, '2026-11-01', 'security_deposit', 400), pg_temp.pay('b', 19, 82, '2026-11-02', 400); SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 82), pg_temp.id('b', 'b', 19), 'refunded', '2026-11-08', 40000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT pg_temp.ret('b', 82, '2026-11-15', NULL, 10) ->> 'returned_on'; SELECT pg_temp.run('b');
SELECT pg_temp.eq('owed back by mistake', pg_temp.due('b', 19), 40000);
SELECT pg_temp.pay('b', 19, 83, '2026-11-15', 400); SELECT pg_temp.run('b');
SELECT pg_temp.eq('nothing owed back on the day itself', pg_temp.due('b', 19, '2026-11-15'), 0);
SELECT pg_temp.eq('nor by the app', pg_temp.owes('b', 19), 0);
SELECT pg_temp.ties('cash, recorded again', 'b');

-- Tenant by tenant (0046): the owed-back step runs once per tenant for the whole company, so a tenant that is refused
-- must not take the others down, and a tenant that posts gets its owed-back record once.
BEGIN;
SELECT pg_temp.chg('b', l, 83 + l, '2026-11-01', 'security_deposit', 1000), pg_temp.pay('b', l, 83 + l, '2026-11-02', 1000) FROM generate_series(3, 5) l;
SELECT pg_temp.run('b');
SELECT deposit_record(pg_temp.id('b', '3', 83 + l), pg_temp.id('b', 'b', l), 'refunded', '2026-11-08', 70000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok FROM generate_series(3, 5) l;
SELECT deposit_record(pg_temp.id('b', '3', 90), pg_temp.id('b', 'b', 4), 'applied_damages', '2026-11-08', 30000, pg_temp.id('b', 'c', 9), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT count(pg_temp.ret('b', 83 + l, '2026-11-12', NULL, 10)) AS returned FROM generate_series(3, 5) l;  -- lease 4: O2, refused
SELECT count(pg_temp.ret('b', 81, '2026-10-20')) AS returned;  -- lease 18: damages, no decision, refused
CREATE TEMP TABLE by_tenant AS SELECT gl_post_ar_by_tenant(pg_temp.id('b', 'e', 1), gl_today(), (SELECT jsonb_agg(jsonb_build_object('kind', q.kind, 'source_id', q.source_id, 'lease_id', p.lease_id) ORDER BY q.item_date, q.source_id)
  FROM gl_close_ar_pending(pg_temp.id('b', 'e', 1), gl_today()) q JOIN payments p ON p.id = q.source_id), 't') AS r;
SELECT pg_temp.eq('two post', (r ->> 'posted')::bigint, 2) FROM by_tenant;
SELECT pg_temp.eq('the two others wait', (SELECT count(*) FROM jsonb_array_elements(r -> 'waiting') w WHERE w.value ->> 'lease_id' IN (pg_temp.id('b', 'b', 4)::text, pg_temp.id('b', 'b', 18)::text)), 2) FROM by_tenant;
SELECT pg_temp.eq('owed back, lease ' || l, pg_temp.due('b', l), CASE WHEN l = 4 THEN 0 ELSE 70000 END) FROM generate_series(3, 5) l;
SELECT pg_temp.eq('one record each', (SELECT count(*) FROM deposit_events WHERE kind = 'owed_back' AND lease_id IN (SELECT pg_temp.id('b', 'b', l) FROM generate_series(3, 5) l)), 2);
SELECT pg_temp.eq('nothing of the refused ones is in the books', (SELECT count(*) FROM gl_ar_cash_events WHERE kind = 'payment_return' AND source_id IN (pg_temp.id('b', '2', 81), pg_temp.id('b', '2', 87))), 0);
ROLLBACK;

-- ═══ Random: both bases against a plain replay kept by the test ═════════════════════════════════
DO $$
DECLARE e TEXT; i INT; k INT; l INT; amt INT; d DATE; pid UUID; r JSONB; n INT := 0; v_from DATE; want BIGINT; got BIGINT; m DATE; v_preview JSONB;
BEGIN
  PERFORM setseed(0.51);
  FOREACH e IN ARRAY ARRAY['a', 'b'] LOOP
    FOR i IN 1..350 LOOP
      l := 13 + floor(random() * 4)::int; k := floor(random() * 10)::int; amt := 1 + floor(random() * 900)::int; d := DATE '2026-11-01' + floor(random() * 35)::int;
      IF k < 3 THEN PERFORM pg_temp.chg(e, l, 1000 + i, d, CASE WHEN random() < 0.6 THEN 'security_deposit' ELSE 'rent' END, amt);
      ELSIF k < 6 THEN PERFORM pg_temp.pay(e, l, 1000 + i, d, amt, CASE WHEN random() < 0.8 THEN 'check' ELSE 'wire' END);
      ELSIF k = 6 THEN PERFORM pg_temp.run(e);
      ELSIF k = 7 THEN
        PERFORM pg_temp.run(e);
        BEGIN PERFORM deposit_record(gen_random_uuid(), pg_temp.id(e, 'b', l), 'refunded', d, CASE WHEN random() < 0.8 THEN GREATEST(1, (SELECT coalesce(max(b.available_cents), 0) FROM deposit_balances(pg_temp.id(e, 'e', 1), d) b WHERE b.lease_id = pg_temp.id(e, 'b', l))) ELSE amt * 50 END, pg_temp.id(e, 'c', 1), NULL, NULL, NULL, NULL, 't'); n := n + 1; k := 8;
        EXCEPTION WHEN check_violation OR restrict_violation THEN NULL; END;
      END IF;
      IF k >= 8 THEN  -- and after every refund, so the check behind it is often the one that bounces
        SELECT p.id, p.payment_date INTO pid, v_from FROM payments p WHERE p.lease_id = pg_temp.id(e, 'b', l) AND p.stripe_status IS NULL AND p.idempotency_key IS NULL ORDER BY p.amount * (0.5 + random()) DESC LIMIT 1;
        CONTINUE WHEN pid IS NULL;
        v_preview := payment_return_preview(pid);
        IF v_preview ->> 'problem' IS NOT NULL THEN RAISE EXCEPTION 'wrong: a plain check cannot be returned: %', v_preview; END IF;
        r := record_payment_return(pid, v_from + floor(random() * 12)::int, 'random', CASE WHEN random() < 0.3 THEN 2500 END, pg_temp.id(e, 'c', 10), 't');
        IF (r ->> 'deposit_owed_back')::boolean <> ((v_preview ->> 'deposit_paid_out_cents')::bigint > 0) THEN RAISE EXCEPTION 'wrong: the preview asked for another decision: % %', r, v_preview; END IF;
      END IF;
    END LOOP;
    PERFORM pg_temp.run(e);
    -- What each tenant owes, from the rows alone: charges, less payments, plus returns.
    FOR l IN 13..16 LOOP
      SELECT coalesce((SELECT sum(amount) FROM charges WHERE lease_id = pg_temp.id(e, 'b', l)), 0) * 100 - coalesce((SELECT sum(amount) FROM payments WHERE lease_id = pg_temp.id(e, 'b', l)), 0) * 100
           + coalesce((SELECT sum(p.amount) FROM payment_returns x JOIN payments p ON p.id = x.payment_id WHERE p.lease_id = pg_temp.id(e, 'b', l)), 0) * 100 INTO want;
      PERFORM pg_temp.eq('random ' || e || ' lease ' || l || ' owes', pg_temp.owes(e, l), want);
    END LOOP;
    -- Undeposited funds each month end: money in less money sent back, by the bank's dates.
    FOREACH m IN ARRAY ARRAY[DATE '2026-11-30', gl_today()] LOOP
      SELECT coalesce(sum(gl_exact_cents(p.amount)) FILTER (WHERE p.payment_date <= m), 0) - coalesce(sum(gl_exact_cents(p.amount)) FILTER (WHERE p.returned_on <= m), 0) INTO want
        FROM payments p WHERE p.lease_id IN (SELECT pg_temp.id(e, 'b', x) FROM generate_series(13, 16) x);
      SELECT coalesce(sum(j.debit_cents - j.credit_cents), 0) INTO got FROM gl_journal_lines j JOIN gl_journal_entries h ON h.id = j.entry_id
       WHERE j.account_id = pg_temp.id(e, 'c', 3) AND h.entry_date <= m
         AND h.id IN (SELECT entry_id FROM gl_ar_postings g JOIN payments p ON p.id = g.source_id WHERE p.lease_id IN (SELECT pg_temp.id(e, 'b', x) FROM generate_series(13, 16) x)
                      UNION ALL SELECT c.entry_id FROM gl_ar_cash_entries c JOIN gl_ar_cash_events g ON g.id = c.event_id WHERE g.lease_id IN (SELECT pg_temp.id(e, 'b', x) FROM generate_series(13, 16) x));
      PERFORM pg_temp.eq('random ' || e || ' undeposited on ' || m, got, want);
    END LOOP;
  END LOOP;
  SELECT count(*) INTO k FROM deposit_events WHERE lease_id IN (SELECT pg_temp.id('b', 'b', x) FROM generate_series(13, 16) x) AND kind IN ('owed_back', 'owed_back_paid');
  RAISE NOTICE 'random: % refunds, % owed-back records', n, k;
  IF n < 5 OR k < 4 THEN RAISE EXCEPTION 'wrong: too few random refunds (%) or owed-back records (%) to mean anything', n, k; END IF;
END $$;
SELECT pg_temp.ties('random, cash', 'b');
SELECT pg_temp.eq('random, accrual: November ties', (SELECT ok::int FROM gl_close_check_tenant_balances(pg_temp.id('a', 'e', 1), '2026-11-30')), 1);
SELECT pg_temp.eq('random, accrual: today ties', (SELECT ok::int FROM gl_close_check_tenant_balances(pg_temp.id('a', 'e', 1), gl_today())), 1);

-- ═══ Every function that reads tenant payments has been looked at ═══════════════════════════════
-- A new one fails here until someone decides what a returned check means to it and adds it.
RESET ROLE;
DO $$
DECLARE v_new TEXT; v_raw TEXT;
BEGIN
  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_new FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND p.prosrc ~* '(from|join|into|update|table charges,) +(public\.)?payments\M'
     AND p.proname NOT IN (
       -- ask one of the five questions of 0052
       'balance_forward_app_cents', 'balance_forward_insert_guard', 'close_check_deposits', 'deposit_tenant_owes', 'deposit_unpaid', 'deposit_unposted_reversals', 'deposit_owe_back',
       'gl_ar_tieout_source', 'gl_check_ar_cash_event', 'gl_check_ar_posting', 'gl_close_ar_pending', 'gl_close_check_tenant_exceptions', 'gl_close_tenant_balance', 'gl_payment_counted_on',
       'gl_post_ar_batch', 'gl_post_ar_cash_batch', 'payment_return_checked', 'payment_return_earliest', 'payment_return_preview', 'record_payment_return', 'bank_open_items', 'reserve_autopay_payment',
       -- count what the ledger's own events say (payment, payment_return), not the status
       'gl_ar_cash_alloc', 'gl_ar_cash_expected', 'deposit_short_without', 'deposit_void_by',
       -- ACH only, or only lock, name or find the row
       'apply_balance_forwards', 'reserve_payment_intent', 'balance_forward_guard', 'bank_lines', 'bank_never_deposited', 'deposit_check_event', 'deposit_record', 'deposit_void',
       'gl_confirm_ar_tieout', 'gl_close_signoff_build', 'gl_close_tenant_setup', 'gl_lease_ar_held',
       -- names a property no company owns that has any payment; one that came back is still activity there
       'gl_close_unassigned',
       -- 0052: the two bank lines of a returned check both wait to be matched
       'gl_close_receipts_waiting',
       -- only finds the lease an item is on
       'gl_post_ar_by_tenant');
  IF v_new IS NOT NULL THEN RAISE EXCEPTION 'wrong: these read payments and have not been checked for returned ones: %', v_new; END IF;
  SELECT string_agg(p.proname, ', ') INTO v_raw FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosrc ~ 'method <> ''ach_stripe'' THEN (RETURN )?true';
  IF v_raw IS NOT NULL THEN RAISE EXCEPTION 'wrong: still says every manual payment counts: %', v_raw; END IF;
END $$;
-- A signed-in browser reaches none of it.
SELECT pg_temp.eq('browser roles have no access', (SELECT count(*) FROM unnest(ARRAY['anon', 'authenticated']) r WHERE has_table_privilege(r, 'payment_returns', 'SELECT') OR has_table_privilege(r, 'deposit_owed_back', 'SELECT')
  OR has_function_privilege(r, 'record_payment_return(uuid,date,text,bigint,uuid,text)', 'EXECUTE') OR has_function_privilege(r, 'deposit_owe_back(uuid,uuid,text)', 'EXECUTE')), 0);
\echo books_returned_payments: all checks passed
