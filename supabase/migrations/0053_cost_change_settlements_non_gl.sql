-- 0053: settling the notice that shared costs changed after tenants were billed (0043, E5).
-- "_non_gl": needs tables the ledger SQL harness does not have.
--
--   T1. A person settles a change for one tenant's reconciliation with a reason and, when the tenant was credited or
--       charged for it, a link to that payment or charge on the same lease.
--   T2. It covers exactly the difference that person saw. When the costs change again the notice comes back.
--   T3. It stops counting when what it links to is gone: the payment or charge deleted, a payment that failed or
--       was returned, or a linked charge voided (or un-voided, when the void was the credit).
--       One payment or charge settles one change: linking it to another change is refused.
--   T4. Settlements are kept, never edited; one can be undone, which brings the notice back.
-- Settling moves no money and changes no bill, charge or ledger entry.
--
-- ORDERING: after 0052_bill_expenses_non_gl.sql, whose cam_billed_cost_changes it replaces. Re-runnable.

CREATE TABLE IF NOT EXISTS cam_cost_settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_id UUID NOT NULL REFERENCES cam_reconciliations(id) ON DELETE CASCADE,
  billed_cents BIGINT NOT NULL,
  settled_cents BIGINT NOT NULL,
  reason TEXT NOT NULL CONSTRAINT cam_cost_settlements_reason CHECK (btrim(reason) <> '' AND length(reason) <= 500),
  link_kind TEXT CONSTRAINT cam_cost_settlements_kind CHECK (link_kind IN ('payment', 'charge')),
  payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  charge_id UUID REFERENCES charges(id) ON DELETE SET NULL,
  charge_was_void BOOLEAN NOT NULL DEFAULT FALSE,
  created_by TEXT NOT NULL CONSTRAINT cam_cost_settlements_by CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ,
  undone_by TEXT,
  CONSTRAINT cam_cost_settlements_link CHECK ((payment_id IS NULL OR link_kind = 'payment') AND (charge_id IS NULL OR link_kind = 'charge')),
  CONSTRAINT cam_cost_settlements_undone CHECK ((undone_at IS NULL) = (undone_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS cam_cost_settlements_live ON cam_cost_settlements (reconciliation_id) WHERE undone_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS cam_cost_settlements_one_live ON cam_cost_settlements (reconciliation_id) WHERE undone_at IS NULL;
CREATE OR REPLACE FUNCTION cam_guard_settlement() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  -- payment_id and charge_id may only become NULL, which is the foreign key letting go of a deleted row.
  v_free TEXT[] := ARRAY['undone_at', 'undone_by', 'payment_id', 'charge_id'];
BEGIN
  IF to_jsonb(NEW) - v_free <> to_jsonb(OLD) - v_free OR (OLD.undone_at IS NOT NULL AND NEW.undone_at IS DISTINCT FROM OLD.undone_at)
     OR (NEW.payment_id IS DISTINCT FROM OLD.payment_id AND NEW.payment_id IS NOT NULL) OR (NEW.charge_id IS DISTINCT FROM OLD.charge_id AND NEW.charge_id IS NOT NULL) THEN
    RAISE EXCEPTION 'gl: a settled change cannot be edited; undo it and settle it again' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS cam_cost_settlements_guard ON cam_cost_settlements;
CREATE TRIGGER cam_cost_settlements_guard BEFORE UPDATE ON cam_cost_settlements FOR EACH ROW EXECUTE FUNCTION cam_guard_settlement();

-- Every billed reconciliation whose costs are no longer what was billed, with the settlement that covers it, if one does.
CREATE OR REPLACE FUNCTION cam_cost_changes_all() RETURNS TABLE (id UUID, lease_id UUID, year INTEGER, property_id UUID, property_name TEXT, suite TEXT, tenant_name TEXT,
  billed_total NUMERIC, current_total NUMERIC, billed_date DATE, settlement_id UUID)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT r.id, r.lease_id, r.reconciliation_year, p.id, p.name, u.suite, t.name, round(r.total_property_recoverable_expenses, 2), n.total, r.billed_date, s.id
    FROM cam_reconciliations r JOIN leases l ON l.id = r.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id LEFT JOIN tenants t ON t.id = l.tenant_id
    CROSS JOIN LATERAL (SELECT coalesce(sum(e.amount), 0) AS total FROM expenses e WHERE e.property_id = p.id AND e.recoverable
                           AND e.expense_date BETWEEN make_date(r.reconciliation_year, 1, 1) AND make_date(r.reconciliation_year, 12, 31)
                           AND (r.recoverable_categories IS NULL OR e.category = ANY (r.recoverable_categories))) n
    LEFT JOIN cam_cost_settlements s ON s.reconciliation_id = r.id AND s.undone_at IS NULL
     AND s.billed_cents = round(r.total_property_recoverable_expenses * 100) AND s.settled_cents = round(n.total * 100)
     AND CASE s.link_kind WHEN 'payment' THEN EXISTS (SELECT 1 FROM payments x WHERE x.id = s.payment_id AND x.lease_id = r.lease_id AND coalesce(x.stripe_status, '') NOT IN ('failed', 'returned', 'canceled'))
                          WHEN 'charge' THEN EXISTS (SELECT 1 FROM charges x WHERE x.id = s.charge_id AND x.lease_id = r.lease_id AND (x.voided_at IS NOT NULL) = s.charge_was_void)
                          ELSE TRUE END
   WHERE r.status <> 'draft' AND n.total <> round(r.total_property_recoverable_expenses, 2)
$$;

-- Replaces 0043's: what still needs a person.
CREATE OR REPLACE FUNCTION cam_billed_cost_changes() RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) - 'settlement_id' ORDER BY x.property_name, x.year, x.suite, x.id), '[]'::jsonb) FROM cam_cost_changes_all() x WHERE x.settlement_id IS NULL
$$;

CREATE OR REPLACE FUNCTION cam_settled_cost_changes() RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) || jsonb_build_object('reason', s.reason, 'settled_by', s.created_by, 'settled_at', s.created_at, 'link_kind', s.link_kind, 'link_id', coalesce(s.payment_id, s.charge_id),
           'link_date', coalesce(y.payment_date, c.charge_date), 'link_amount', coalesce(y.amount, c.amount), 'link_text', coalesce(y.notes, c.description), 'link_void', c.voided_at IS NOT NULL)
         ORDER BY s.created_at DESC, x.id), '[]'::jsonb)
    FROM cam_cost_changes_all() x JOIN cam_cost_settlements s ON s.id = x.settlement_id LEFT JOIN payments y ON y.id = s.payment_id LEFT JOIN charges c ON c.id = s.charge_id
$$;

-- What on the lease's account could be the credit or charge that settled it: since it was billed, newest first.
CREATE OR REPLACE FUNCTION cam_settlement_links(p_reconciliation_id UUID) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(z) ORDER BY z.on_date DESC, z.id), '[]'::jsonb) FROM (
    SELECT * FROM (
      SELECT 'payment'::text AS kind, p.id, p.payment_date AS on_date, p.amount, coalesce(p.notes, p.check_number) AS note, FALSE AS voided
        FROM cam_reconciliations r JOIN payments p ON p.lease_id = r.lease_id
       WHERE r.id = p_reconciliation_id AND p.method <> 'ach_stripe' AND p.payment_date >= coalesce(r.billed_date, r.created_at::date)
      UNION ALL
      SELECT 'charge', c.id, coalesce(c.voided_at::date, c.charge_date), c.amount, c.description, c.voided_at IS NOT NULL
        FROM cam_reconciliations r JOIN charges c ON c.lease_id = r.lease_id
       WHERE r.id = p_reconciliation_id AND ((c.voided_at IS NOT NULL AND c.voided_at::date >= coalesce(r.billed_date, r.created_at::date))
          OR (c.voided_at IS NULL AND c.type IN ('other', 'cam_true_up') AND c.charge_date >= coalesce(r.billed_date, r.created_at::date)))) q
     ORDER BY q.on_date DESC, q.id LIMIT 50) z
$$;

-- p_ids: one or more tenants' reconciliations with the same difference. p_current_total: the total the person saw.
CREATE OR REPLACE FUNCTION cam_settle_cost_changes(p_ids UUID[], p_current_total NUMERIC, p_reason TEXT, p_link_kind TEXT, p_link_id UUID, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  r RECORD;
  v_n INTEGER := 0;
  v_void BOOLEAN := FALSE;
BEGIN
  IF btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'gl: say how this was settled' USING ERRCODE = 'check_violation';
  ELSIF p_ids IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_ids) <> (SELECT count(DISTINCT u) FROM unnest(p_ids) u) THEN
    RAISE EXCEPTION 'gl: choose the tenants this settles' USING ERRCODE = 'check_violation';
  ELSIF (p_link_kind IS NULL) <> (p_link_id IS NULL) OR (p_link_id IS NOT NULL AND cardinality(p_ids) <> 1) THEN
    RAISE EXCEPTION 'gl: a credit belongs to one tenant; settle that tenant alone to link it' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM cam_reconciliations WHERE id = ANY (p_ids) ORDER BY id FOR UPDATE;
  IF (SELECT count(*) FROM (SELECT DISTINCT x.property_id, x.year, x.billed_total, x.current_total FROM cam_cost_changes_all() x WHERE x.id = ANY (p_ids)) d) > 1 THEN
    RAISE EXCEPTION 'gl: these tenants do not have the same change; settle them separately' USING ERRCODE = 'check_violation';
  END IF;
  -- Two people linking the same credit to two years: one waits for the other.
  IF p_link_kind = 'payment' THEN
    PERFORM 1 FROM payments WHERE id = p_link_id FOR UPDATE;
  ELSIF p_link_kind = 'charge' THEN
    PERFORM 1 FROM charges WHERE id = p_link_id FOR UPDATE;
  END IF;
  FOR r IN SELECT x.* FROM cam_cost_changes_all() x WHERE x.id = ANY (p_ids) ORDER BY x.id LOOP
    IF r.current_total <> p_current_total THEN
      RAISE EXCEPTION 'gl: the costs changed again since you looked (now $%); check them and settle again', to_char(r.current_total, 'FM999,999,999,990.00') USING ERRCODE = 'check_violation';
    ELSIF r.settlement_id IS NOT NULL THEN
      RAISE EXCEPTION 'gl: this is already settled; reload the page' USING ERRCODE = 'unique_violation';
    END IF;
    IF p_link_kind = 'payment' THEN
      PERFORM 1 FROM payments WHERE id = p_link_id AND lease_id = r.lease_id AND coalesce(stripe_status, '') NOT IN ('failed', 'returned', 'canceled');
    ELSIF p_link_kind = 'charge' THEN
      SELECT voided_at IS NOT NULL INTO v_void FROM charges WHERE id = p_link_id AND lease_id = r.lease_id;
    END IF;
    IF p_link_kind IS NOT NULL AND NOT FOUND THEN
      RAISE EXCEPTION 'gl: that credit is not on this tenant''s account' USING ERRCODE = 'check_violation';
    END IF;
    -- Undone and settled again for the same totals is a correction; anything else is a second change.
    IF p_link_id IS NOT NULL AND EXISTS (SELECT 1 FROM cam_cost_settlements s WHERE p_link_id IN (s.payment_id, s.charge_id)
         AND CASE WHEN s.reconciliation_id = r.id THEN ROW(s.billed_cents, s.settled_cents) <> ROW(round(r.billed_total * 100)::bigint, round(r.current_total * 100)::bigint) ELSE s.undone_at IS NULL END) THEN
      RAISE EXCEPTION 'gl: that credit or charge already settled another change. Choose the one made for this change, or leave it out and say why' USING ERRCODE = 'check_violation';
    END IF;
    -- One from an earlier difference no longer counts.
    UPDATE cam_cost_settlements SET undone_at = now(), undone_by = p_by WHERE reconciliation_id = r.id AND undone_at IS NULL;
    INSERT INTO cam_cost_settlements (reconciliation_id, billed_cents, settled_cents, reason, link_kind, payment_id, charge_id, charge_was_void, created_by)
      VALUES (r.id, round(r.billed_total * 100), round(r.current_total * 100), btrim(p_reason), p_link_kind, CASE WHEN p_link_kind = 'payment' THEN p_link_id END, CASE WHEN p_link_kind = 'charge' THEN p_link_id END, coalesce(v_void, FALSE), p_by);
    v_n := v_n + 1;
  END LOOP;
  IF v_n <> cardinality(p_ids) THEN
    RAISE EXCEPTION 'gl: the costs are again what was billed for one of these; reload the page' USING ERRCODE = 'check_violation';
  END IF;
  RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION cam_undo_settlement(p_id UUID, p_by TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE cam_cost_settlements SET undone_at = now(), undone_by = p_by WHERE id = p_id AND undone_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this was already undone; reload the page' USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

ALTER TABLE cam_cost_settlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON cam_cost_settlements FROM PUBLIC, anon, authenticated;
REVOKE TRIGGER, TRUNCATE, REFERENCES, DELETE ON cam_cost_settlements FROM service_role;
DO $$
DECLARE f TEXT;
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON cam_cost_settlements FROM service_role';
  END IF;
  FOREACH f IN ARRAY ARRAY['cam_cost_changes_all()', 'cam_billed_cost_changes()', 'cam_settled_cost_changes()', 'cam_settlement_links(uuid)',
    'cam_settle_cost_changes(uuid[], numeric, text, text, uuid, text)', 'cam_undo_settlement(uuid, text)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;
COMMENT ON TABLE cam_cost_settlements IS 'A person settled the notice that a billed year''s shared costs changed: why, and the credit or charge that did it.';
