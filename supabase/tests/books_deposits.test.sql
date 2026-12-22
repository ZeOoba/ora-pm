-- 0045: security deposits. Runs after the gl_* suites (scripts/verify-gl-sql.sh), attacks as service_role.
-- Two invented LLCs, both starting 2026-10-01: 'Dep Accrual LLC' and 'Dep Cash LLC'. Amounts are cents.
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
-- Ids: 'de' + company letter + kind digit. Leases b, accounts c, properties d, units a, tenants f, entities e.
CREATE OR REPLACE FUNCTION pg_temp.id(p_ent TEXT, p_what TEXT, p_n INT) RETURNS UUID LANGUAGE sql IMMUTABLE AS
$$ SELECT ('de' || p_ent || p_what || '0000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.held(p_lease UUID, p_on DATE) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce((SELECT held_cents FROM deposit_balances(gl_lease_entity(p_lease), p_on) WHERE lease_id = p_lease), 0) $$;
-- Ledger balance of an account straight from the journal (credit-positive), independent of the module.
CREATE OR REPLACE FUNCTION pg_temp.cr(p_ent TEXT, p_n INT) RETURNS BIGINT LANGUAGE sql AS
$$ SELECT coalesce(sum(credit_cents - debit_cents), 0)::bigint FROM gl_journal_lines WHERE account_id = pg_temp.id(p_ent, 'c', p_n) $$;
-- The company total ties to the account on EVERY day from the opening to today, and no lease is ever below zero.
CREATE OR REPLACE FUNCTION pg_temp.ties(p_label TEXT, p_ent TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE d DATE; r RECORD;
BEGIN
  FOR d IN SELECT x::date FROM generate_series(DATE '2026-09-30', gl_today(), '1 day') x LOOP
    SELECT * INTO r FROM deposit_tieout(pg_temp.id(p_ent, 'e', 1), d);
    IF r.difference_cents <> 0 THEN RAISE EXCEPTION 'wrong tie % on %: register % ledger %', p_label, d, r.register_cents, r.ledger_cents; END IF;
    IF EXISTS (SELECT 1 FROM deposit_balances(pg_temp.id(p_ent, 'e', 1), d) WHERE held_cents < 0) THEN RAISE EXCEPTION 'wrong: negative deposit % on %', p_label, d; END IF;
  END LOOP;
  RAISE NOTICE 'ok: ties every day: %', p_label;
END $$;

-- Accounts: 1 bank, 2 AR, 3 undeposited, 4 deposits, 5 prepaid, 6 equity, 7 rent income, 8 damage income, 9 interest expense, 10 clearing
INSERT INTO tenants (id, name) VALUES (pg_temp.id('a', 'f', 1), 'Maple Tools'), (pg_temp.id('b', 'f', 1), 'Cedar Print');
DO $$
DECLARE e TEXT; n INT;
BEGIN
  FOREACH e IN ARRAY ARRAY['a', 'b'] LOOP
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES (pg_temp.id(e, 'e', 1), CASE e WHEN 'a' THEN 'Dep Accrual LLC' ELSE 'Dep Cash LLC' END, CASE e WHEN 'a' THEN 'accrual' ELSE 'cash' END);
    INSERT INTO properties (id, name, gl_entity_id) VALUES (pg_temp.id(e, 'd', 1), 'Dep Park ' || e, pg_temp.id(e, 'e', 1));
    INSERT INTO units (id, property_id, suite) VALUES (pg_temp.id(e, 'a', 1), pg_temp.id(e, 'd', 1), '10');
    FOR n IN 1..9 LOOP
      INSERT INTO leases (id, unit_id, tenant_id) VALUES (pg_temp.id(e, 'b', n), pg_temp.id(e, 'a', 1), pg_temp.id(e, 'f', 1));
    END LOOP;
    INSERT INTO gl_accounts (id, entity_id, number, qb_name, account_type)
      SELECT pg_temp.id(e, 'c', x.n), pg_temp.id(e, 'e', 1), x.n::text, x.nm, x.ty FROM (VALUES
        (1, 'Bank', 'asset'), (2, 'Receivables', 'asset'), (3, 'Undeposited', 'asset'), (4, 'Deposits Held', 'liability'), (5, 'Prepaid', 'liability'),
        (6, 'Equity', 'equity'), (7, 'Rent', 'income'), (8, 'Damage Income', 'income'), (9, 'Interest Expense', 'expense'), (10, 'Closing Clearing', 'liability'), (11, 'Other Deposits', 'liability')) x(n, nm, ty);
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by)
      SELECT pg_temp.id(e, 'e', 1), x.r, pg_temp.id(e, 'c', x.n), 't' FROM (VALUES ('ar', 2), ('undeposited_funds', 3), ('security_deposit', 4), ('prepaid_rent', 5), ('rent', 7), ('other', 8)) x(r, n);
  END LOOP;
END $$;

SET ROLE service_role;

-- ═══ Accrual ════════════════════════════════════════════════════════════════════════════════════
-- Opening: bank 9,000, AR 400, deposits 8,000 (L1 5,000; L2 3,000, of which 400 was billed in the app before
-- the start and is still unpaid). The app's open AR is that 400.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 1), pg_temp.id('a', 'b', 2), '2026-09-01', '2026-09-01', 'security_deposit', 400);
SELECT pg_temp.must_fail('no deposit record before the opening balance', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',1), 'received', '2026-10-05', 100, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%opening balance of Dep Accrual LLC first%');
SELECT gl_post_opening_balance(pg_temp.id('a', 'e', 1), '2026-10-01', jsonb_build_array(
  jsonb_build_object('account_id', pg_temp.id('a', 'c', 1), 'debit_cents', 900000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 2), 'debit_cents', 40000),
  jsonb_build_object('account_id', pg_temp.id('a', 'c', 4), 'credit_cents', 800000), jsonb_build_object('account_id', pg_temp.id('a', 'c', 6), 'credit_cents', 140000)), 't') IS NOT NULL AS posted;
SELECT gl_confirm_ar_tieout(pg_temp.id('a', 'e', 1), 't');
SELECT pg_temp.must_fail('S4 an opening list a cent short', $q$SELECT deposit_set_opening(pg_temp.id('a','e',1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('a','b',1), 'cents', 500000), jsonb_build_object('lease_id', pg_temp.id('a','b',2), 'cents', 299999)), 't')$q$, '%difference $0.01%');
SELECT pg_temp.must_fail('S4 one lease twice', $q$SELECT deposit_set_opening(pg_temp.id('a','e',1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('a','b',1), 'cents', 500000), jsonb_build_object('lease_id', pg_temp.id('a','b',1), 'cents', 300000)), 't')$q$, '%deposit_events_opening_key%');
SELECT pg_temp.must_fail('S4 a lease of another company', $q$SELECT deposit_set_opening(pg_temp.id('a','e',1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('b','b',1), 'cents', 800000)), 't')$q$, '%does not belong to that company%');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('a', 'e', 1), '2026-10-31');
  IF r.ok IS DISTINCT FROM false OR r.difference_cents <> 800000 OR r.detail NOT LIKE '%opening deposit list%' THEN RAISE EXCEPTION 'wrong close check before the list: %', r; END IF;
END $$;
SELECT deposit_set_opening(pg_temp.id('a', 'e', 1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('a', 'b', 1), 'cents', 500000), jsonb_build_object('lease_id', pg_temp.id('a', 'b', 2), 'cents', 300000)), 't');
SELECT pg_temp.ties('accrual opening', 'a');
SELECT pg_temp.eq('the opening list posts nothing', (SELECT count(*) FROM gl_document_postings WHERE entity_id = pg_temp.id('a', 'e', 1)), 0);
SELECT pg_temp.must_fail('S4 a second list', $q$SELECT deposit_set_opening(pg_temp.id('a','e',1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('a','b',3), 'cents', 1)), 't')$q$, '%already has an opening deposit list%');
SELECT pg_temp.must_fail('S4 a direct extra opening row', $q$INSERT INTO deposit_events (entity_id, lease_id, kind, event_date, cents, created_by) VALUES (pg_temp.id('a','e',1), pg_temp.id('a','b',3), 'opening', '2026-09-30', 1, 'x')$q$, '%the opening deposit list is%');
SELECT pg_temp.must_fail('S5 the unpaid part of an opening deposit cannot be refunded', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',2), 'refunded', '2026-10-05', 260001, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%only $2,600.00 of the deposit%collected%');

-- Billed in the app: L3 deposit 2,000, half paid. The register reads it from the ledger, once.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 3), pg_temp.id('a', 'b', 3), '2026-10-01', '2026-10-01', 'security_deposit', 2000), (pg_temp.id('a', '1', 4), pg_temp.id('a', 'b', 3), '2026-10-01', '2026-10-01', 'rent', 700);
INSERT INTO payments (id, lease_id, payment_date, amount, method) VALUES (pg_temp.id('a', '2', 3), pg_temp.id('a', 'b', 3), '2026-10-04', 1000, 'check');
SELECT pg_temp.must_fail('S6 a billed, unpaid deposit cannot also be recorded as received', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',3), 'received', '2026-10-05', 100000, pg_temp.id('a','c',1), NULL, NULL, NULL, 'it is separate', 't')$q$, '%Record this check under Payments%');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('a', 'e', 1), '2026-10-31');
  IF r.ok IS DISTINCT FROM false OR r.detail NOT LIKE 'Post tenant activity%' THEN RAISE EXCEPTION 'wrong close check with an unposted billed deposit: %', r; END IF;
END $$;
SELECT pg_temp.must_fail('S3 a billed deposit not yet posted cannot be refunded', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',3), 'refunded', '2026-10-05', 100000, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%post it first%');
SELECT gl_post_ar_batch(pg_temp.id('a', 'e', 1), '2026-10-31', jsonb_build_array(jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('a', '1', 3)), jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('a', '1', 4)), jsonb_build_object('kind', 'payment', 'source_id', pg_temp.id('a', '2', 3))), 't');
SELECT pg_temp.eq('accrual: billed deposit is in the register once', pg_temp.held(pg_temp.id('a', 'b', 3), '2026-10-31'), 200000);
SELECT pg_temp.eq('accrual: half of it is not collected', (SELECT uncollected_cents FROM deposit_balances(pg_temp.id('a', 'e', 1), '2026-10-31') WHERE lease_id = pg_temp.id('a', 'b', 3)), 100000);
SELECT pg_temp.ties('accrual billed', 'a');
SELECT pg_temp.must_fail('S5 only the collected half can be refunded', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',3), 'refunded', '2026-10-06', 100001, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%only $1,000.00%');
SELECT pg_temp.must_fail('S5 nor before the money arrived', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',3), 'refunded', '2026-10-03', 100000, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%only $0.00%');
INSERT INTO payments (id, lease_id, payment_date, amount, method) VALUES (pg_temp.id('a', '2', 4), pg_temp.id('a', 'b', 3), '2026-10-20', 1000, 'check');
SELECT gl_post_ar_batch(pg_temp.id('a', 'e', 1), '2026-10-31', jsonb_build_array(jsonb_build_object('kind', 'payment', 'source_id', pg_temp.id('a', '2', 4))), 't');
SELECT pg_temp.must_fail('S6 a paid billed deposit needs a reason for a second one', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',3), 'received', '2026-10-25', 200000, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%already counted%');

-- Recorded directly, then billed as well: the run refuses to post the second copy until confirmed separate.
SELECT deposit_record(pg_temp.id('a', '3', 4), pg_temp.id('a', 'b', 4), 'received', '2026-10-05', 150000, pg_temp.id('a', 'c', 1), NULL, 'check 88', NULL, NULL, 't');
SELECT deposit_record(pg_temp.id('a', '3', 4), pg_temp.id('a', 'b', 4), 'received', '2026-10-05', 150000, pg_temp.id('a', 'c', 1), NULL, 'check 88', NULL, NULL, 't');
SELECT pg_temp.eq('a resent request records once', pg_temp.held(pg_temp.id('a', 'b', 4), '2026-10-31'), 150000);
SELECT pg_temp.must_fail('a request id reused for something else', $q$SELECT deposit_record(pg_temp.id('a','3',4), pg_temp.id('a','b',4), 'received', '2026-10-05', 150001, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%already used%');
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 5), pg_temp.id('a', 'b', 4), '2026-10-10', '2026-10-10', 'security_deposit', 1500);
SELECT pg_temp.must_fail('S6 billing a deposit already recorded as received', $q$SELECT gl_post_ar_batch(pg_temp.id('a','e',1), '2026-10-31', jsonb_build_array(jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('a','1',5))), 't')$q$, '%is also billed%');
SELECT deposit_confirm_separate(pg_temp.id('a', '3', 4), 'second month required by the renewal');
SELECT gl_post_ar_batch(pg_temp.id('a', 'e', 1), '2026-10-31', jsonb_build_array(jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('a', '1', 5))), 't');
SELECT pg_temp.eq('two separate deposits, both counted', pg_temp.held(pg_temp.id('a', 'b', 4), '2026-10-31'), 300000);

-- Deposits are not income until applied; every kind, with its exact accounts.
SELECT pg_temp.eq('no deposit has reached income but the 700 rent billed', pg_temp.cr('a', 7) + pg_temp.cr('a', 8), 70000);
SELECT pg_temp.must_fail('a receipt cannot go to income', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',5), 'received', '2026-10-05', 100, pg_temp.id('a','c',7), NULL, NULL, NULL, NULL, 't')$q$, '%choose the bank%');
SELECT pg_temp.must_fail('a refund cannot go through receivables', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',1), 'refunded', '2026-10-05', 100, pg_temp.id('a','c',2), NULL, NULL, NULL, NULL, 't')$q$, '%choose the bank%');
SELECT pg_temp.must_fail('damages cannot go to the bank account', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',1), 'applied_damages', '2026-10-05', 100, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%income or repair expense%');
SELECT pg_temp.must_fail('S3 more than is held', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',1), 'refunded', '2026-10-05', 500001, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%cannot go below zero%');
SELECT pg_temp.must_fail('a future refund', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',1), 'refunded', gl_today() + 1, 1, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%in the future%');
SELECT pg_temp.must_fail('before the ledger start', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',5), 'received', '2026-09-30', 1, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%before the ledger start date%');
SELECT deposit_record(pg_temp.id('a', '3', 11), pg_temp.id('a', 'b', 1), 'interest', '2026-10-31', 1234, pg_temp.id('a', 'c', 9), NULL, NULL, NULL, NULL, 't');
SELECT deposit_record(pg_temp.id('a', '3', 12), pg_temp.id('a', 'b', 1), 'applied_damages', '2026-11-02', 20000, pg_temp.id('a', 'c', 8), NULL, NULL, 'dock door', NULL, 't');
SELECT pg_temp.eq('damages reach income only when applied', pg_temp.cr('a', 8), 20000);
SELECT deposit_record(pg_temp.id('a', '3', 13), pg_temp.id('a', 'b', 1), 'transferred_lease', '2026-11-03', 81234, NULL, pg_temp.id('a', 'b', 6), NULL, NULL, NULL, 't');
SELECT deposit_record(pg_temp.id('a', '3', 14), pg_temp.id('a', 'b', 1), 'refunded', '2026-11-04', 300000, pg_temp.id('a', 'c', 1), NULL, 'check 501', NULL, NULL, 't');
SELECT deposit_record(pg_temp.id('a', '3', 15), pg_temp.id('a', 'b', 1), 'transferred_owner', '2026-11-05', 100000, pg_temp.id('a', 'c', 10), NULL, NULL, 'sale', NULL, 't');
SELECT pg_temp.eq('L1 is at zero', pg_temp.held(pg_temp.id('a', 'b', 1), '2026-11-05'), 0);
SELECT pg_temp.eq('its successor holds the transfer', pg_temp.held(pg_temp.id('a', 'b', 6), '2026-11-05'), 81234);
SELECT pg_temp.must_fail('S3 a back-dated refund that a later one already used', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',1), 'refunded', '2026-10-10', 1, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%cannot go below zero%');
SELECT pg_temp.must_fail('S3 voiding interest already paid out', $q$SELECT deposit_void(pg_temp.id('a','3',11), '2026-11-30', 'x', 't')$q$, '%cannot go below zero%');
SELECT pg_temp.must_fail('a transfer to another company''s lease', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',6), 'transferred_lease', '2026-11-10', 1, NULL, pg_temp.id('b','b',6), NULL, NULL, NULL, 't')$q$, '%different companies%');
SELECT pg_temp.ties('accrual, every kind', 'a');

-- Applied to rent: L6 owes 300; one payments row, UF nets to zero, AR ties to the app.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('a', '1', 6), pg_temp.id('a', 'b', 6), '2026-11-01', '2026-11-01', 'rent', 300);
SELECT gl_post_ar_batch(pg_temp.id('a', 'e', 1), '2026-11-30', jsonb_build_array(jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('a', '1', 6))), 't');
SELECT pg_temp.must_fail('more than the tenant owes', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',6), 'applied_rent', '2026-11-10', 30001, NULL, NULL, NULL, NULL, NULL, 't')$q$, '%owes only $300.00%');
SELECT deposit_record(pg_temp.id('a', '3', 16), pg_temp.id('a', 'b', 6), 'applied_rent', '2026-11-10', 30000, NULL, NULL, NULL, NULL, NULL, 't');
SELECT pg_temp.must_fail('its payment cannot be deleted behind it', $q$DELETE FROM payments WHERE idempotency_key = 'deposit-apply:' || pg_temp.id('a','3',16)$q$, '%void it under Security deposits%');
SELECT pg_temp.must_fail('nor changed', $q$UPDATE payments SET amount = 1 WHERE idempotency_key = 'deposit-apply:' || pg_temp.id('a','3',16)$q$, '%void it under Security deposits%');
SELECT deposit_void(pg_temp.id('a', '3', 16), '2026-11-12', 'wrong tenant', 't') IS NOT NULL AS voided;
SELECT pg_temp.eq('a void takes the payment with it', (SELECT count(*) FROM payments WHERE lease_id = pg_temp.id('a', 'b', 6)), 0);
SELECT deposit_record(pg_temp.id('a', '3', 17), pg_temp.id('a', 'b', 6), 'applied_rent', '2026-11-15', 30000, NULL, NULL, NULL, NULL, NULL, 't');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('a', 'e', 1), '2026-11-30');
  IF r.ok IS DISTINCT FROM false OR r.detail NOT LIKE 'Post tenant activity%' THEN RAISE EXCEPTION 'wrong close check with an unposted application: %', r; END IF;
END $$;
SELECT gl_post_ar_batch(pg_temp.id('a', 'e', 1), '2026-11-30', jsonb_build_array(jsonb_build_object('kind', 'payment', 'source_id', (SELECT id FROM payments WHERE lease_id = pg_temp.id('a', 'b', 6)))), 't');
SELECT pg_temp.eq('accrual: income is the rent billed, not billed plus applied', pg_temp.cr('a', 7), 100000);
SELECT pg_temp.eq('AR in the ledger = AR in the app', -pg_temp.cr('a', 2), (SELECT sum(deposit_tenant_owes(l.id, NULL)) FROM leases l WHERE gl_lease_entity(l.id) = pg_temp.id('a', 'e', 1))::bigint);
SELECT pg_temp.eq('no deposit record touches receivables itself', (SELECT count(*) FROM gl_document_postings p JOIN gl_journal_lines l ON l.entry_id = p.entry_id WHERE p.doc_type = 'deposit_event' AND l.account_id = pg_temp.id('a', 'c', 2)), 0);
DO $$ DECLARE d DATE; app BIGINT; gl BIGINT; BEGIN
  -- The close's tenant-balance check: receivables = the tenant ledger at every date from the application on.
  FOR d IN SELECT x::date FROM generate_series(DATE '2026-11-15', gl_today(), '1 day') x LOOP
    SELECT sum(deposit_tenant_owes(l.id, d)) INTO app FROM leases l WHERE gl_lease_entity(l.id) = pg_temp.id('a', 'e', 1);
    gl := gl_account_balance(pg_temp.id('a', 'e', 1), pg_temp.id('a', 'c', 2), d);
    IF app <> gl THEN RAISE EXCEPTION 'wrong: on % tenants owe %, receivables %', d, app, gl; END IF;
  END LOOP;
  RAISE NOTICE 'ok: an applied deposit lowers receivables and the tenant ledger together, every day';
END $$;
SELECT pg_temp.eq('undeposited funds holds only the two checks', -pg_temp.cr('a', 3), 200000);
SELECT pg_temp.must_fail('S7 an application in the ledger is final', $q$SELECT deposit_void(pg_temp.id('a','3',17), '2026-11-20', 'x', 't')$q$, '%already posted in tenant activity%');
SELECT pg_temp.must_fail('applying to rent while the billed deposit is unpaid', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',4), 'applied_rent', '2026-11-15', 100, NULL, NULL, NULL, NULL, NULL, 't')$q$, '%still owes $1,500.00 of the billed deposit%');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('a', 'e', 1), '2026-11-30');
  IF r.ok IS DISTINCT FROM true OR r.difference_cents <> 0 THEN RAISE EXCEPTION 'wrong close check when all is posted: %', r; END IF;
END $$;

-- A billed deposit refunded, then its charge voided: the run is refused with the lease named, not silently negative.
SELECT deposit_record(pg_temp.id('a', '3', 18), pg_temp.id('a', 'b', 3), 'refunded', '2026-11-20', 200000, pg_temp.id('a', 'c', 1), NULL, NULL, NULL, NULL, 't');
BEGIN;
UPDATE charges SET voided_at = '2026-11-25 15:00Z', void_reason = 'mistake' WHERE id = pg_temp.id('a', '1', 3);
SELECT pg_temp.must_fail('S3 through the tenant-activity door', $q$SELECT gl_post_ar_batch(pg_temp.id('a','e',1), '2026-11-30', jsonb_build_array(jsonb_build_object('kind', 'charge_void', 'source_id', pg_temp.id('a','1',3))), 't')$q$, '%deposit of Maple Tools%void that record first%');
ROLLBACK;

-- Direct SQL attacks.
SELECT pg_temp.must_fail('S2 a hand-made entry on the deposits account', $q$SELECT gl_post_entry(pg_temp.id('a','e',1), '2026-11-20', 'x', 'manual', 't', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('a','c',4), 'debit_cents', 5), jsonb_build_object('account_id', pg_temp.id('a','c',7), 'credit_cents', 5)))$q$, '%kept per lease%');
SELECT pg_temp.must_fail('S7 edit an amount', $q$UPDATE deposit_events SET cents = 1 WHERE id = pg_temp.id('a','3',14)$q$, '%cannot change once posted%');
SELECT pg_temp.must_fail('S7 void a row without its entry', $q$UPDATE deposit_events SET voided_on = '2026-11-30', voided_by = 'x', void_reason = 'x' WHERE id = pg_temp.id('a','3',14)$q$, '%written together%');
SELECT pg_temp.must_fail('S7 delete', $q$DELETE FROM deposit_events WHERE id = pg_temp.id('a','3',14)$q$, '%permission denied%');
SELECT pg_temp.must_fail('S7 truncate', $q$TRUNCATE deposit_events$q$, '%permission denied%');
SELECT pg_temp.must_fail('a record without its entry', $q$INSERT INTO deposit_events (entity_id, lease_id, kind, event_date, cents, account_id, created_by) VALUES (pg_temp.id('a','e',1), pg_temp.id('a','b',5), 'received', '2026-11-20', 5, pg_temp.id('a','c',1), 'x')$q$, '%written together%');
CREATE OR REPLACE FUNCTION pg_temp.off_by_one() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO deposit_events (id, entity_id, lease_id, kind, event_date, cents, account_id, created_by) VALUES (pg_temp.id('a','3',90), pg_temp.id('a','e',1), pg_temp.id('a','b',5), 'received', '2026-11-20', 500, pg_temp.id('a','c',1), 'x');
  PERFORM gl_post_document(pg_temp.id('a','e',1), '2026-11-20', 'x', 'deposit_event', pg_temp.id('a','3',90), 'post', 't',
    jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('a','c',1), 'debit_cents', 501), jsonb_build_object('account_id', pg_temp.id('a','c',4), 'credit_cents', 501)));
END $$;
SELECT pg_temp.must_fail('a record with an entry one cent off', 'SELECT pg_temp.off_by_one()', '%does not match its record%');
SELECT pg_temp.must_fail('S1 the two deposit accounts cannot part', $q$UPDATE gl_ar_accounts SET account_id = pg_temp.id('a','c',11) WHERE entity_id = pg_temp.id('a','e',1) AND role = 'security_deposit'$q$, '%must use the same account%');
SELECT pg_temp.must_fail('S1 fixed once used', $q$DELETE FROM gl_account_roles WHERE entity_id = pg_temp.id('a','e',1) AND role = 'deposits_held'$q$, '%can no longer change%');
SELECT pg_temp.must_fail('S4 the opening balance stays under its list', $q$SELECT gl_reverse_entry((SELECT id FROM gl_journal_entries WHERE entity_id = pg_temp.id('a','e',1) AND source = 'opening_balance'), '2026-09-30', 'x', 't')$q$, '%opening balance%');
SELECT pg_temp.must_fail('S8 a lease with a deposit record stays in its company', $q$UPDATE units SET property_id = pg_temp.id('b','d',1) WHERE id = pg_temp.id('a','a',1)$q$, '%cannot move to another LLC%');

-- Locked month: nothing in, and a void of something there is dated in an open month.
SELECT gl_lock_period(pg_temp.id('a', 'e', 1), '2026-10-01', 't');
SELECT pg_temp.must_fail('the opening list stays once a month is locked', $q$SELECT deposit_void_opening(pg_temp.id('a','e',1), 'x', 't')$q$, '%opening deposit list stays%');
SELECT pg_temp.must_fail('no record in a locked month', $q$SELECT deposit_record(gen_random_uuid(), pg_temp.id('a','b',5), 'received', '2026-10-15', 100, pg_temp.id('a','c',1), NULL, NULL, NULL, NULL, 't')$q$, '%is locked%');
SELECT pg_temp.must_fail('no void in a locked month', $q$SELECT deposit_void(pg_temp.id('a','3',4), '2026-10-31', 'x', 't')$q$, '%is locked%');
SELECT deposit_void(pg_temp.id('a', '3', 4), '2026-11-28', 'bounced', 't') IS NOT NULL AS voided;
SELECT pg_temp.eq('October still shows it', pg_temp.held(pg_temp.id('a', 'b', 4), '2026-10-31'), 300000);
SELECT pg_temp.eq('after the void it is gone', pg_temp.held(pg_temp.id('a', 'b', 4), '2026-11-30'), 150000);
SELECT pg_temp.ties('accrual, end', 'a');

-- ═══ Cash ═══════════════════════════════════════════════════════════════════════════════════════
-- Before the start: L1's 1,000 deposit was billed and paid in the app; L2's 2,000 is only in the old books.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('b', '1', 1), pg_temp.id('b', 'b', 1), '2026-09-01', '2026-09-01', 'security_deposit', 1000);
INSERT INTO payments (id, lease_id, payment_date, amount, method) VALUES (pg_temp.id('b', '2', 1), pg_temp.id('b', 'b', 1), '2026-09-02', 1000, 'check');
SELECT gl_post_opening_balance(pg_temp.id('b', 'e', 1), '2026-10-01', jsonb_build_array(jsonb_build_object('account_id', pg_temp.id('b', 'c', 1), 'debit_cents', 300000), jsonb_build_object('account_id', pg_temp.id('b', 'c', 4), 'credit_cents', 300000)), 't') IS NOT NULL AS posted;
SELECT pg_temp.must_fail('cash tie-out without the opening list', $q$SELECT gl_confirm_ar_tieout(pg_temp.id('b','e',1), 't')$q$, '%deposits do not tie%');
SELECT pg_temp.must_fail('S4 more than the opening balance', $q$SELECT deposit_set_opening(pg_temp.id('b','e',1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('b','b',2), 'cents', 300001)), 't')$q$, '%difference -$0.01%');
-- L1 listed too: it would be counted twice, so the tie-out refuses it.
SELECT deposit_set_opening(pg_temp.id('b', 'e', 1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('b', 'b', 1), 'cents', 100000), jsonb_build_object('lease_id', pg_temp.id('b', 'b', 2), 'cents', 200000)), 't');
SELECT pg_temp.must_fail('cash: a deposit paid in the app and also on the list', $q$SELECT gl_confirm_ar_tieout(pg_temp.id('b','e',1), 't')$q$, '%difference 100000 cents%');
SELECT pg_temp.must_fail('S4 the opening balance stays under its list, cash', $q$SELECT gl_reverse_entry((SELECT id FROM gl_journal_entries WHERE entity_id = pg_temp.id('b','e',1) AND source = 'opening_balance'), '2026-09-30', 'x', 't')$q$, '%void the opening deposit list first%');
SELECT deposit_void_opening(pg_temp.id('b', 'e', 1), 'L1 was billed in the app', 't');
SELECT deposit_set_opening(pg_temp.id('b', 'e', 1), jsonb_build_array(jsonb_build_object('lease_id', pg_temp.id('b', 'b', 2), 'cents', 200000)), 't');
SELECT gl_confirm_ar_tieout(pg_temp.id('b', 'e', 1), 't');
SELECT pg_temp.eq('cash: L1 comes from the tie-out', pg_temp.held(pg_temp.id('b', 'b', 1), '2026-10-01'), 100000);
SELECT pg_temp.ties('cash opening', 'b');
SELECT pg_temp.must_fail('cash: the list is fixed once tied out', $q$SELECT deposit_void_opening(pg_temp.id('b','e',1), 'x', 't')$q$, '%the opening deposit list is%');

-- L3: 500 deposit and 800 rent billed; an ACH of 900 pays the deposit first, then 400 of rent.
INSERT INTO charges (id, lease_id, charge_date, due_date, type, amount) VALUES (pg_temp.id('b', '1', 3), pg_temp.id('b', 'b', 3), '2026-10-01', '2026-10-01', 'security_deposit', 500), (pg_temp.id('b', '1', 4), pg_temp.id('b', 'b', 3), '2026-10-01', '2026-10-01', 'rent', 800);
SELECT gl_post_ar_cash_batch(pg_temp.id('b', 'e', 1), '2026-10-31', jsonb_build_array(jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('b', '1', 3)), jsonb_build_object('kind', 'charge', 'source_id', pg_temp.id('b', '1', 4))), 't');
SELECT pg_temp.eq('cash: billing alone holds nothing', pg_temp.held(pg_temp.id('b', 'b', 3), '2026-10-31'), 0);
INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES (pg_temp.id('b', '2', 3), pg_temp.id('b', 'b', 3), '2026-10-05', 900, 'ach_stripe', 'succeeded');
DO $$ DECLARE r RECORD; BEGIN
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('b', 'e', 1), '2026-10-31');
  IF r.ok IS DISTINCT FROM false OR r.detail NOT LIKE 'Post tenant activity%' THEN RAISE EXCEPTION 'wrong cash close check with an unposted payment: %', r; END IF;
END $$;
SELECT gl_post_ar_cash_batch(pg_temp.id('b', 'e', 1), '2026-10-31', jsonb_build_array(jsonb_build_object('kind', 'payment', 'source_id', pg_temp.id('b', '2', 3))), 't');
SELECT pg_temp.eq('cash: the paid deposit is held, once', pg_temp.held(pg_temp.id('b', 'b', 3), '2026-10-31'), 50000);
SELECT pg_temp.eq('cash: only rent is income', pg_temp.cr('b', 7), 40000);
SELECT pg_temp.ties('cash billed and paid', 'b');
-- Applied to the 400 still owed: income appears exactly now.
SELECT deposit_record(pg_temp.id('b', '3', 1), pg_temp.id('b', 'b', 3), 'applied_rent', '2026-11-05', 40000, NULL, NULL, NULL, NULL, NULL, 't');
SELECT pg_temp.eq('cash: not income until its payment posts', pg_temp.cr('b', 7), 40000);
SELECT gl_post_ar_cash_batch(pg_temp.id('b', 'e', 1), '2026-11-30', jsonb_build_array(jsonb_build_object('kind', 'payment', 'source_id', (SELECT payment_id FROM deposit_events WHERE id = pg_temp.id('b', '3', 1)))), 't');
SELECT pg_temp.eq('cash: applied deposit is rent income', pg_temp.cr('b', 7), 80000);
SELECT pg_temp.eq('cash: 100 of the deposit is left', pg_temp.held(pg_temp.id('b', 'b', 3), '2026-11-30'), 10000);
SELECT pg_temp.eq('cash: undeposited funds holds only the ACH', -pg_temp.cr('b', 3), 90000);
SELECT pg_temp.ties('cash applied', 'b');
-- The ACH bounces after the deposit was used. The 400 applied now pays the billed deposit first (0029's order),
-- so the register keeps 400 - 400 = 0 and nothing goes negative; one more dollar out would have been refused.
BEGIN;
UPDATE payments SET stripe_status = 'returned' WHERE id = pg_temp.id('b', '2', 3);
SELECT gl_post_ar_cash_batch(pg_temp.id('b', 'e', 1), gl_today(), jsonb_build_array(jsonb_build_object('kind', 'payment_return', 'source_id', pg_temp.id('b', '2', 3))), 't');
SELECT pg_temp.eq('cash: a bounced deposit after it was applied', pg_temp.held(pg_temp.id('b', 'b', 3), gl_today()), 0);
SELECT pg_temp.ties('cash after the bounce', 'b');
ROLLBACK;
BEGIN;
SELECT deposit_record(gen_random_uuid(), pg_temp.id('b', 'b', 3), 'applied_damages', gl_today(), 10000, pg_temp.id('b', 'c', 8), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
UPDATE payments SET stripe_status = 'returned' WHERE id = pg_temp.id('b', '2', 3);
SELECT pg_temp.must_fail('S3 cash: a bounced deposit that was already used up', $q$SELECT gl_post_ar_cash_batch(pg_temp.id('b','e',1), gl_today(), jsonb_build_array(jsonb_build_object('kind', 'payment_return', 'source_id', pg_temp.id('b','2',3))), 't')$q$, '%deposit of Cedar Print%cannot go below zero%');
ROLLBACK;
UPDATE payments SET stripe_status = 'returned' WHERE id = pg_temp.id('b', '2', 3);
-- A pre-start deposit from the tie-out and one from the list are both refundable.
SELECT deposit_record(gen_random_uuid(), pg_temp.id('b', 'b', 1), 'refunded', '2026-11-20', 100000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT deposit_record(gen_random_uuid(), pg_temp.id('b', 'b', 2), 'refunded', '2026-11-20', 200000, pg_temp.id('b', 'c', 1), NULL, NULL, NULL, NULL, 't') IS NOT NULL AS ok;
SELECT pg_temp.ties('cash, end', 'b');

-- Random: 300 attempts over three leases against a plain running total kept by the test.
DO $$
DECLARE
  k TEXT; l INT; amt BIGINT; dt DATE := gl_today(); i INT; ok INT := 0; no INT := 0; want BIGINT[] := ARRAY[0, 0, 0]; can BOOLEAN; v deposit_events%ROWTYPE;
BEGIN
  PERFORM setseed(0.45);
  FOR i IN 1..300 LOOP
    l := 1 + floor(random() * 3); amt := 1 + floor(random() * 9000);
    k := (ARRAY['received', 'received', 'interest', 'refunded', 'applied_damages', 'transferred_owner', 'transferred_lease', 'void'])[1 + floor(random() * 8)::int];
    IF k = 'void' THEN
      SELECT * INTO v FROM deposit_events WHERE lease_id = pg_temp.id('b', 'b', 6 + l) AND voided_on IS NULL ORDER BY md5(id::text || i) LIMIT 1;
      CONTINUE WHEN NOT FOUND;
      can := CASE WHEN v.kind IN ('received', 'interest') THEN want[l] >= v.cents WHEN v.kind = 'transferred_lease' THEN want[1 + l % 3] >= v.cents ELSE true END;
      BEGIN
        PERFORM deposit_void(v.id, dt, 'random', 't');
        IF NOT can THEN RAISE EXCEPTION 'wrong: void allowed below zero' USING ERRCODE = 'raise_exception'; END IF;
        want[l] := want[l] + CASE WHEN v.kind IN ('received', 'interest') THEN -v.cents ELSE v.cents END;
        IF v.kind = 'transferred_lease' THEN want[1 + l % 3] := want[1 + l % 3] - v.cents; END IF;
        ok := ok + 1;
      EXCEPTION WHEN check_violation THEN
        IF can THEN RAISE; END IF;
        no := no + 1;
      END;
      CONTINUE;
    END IF;
    can := k IN ('received', 'interest') OR want[l] >= amt;
    BEGIN
      PERFORM deposit_record(gen_random_uuid(), pg_temp.id('b', 'b', 6 + l), k, dt, amt,
        CASE k WHEN 'interest' THEN pg_temp.id('b', 'c', 9) WHEN 'applied_damages' THEN pg_temp.id('b', 'c', 8) WHEN 'transferred_lease' THEN NULL ELSE pg_temp.id('b', 'c', 1) END,
        CASE WHEN k = 'transferred_lease' THEN pg_temp.id('b', 'b', 7 + l % 3) END, NULL, NULL, NULL, 't');
      IF NOT can THEN RAISE EXCEPTION 'wrong: % of % allowed with %', k, amt, want[l]; END IF;
      want[l] := want[l] + CASE WHEN k IN ('received', 'interest') THEN amt ELSE -amt END;
      IF k = 'transferred_lease' THEN want[1 + l % 3] := want[1 + l % 3] + amt; END IF;
      ok := ok + 1;
    EXCEPTION WHEN check_violation THEN
      IF can THEN RAISE; END IF;
      no := no + 1;
    END;
  END LOOP;
  FOR l IN 1..3 LOOP
    PERFORM pg_temp.eq('random lease ' || l, pg_temp.held(pg_temp.id('b', 'b', 6 + l), gl_today()), want[l]);
  END LOOP;
  IF ok < 100 OR no < 20 THEN RAISE EXCEPTION 'wrong: the random test did too little (% recorded, % refused)', ok, no; END IF;
  RAISE NOTICE 'ok: random run: % recorded, % refused', ok, no;
END $$;
SELECT pg_temp.ties('cash, after the random run', 'b');

-- A company with no deposits at all.
DO $$ DECLARE r RECORD; BEGIN
  INSERT INTO gl_entities (id, name, accounting_basis) VALUES (pg_temp.id('c', 'e', 1), 'Dep None LLC', 'cash');
  SELECT * INTO r FROM close_check_deposits(pg_temp.id('c', 'e', 1), '2026-10-31');
  IF r.ok IS NOT NULL OR r.detail NOT LIKE '%holds no security deposits%' THEN RAISE EXCEPTION 'wrong close check for a company with no deposits: %', r; END IF;
  IF (SELECT count(*) FROM close_check_deposits(gen_random_uuid(), '2026-10-31') WHERE ok = false) <> 1 THEN RAISE EXCEPTION 'wrong close check for an unknown company'; END IF;
END $$;
RESET ROLE;
SELECT pg_temp.eq('close contract: stable, and every table here that it reads has a key to gl_entities',
  (SELECT count(*) FROM pg_proc WHERE proname IN ('close_check_deposits', 'close_check_affiliates') AND provolatile = 's')
  + (SELECT count(DISTINCT conrelid) FROM pg_constraint WHERE contype = 'f' AND confrelid = 'gl_entities'::regclass
      AND conrelid IN ('deposit_events'::regclass, 'owner_transfers'::regclass, 'owner_affiliate_openings'::regclass, 'gl_account_roles'::regclass, 'gl_ar_accounts'::regclass, 'gl_document_postings'::regclass)), 8);
SELECT pg_temp.eq('no API role can read or call anything here', (SELECT count(*) FROM pg_proc p, unnest(ARRAY['anon', 'authenticated']) r
  WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'deposit\_%' OR p.proname LIKE 'close\_check\_%') AND has_function_privilege(r, p.oid, 'EXECUTE'))
  + (SELECT count(*) FROM unnest(ARRAY['anon', 'authenticated']) r WHERE has_table_privilege(r, 'deposit_events', 'SELECT')), 0);
DO $$ BEGIN RAISE NOTICE 'books_deposits: all checks passed'; END $$;
