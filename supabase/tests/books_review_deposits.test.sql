-- 0047: independent review of deposits and owner funds. Runs after the gl_* suites, attacks as service_role.
-- Invented LLCs starting 2026-10-01. Amounts are cents. Each must_fail here was allowed before the review fixes.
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
CREATE OR REPLACE FUNCTION pg_temp.eq(p_label TEXT, p_got BIGINT, p_want BIGINT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'wrong %: got %, want %', p_label, p_got, p_want; END IF;
  RAISE NOTICE 'ok: % = %', p_label, p_want;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.id(p_ent TEXT, p_what TEXT, p_n INT) RETURNS UUID LANGUAGE sql IMMUTABLE AS
$$ SELECT ('fd' || p_ent || p_what || '0000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.held(p_lease UUID, p_on DATE) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce((SELECT held_cents FROM deposit_balances(gl_lease_entity(p_lease), p_on) WHERE lease_id = p_lease), 0) $$;
CREATE OR REPLACE FUNCTION pg_temp.cr(p_ent TEXT, p_n INT) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce(sum(credit_cents - debit_cents), 0)::bigint FROM gl_journal_lines WHERE account_id = pg_temp.id(p_ent, 'c', p_n) $$;
-- Shorthands. rec: a deposit record. post: tenant activity through today.
CREATE OR REPLACE FUNCTION pg_temp.rec(p_n INT, p_ent TEXT, p_lease INT, p_kind TEXT, p_on DATE, p_cents BIGINT, p_acct INT) RETURNS UUID LANGUAGE sql AS $$
  SELECT deposit_record(pg_temp.id(p_ent, '3', p_n), pg_temp.id(p_ent, 'b', p_lease), p_kind, p_on, p_cents, CASE WHEN p_acct IS NOT NULL THEN pg_temp.id(p_ent, 'c', p_acct) END, NULL, NULL, NULL, NULL, 't') $$;
CREATE OR REPLACE FUNCTION pg_temp.post(p_ent TEXT, VARIADIC p_items TEXT[]) RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE v JSONB := (SELECT jsonb_agg(jsonb_build_object('kind', split_part(x, ':', 1), 'source_id', split_part(x, ':', 2))) FROM unnest(p_items) x);
BEGIN
  IF (SELECT accounting_basis FROM gl_entities WHERE id = pg_temp.id(p_ent, 'e', 1)) = 'cash' THEN RETURN gl_post_ar_cash_batch(pg_temp.id(p_ent, 'e', 1), gl_today(), v, 't'); END IF;
  RETURN gl_post_ar_batch(pg_temp.id(p_ent, 'e', 1), gl_today(), v, 't');
END $$;

-- a accrual, b cash. Accounts: 1 bank, 2 AR, 3 undeposited, 4 deposits, 5 prepaid, 6 equity, 7 rent, 8 other income, 9 expense,
-- 10 payables, 11 due from, 12 due to, 13 distributions, 14 contributions, 15 second bank
INSERT INTO tenants (id, name) VALUES (pg_temp.id('a', 'f', 1), 'Birch Tools'), (pg_temp.id('b', 'f', 1), 'Elm Print');
DO $$
DECLARE e TEXT; n INT;
BEGIN
  FOREACH e IN ARRAY ARRAY['a', 'b'] LOOP
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES (pg_temp.id(e, 'e', 1), CASE e WHEN 'a' THEN 'Rev Accrual LLC' ELSE 'Rev Cash LLC' END, CASE e WHEN 'a' THEN 'accrual' ELSE 'cash' END);
    INSERT INTO properties (id, name, gl_entity_id) VALUES (pg_temp.id(e, 'd', 1), 'Rev Park ' || e, pg_temp.id(e, 'e', 1));
    INSERT INTO units (id, property_id, suite) VALUES (pg_temp.id(e, 'a', 1), pg_temp.id(e, 'd', 1), '10');
    FOR n IN 1..12 LOOP
      INSERT INTO leases (id, unit_id, tenant_id) VALUES (pg_temp.id(e, 'b', n), pg_temp.id(e, 'a', 1), pg_temp.id(e, 'f', 1));
    END LOOP;
    INSERT INTO gl_accounts (id, entity_id, number, qb_name, account_type)
      SELECT pg_temp.id(e, 'c', x.n), pg_temp.id(e, 'e', 1), x.n::text, x.nm, x.ty FROM (VALUES
        (1, 'Bank', 'asset'), (2, 'Receivables', 'asset'), (3, 'Undeposited', 'asset'), (4, 'Deposits Held', 'liability'), (5, 'Prepaid', 'liability'), (6, 'Equity', 'equity'), (7, 'Rent', 'income'), (8, 'Other Income', 'income'),
        (9, 'Repairs', 'expense'), (10, 'Payables', 'liability'), (11, 'Due From', 'asset'), (12, 'Due To', 'liability'), (13, 'Distributions', 'equity'), (14, 'Contributions', 'equity'), (15, 'Second Bank', 'asset')) x(n, nm, ty);
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by)
      SELECT pg_temp.id(e, 'e', 1), x.r, pg_temp.id(e, 'c', x.n), 't' FROM (VALUES ('ar', 2), ('undeposited_funds', 3), ('security_deposit', 4), ('prepaid_rent', 5), ('rent', 7), ('other', 8)) x(r, n);
    INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by)
      SELECT pg_temp.id(e, 'e', 1), x.r, pg_temp.id(e, 'c', x.n), 't' FROM (VALUES ('accounts_payable', 10), ('due_from_affiliates', 11), ('due_to_affiliates', 12), ('member_distributions', 13), ('member_contributions', 14)) x(r, n);
  END LOOP;
END $$;
INSERT INTO owner_members (id, name, created_by) VALUES (pg_temp.id('0', '1', 1), 'Rev Member One', 't'), (pg_temp.id('0', '1', 2), 'Rev Member Two', 't');

SET ROLE service_role;
-- Accrual: 1,400 of deposits, all listed on L8, though 400 of it was billed (and unpaid) on L9 before the start.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 90), pg_temp.id('a', 'b', 9), '2026-09-01', '2026-09-01', 'security_deposit', 400);
SELECT gl_post_opening_balance(pg_temp.id('a', 'e', 1), '2026-10-01', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.id('a', 'c', 1), 'debit_cents', 5000000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 2), 'debit_cents', 40000),
  jsonb_build_object('account_id', pg_temp.id('a', 'c', 4), 'credit_cents', 140000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 6), 'credit_cents', 4900000)), 't') IS NOT NULL AS ok;
SELECT gl_confirm_ar_tieout(pg_temp.id('a', 'e', 1), 't');
SELECT deposit_set_opening(pg_temp.id('a', 'e', 1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('a', 'b', 8), 'cents', 140000)), 't');
-- Cash: 2,000 on L8. L7 has a deposit billed before the start that the app shows as unpaid.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('b', '1', 90), pg_temp.id('b', 'b', 7), '2026-09-01', '2026-09-01', 'security_deposit', 2000);
SELECT gl_post_opening_balance(pg_temp.id('b', 'e', 1), '2026-10-01', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.id('b', 'c', 1), 'debit_cents', 5000000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 4), 'credit_cents', 200000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 6), 'credit_cents', 4800000)), 't') IS NOT NULL AS ok;
SELECT pg_temp.must_fail('S6 cash: on the opening list and still billed as unpaid', $q$SELECT deposit_set_opening(pg_temp.id('b','e',1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('b','b',7), 'cents', 200000)), 't')$q$, '%also shows $2,000.00 of a deposit billed%');
SELECT deposit_set_opening(pg_temp.id('b', 'e', 1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('b', 'b', 8), 'cents', 200000)), 't');
SELECT gl_confirm_ar_tieout(pg_temp.id('b', 'e', 1), 't');

-- S5: a billed deposit nobody paid, voided in the app but not yet in the ledger, is not refundable money.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 1), pg_temp.id('a', 'b', 1), '2026-10-01', '2026-10-01', 'security_deposit', 1000);
SELECT pg_temp.post('a', 'charge:' || pg_temp.id('a', '1', 1));
UPDATE charges SET voided_at = '2026-12-10 15:00Z', void_reason = 'never paid' WHERE id = pg_temp.id('a', '1', 1);
SELECT pg_temp.must_fail('S5 refunding a deposit that was billed, never paid and voided', $q$SELECT pg_temp.rec(1, 'a', 1, 'refunded', '2026-12-15', 100000, 1)$q$, '%Post tenant activity first%');
SELECT pg_temp.eq('nor is it shown as available', (SELECT available_cents FROM deposit_balances(pg_temp.id('a', 'e', 1), gl_today()) WHERE lease_id = pg_temp.id('a', 'b', 1)), 0);
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('a', 'e', 1), '2026-12-31');
  IF r.ok IS DISTINCT FROM false OR r.detail NOT LIKE 'Post tenant activity%' THEN RAISE EXCEPTION 'wrong close check with a deposit void not posted: %', r; END IF;
END $$;
-- The same on a cash LLC: a deposit whose ACH came back, and one whose charge was voided.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('b', '1', 1), pg_temp.id('b', 'b', 1), '2026-10-01', '2026-10-01', 'security_deposit', 500), (pg_temp.id('b', '1', 2), pg_temp.id('b', 'b', 2), '2026-10-01', '2026-10-01', 'security_deposit', 500);
INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES (pg_temp.id('b', '2', 1), pg_temp.id('b', 'b', 1), '2026-10-05', 500, 'ach_stripe', 'succeeded'), (pg_temp.id('b', '2', 2), pg_temp.id('b', 'b', 2), '2026-10-05', 500, 'check', NULL);
SELECT pg_temp.post('b', 'charge:' || pg_temp.id('b', '1', 1), 'charge:' || pg_temp.id('b', '1', 2), 'payment:' || pg_temp.id('b', '2', 1), 'payment:' || pg_temp.id('b', '2', 2));
UPDATE payments SET stripe_status = 'returned' WHERE id = pg_temp.id('b', '2', 1);
UPDATE charges SET voided_at = '2026-12-10 15:00Z', void_reason = 'x' WHERE id = pg_temp.id('b', '1', 2);
SELECT pg_temp.must_fail('S5 cash: refunding a deposit whose payment bounced', $q$SELECT pg_temp.rec(1, 'b', 1, 'refunded', '2026-12-15', 50000, 1)$q$, '%Post tenant activity first%');
SELECT pg_temp.must_fail('S5 cash: refunding a voided billed deposit', $q$SELECT pg_temp.rec(1, 'b', 2, 'refunded', '2026-12-15', 50000, 1)$q$, '%Post tenant activity first%');
SELECT pg_temp.post('b', 'payment_return:' || pg_temp.id('b', '2', 1), 'charge_void:' || pg_temp.id('b', '1', 2));
SELECT pg_temp.eq('once posted, neither is held', pg_temp.held(pg_temp.id('b', 'b', 1), gl_today()) + pg_temp.held(pg_temp.id('b', 'b', 2), gl_today()), 0);

-- S5 through a void: the receipt that covered a refund cannot be voided under it.
SELECT pg_temp.rec(3, 'a', 3, 'received', '2026-10-02', 100000, 1);
SELECT deposit_confirm_separate(pg_temp.id('a', '3', 3), 'second month');
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 3), pg_temp.id('a', 'b', 3), '2026-10-05', '2026-10-05', 'security_deposit', 1000);
SELECT pg_temp.post('a', 'charge:' || pg_temp.id('a', '1', 3));
SELECT pg_temp.rec(4, 'a', 3, 'refunded', '2026-10-20', 100000, 1);
SELECT pg_temp.must_fail('S5 voiding the receipt that a refund used', $q$SELECT deposit_void(pg_temp.id('a','3',3), '2026-10-25', 'x', 't')$q$, '%$1,000.00 more%than was collected%');
SELECT deposit_void(pg_temp.id('a', '3', 4), '2026-10-25', 'x', 't') IS NOT NULL AS ok;
SELECT deposit_void(pg_temp.id('a', '3', 3), '2026-10-25', 'x', 't') IS NOT NULL AS ok;

-- S5 between the record's date and today: 1,000 of 2,000 was collected until December and it was refunded in November.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 4), pg_temp.id('a', 'b', 4), '2026-10-01', '2026-10-01', 'security_deposit', 2000);
INSERT INTO payments (id, lease_id, payment_date, amount, method) VALUES (pg_temp.id('a', '2', 4), pg_temp.id('a', 'b', 4), '2026-10-02', 1000, 'check'), (pg_temp.id('a', '2', 5), pg_temp.id('a', 'b', 4), '2026-12-01', 1000, 'check');
SELECT pg_temp.post('a', 'charge:' || pg_temp.id('a', '1', 4), 'payment:' || pg_temp.id('a', '2', 4), 'payment:' || pg_temp.id('a', '2', 5));
SELECT pg_temp.rec(5, 'a', 4, 'refunded', '2026-11-01', 100000, 1);
SELECT pg_temp.must_fail('S5 a back-dated refund of money already refunded', $q$SELECT pg_temp.rec(6, 'a', 4, 'refunded', '2026-10-05', 100000, 1)$q$, '%only $0.00%2026-11-01%');

-- An application voided in a later month would leave October 300 short for good: its payment is gone.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 7), pg_temp.id('a', 'b', 8), '2026-10-01', '2026-10-01', 'rent', 300);
SELECT pg_temp.post('a', 'charge:' || pg_temp.id('a', '1', 7));
SELECT pg_temp.rec(7, 'a', 8, 'applied_rent', '2026-10-28', 30000, NULL);
SELECT pg_temp.must_fail('S7 an application voided in a later month', $q$SELECT deposit_void(pg_temp.id('a','3',7), '2026-11-05', 'wrong tenant', 't')$q$, '%in the month of the application (2026-10)%');
SELECT deposit_void(pg_temp.id('a', '3', 7), '2026-10-31', 'wrong tenant', 't') IS NOT NULL AS ok;
SELECT pg_temp.eq('October holds the whole deposit again', pg_temp.held(pg_temp.id('a', 'b', 8), '2026-10-31'), 140000);
SELECT pg_temp.must_fail('a resent request whose record was voided', $q$SELECT pg_temp.rec(7, 'a', 8, 'applied_rent', '2026-10-28', 30000, NULL)$q$, '%already used%');

-- S3 on a lease with no record here: the opening list put its deposit on another lease.
UPDATE charges SET voided_at = '2026-12-01 15:00Z', void_reason = 'x' WHERE id = pg_temp.id('a', '1', 90);
SELECT pg_temp.must_fail('S3 a billed deposit listed under another lease, then voided', $q$SELECT pg_temp.post('a', 'charge_void_pre:' || pg_temp.id('a','1',90))$q$, '%at -$400.00 on 2026-12-01%another lease%');
SELECT deposit_record(pg_temp.id('a', '3', 8), pg_temp.id('a', 'b', 8), 'transferred_lease', '2026-10-01', 40000, NULL, pg_temp.id('a', 'b', 9), NULL, 'listed under the wrong lease', NULL, 't');
SELECT pg_temp.post('a', 'charge_void:' || pg_temp.id('a', '1', 1), 'charge_void_pre:' || pg_temp.id('a', '1', 90));
SELECT pg_temp.eq('then it posts, and the lease is at zero', pg_temp.held(pg_temp.id('a', 'b', 9), gl_today()), 0);

-- Accounts with their own subledger, or that are not the bank.
SELECT pg_temp.must_fail('a refund through payables', $q$SELECT pg_temp.rec(9, 'a', 8, 'refunded', '2026-12-15', 100, 10)$q$, '%payables%');
SELECT pg_temp.must_fail('a refund through due to affiliates', $q$SELECT pg_temp.rec(9, 'a', 8, 'refunded', '2026-12-15', 100, 12)$q$, '%affiliates%');
SELECT owner_set_ownership(pg_temp.id(e, 'e', 1), '2020-01-01', jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0', '1', 1), 'share_units', 50000000), jsonb_build_object('member_id', pg_temp.id('0', '1', 2), 'share_units', 50000000)), 't') IS NOT NULL AS ok FROM unnest(ARRAY['a', 'b']) e;
CREATE OR REPLACE FUNCTION pg_temp.dist(p_n INT, p_acct INT, p_splits JSONB, p_reason TEXT) RETURNS UUID LANGUAGE sql AS $$
  SELECT owner_record_transfer(pg_temp.id('0', '2', p_n), 'distribution', NULL, pg_temp.id('a', 'e', 1), pg_temp.id('a', 'c', p_acct), NULL, NULL, '2026-11-02', 1000, NULL, NULL, p_splits, p_reason, 't') $$;
SELECT pg_temp.must_fail('a distribution paid out of undeposited funds', 'SELECT pg_temp.dist(9, 3, NULL, NULL)', '%choose the bank account%');

-- A resent request must be the same request: another bank account or split was reported as recorded.
SELECT pg_temp.dist(1, 1, NULL, NULL);
SELECT pg_temp.dist(1, 1, NULL, NULL);
SELECT pg_temp.must_fail('the same id from another bank account', 'SELECT pg_temp.dist(1, 15, NULL, NULL)', '%already used%');
SELECT pg_temp.must_fail('the same id with another split', $q$SELECT pg_temp.dist(1, 1, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0','1',1), 'cents', 1000)), 'advance')$q$, '%already used%');
SELECT pg_temp.dist(2, 1, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0', '1', 1), 'cents', 1000), jsonb_build_object('member_id', pg_temp.id('0', '1', 2), 'cents', 0)), 'advance');
SELECT pg_temp.dist(2, 1, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0', '1', 1), 'cents', 1000), jsonb_build_object('member_id', pg_temp.id('0', '1', 2), 'cents', 0)), 'advance');
SELECT owner_void_transfer(pg_temp.id('0', '2', 2), '2026-11-03', 'x', 't');
SELECT pg_temp.must_fail('the same id after a void', $q$SELECT pg_temp.dist(2, 1, jsonb_build_array(jsonb_build_object('member_id', pg_temp.id('0','1',1), 'cents', 1000)), 'advance')$q$, '%already used%');

-- Both doors at once: random charges, payments, bounces, voids, runs and deposit records on both bases. After every
-- run the register ties, nothing is negative, no uncollected money went out, and every dollar received is in one place.
DO $$
DECLARE
  e TEXT; i INT; l UUID; k INT; amt BIGINT; dt DATE; v UUID; x RECORD; n JSONB; runs INT := 0; refused INT := 0; recs INT := 0; ent UUID; app BIGINT; r RECORD; since DATE;
BEGIN
  PERFORM setseed(0.77);
  FOREACH e IN ARRAY ARRAY['a', 'b'] LOOP
    ent := pg_temp.id(e, 'e', 1);
    FOR i IN 1..260 LOOP
      l := pg_temp.id(e, 'b', 10 + floor(random() * 3)::int); k := floor(random() * 11); amt := 100 * (1 + floor(random() * 900)::bigint); dt := DATE '2026-10-01' + floor(random() * 80)::int;
      IF k = 0 THEN
        INSERT INTO charges (lease_id, charge_date, due_date, type, amount) VALUES (l, dt, dt, 'security_deposit', amt / 100.0);
      ELSIF k <= 2 THEN
        INSERT INTO charges (lease_id, charge_date, due_date, type, amount) VALUES (l, dt, dt, 'rent', amt / 100.0);
      ELSIF k <= 5 THEN
        INSERT INTO payments (lease_id, payment_date, amount, method, stripe_status) VALUES (l, dt, amt / 100.0, CASE WHEN k = 5 THEN 'ach_stripe' ELSE 'check' END, CASE WHEN k = 5 THEN 'succeeded' END);
      ELSIF k = 6 THEN
        UPDATE payments SET stripe_status = 'returned' WHERE id = (SELECT id FROM payments WHERE lease_id = l AND stripe_status = 'succeeded' ORDER BY id LIMIT 1);
      ELSIF k = 7 THEN
        UPDATE charges SET voided_at = now(), void_reason = 'r' WHERE id = (SELECT id FROM charges WHERE lease_id = l AND voided_at IS NULL ORDER BY id LIMIT 1);
      ELSIF k <= 9 THEN
        BEGIN
          v := gen_random_uuid();
          SELECT (ARRAY['received', 'refunded', 'applied_rent', 'applied_damages', 'interest'])[1 + floor(random() * 5)::int] AS kind INTO x;
          PERFORM deposit_record(v, l, x.kind, dt, amt, CASE x.kind WHEN 'applied_rent' THEN NULL WHEN 'applied_damages' THEN pg_temp.id(e, 'c', 8) WHEN 'interest' THEN pg_temp.id(e, 'c', 9) ELSE pg_temp.id(e, 'c', 1) END, NULL, NULL, NULL, CASE x.kind WHEN 'received' THEN 'separate' END, 't');
          recs := recs + 1;
        EXCEPTION WHEN check_violation THEN refused := refused + 1; END;
      ELSE
        BEGIN
          SELECT jsonb_agg(jsonb_build_object('kind', q.kind, 'source_id', q.source_id) ORDER BY q.item_date, array_position(ARRAY['charge', 'charge_void', 'payment', 'payment_return'], q.kind), q.source_id) INTO n
            FROM gl_close_ar_pending(ent, gl_today()) q WHERE q.source_id IN (SELECT c.id FROM charges c WHERE c.lease_id >= pg_temp.id(e, 'b', 10) AND c.lease_id <= pg_temp.id(e, 'b', 12) UNION ALL SELECT p.id FROM payments p WHERE p.lease_id >= pg_temp.id(e, 'b', 10) AND p.lease_id <= pg_temp.id(e, 'b', 12));
          CONTINUE WHEN n IS NULL;
          IF e = 'a' THEN PERFORM gl_post_ar_batch(ent, gl_today(), n, 't'); ELSE PERFORM gl_post_ar_cash_batch(ent, gl_today(), n, 't'); END IF;
          SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED;
          runs := runs + 1;
        EXCEPTION WHEN check_violation THEN
          IF SQLERRM NOT LIKE '%cannot go below zero%' THEN RAISE; END IF;
          refused := refused + 1; CONTINUE;
        END;
        SELECT sum(deposit_tenant_owes(z.id, NULL)) INTO app FROM leases z WHERE gl_lease_entity(z.id) = ent;
        IF e = 'a' AND app <> -pg_temp.cr('a', 2) THEN RAISE EXCEPTION 'wrong receivables after step %: app %, ledger %', i, app, -pg_temp.cr('a', 2); END IF;
        IF e = 'b' AND (SELECT coalesce(sum(gl_exact_cents(p.amount)), 0) FROM payments p WHERE gl_lease_entity(p.lease_id) = ent AND gl_payment_counts(p.method, p.stripe_status))
             <> pg_temp.cr('b', 7) + pg_temp.cr('b', 5) + (SELECT coalesce(sum(m.cents), 0) FROM deposit_movements(ent, NULL) m WHERE m.what LIKE 'billed%') THEN
          RAISE EXCEPTION 'wrong: cash received is not income + credits + deposits after step %', i;
        END IF;
        SELECT coalesce(sum(gl_exact_cents(p.amount)), 0) INTO app FROM payments p WHERE gl_lease_entity(p.lease_id) = ent AND gl_payment_counts(p.method, p.stripe_status) AND coalesce(p.idempotency_key, '') NOT LIKE 'deposit-apply:%';
        IF app <> -pg_temp.cr(e, 3) THEN RAISE EXCEPTION 'wrong undeposited funds after step %: checks %, ledger %', i, app, -pg_temp.cr(e, 3); END IF;
        FOR since IN SELECT DISTINCT m.moved_on FROM deposit_movements(ent, NULL) m LOOP
          SELECT * INTO r FROM deposit_tieout(ent, since);
          IF r.difference_cents <> 0 OR EXISTS (SELECT 1 FROM deposit_balances(ent, since) b WHERE b.held_cents < 0) THEN RAISE EXCEPTION 'wrong register on % after step %', since, i; END IF;
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;
  IF runs < 15 OR recs < 20 OR refused < 20 THEN RAISE EXCEPTION 'wrong: the random test did too little (% runs, % records, % refused)', runs, recs, refused; END IF;
  RAISE NOTICE 'ok: both doors at random: % runs, % records, % refused', runs, recs, refused;
END $$;
RESET ROLE;
DO $$ BEGIN RAISE NOTICE 'books_review_deposits: all checks passed'; END $$;
