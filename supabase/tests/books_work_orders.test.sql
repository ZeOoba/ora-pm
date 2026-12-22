-- 0047: work orders. Runs after the other books suites, as service_role, on the shared test database.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
BEGIN;
-- The harness's charges table lacks two columns the real one has (0002).
ALTER TABLE charges ADD COLUMN IF NOT EXISTS period_start DATE, ADD COLUMN IF NOT EXISTS period_end DATE, ADD COLUMN IF NOT EXISTS source TEXT;
-- Supabase grants service_role everything on the app's tables; the harness creates these before its default grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON charges, leases, units, properties, tenants TO service_role;
INSERT INTO properties (id, name) VALUES ('46000000-0000-4000-8000-000000000001', 'WO Park'), ('46000000-0000-4000-8000-000000000002', 'WO Yard');
INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) VALUES ('46800000-0000-4000-8000-000000000001', 'WO Park LLC', 'cash', '2026-01-01');
INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('46900000-0000-4000-8000-000000000001', '46800000-0000-4000-8000-000000000001', 'Repairs', 'expense');
UPDATE properties SET gl_entity_id = '46800000-0000-4000-8000-000000000001' WHERE id = '46000000-0000-4000-8000-000000000001';
INSERT INTO units (id, property_id, suite) VALUES ('46100000-0000-4000-8000-000000000001', '46000000-0000-4000-8000-000000000001', 'A'),
  ('46100000-0000-4000-8000-000000000002', '46000000-0000-4000-8000-000000000001', 'B'), ('46100000-0000-4000-8000-000000000003', '46000000-0000-4000-8000-000000000002', 'C');
INSERT INTO tenants (id, name) VALUES ('46200000-0000-4000-8000-00000000000a', 'WO Tenant A'), ('46200000-0000-4000-8000-00000000000b', 'WO Tenant B');
INSERT INTO leases (id, unit_id, tenant_id) VALUES
  ('46300000-0000-4000-8000-00000000000a', '46100000-0000-4000-8000-000000000001', '46200000-0000-4000-8000-00000000000a'),
  ('46300000-0000-4000-8000-00000000000b', '46100000-0000-4000-8000-000000000002', '46200000-0000-4000-8000-00000000000b');
INSERT INTO vendors (id, name, is_active) VALUES ('46400000-0000-4000-8000-000000000001', 'WO Sample Plumbing', TRUE), ('46400000-0000-4000-8000-000000000002', 'WO Former Vendor', FALSE);
UPDATE work_order_settings SET approval_limit_cents = 50000;
COMMIT;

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
CREATE OR REPLACE FUNCTION pg_temp.is(p_label TEXT, p_ok BOOLEAN) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'wrong: %', p_label; END IF;
  RAISE NOTICE 'ok: %', p_label;
END $$;
-- The order under test by request id, and its version.
CREATE OR REPLACE FUNCTION pg_temp.wo(n INT) RETURNS UUID LANGUAGE sql AS $$ SELECT id FROM work_orders WHERE request_id = ('46500000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
CREATE OR REPLACE FUNCTION pg_temp.up(n INT, p JSONB, note TEXT DEFAULT NULL) RETURNS INT LANGUAGE sql AS $$
  SELECT wo_update(pg_temp.wo(n), (SELECT version FROM work_orders WHERE id = pg_temp.wo(n)), p, note, FALSE, 'admin@example.com') $$;

SET ROLE service_role;
-- ── Creation and isolation ──
SELECT wo_create('46500000-0000-4000-8000-000000000001', NULL, '46100000-0000-4000-8000-000000000001', '46300000-0000-4000-8000-00000000000a', 'Leaking sink', 'Water under the sink', NULL,
  'plumbing', 'urgent', FALSE, '[{"file_name":"sink.jpg","content_type":"image/jpeg","size_bytes":1000}]', 'WO Tenant A', '46200000-0000-4000-8000-00000000000a');
SELECT pg_temp.is('a tenant request is shared, scoped and logged', (SELECT tenant_visible AND opened_by_kind = 'tenant' AND property_id = '46000000-0000-4000-8000-000000000001' AND status = 'new'
  AND complete_by = created_at + interval '72 hours' AND (SELECT count(*) = 1 FROM work_order_events e WHERE e.work_order_id = w.id) AND (SELECT count(*) = 1 FROM work_order_photos p WHERE p.work_order_id = w.id)
  FROM work_orders w WHERE id = pg_temp.wo(1)));
SELECT pg_temp.is('sending the form twice makes one request', wo_create('46500000-0000-4000-8000-000000000001', NULL, '46100000-0000-4000-8000-000000000001', '46300000-0000-4000-8000-00000000000a',
  'Leaking sink', 'Water under the sink', NULL, 'plumbing', 'urgent', FALSE, NULL, 'WO Tenant A', '46200000-0000-4000-8000-00000000000a') = pg_temp.wo(1));
SELECT pg_temp.must_fail('W7 tenant B opens a request on tenant A''s lease', $q$SELECT wo_create(gen_random_uuid(), NULL, NULL, '46300000-0000-4000-8000-00000000000a', 't', 'd', NULL, 'other', 'low', FALSE, NULL, 'B', '46200000-0000-4000-8000-00000000000b')$q$, 'gl: lease not found');
SELECT pg_temp.must_fail('W7 a tenant request with no lease', $q$SELECT wo_create(gen_random_uuid(), '46000000-0000-4000-8000-000000000001', NULL, NULL, 't', 'd', NULL, 'other', 'low', FALSE, NULL, 'B', '46200000-0000-4000-8000-00000000000b')$q$, 'gl: lease not found');
SELECT pg_temp.must_fail('W7 tenant A names tenant B''s unit', $q$SELECT wo_create(gen_random_uuid(), NULL, '46100000-0000-4000-8000-000000000002', '46300000-0000-4000-8000-00000000000a', 't', 'd', NULL, 'other', 'low', FALSE, NULL, 'A', '46200000-0000-4000-8000-00000000000a')$q$, '%does not match%');
SELECT pg_temp.must_fail('W7 tenant B replays tenant A''s form id', $q$SELECT wo_create('46500000-0000-4000-8000-000000000001', NULL, NULL, '46300000-0000-4000-8000-00000000000b', 'Leaking sink', 'Water under the sink', NULL, 'plumbing', 'urgent', FALSE, NULL, 'B', '46200000-0000-4000-8000-00000000000b')$q$, '%already sent%');
SELECT pg_temp.must_fail('W7 tenant B notes on tenant A''s request', $q$SELECT wo_tenant_action(pg_temp.wo(1), '46200000-0000-4000-8000-00000000000b', 'note', 'hi', NULL, 'B')$q$, 'gl: request not found');
SELECT pg_temp.must_fail('W7 tenant B cancels tenant A''s request', $q$SELECT wo_tenant_action(pg_temp.wo(1), '46200000-0000-4000-8000-00000000000b', 'cancel', NULL, NULL, 'B')$q$, 'gl: request not found');
SELECT wo_tenant_action(pg_temp.wo(1), '46200000-0000-4000-8000-00000000000a', 'note', 'It is worse today', NULL, 'WO Tenant A');
SELECT pg_temp.must_fail('W7 a tenant changes the urgency by direct SQL', $q$UPDATE work_orders SET urgency = 'emergency', version = version + 1, last_actor_kind = 'tenant', last_actor = 'A' WHERE id = pg_temp.wo(1)$q$, '%add a note instead%');
SELECT pg_temp.must_fail('a tenant request cannot be hidden from the tenant', $q$SELECT pg_temp.up(1, '{"tenant_visible": false}')$q$, '%stays visible to them%');
SELECT wo_create('46500000-0000-4000-8000-000000000002', '46000000-0000-4000-8000-000000000001', '46100000-0000-4000-8000-000000000001', '46300000-0000-4000-8000-00000000000a', 'Roof check', 'Look at the seams', NULL, 'roof', 'low', FALSE, NULL, 'admin@example.com', NULL);
SELECT pg_temp.must_fail('W7 a tenant acts on an order that is not shared', $q$SELECT wo_tenant_action(pg_temp.wo(2), '46200000-0000-4000-8000-00000000000a', 'note', 'hi', NULL, 'A')$q$, 'gl: request not found');
SELECT pg_temp.must_fail('a shared note on an order that is not shared', $q$SELECT wo_add_note(pg_temp.wo(2), 'hello', TRUE, NULL, 'admin@example.com')$q$, '%not shared%');
SELECT pg_temp.must_fail('money in a shared event', $q$INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details, visible_to_tenant) VALUES (pg_temp.wo(1), 'admin', 'x', 'cost', '{"amount_cents":1}', TRUE)$q$, '%shared_kinds%');

-- ── Status, history, approval ──
SELECT pg_temp.must_fail('W1 new to done', $q$SELECT pg_temp.up(1, '{"status":"done"}')$q$, '%cannot go from new to done%');
SELECT pg_temp.must_fail('W1 assigned with nobody', $q$SELECT pg_temp.up(1, '{"status":"assigned"}')$q$, '%choose a vendor%');
SELECT pg_temp.must_fail('an inactive vendor', $q$SELECT pg_temp.up(1, '{"status":"assigned","vendor_id":"46400000-0000-4000-8000-000000000002"}')$q$, '%not active%');
SELECT pg_temp.must_fail('a column outside the list', $q$SELECT pg_temp.up(1, '{"cost_cents":5}')$q$, '%cannot be changed%');
SELECT pg_temp.up(1, '{"status":"assigned","vendor_id":"46400000-0000-4000-8000-000000000001","estimate_cents":50001}');
SELECT pg_temp.must_fail('W7 a tenant cancels assigned work', $q$SELECT wo_tenant_action(pg_temp.wo(1), '46200000-0000-4000-8000-00000000000a', 'cancel', NULL, NULL, 'A')$q$, '%already being worked on%');
SELECT pg_temp.must_fail('W1 scheduled with no date', $q$SELECT pg_temp.up(1, '{"status":"scheduled","estimate_cents":50000}')$q$, '%date and time%');
SELECT pg_temp.must_fail('W3 one cent above the limit, not approved', $q$SELECT pg_temp.up(1, '{"status":"scheduled","scheduled_start":"2026-12-01T15:00:00Z"}')$q$, '%approve $500.01 first%');
SELECT pg_temp.must_fail('W3 approving less than the estimate', $q$SELECT pg_temp.up(1, '{"approved_cents":50000}')$q$, '%amount to approve is now $500.01%');
SELECT pg_temp.up(1, '{"approved_cents":50001}');
SELECT pg_temp.must_fail('a stale version', $q$SELECT wo_update(pg_temp.wo(1), 1, '{"status":"triaged"}', NULL, FALSE, 'x')$q$, '%changed while you were looking%');
SELECT pg_temp.must_fail('W2 a change that does not raise the version', $q$UPDATE work_orders SET urgency = 'low' WHERE id = pg_temp.wo(1)$q$, '%changed while you were looking%');
SELECT pg_temp.up(1, '{"status":"scheduled","scheduled_start":"2026-12-01T15:00:00Z"}');
SELECT pg_temp.up(1, '{"status":"in_progress","payer":"tenant"}');
SELECT pg_temp.must_fail('W1 the request itself is fixed', $q$UPDATE work_orders SET description = 'x', version = version + 1 WHERE id = pg_temp.wo(1)$q$, '%original request%');
SELECT pg_temp.must_fail('W2 work orders are never deleted', $q$DELETE FROM work_orders WHERE id = pg_temp.wo(1)$q$, '%permission denied%');
SELECT pg_temp.must_fail('W2 events cannot be edited', $q$UPDATE work_order_events SET actor = 'x'$q$, '%permission denied%');
SELECT pg_temp.must_fail('W2 events cannot be removed', $q$DELETE FROM work_order_events$q$, '%permission denied%');

-- ── Costs ──
SELECT wo_add_cost(pg_temp.wo(1), '46600000-0000-4000-8000-000000000001', '46400000-0000-4000-8000-000000000001', '2026-12-02', 40001, 'S-1', 'Repair', 'admin@example.com');
SELECT wo_add_cost(pg_temp.wo(1), '46600000-0000-4000-8000-000000000001', '46400000-0000-4000-8000-000000000001', '2026-12-02', 40001, 'S-1', 'Repair', 'admin@example.com');
SELECT wo_add_cost(pg_temp.wo(1), '46600000-0000-4000-8000-000000000002', NULL, '2026-12-02', 20000, NULL, 'Parts', 'admin@example.com');
SELECT pg_temp.is('W5 the total is the sum of the costs, a repeat counts once', (SELECT cost_cents = 60001 FROM work_orders WHERE id = pg_temp.wo(1)));
SELECT pg_temp.must_fail('W3 cost above what was approved', $q$SELECT pg_temp.up(1, '{"status":"done"}')$q$, '%approve $600.01 first%');
SELECT pg_temp.must_fail('W5 a recorded cost is fixed', $q$UPDATE work_order_costs SET amount_cents = 1 WHERE request_id = '46600000-0000-4000-8000-000000000001'$q$, '%cannot change%');
SELECT pg_temp.must_fail('W5 a future cost', $q$SELECT wo_add_cost(pg_temp.wo(1), gen_random_uuid(), NULL, gl_today() + 1, 5, NULL, 'x', 'a')$q$, '%in the future%');
SELECT wo_link_bill(id, ap_save_bill('{"entity_id":"46800000-0000-4000-8000-000000000001","vendor_id":"46400000-0000-4000-8000-000000000001","bill_number":"S-1","bill_date":"2026-12-02","lines":[{"account_id":"46900000-0000-4000-8000-000000000001","amount_cents":40001}]}', 'admin@example.com'), 'admin@example.com') FROM work_order_costs WHERE request_id = '46600000-0000-4000-8000-000000000001';
SELECT pg_temp.must_fail('W5 voiding a cost on a bill', $q$SELECT wo_void_cost(pg_temp.wo(1), (SELECT id FROM work_order_costs WHERE request_id = '46600000-0000-4000-8000-000000000001'), 'x', 'a')$q$, '%on a bill%');
SELECT pg_temp.must_fail('a cost on two bills', $q$SELECT wo_link_bill(id, gen_random_uuid(), 'a') FROM work_order_costs WHERE request_id = '46600000-0000-4000-8000-000000000001'$q$, '%another bill%');
SELECT pg_temp.must_fail('voiding a cost through another work order', $q$SELECT wo_void_cost(pg_temp.wo(2), (SELECT id FROM work_order_costs WHERE request_id = '46600000-0000-4000-8000-000000000002'), 'x', 'a')$q$, '%cost not found%');
SELECT wo_void_cost(pg_temp.wo(1), (SELECT id FROM work_order_costs WHERE request_id = '46600000-0000-4000-8000-000000000002'), 'Entered twice', 'admin@example.com');
UPDATE work_orders SET cost_cents = 1, version = version + 1, last_actor = 'direct SQL', last_actor_kind = 'admin' WHERE id = pg_temp.wo(1);
SELECT pg_temp.is('W5 a forged total is replaced by the real one', (SELECT cost_cents = 40001 FROM work_orders WHERE id = pg_temp.wo(1)));

-- ── Chargeback ──
SELECT pg_temp.must_fail('W6 charging before the work is done', $q$SELECT wo_charge_tenant(pg_temp.wo(1), 1, '46300000-0000-4000-8000-00000000000a', 40001, gl_today(), 'Sink repair', NULL, 'a')$q$, '%finish the work%');
SELECT pg_temp.up(1, '{"status":"done"}');
SELECT pg_temp.must_fail('W6 more than the cost with no reason', $q$SELECT wo_charge_tenant(pg_temp.wo(1), 1, '46300000-0000-4000-8000-00000000000a', 40002, gl_today(), 'Sink repair', NULL, 'a')$q$, '%more than the recorded cost%');
SELECT pg_temp.must_fail('W6 another tenant''s lease', $q$SELECT wo_charge_tenant(pg_temp.wo(1), 1, '46300000-0000-4000-8000-00000000000b', 40001, gl_today(), 'Sink repair', NULL, 'a')$q$, '%not for this work order%');
SELECT pg_temp.must_fail('W6 a skipped attempt', $q$SELECT wo_charge_tenant(pg_temp.wo(1), 2, '46300000-0000-4000-8000-00000000000a', 40001, gl_today(), 'Sink repair', NULL, 'a')$q$, '%reload%');
SELECT pg_temp.is('W6 a retry returns the same charge', wo_charge_tenant(pg_temp.wo(1), 1, '46300000-0000-4000-8000-00000000000a', 40001, gl_today(), 'Sink repair', NULL, 'admin@example.com')
  = wo_charge_tenant(pg_temp.wo(1), 1, '46300000-0000-4000-8000-00000000000a', 40001, gl_today(), 'Sink repair', NULL, 'admin@example.com'));
SELECT pg_temp.is('W6 one charge of exactly $400.01', (SELECT count(*) = 1 AND min(amount) = 400.01 AND min(type) = 'other' FROM charges WHERE lease_id = '46300000-0000-4000-8000-00000000000a'));
SELECT pg_temp.must_fail('W6 a second live charge', $q$SELECT wo_charge_tenant(pg_temp.wo(1), 2, '46300000-0000-4000-8000-00000000000a', 100, gl_today(), 'again', NULL, 'a')$q$, '%already charged%');
SELECT pg_temp.must_fail('W6 a hand-made link', $q$WITH c AS (INSERT INTO charges (lease_id, charge_date, type, amount, idempotency_key) VALUES ('46300000-0000-4000-8000-00000000000a', gl_today(), 'other', 5, 'x46') RETURNING id)
  INSERT INTO work_order_charges (work_order_id, attempt, charge_id, lease_id, amount_cents, cost_cents, created_by) SELECT pg_temp.wo(1), 2, id, '46300000-0000-4000-8000-00000000000a', 500, 500, 'x' FROM c$q$, '%already charged%');
SELECT pg_temp.must_fail('W6 editing the charge', $q$UPDATE charges SET amount = 1 WHERE idempotency_key LIKE 'work_order:%'$q$, '%came from a work order%');
SELECT pg_temp.must_fail('W6 deleting the charge', $q$DELETE FROM charges WHERE idempotency_key LIKE 'work_order:%'$q$, '%came from a work order%');
SELECT pg_temp.must_fail('changing who pays under a live charge', $q$SELECT pg_temp.up(1, '{"payer":"landlord"}')$q$, '%void the charge first%');
SELECT wo_void_charge(pg_temp.wo(1), (SELECT charge_id FROM work_order_charges WHERE work_order_id = pg_temp.wo(1)), 'Wrong amount', 'admin@example.com');
SELECT pg_temp.must_fail('W6 reviving a voided charge', $q$UPDATE charges SET voided_at = NULL, void_reason = NULL WHERE idempotency_key LIKE 'work_order:%'$q$, '%came from a work order%');
SELECT pg_temp.must_fail('W6 a late retry of the voided request', $q$SELECT wo_charge_tenant(pg_temp.wo(1), 1, '46300000-0000-4000-8000-00000000000a', 40001, gl_today(), 'Sink repair', NULL, 'a')$q$, '%already charged%');
SELECT wo_charge_tenant(pg_temp.wo(1), 2, '46300000-0000-4000-8000-00000000000a', 30000, gl_today(), 'Sink repair', NULL, 'admin@example.com');
SELECT pg_temp.is('W6 one live charge after a correction', (SELECT count(*) = 1 AND sum(amount) = 300 FROM charges WHERE idempotency_key LIKE 'work_order:%' AND voided_at IS NULL));
SELECT pg_temp.must_fail('W6 a link whose cents differ from the charge', $q$WITH v AS (UPDATE charges SET voided_at = now(), void_reason = 'x' WHERE idempotency_key LIKE 'work_order:%' AND voided_at IS NULL RETURNING id) SELECT * FROM v;
  INSERT INTO charges (id, lease_id, charge_date, type, amount, idempotency_key) VALUES ('46800000-0000-4000-8000-000000000001', '46300000-0000-4000-8000-00000000000a', gl_today(), 'other', 5, 'work_order:' || pg_temp.wo(1) || ':3');
  INSERT INTO work_order_charges (work_order_id, attempt, charge_id, lease_id, amount_cents, cost_cents, created_by) VALUES (pg_temp.wo(1), 3, '46800000-0000-4000-8000-000000000001', '46300000-0000-4000-8000-00000000000a', 501, 501, 'x')$q$, '%does not match%');
SELECT pg_temp.up(1, '{"status":"closed"}');
SELECT pg_temp.must_fail('reopening needs a reason', $q$SELECT pg_temp.up(1, '{"status":"in_progress"}')$q$, '%say why%');
SELECT pg_temp.must_fail('W3 a large cost put on a closed order by direct SQL', $q$INSERT INTO work_order_costs (request_id, work_order_id, cost_date, amount_cents, description, created_by, last_actor) VALUES (gen_random_uuid(), pg_temp.wo(1), gl_today(), 5000000, 'x', 'x', 'x')$q$, '%reopen the work order first%');
SELECT pg_temp.must_fail('W6 moving the charge''s due date', $q$UPDATE charges SET due_date = '2026-01-01' WHERE idempotency_key LIKE 'work_order:%'$q$, '%came from a work order%');
SELECT pg_temp.must_fail('W7 a note on a closed request', $q$SELECT wo_tenant_action(pg_temp.wo(1), '46200000-0000-4000-8000-00000000000a', 'note', 'hi', NULL, 'A')$q$, '%send a new request%');
SELECT pg_temp.is('W2 every status is in the history, in order', (SELECT string_agg(to_status, ',' ORDER BY seq) = 'new,assigned,scheduled,in_progress,done,closed' FROM work_order_events WHERE work_order_id = pg_temp.wo(1) AND kind = 'status'));
SELECT pg_temp.is('the tenant''s view holds only status moves and shared notes', (SELECT bool_and(kind IN ('status', 'note') AND details IS NULL) FROM work_order_events WHERE work_order_id = pg_temp.wo(1) AND visible_to_tenant));

-- ── Preventive maintenance ──
INSERT INTO work_order_schedules (id, request_id, property_id, title, description, category, vendor_id, estimate_cents, every_n, every_unit, first_due_on, active_from, lead_days, created_by, updated_by) VALUES
  ('46900000-0000-4000-8000-000000000001', gen_random_uuid(), '46000000-0000-4000-8000-000000000002', 'Filter change', 'Change all filters', 'hvac', '46400000-0000-4000-8000-000000000001', 9000, 1, 'month', '2026-01-31', '2026-01-01', 0, 'a', 'a');
SELECT pg_temp.is('W4 month ends do not drift', wo_occurrence('2026-01-31', 1, 'month', 1) = '2026-02-28' AND wo_occurrence('2026-01-31', 1, 'month', 2) = '2026-03-31' AND wo_occurrence('2024-02-29', 1, 'year', 4) = '2028-02-29');
SELECT pg_temp.must_fail('W4 more due than previewed', $q$SELECT wo_run_schedules('2026-04-15', 2, 'a')$q$, '%preview it again%');
SELECT pg_temp.must_fail('W4 running into the future', $q$SELECT wo_run_schedules(gl_today() + 1, NULL, 'a')$q$, '%up to today%');
SELECT pg_temp.is('W4 three occurrences by April 15', wo_run_schedules('2026-04-15', 3, 'a') = 3);
SELECT pg_temp.is('W4 a second run creates nothing', wo_run_schedules('2026-04-15', NULL, 'a') = 0);
SELECT pg_temp.is('W4 due at the end of the day, vendor assigned', (SELECT count(*) = 3 AND bool_and(status = 'assigned' AND NOT tenant_visible AND estimate_cents = 9000) AND min(complete_by) = '2026-02-01 00:00 America/Chicago' FROM work_orders WHERE schedule_id = '46900000-0000-4000-8000-000000000001'));
SELECT pg_temp.must_fail('W4 the same occurrence by direct SQL', $q$INSERT INTO work_orders (request_id, property_id, opened_by_kind, opened_by, title, description, category, urgency, requested_urgency, complete_by, schedule_id, schedule_due_on, last_actor_kind, last_actor)
  VALUES (gen_random_uuid(), '46000000-0000-4000-8000-000000000002', 'system', 'x', 't', 'd', 'hvac', 'low', 'low', now(), '46900000-0000-4000-8000-000000000001', '2026-02-28', 'system', 'x')$q$, '%occurrence_once%');
SELECT pg_temp.must_fail('W4 changing the interval', $q$UPDATE work_order_schedules SET every_n = 2 WHERE id = '46900000-0000-4000-8000-000000000001'$q$, '%interval cannot change%');
UPDATE work_order_schedules SET is_active = FALSE WHERE id = '46900000-0000-4000-8000-000000000001';
UPDATE work_order_schedules SET is_active = TRUE WHERE id = '46900000-0000-4000-8000-000000000001';
SELECT pg_temp.is('W4 what came due while paused is skipped', (SELECT active_from = gl_today() FROM work_order_schedules WHERE id = '46900000-0000-4000-8000-000000000001') AND NOT EXISTS (SELECT 1 FROM wo_due_occurrences(gl_today()) WHERE due_on < gl_today()));
UPDATE work_order_schedules SET is_active = FALSE WHERE id = '46900000-0000-4000-8000-000000000001';
RESET ROLE;

SET ROLE authenticated;
SELECT pg_temp.must_fail('a signed-in browser reads work orders directly', 'SELECT * FROM work_orders', '%permission denied%');
SELECT pg_temp.must_fail('a signed-in browser reads events directly', 'SELECT * FROM work_order_events', '%permission denied%');
SELECT pg_temp.must_fail('a signed-in browser calls a work order function', $q$SELECT wo_tenant_action(gen_random_uuid(), gen_random_uuid(), 'note', 'x', NULL, 'x')$q$, '%permission denied%');
RESET ROLE;
DO $$ BEGIN RAISE NOTICE 'books_work_orders: all checks passed'; END $$;
