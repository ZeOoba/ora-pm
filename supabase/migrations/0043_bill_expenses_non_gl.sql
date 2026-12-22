-- 0043 (companion): bills on a property appear in `expenses`, the one table shared-cost recovery (CAM), the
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
--       entering one by hand is refused when a bill with that reference and amount is already there.
-- Shared-cost recovery uses the bill date for both accrual and cash-basis companies, as it does today.
--
-- ORDERING: after 0043_accounts_payable.sql. Re-runnable.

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
  ELSIF btrim(coalesce(NEW.invoice_ref, '')) <> '' AND EXISTS (
    SELECT 1 FROM expenses x WHERE x.bill_line_id IS NOT NULL AND x.property_id = NEW.property_id AND x.amount = NEW.amount
       AND lower(btrim(x.invoice_ref)) = lower(btrim(NEW.invoice_ref))) THEN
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

-- Called by ap_bill_warnings (0043) when it exists.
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
COMMENT ON COLUMN expenses.bill_line_id IS 'Set when the expense comes from an approved bill line (0043). Such rows are maintained by the bill, never by hand.';
