-- 0053 (companion of 0044): bills on a property appear in `expenses`, the one table shared-cost recovery (CAM), the
-- property reports and budgets read. "_non_gl": needs tables the ledger SQL harness does not have.
--
-- One source, no double counting:
--   E1. An approved bill line with a property has exactly one expenses row, linked by bill_line_id (unique),
--       dated the bill date, with its category and recoverable flag. A vendor credit's row is negative.
--       Voiding the bill removes the rows, so the year's pool is what the live bills say.
--   E2. The linked rows cannot be edited, deleted or forged by hand; correct the bill instead.
--   E3. Bills from before the ledger start get no row: those costs were entered under Expenses when they
--       arose, and only the unpaid part is entered here.
--   E4. Approving warns (and needs a confirmation) when an expense entered by hand looks like the same cost;
--       entering one by hand is refused when a bill with that reference and amount is already there
--       (spaces, dashes and case ignored).
--   E5. Billing tenants for a year is not undone by a later bill, credit or void. cam_billed_cost_changes()
--       lists every billed reconciliation whose costs are no longer what was billed (the CAM page shows it), and a
--       bill that replaces a voided one tenants already paid for needs a confirmation.
--   E6. An expense row says when a cost arose, not when it was paid. Reports of cash paid leave the linked rows
--       out and read bill_cash_paid instead: bills on the date paid.
-- Shared-cost recovery uses the bill date for both accrual and cash-basis companies, as it does today.
--
-- ORDERING: after 0044_accounts_payable.sql. Re-runnable; running it again by hand afterwards needs 0054 again, which
-- replaces cam_billed_cost_changes (without it, settled changes come back as open).

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS bill_line_id UUID UNIQUE REFERENCES bill_lines(id);
-- Entered by hand: still strictly positive (0002). From a vendor credit: negative.
ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_amount_check;
ALTER TABLE expenses ADD CONSTRAINT expenses_amount_check CHECK (amount > 0 OR (bill_line_id IS NOT NULL AND amount <> 0));

CREATE OR REPLACE FUNCTION ap_guard_expense() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ok BOOLEAN;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.bill_line_id IS NOT NULL THEN
    IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM bill_lines l JOIN bills b ON b.id = l.bill_id WHERE l.id = OLD.bill_line_id AND b.status = 'void') THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'gl: this expense comes from a bill; void or correct the bill instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.bill_line_id IS NOT NULL THEN
    SELECT TG_OP = 'INSERT' AND b.status = 'approved' AND NOT b.is_opening AND NEW.property_id = l.property_id AND NEW.category = l.category AND NEW.recoverable = l.recoverable
           AND NEW.expense_date = b.bill_date AND NEW.amount = (CASE b.kind WHEN 'bill' THEN l.amount_cents ELSE -l.amount_cents END) / 100.0
      INTO v_ok FROM bill_lines l JOIN bills b ON b.id = l.bill_id WHERE l.id = NEW.bill_line_id;
    IF v_ok IS NOT TRUE THEN
      RAISE EXCEPTION 'gl: this expense does not match the bill it names' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF regexp_replace(lower(coalesce(NEW.invoice_ref, '')), '[^a-z0-9]', '', 'g') <> '' AND EXISTS (
    SELECT 1 FROM expenses x WHERE x.bill_line_id IS NOT NULL AND x.property_id = NEW.property_id AND x.amount = NEW.amount
       AND regexp_replace(lower(x.invoice_ref), '[^a-z0-9]', '', 'g') = regexp_replace(lower(NEW.invoice_ref), '[^a-z0-9]', '', 'g')) THEN
    RAISE EXCEPTION 'gl: this invoice is already here from Bills' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS expenses_bill_guard ON expenses;
CREATE TRIGGER expenses_bill_guard BEFORE INSERT OR UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION ap_guard_expense();

CREATE OR REPLACE FUNCTION ap_sync_expenses() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'approved' AND OLD.status = 'draft' AND NOT NEW.is_opening THEN
    INSERT INTO expenses (property_id, expense_date, category, vendor, amount, description, recoverable, invoice_ref, bill_line_id)
      SELECT l.property_id, NEW.bill_date, l.category, (SELECT name FROM vendors WHERE id = NEW.vendor_id),
             (CASE NEW.kind WHEN 'bill' THEN l.amount_cents ELSE -l.amount_cents END) / 100.0, coalesce(l.memo, NEW.memo), l.recoverable, NEW.bill_number, l.id
        FROM bill_lines l WHERE l.bill_id = NEW.id AND l.property_id IS NOT NULL ORDER BY l.line_no;
  ELSIF NEW.status = 'void' AND OLD.status = 'approved' THEN
    DELETE FROM expenses WHERE bill_line_id IN (SELECT id FROM bill_lines WHERE bill_id = NEW.id);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS bills_sync_expenses ON bills;
CREATE TRIGGER bills_sync_expenses AFTER UPDATE OF status ON bills FOR EACH ROW EXECUTE FUNCTION ap_sync_expenses();

-- Called by ap_bill_warnings (0044) when it exists.
CREATE OR REPLACE FUNCTION ap_expense_warnings(p_bill_id UUID) RETURNS TABLE (code TEXT, message TEXT, needs_ack BOOLEAN)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF b.is_opening OR b.status = 'void' THEN
    RETURN;
  END IF;
  IF b.status = 'draft' THEN
    -- One entry typed under Expenses for a line, or for the property's share of the whole bill.
    RETURN QUERY
      SELECT DISTINCT ON (x.id) 'expense_exists'::text, format('An expense of $%s dated %s is already entered by hand at %s%s. If it is the same cost, delete it under Expenses first, or tenants will be charged twice.',
               to_char(x.amount, 'FM999,999,999,990.00'), x.expense_date, p.name, CASE WHEN x.vendor IS NULL THEN '' ELSE ' (' || x.vendor || ')' END), TRUE
        FROM (SELECT l.property_id, l.amount_cents AS c FROM bill_lines l WHERE l.bill_id = b.id AND l.property_id IS NOT NULL
              UNION SELECT l.property_id, sum(l.amount_cents) FROM bill_lines l WHERE l.bill_id = b.id AND l.property_id IS NOT NULL GROUP BY l.property_id) s
        JOIN properties p ON p.id = s.property_id
        JOIN expenses x ON x.property_id = s.property_id AND x.bill_line_id IS NULL
         AND ((x.amount = s.c / 100.0 AND abs(x.expense_date - b.bill_date) <= 45)
              OR regexp_replace(lower(coalesce(x.invoice_ref, '')), '[^a-z0-9]', '', 'g') = b.number_key)
       WHERE b.kind = 'bill' ORDER BY x.id LIMIT 5;
    -- Same year: the next warning says it all. Another year: this bill would be billed to tenants as well.
    RETURN QUERY
      SELECT DISTINCT 'replaces_billed'::text, format('Number %s for $%s was voided on %s, after tenants at %s were billed for it in their %s shared costs. If this bill replaces it, credit them first or do not share it, or they pay twice.',
               o.bill_number, to_char(o.total_cents / 100.0, 'FM999,999,999,990.00'), o.void_date, p.name, extract(year FROM o.bill_date)::int), TRUE
        FROM bills o JOIN bill_lines ol ON ol.bill_id = o.id AND ol.recoverable JOIN bill_lines l ON l.bill_id = b.id AND l.recoverable AND l.property_id = ol.property_id
        JOIN properties p ON p.id = l.property_id JOIN units u ON u.property_id = p.id JOIN leases s ON s.unit_id = u.id
        JOIN cam_reconciliations r ON r.lease_id = s.id AND r.reconciliation_year = extract(year FROM o.bill_date)::int AND r.status <> 'draft'
       WHERE o.id <> b.id AND o.status = 'void' AND NOT o.is_opening AND o.vendor_id = b.vendor_id AND o.kind = 'bill' AND b.kind = 'bill'
         AND (o.number_key = b.number_key OR o.total_cents = b.total_cents) AND extract(year FROM o.bill_date) <> extract(year FROM b.bill_date)
         AND (r.billed_date IS NULL OR r.billed_date BETWEEN o.approved_at::date AND o.voided_at::date);
  END IF;
  RETURN QUERY
    SELECT DISTINCT 'shared_costs_billed'::text, format('Shared costs for %s are already billed at %s. %s', extract(year FROM b.bill_date)::int, p.name,
             CASE b.status WHEN 'draft' THEN 'This bill will not be in what tenants paid.' ELSE 'Voiding this bill does not change what tenants were billed.' END), b.status = 'draft'
      FROM bill_lines l JOIN properties p ON p.id = l.property_id JOIN units u ON u.property_id = p.id JOIN leases s ON s.unit_id = u.id
      JOIN cam_reconciliations r ON r.lease_id = s.id AND r.reconciliation_year = extract(year FROM b.bill_date)::int AND r.status <> 'draft'
     WHERE l.bill_id = b.id AND l.recoverable;
END;
$$;
REVOKE EXECUTE ON FUNCTION ap_expense_warnings(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ap_expense_warnings(UUID) TO service_role;

-- E5: billed reconciliations whose costs are no longer what was billed (any change: a void, a credit, a late
-- bill, or an expense edited by hand). Compares the pool each one stored with the same pool now.
CREATE OR REPLACE FUNCTION cam_billed_cost_changes() RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.property_name, x.year, x.suite, x.id), '[]'::jsonb) FROM (
    SELECT r.id, r.lease_id, r.reconciliation_year AS year, p.id AS property_id, p.name AS property_name, u.suite, t.name AS tenant_name,
           round(r.total_property_recoverable_expenses, 2) AS billed_total, n.total AS current_total
      FROM cam_reconciliations r JOIN leases l ON l.id = r.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id LEFT JOIN tenants t ON t.id = l.tenant_id
      CROSS JOIN LATERAL (SELECT coalesce(sum(e.amount), 0) AS total FROM expenses e WHERE e.property_id = p.id AND e.recoverable
                             AND e.expense_date BETWEEN make_date(r.reconciliation_year, 1, 1) AND make_date(r.reconciliation_year, 12, 31)
                             AND (r.recoverable_categories IS NULL OR e.category = ANY (r.recoverable_categories))) n
     WHERE r.status <> 'draft' AND n.total <> round(r.total_property_recoverable_expenses, 2)) x
$$;
REVOKE EXECUTE ON FUNCTION cam_billed_cost_changes() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cam_billed_cost_changes() TO service_role;

-- E6: what bill payments cost each property, on the date paid (positive = money out). Voided payments and
-- credits used with no money moving are left out. A bill from before the ledger start was usually typed under
-- Expenses when it arose, where it reads as paid that day: the part entered here as still unpaid is taken back
-- out on that day ("opening:" rows), so it counts once, when paid.
CREATE OR REPLACE VIEW bill_cash_paid WITH (security_invoker = true) AS
  SELECT a.payment_id::text || ':' || a.line_id::text AS id, l.property_id, pr.name AS property_name, p.payment_date AS paid_on, l.category,
         round((CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END) / 100.0, 2) AS amount, v.name AS vendor,
         (CASE b.kind WHEN 'bill' THEN 'Bill ' ELSE 'Vendor credit ' END) || b.bill_number || coalesce(': ' || coalesce(l.memo, b.memo), '') AS description
    FROM bill_payment_allocations a JOIN bill_payments p ON p.id = a.payment_id JOIN bill_lines l ON l.id = a.line_id JOIN bills b ON b.id = a.bill_id
    JOIN properties pr ON pr.id = l.property_id JOIN vendors v ON v.id = b.vendor_id
   WHERE p.status = 'posted' AND p.amount_cents <> 0
  UNION ALL
  (SELECT DISTINCT ON (s.bill_id, s.property_id, s.category) 'opening:' || s.bill_id::text || ':' || x.id::text, s.property_id, pr.name, x.expense_date, s.category,
          -LEAST(x.amount, round(s.cents / 100.0, 2)), x.vendor, 'Not paid that day: bill ' || s.bill_number
     FROM (SELECT b.id AS bill_id, b.number_key, b.bill_number, l.property_id, l.category, sum(l.amount_cents) AS cents FROM bills b JOIN bill_lines l ON l.bill_id = b.id
            WHERE b.is_opening AND b.status = 'approved' AND b.kind = 'bill' AND l.property_id IS NOT NULL GROUP BY b.id, l.property_id, l.category) s
     JOIN expenses x ON x.bill_line_id IS NULL AND x.property_id = s.property_id AND x.category = s.category AND regexp_replace(lower(coalesce(x.invoice_ref, '')), '[^a-z0-9]', '', 'g') = s.number_key
     JOIN properties pr ON pr.id = s.property_id
    WHERE s.cents > 0 ORDER BY s.bill_id, s.property_id, s.category, x.expense_date, x.id);
REVOKE ALL ON bill_cash_paid FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON bill_cash_paid TO service_role;
COMMENT ON VIEW bill_cash_paid IS 'Property cash paid through bills, on the date paid. Reports of cash read this instead of the expenses rows that come from bills.';

COMMENT ON COLUMN expenses.bill_line_id IS 'Set when the expense comes from an approved bill line (0044). Such rows are maintained by the bill, never by hand.';
