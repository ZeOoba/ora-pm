-- 0043: accounts payable — vendor bills and credits, approval, payments, voids, aged payables,
-- the payment data behind 1099 forms, and the month-end check on bills.
--
-- Two document types post through 0042: 'bill' (events post / void) and 'bill_payment' (post / void).
--
-- Accrual company: approving a bill posts  Dr each line / Cr accounts payable  (a vendor credit is the
--   mirror); a payment posts  Dr accounts payable / Cr the account it was paid from.
-- Cash-basis company: approving posts nothing; a payment posts  Dr the bill's lines / Cr the account it was
--   paid from, so expense is recognized when paid. A credit used against a bill reverses its own lines.
-- Bills from before the ledger start date (is_opening) post nothing: an accrual company's opening balance
--   already holds them in accounts payable. They are entered at the amount still unpaid, and are payable.
--
-- Money rules, enforced in the database (direct service_role SQL included):
--   P1. A bill's lines add up to its total. Lines and header change only while it is a draft; an approved
--       bill can only be voided, a void is final. (A line's 1099 box may be corrected later: it is not
--       in the ledger.)
--   P2. An approved bill has exactly the posting its company's basis calls for, verified line by line.
--   P3. The same vendor, company and bill number cannot be entered twice (spaces, dashes and case ignored)
--       unless the first was voided.
--   P4. The live payments on a bill never exceed it. A bill with a live payment cannot be voided.
--   P5. A payment's amount is the bills it pays less the credits it uses (negative = a vendor refund). Its
--       rows are written once, in one transaction. Each cent is allocated to a bill line, never past the line.
--   P6. Dates: a document posts on its own date, or on the first open day after it when that month is
--       locked. Reports as of a date use the posting date, so a closed month's payables never change.
--       Bills from before the ledger start count from the opening date, or, once the first month is
--       locked, from the first open day; the same for voiding one.
--   P7. A company's basis and ledger start date are fixed once it has an approved bill.
--   P8. Every change that can move the month-end check waits for someone signing the close (gl_entities row).
--
-- ORDERING: requires 0042 (and gl_first_open_date from 0028). Re-runnable. Functions pin search_path.
-- 0043_bill_expenses_non_gl.sql makes bills visible to shared-cost recovery; it needs the app's tables.

-- Which 1099 box this vendor's bills usually belong in; copied to new bill lines, changeable per line.
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS default_tax_box TEXT;
ALTER TABLE vendors DROP CONSTRAINT IF EXISTS vendors_default_tax_box_check;
ALTER TABLE vendors ADD CONSTRAINT vendors_default_tax_box_check CHECK (default_tax_box IN ('nec', 'rent', 'attorney_gross', 'none'));

CREATE TABLE IF NOT EXISTS bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  vendor_id UUID NOT NULL REFERENCES vendors(id),
  kind TEXT NOT NULL DEFAULT 'bill' CONSTRAINT bills_kind_check CHECK (kind IN ('bill', 'credit')),
  bill_number TEXT NOT NULL,
  number_key TEXT NOT NULL DEFAULT '', -- the number without case, spaces or punctuation; set by ap_guard_bill
  bill_date DATE NOT NULL CONSTRAINT bills_date_range CHECK (bill_date BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
  due_date DATE NOT NULL,
  memo TEXT,
  total_cents BIGINT NOT NULL CONSTRAINT bills_total_range CHECK (total_cents BETWEEN 1 AND 99999999999),
  is_opening BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'draft' CONSTRAINT bills_status_check CHECK (status IN ('draft', 'approved', 'void')),
  version INTEGER NOT NULL DEFAULT 1,
  posting_date DATE,
  created_by TEXT NOT NULL CONSTRAINT bills_created_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  voided_by TEXT,
  voided_at TIMESTAMPTZ,
  void_date DATE,
  void_reason TEXT,
  CONSTRAINT bills_entity_id_key UNIQUE (entity_id, id),
  CONSTRAINT bills_number_nonempty CHECK (number_key <> ''),
  CONSTRAINT bills_due_after_date CHECK (due_date >= bill_date),
  CONSTRAINT bills_approval_pair CHECK ((status = 'draft') = (approved_by IS NULL) AND (status = 'draft') = (posting_date IS NULL) AND (status = 'draft') = (approved_at IS NULL)),
  CONSTRAINT bills_void_pair CHECK ((status = 'void') = (void_date IS NOT NULL) AND (status = 'void') = (voided_by IS NOT NULL)
    AND (status = 'void') = (voided_at IS NOT NULL) AND (status = 'void') = (void_reason IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS bills_number_once ON bills (entity_id, vendor_id, kind, number_key) WHERE status <> 'void';
CREATE INDEX IF NOT EXISTS bills_vendor_idx ON bills (vendor_id, total_cents);
CREATE INDEX IF NOT EXISTS bills_entity_date_idx ON bills (entity_id, bill_date);

CREATE TABLE IF NOT EXISTS bill_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id UUID NOT NULL,
  entity_id UUID NOT NULL,
  line_no INTEGER NOT NULL CONSTRAINT bill_lines_no_positive CHECK (line_no > 0),
  account_id UUID NOT NULL,
  amount_cents BIGINT NOT NULL CONSTRAINT bill_lines_amount_range CHECK (amount_cents <> 0 AND amount_cents >= -99999999999 AND amount_cents <= 99999999999),
  memo TEXT,
  property_id UUID REFERENCES properties(id),
  category TEXT CONSTRAINT bill_lines_category_check CHECK (category IN ('taxes', 'insurance', 'maintenance', 'utilities', 'management', 'capital', 'other')),
  recoverable BOOLEAN NOT NULL DEFAULT FALSE,
  tax_box TEXT CONSTRAINT bill_lines_tax_box_check CHECK (tax_box IN ('nec', 'rent', 'attorney_gross', 'none')),
  tax_box_set_by TEXT,
  tax_box_set_at TIMESTAMPTZ,
  CONSTRAINT bill_lines_no_key UNIQUE (bill_id, line_no),
  CONSTRAINT bill_lines_bill_key UNIQUE (bill_id, id),
  CONSTRAINT bill_lines_property_pair CHECK ((property_id IS NULL) = (category IS NULL) AND (property_id IS NOT NULL OR NOT recoverable)),
  CONSTRAINT bill_lines_bill_fk FOREIGN KEY (entity_id, bill_id) REFERENCES bills (entity_id, id),
  CONSTRAINT bill_lines_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);
CREATE INDEX IF NOT EXISTS bill_lines_property_idx ON bill_lines (property_id) WHERE property_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bill_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  vendor_id UUID NOT NULL REFERENCES vendors(id),
  payment_date DATE NOT NULL,
  posting_date DATE NOT NULL,
  method TEXT NOT NULL CONSTRAINT bill_payments_method_check CHECK (method IN ('check', 'ach', 'wire', 'cash', 'credit_card', 'payment_network', 'other', 'credit')),
  reference TEXT,
  account_id UUID,
  amount_cents BIGINT NOT NULL CONSTRAINT bill_payments_amount_range CHECK (amount_cents >= -999999999999 AND amount_cents <= 999999999999),
  memo TEXT,
  request_id UUID UNIQUE,
  status TEXT NOT NULL DEFAULT 'posted' CONSTRAINT bill_payments_status_check CHECK (status IN ('posted', 'void')),
  posted_txid BIGINT,
  created_by TEXT NOT NULL CONSTRAINT bill_payments_created_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_by TEXT,
  voided_at TIMESTAMPTZ,
  void_date DATE,
  void_reason TEXT,
  CONSTRAINT bill_payments_entity_id_key UNIQUE (entity_id, id),
  CONSTRAINT bill_payments_credit_only CHECK ((amount_cents = 0) = (method = 'credit') AND (amount_cents = 0) = (account_id IS NULL)),
  CONSTRAINT bill_payments_check_number CHECK (method <> 'check' OR btrim(coalesce(reference, '')) <> ''),
  CONSTRAINT bill_payments_void_pair CHECK ((status = 'void') = (void_date IS NOT NULL) AND (status = 'void') = (voided_by IS NOT NULL)
    AND (status = 'void') = (voided_at IS NOT NULL) AND (status = 'void') = (void_reason IS NOT NULL)),
  CONSTRAINT bill_payments_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);
CREATE INDEX IF NOT EXISTS bill_payments_entity_idx ON bill_payments (entity_id, payment_date);
-- A check number is used once per account (money out; a refund check from a vendor carries the vendor's number).
CREATE UNIQUE INDEX IF NOT EXISTS bill_payments_check_once ON bill_payments (account_id, lower(btrim(reference)))
  WHERE method = 'check' AND amount_cents > 0 AND status <> 'void';

-- amount_cents is positive for bills and for credits alike; the bill's kind gives the direction.
CREATE TABLE IF NOT EXISTS bill_payment_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  payment_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  amount_cents BIGINT NOT NULL CONSTRAINT bill_payment_applications_positive CHECK (amount_cents > 0),
  CONSTRAINT bill_payment_applications_once UNIQUE (payment_id, bill_id),
  CONSTRAINT bill_payment_applications_payment_fk FOREIGN KEY (entity_id, payment_id) REFERENCES bill_payments (entity_id, id),
  CONSTRAINT bill_payment_applications_bill_fk FOREIGN KEY (entity_id, bill_id) REFERENCES bills (entity_id, id)
);
CREATE INDEX IF NOT EXISTS bill_payment_applications_bill_idx ON bill_payment_applications (bill_id);

-- How each application falls on the bill's lines (cash-basis expense and 1099 boxes).
CREATE TABLE IF NOT EXISTS bill_payment_allocations (
  payment_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  line_id UUID NOT NULL,
  amount_cents BIGINT NOT NULL CONSTRAINT bill_payment_allocations_nonzero CHECK (amount_cents <> 0),
  PRIMARY KEY (payment_id, line_id),
  CONSTRAINT bill_payment_allocations_app_fk FOREIGN KEY (payment_id, bill_id) REFERENCES bill_payment_applications (payment_id, bill_id),
  CONSTRAINT bill_payment_allocations_line_fk FOREIGN KEY (bill_id, line_id) REFERENCES bill_lines (bill_id, id)
);
CREATE INDEX IF NOT EXISTS bill_payment_allocations_line_idx ON bill_payment_allocations (line_id);

-- P6: the date a document (or its void) counts from. A day before the ledger start stands until the first
-- month of the ledger is locked.
CREATE OR REPLACE FUNCTION ap_open_day(p_entity_id UUID, p_day DATE) RETURNS DATE
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN p_day >= e.ledger_start_date THEN gl_first_open_date(e.id, p_day)
              WHEN gl_first_open_date(e.id, e.ledger_start_date) <> e.ledger_start_date THEN gl_first_open_date(e.id, e.ledger_start_date)
              ELSE p_day END
    FROM gl_entities e WHERE e.id = p_entity_id
$$;

-- ── P1, P4, P5: what may change ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ap_guard_bill() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_approval TEXT[] := ARRAY['status', 'approved_by', 'approved_at', 'posting_date'];
  v_void TEXT[] := ARRAY['status', 'voided_by', 'voided_at', 'void_date', 'void_reason'];
  v_property TEXT;
  v_conflict TEXT;
BEGIN
  -- An update or delete can change what someone signing the month-end close is looking at: wait for them.
  IF TG_OP <> 'INSERT' THEN
    PERFORM 1 FROM gl_entities WHERE id = OLD.entity_id FOR SHARE;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    NEW.number_key := regexp_replace(lower(NEW.bill_number), '[^a-z0-9]', '', 'g');
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'gl: a bill starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'gl: bill % is approved; void it instead of deleting it', OLD.bill_number USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'gl: a bill''s id cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    RETURN NEW;
  ELSIF OLD.status = 'draft' AND NEW.status = 'approved' AND to_jsonb(NEW) - v_approval = to_jsonb(OLD) - v_approval THEN
    -- Checked here and not only where the journal refuses: cash-basis and opening bills post no entry.
    IF NEW.posting_date IS DISTINCT FROM ap_open_day(NEW.entity_id, CASE WHEN NEW.is_opening THEN (SELECT ledger_start_date - 1 FROM gl_entities WHERE id = NEW.entity_id) ELSE NEW.bill_date END) THEN
      RAISE EXCEPTION 'gl: the dates of bill % do not fit the ledger', NEW.bill_number USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(p.name, 'A property') INTO v_property FROM bill_lines l JOIN properties p ON p.id = l.property_id
     WHERE l.bill_id = NEW.id AND p.gl_entity_id IS DISTINCT FROM NEW.entity_id LIMIT 1;
    IF v_property IS NOT NULL THEN
      RAISE EXCEPTION 'gl: % does not belong to % in the books; choose another property or assign it first', v_property, (SELECT name FROM gl_entities WHERE id = NEW.entity_id) USING ERRCODE = 'check_violation';
    END IF;
    -- 0046: a cost one tenant was charged for cannot also be shared with every tenant.
    IF to_regprocedure('public.wo_bill_conflict(uuid, uuid, bigint)') IS NOT NULL THEN
      EXECUTE 'SELECT public.wo_bill_conflict($1, NULL, 0)' INTO v_conflict USING NEW.id;
      IF v_conflict IS NOT NULL THEN
        RAISE EXCEPTION 'gl: %', v_conflict USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.approved_at := now();
    RETURN NEW;
  ELSIF OLD.status = 'approved' AND NEW.status = 'void' AND to_jsonb(NEW) - v_void = to_jsonb(OLD) - v_void THEN
    IF NEW.void_date <> ap_open_day(NEW.entity_id, NEW.void_date) THEN
      RAISE EXCEPTION 'gl: % is in a closed month; date the void later', NEW.void_date USING ERRCODE = 'check_violation';
    END IF;
    NEW.voided_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'gl: bill % is %; it can no longer change. Void it and enter it again', OLD.bill_number, OLD.status USING ERRCODE = 'restrict_violation';
END;
$$;
DROP TRIGGER IF EXISTS bills_guard ON bills;
CREATE TRIGGER bills_guard BEFORE INSERT OR UPDATE OR DELETE ON bills FOR EACH ROW EXECUTE FUNCTION ap_guard_bill();

CREATE OR REPLACE FUNCTION ap_guard_bill_line() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status TEXT;
  v_box TEXT[] := ARRAY['tax_box', 'tax_box_set_by', 'tax_box_set_at'];
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.bill_id <> OLD.bill_id OR NEW.id <> OLD.id) THEN
    RAISE EXCEPTION 'gl: a bill line cannot move to another bill' USING ERRCODE = 'restrict_violation';
  END IF;
  -- FOR UPDATE: approval takes the same lock, so a line cannot change while its bill is being approved.
  SELECT status INTO v_status FROM bills WHERE id = (CASE WHEN TG_OP = 'INSERT' THEN NEW.bill_id ELSE OLD.bill_id END) FOR UPDATE;
  IF v_status = 'draft' OR (TG_OP = 'UPDATE' AND to_jsonb(NEW) - v_box = to_jsonb(OLD) - v_box AND btrim(coalesce(NEW.tax_box_set_by, '')) <> '') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'gl: this bill is %; its lines can no longer change', coalesce(v_status, 'missing') USING ERRCODE = 'restrict_violation';
END;
$$;
DROP TRIGGER IF EXISTS bill_lines_guard ON bill_lines;
CREATE TRIGGER bill_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON bill_lines FOR EACH ROW EXECUTE FUNCTION ap_guard_bill_line();

CREATE OR REPLACE FUNCTION ap_guard_payment() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_void TEXT[] := ARRAY['status', 'voided_by', 'voided_at', 'void_date', 'void_reason'];
BEGIN
  -- Any change here can alter what someone signing the month-end close is looking at: wait for them.
  PERFORM 1 FROM gl_entities WHERE id = (CASE WHEN TG_OP = 'INSERT' THEN NEW.entity_id ELSE OLD.entity_id END) FOR SHARE;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'posted' THEN
      RAISE EXCEPTION 'gl: a payment is recorded before it is voided' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.posting_date IS DISTINCT FROM ap_open_day(NEW.entity_id, NEW.payment_date) THEN
      RAISE EXCEPTION 'gl: the dates of this payment do not fit the ledger' USING ERRCODE = 'check_violation';
    END IF;
    NEW.posted_txid := pg_current_xact_id()::text::bigint;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'posted' AND NEW.status = 'void' AND to_jsonb(NEW) - v_void = to_jsonb(OLD) - v_void THEN
    IF NEW.void_date <> ap_open_day(NEW.entity_id, NEW.void_date) THEN
      RAISE EXCEPTION 'gl: % is in a closed month; date the void later', NEW.void_date USING ERRCODE = 'check_violation';
    END IF;
    NEW.voided_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'gl: a recorded payment cannot be changed; void it and record it again' USING ERRCODE = 'restrict_violation';
END;
$$;
DROP TRIGGER IF EXISTS bill_payments_guard ON bill_payments;
CREATE TRIGGER bill_payments_guard BEFORE INSERT OR UPDATE OR DELETE ON bill_payments FOR EACH ROW EXECUTE FUNCTION ap_guard_payment();

CREATE OR REPLACE FUNCTION ap_guard_payment_detail() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_txid BIGINT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'gl: a recorded payment cannot be changed; void it and record it again' USING ERRCODE = 'restrict_violation';
  END IF;
  -- An older snapshot would miss a payment committed since, and let a bill be paid twice.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record payments only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT posted_txid INTO v_txid FROM bill_payments WHERE id = NEW.payment_id;
  IF v_txid IS DISTINCT FROM pg_current_xact_id()::text::bigint THEN
    RAISE EXCEPTION 'gl: a payment''s bills are recorded together with it, not added later' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM 1 FROM bills WHERE id = NEW.bill_id FOR UPDATE;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bill_payment_applications_guard ON bill_payment_applications;
CREATE TRIGGER bill_payment_applications_guard BEFORE INSERT OR UPDATE OR DELETE ON bill_payment_applications FOR EACH ROW EXECUTE FUNCTION ap_guard_payment_detail();
DROP TRIGGER IF EXISTS bill_payment_allocations_guard ON bill_payment_allocations;
CREATE TRIGGER bill_payment_allocations_guard BEFORE INSERT OR UPDATE OR DELETE ON bill_payment_allocations FOR EACH ROW EXECUTE FUNCTION ap_guard_payment_detail();

-- P7
CREATE OR REPLACE FUNCTION ap_guard_entity() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.accounting_basis IS NOT DISTINCT FROM OLD.accounting_basis AND NEW.ledger_start_date IS NOT DISTINCT FROM OLD.ledger_start_date THEN
    RETURN NEW;
  END IF;
  -- An older snapshot would miss a bill approved since (0027's rule).
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: change a company''s basis or start date only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM bills WHERE entity_id = OLD.id AND status <> 'draft') THEN
    RAISE EXCEPTION 'gl: this company has approved bills; its accounting basis and ledger start date cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_entities_ap_guard ON gl_entities;
CREATE TRIGGER gl_entities_ap_guard BEFORE UPDATE ON gl_entities FOR EACH ROW EXECUTE FUNCTION ap_guard_entity();

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bills', 'bill_lines', 'bill_payments', 'bill_payment_applications', 'bill_payment_allocations'] LOOP
    EXECUTE 'DROP TRIGGER IF EXISTS ' || t || '_no_truncate ON ' || t;
    EXECUTE 'CREATE TRIGGER ' || t || '_no_truncate BEFORE TRUNCATE ON ' || t || ' FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate()';
  END LOOP;
END $$;

-- ── The journal lines each document calls for ──────────────────────────────────────────────────
-- No rows = this document does not post.
CREATE OR REPLACE FUNCTION ap_bill_entry_lines(p_bill_id UUID)
RETURNS TABLE (line_no INTEGER, account_id UUID, debit_cents BIGINT, credit_cents BIGINT, memo TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
  v_ap UUID;
  v_sign INTEGER;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF b.is_opening OR (SELECT e.accounting_basis FROM gl_entities e WHERE e.id = b.entity_id) <> 'accrual' THEN
    RETURN;
  END IF;
  v_ap := gl_role_account(b.entity_id, 'accounts_payable');
  v_sign := CASE b.kind WHEN 'bill' THEN 1 ELSE -1 END;
  RETURN QUERY
    SELECT (row_number() OVER (ORDER BY l.line_no))::int, l.account_id,
           GREATEST(v_sign * l.amount_cents, 0)::bigint, GREATEST(-v_sign * l.amount_cents, 0)::bigint, l.memo
      FROM bill_lines l WHERE l.bill_id = b.id
    UNION ALL
    SELECT (SELECT count(*) FROM bill_lines l WHERE l.bill_id = b.id)::int + 1, v_ap,
           CASE b.kind WHEN 'credit' THEN b.total_cents ELSE 0 END, CASE b.kind WHEN 'bill' THEN b.total_cents ELSE 0 END, NULL::text
     ORDER BY 1;
END;
$$;

CREATE OR REPLACE FUNCTION ap_payment_entry_lines(p_payment_id UUID)
RETURNS TABLE (line_no INTEGER, account_id UUID, debit_cents BIGINT, credit_cents BIGINT, memo TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  p bill_payments%ROWTYPE;
  v_n INTEGER := 0;
  v_note TEXT;
BEGIN
  SELECT * INTO p FROM bill_payments WHERE id = p_payment_id;
  v_note := btrim(replace(p.method, '_', ' ') || ' ' || coalesce(p.reference, ''));
  IF (SELECT e.accounting_basis FROM gl_entities e WHERE e.id = p.entity_id) = 'accrual' THEN
    IF p.amount_cents = 0 THEN
      RETURN;
    END IF;
    RETURN QUERY SELECT 1, gl_role_account(p.entity_id, 'accounts_payable'), GREATEST(p.amount_cents, 0)::bigint, GREATEST(-p.amount_cents, 0)::bigint, NULL::text;
    v_n := 1;
  ELSE
    RETURN QUERY
      SELECT (row_number() OVER (ORDER BY x.kind, x.bill_id, x.no))::int, x.account_id, GREATEST(x.c, 0)::bigint, GREATEST(-x.c, 0)::bigint, x.memo
        FROM (SELECT b.kind, b.id AS bill_id, l.line_no AS no, l.account_id, l.memo,
                     CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END AS c
                FROM bill_payment_allocations a JOIN bill_lines l ON l.id = a.line_id JOIN bills b ON b.id = a.bill_id
               WHERE a.payment_id = p.id) x;
    v_n := (SELECT count(*) FROM bill_payment_allocations a WHERE a.payment_id = p.id)::int;
  END IF;
  IF p.amount_cents <> 0 THEN
    RETURN QUERY SELECT v_n + 1, p.account_id, GREATEST(-p.amount_cents, 0)::bigint, GREATEST(p.amount_cents, 0)::bigint, v_note;
  END IF;
END;
$$;

-- ── P2: verifiers (0042 D3) ────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ap_verify_posting(p_posting_id UUID, p_doc_entity UUID, p_status TEXT, p_live_status TEXT, p_posting_date DATE, p_void_date DATE) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post gl_document_postings%ROWTYPE;
  v_date DATE;
  v_void BOOLEAN;
  v_same BOOLEAN;
BEGIN
  SELECT * INTO v_post FROM gl_document_postings WHERE id = p_posting_id;
  SELECT entry_date INTO v_date FROM gl_journal_entries WHERE id = v_post.entry_id;
  v_void := v_post.reverses_posting_id IS NOT NULL;
  IF p_doc_entity IS DISTINCT FROM v_post.entity_id OR v_post.event <> (CASE WHEN v_void THEN 'void' ELSE 'post' END) THEN
    RAISE EXCEPTION 'gl: this % posting does not belong to its document', v_post.doc_type USING ERRCODE = 'check_violation';
  END IF;
  IF p_status IS NULL OR (v_void AND p_status <> 'void') OR (NOT v_void AND p_status NOT IN (p_live_status, 'void')) THEN
    RAISE EXCEPTION 'gl: a % that is % cannot have a % posting', replace(v_post.doc_type, '_', ' '), coalesce(p_status, 'missing'), v_post.event USING ERRCODE = 'check_violation';
  END IF;
  IF v_date IS DISTINCT FROM (CASE WHEN v_void THEN p_void_date ELSE p_posting_date END) THEN
    RAISE EXCEPTION 'gl: the % entry is dated %, but its document says %', v_post.doc_type, v_date,
      CASE WHEN v_void THEN p_void_date ELSE p_posting_date END USING ERRCODE = 'check_violation';
  END IF;
  WITH want AS (
    SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END AS d, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END AS c
      FROM (SELECT * FROM ap_bill_entry_lines(v_post.doc_id) WHERE v_post.doc_type = 'bill'
            UNION ALL SELECT * FROM ap_payment_entry_lines(v_post.doc_id) WHERE v_post.doc_type = 'bill_payment') x
  ), got AS (
    SELECT l.line_no, l.account_id, l.debit_cents AS d, l.credit_cents AS c FROM gl_journal_lines l WHERE l.entry_id = v_post.entry_id
  )
  SELECT NOT EXISTS (SELECT * FROM want EXCEPT SELECT * FROM got) AND NOT EXISTS (SELECT * FROM got EXCEPT SELECT * FROM want)
         AND EXISTS (SELECT 1 FROM want) INTO v_same;
  IF NOT v_same THEN
    RAISE EXCEPTION 'gl: the % entry does not match its document line for line', replace(v_post.doc_type, '_', ' ') USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION gl_verify_doc_bill(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  SELECT x.* INTO b FROM gl_document_postings p JOIN bills x ON x.id = p.doc_id WHERE p.id = p_posting_id;
  PERFORM ap_verify_posting(p_posting_id, b.entity_id, b.status, 'approved', b.posting_date, b.void_date);
END;
$$;

CREATE OR REPLACE FUNCTION gl_verify_doc_bill_payment(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bill_payments%ROWTYPE;
BEGIN
  SELECT x.* INTO b FROM gl_document_postings p JOIN bill_payments x ON x.id = p.doc_id WHERE p.id = p_posting_id;
  PERFORM ap_verify_posting(p_posting_id, b.entity_id, b.status, 'posted', b.posting_date, b.void_date);
END;
$$;

-- ── Document checks at commit ──────────────────────────────────────────────────────────────────
-- P6: posted on its own date, or later only because that month is locked.
CREATE OR REPLACE FUNCTION ap_date_ok(p_entity_id UUID, p_own DATE, p_posting DATE) RETURNS BOOLEAN
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_posting = p_own OR (p_posting > p_own AND EXISTS (
    SELECT 1 FROM gl_periods WHERE entity_id = p_entity_id AND status = 'locked'
       AND period_start = pg_catalog.date_trunc('month', p_own::timestamp)::date))
$$;

CREATE OR REPLACE FUNCTION ap_check_postings(p_doc_type TEXT, p_doc_id UUID, p_posts BOOLEAN, p_void BOOLEAN) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post INTEGER;
  v_void INTEGER;
BEGIN
  SELECT count(*) FILTER (WHERE event = 'post'), count(*) FILTER (WHERE event <> 'post') INTO v_post, v_void
    FROM gl_document_postings WHERE doc_type = p_doc_type AND doc_id = p_doc_id;
  IF v_post <> (CASE WHEN p_posts THEN 1 ELSE 0 END) OR v_void <> (CASE WHEN p_posts AND p_void THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'gl: this % and the ledger do not agree (posted % times, voided % times)', replace(p_doc_type, '_', ' '), v_post, v_void USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ap_check_bill(p_bill_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
  e gl_entities%ROWTYPE;
  v_sum BIGINT;
  v_applied BIGINT;
  v_bad TEXT;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO v_sum FROM bill_lines WHERE bill_id = b.id;
  IF v_sum <> b.total_cents THEN
    RAISE EXCEPTION 'gl: the lines of bill % add up to %, not its total of %', b.bill_number, to_char(v_sum / 100.0, 'FM999,999,999,990.00'), to_char(b.total_cents / 100.0, 'FM999,999,999,990.00')
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.qb_name INTO v_bad FROM bill_lines l JOIN gl_accounts a ON a.id = l.account_id
   WHERE l.bill_id = b.id AND (a.account_type NOT IN ('expense', 'asset') OR coalesce(a.qb_account_type, '') IN ('BANK', 'AR')) LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'gl: a bill line needs an expense account or an asset account that is not a bank account; % is neither', v_bad USING ERRCODE = 'check_violation';
  END IF;
  IF b.status = 'draft' THEN
    PERFORM ap_check_postings('bill', b.id, FALSE, FALSE);
    IF EXISTS (SELECT 1 FROM bill_payment_applications WHERE bill_id = b.id) THEN
      RAISE EXCEPTION 'gl: bill % is not approved yet; approve it before paying it', b.bill_number USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;
  SELECT * INTO e FROM gl_entities WHERE id = b.entity_id;
  IF e.ledger_start_date IS NULL OR b.is_opening <> (b.bill_date < e.ledger_start_date)
     OR (b.is_opening AND b.posting_date <> e.ledger_start_date - 1 AND NOT ap_date_ok(b.entity_id, e.ledger_start_date, b.posting_date))
     OR (NOT b.is_opening AND NOT ap_date_ok(b.entity_id, b.bill_date, b.posting_date)) OR b.bill_date > gl_today() OR b.posting_date > gl_today()
     OR b.void_date < b.posting_date OR b.void_date > gl_today() THEN
    RAISE EXCEPTION 'gl: the dates of bill % do not fit the ledger', b.bill_number USING ERRCODE = 'check_violation';
  END IF;
  PERFORM ap_check_postings('bill', b.id, e.accounting_basis = 'accrual' AND NOT b.is_opening, b.status = 'void');
  SELECT coalesce(sum(a.amount_cents), 0) INTO v_applied FROM bill_payment_applications a JOIN bill_payments p ON p.id = a.payment_id
   WHERE a.bill_id = b.id AND p.status = 'posted';
  IF v_applied > b.total_cents THEN
    RAISE EXCEPTION 'gl: payments on bill % come to more than the bill', b.bill_number USING ERRCODE = 'check_violation';
  END IF;
  IF b.status = 'void' AND (v_applied <> 0 OR EXISTS (
       SELECT 1 FROM bill_payment_applications a JOIN bill_payments p ON p.id = a.payment_id WHERE a.bill_id = b.id AND p.void_date > b.void_date)) THEN
    RAISE EXCEPTION 'gl: bill % has payments; void them first', b.bill_number USING ERRCODE = 'check_violation';
  END IF;
  -- P5: live allocations stay between nothing and the line, on every line.
  IF EXISTS (
    SELECT 1 FROM bill_lines l
      JOIN LATERAL (SELECT coalesce(sum(a.amount_cents), 0) AS c FROM bill_payment_allocations a JOIN bill_payments p ON p.id = a.payment_id
                     WHERE a.line_id = l.id AND p.status = 'posted') s ON TRUE
     WHERE l.bill_id = b.id AND (s.c * sign(l.amount_cents) < 0 OR abs(s.c) > abs(l.amount_cents))) THEN
    RAISE EXCEPTION 'gl: payments on bill % come to more than one of its lines', b.bill_number USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ap_check_payment(p_payment_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  p bill_payments%ROWTYPE;
  e gl_entities%ROWTYPE;
  v_sum BIGINT;
  v_type TEXT;
  v_qb TEXT;
BEGIN
  SELECT * INTO p FROM bill_payments WHERE id = p_payment_id;
  SELECT * INTO e FROM gl_entities WHERE id = p.entity_id;
  SELECT sum(CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END) INTO v_sum
    FROM bill_payment_applications a JOIN bills b ON b.id = a.bill_id WHERE a.payment_id = p.id;
  IF v_sum IS DISTINCT FROM p.amount_cents THEN
    RAISE EXCEPTION 'gl: the bills on this payment do not add up to its amount' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM bill_payment_applications a JOIN bills b ON b.id = a.bill_id
              WHERE a.payment_id = p.id AND (b.entity_id <> p.entity_id OR b.vendor_id <> p.vendor_id OR b.status = 'draft' OR (b.status = 'void' AND p.status <> 'void'))) THEN
    RAISE EXCEPTION 'gl: a payment covers approved bills of one vendor and one company' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM bill_payment_applications a
              WHERE a.payment_id = p.id AND a.amount_cents <> (SELECT coalesce(sum(x.amount_cents), 0) FROM bill_payment_allocations x WHERE x.payment_id = p.id AND x.bill_id = a.bill_id)) THEN
    RAISE EXCEPTION 'gl: this payment is not fully allocated to the lines of its bills' USING ERRCODE = 'check_violation';
  END IF;
  IF p.payment_date < e.ledger_start_date OR p.payment_date > gl_today() OR NOT ap_date_ok(p.entity_id, p.payment_date, p.posting_date) OR p.posting_date > gl_today()
     OR p.void_date < p.posting_date OR p.void_date > gl_today() THEN
    RAISE EXCEPTION 'gl: the dates of this payment do not fit the ledger' USING ERRCODE = 'check_violation';
  END IF;
  IF p.account_id IS NOT NULL THEN
    SELECT account_type, qb_account_type INTO v_type, v_qb FROM gl_accounts WHERE id = p.account_id;
    IF NOT ((v_type = 'asset' AND coalesce(v_qb, 'BANK') = 'BANK') OR (p.method = 'credit_card' AND v_type = 'liability' AND v_qb = 'CCARD')) THEN
      RAISE EXCEPTION 'gl: choose a bank account to pay from (or a credit card account for a card payment)' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  PERFORM ap_check_postings('bill_payment', p.id, e.accounting_basis = 'cash' OR p.amount_cents <> 0, p.status = 'void');
END;
$$;

CREATE OR REPLACE FUNCTION ap_check_at_commit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'bills' THEN
    PERFORM ap_check_bill(NEW.id);
  ELSIF TG_TABLE_NAME = 'bill_lines' THEN
    IF TG_OP = 'DELETE' THEN
      PERFORM ap_check_bill(OLD.bill_id);
    ELSE
      PERFORM ap_check_bill(NEW.bill_id);
    END IF;
  ELSIF TG_TABLE_NAME = 'bill_payments' THEN
    PERFORM ap_check_payment(NEW.id);
  ELSE
    PERFORM ap_check_payment(NEW.payment_id);
    PERFORM ap_check_bill(NEW.bill_id);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS bills_check ON bills;
CREATE CONSTRAINT TRIGGER bills_check AFTER INSERT OR UPDATE ON bills DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ap_check_at_commit();
DROP TRIGGER IF EXISTS bill_lines_check ON bill_lines;
CREATE CONSTRAINT TRIGGER bill_lines_check AFTER INSERT OR UPDATE OR DELETE ON bill_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ap_check_at_commit();
DROP TRIGGER IF EXISTS bill_payments_check ON bill_payments;
CREATE CONSTRAINT TRIGGER bill_payments_check AFTER INSERT OR UPDATE ON bill_payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ap_check_at_commit();
DROP TRIGGER IF EXISTS bill_payment_applications_check ON bill_payment_applications;
CREATE CONSTRAINT TRIGGER bill_payment_applications_check AFTER INSERT ON bill_payment_applications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ap_check_at_commit();
DROP TRIGGER IF EXISTS bill_payment_allocations_check ON bill_payment_allocations;
CREATE CONSTRAINT TRIGGER bill_payment_allocations_check AFTER INSERT ON bill_payment_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ap_check_at_commit();

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
-- Creates a draft (p_bill.id null) or replaces one. p_bill: {id?, version?, entity_id, vendor_id, kind, bill_number,
-- bill_date, due_date, memo?, is_opening?, lines: [{account_id, amount_cents, memo?, property_id?, category?, recoverable?, tax_box?}]}.
CREATE OR REPLACE FUNCTION ap_save_bill(p_bill JSONB, p_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  r RECORD;
  v_id UUID;
  v_old bills%ROWTYPE;
  v_dup bills%ROWTYPE;
  v_total BIGINT;
  v_name TEXT;
  v_active BOOLEAN;
BEGIN
  SELECT * INTO r FROM jsonb_to_record(p_bill) AS x(id UUID, version INTEGER, entity_id UUID, vendor_id UUID, kind TEXT, bill_number TEXT,
    bill_date DATE, due_date DATE, memo TEXT, is_opening BOOLEAN, lines JSONB);
  IF jsonb_typeof(r.lines) IS DISTINCT FROM 'array' OR jsonb_array_length(r.lines) = 0 THEN
    RAISE EXCEPTION 'gl: a bill needs at least one line' USING ERRCODE = 'check_violation';
  END IF;
  SELECT name, is_active INTO v_name, v_active FROM vendors WHERE id = r.vendor_id;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'gl: choose a vendor' USING ERRCODE = 'check_violation';
  ELSIF NOT v_active THEN
    RAISE EXCEPTION 'gl: % is marked inactive; reactivate the vendor first', v_name USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_entities WHERE id = r.entity_id) THEN
    RAISE EXCEPTION 'gl: choose a company' USING ERRCODE = 'check_violation';
  END IF;
  SELECT sum(l.amount_cents) INTO v_total FROM jsonb_to_recordset(r.lines) AS l(amount_cents BIGINT);
  IF v_total IS NULL OR v_total <= 0 THEN
    RAISE EXCEPTION 'gl: the lines must add up to more than zero (enter a vendor credit as a credit)' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_dup FROM bills WHERE entity_id = r.entity_id AND vendor_id = r.vendor_id AND kind = coalesce(r.kind, 'bill') AND status <> 'void'
     AND number_key = regexp_replace(lower(r.bill_number), '[^a-z0-9]', '', 'g') AND id IS DISTINCT FROM r.id;
  IF FOUND THEN
    RAISE EXCEPTION 'gl: % number % from % is already entered (dated %, $%)', CASE v_dup.kind WHEN 'bill' THEN 'bill' ELSE 'credit' END,
      v_dup.bill_number, v_name, v_dup.bill_date, to_char(v_dup.total_cents / 100.0, 'FM999,999,999,990.00') USING ERRCODE = 'unique_violation';
  END IF;
  IF r.id IS NULL THEN
    INSERT INTO bills (entity_id, vendor_id, kind, bill_number, bill_date, due_date, memo, is_opening, total_cents, created_by)
      VALUES (r.entity_id, r.vendor_id, coalesce(r.kind, 'bill'), btrim(r.bill_number), r.bill_date,
              CASE WHEN r.kind = 'credit' THEN r.bill_date ELSE coalesce(r.due_date, r.bill_date) END, NULLIF(btrim(r.memo), ''), coalesce(r.is_opening, FALSE), v_total, p_by)
      RETURNING id INTO v_id;
  ELSE
    SELECT * INTO v_old FROM bills WHERE id = r.id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gl: this bill no longer exists' USING ERRCODE = 'no_data_found';
    ELSIF v_old.status <> 'draft' THEN
      RAISE EXCEPTION 'gl: bill % is already %; void it to correct it', v_old.bill_number, v_old.status USING ERRCODE = 'restrict_violation';
    ELSIF v_old.version IS DISTINCT FROM r.version THEN
      RAISE EXCEPTION 'gl: someone changed this bill since you opened it; open it again' USING ERRCODE = 'check_violation';
    END IF;
    v_id := r.id;
    DELETE FROM bill_lines WHERE bill_id = v_id;
    UPDATE bills SET entity_id = r.entity_id, vendor_id = r.vendor_id, kind = coalesce(r.kind, 'bill'), bill_number = btrim(r.bill_number), bill_date = r.bill_date,
      due_date = CASE WHEN r.kind = 'credit' THEN r.bill_date ELSE coalesce(r.due_date, r.bill_date) END, memo = NULLIF(btrim(r.memo), ''),
      is_opening = coalesce(r.is_opening, FALSE), total_cents = v_total, version = v_old.version + 1 WHERE id = v_id;
  END IF;
  INSERT INTO bill_lines (bill_id, entity_id, line_no, account_id, amount_cents, memo, property_id, category, recoverable, tax_box)
    SELECT v_id, r.entity_id, x.ordinality::int, l.account_id, l.amount_cents, NULLIF(btrim(l.memo), ''), l.property_id, l.category, coalesce(l.recoverable, FALSE), l.tax_box
      FROM jsonb_array_elements(r.lines) WITH ORDINALITY AS x(value, ordinality),
           jsonb_to_record(x.value) AS l(account_id UUID, amount_cents BIGINT, memo TEXT, property_id UUID, category TEXT, recoverable BOOLEAN, tax_box TEXT);
  PERFORM ap_check_bill(v_id);
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION ap_delete_bill(p_bill_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this bill no longer exists' USING ERRCODE = 'no_data_found';
  ELSIF b.status <> 'draft' THEN
    RAISE EXCEPTION 'gl: bill % is %; only a draft can be deleted', b.bill_number, b.status USING ERRCODE = 'restrict_violation';
  END IF;
  DELETE FROM bill_lines WHERE bill_id = b.id;
  DELETE FROM bills WHERE id = b.id;
END;
$$;

-- What a person should look at before approving (needs_ack) or voiding. ap_expense_warnings comes from the
-- companion file (expenses and shared-cost reconciliations).
CREATE OR REPLACE FUNCTION ap_bill_warnings(p_bill_id UUID)
RETURNS TABLE (code TEXT, message TEXT, needs_ack BOOLEAN)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF b.status = 'draft' THEN
    RETURN QUERY
      SELECT 'similar_bill'::text, format('Same vendor and amount as number %s dated %s at %s. Check that this is not the same bill.', o.bill_number, o.bill_date, e.name), TRUE
        FROM bills o JOIN gl_entities e ON e.id = o.entity_id
       WHERE o.id <> b.id AND o.status <> 'void' AND o.vendor_id = b.vendor_id AND o.kind = b.kind AND o.total_cents = b.total_cents
         AND abs(o.bill_date - b.bill_date) <= 20
       ORDER BY o.bill_date, o.id LIMIT 5;
    RETURN QUERY
      SELECT 'same_number'::text, format('Number %s from this vendor is also entered at %s ($%s).', o.bill_number, e.name, to_char(o.total_cents / 100.0, 'FM999,999,999,990.00')), TRUE
        FROM bills o JOIN gl_entities e ON e.id = o.entity_id
       WHERE o.entity_id <> b.entity_id AND o.status <> 'void' AND o.vendor_id = b.vendor_id AND o.kind = b.kind AND o.number_key = b.number_key
         AND NOT (o.total_cents = b.total_cents AND abs(o.bill_date - b.bill_date) <= 20)
       ORDER BY o.bill_date, o.id LIMIT 5;
    RETURN QUERY
      SELECT 'near_number'::text, format('Number %s from this vendor at %s is the same apart from leading zeros ($%s).', o.bill_number, e.name, to_char(o.total_cents / 100.0, 'FM999,999,999,990.00')), TRUE
        FROM bills o JOIN gl_entities e ON e.id = o.entity_id
       WHERE o.number_key <> b.number_key AND ltrim(o.number_key, '0') = ltrim(b.number_key, '0') AND o.status <> 'void' AND o.vendor_id = b.vendor_id AND o.kind = b.kind
         AND NOT (o.total_cents = b.total_cents AND abs(o.bill_date - b.bill_date) <= 20)
       ORDER BY o.bill_date, o.id LIMIT 5;
    IF NOT b.is_opening AND gl_first_open_date(b.entity_id, b.bill_date) <> b.bill_date THEN
      RETURN QUERY SELECT 'locked_month'::text, format('%s is a closed month, so this will post on %s.', to_char(b.bill_date, 'FMMonth YYYY'), gl_first_open_date(b.entity_id, b.bill_date)), FALSE;
    END IF;
  END IF;
  -- 0046: work a tenant was already charged for that looks like this bill.
  IF b.status = 'draft' AND to_regprocedure('public.wo_bill_warnings(uuid)') IS NOT NULL THEN
    RETURN QUERY EXECUTE 'SELECT code, message, needs_ack FROM public.wo_bill_warnings($1)' USING p_bill_id;
  END IF;
  IF to_regprocedure('public.ap_expense_warnings(uuid)') IS NOT NULL THEN
    RETURN QUERY EXECUTE 'SELECT code, message, needs_ack FROM public.ap_expense_warnings($1)' USING p_bill_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ap_approve_bill(p_bill_id UUID, p_version INTEGER, p_acknowledged BOOLEAN, p_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
  e gl_entities%ROWTYPE;
  v_date DATE;
  v_lines JSONB;
  v_text TEXT;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this bill no longer exists' USING ERRCODE = 'no_data_found';
  ELSIF b.status <> 'draft' THEN
    RAISE EXCEPTION 'gl: bill % is already %', b.bill_number, b.status USING ERRCODE = 'restrict_violation';
  ELSIF b.version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'gl: someone changed this bill since you opened it; open it again' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO e FROM gl_entities WHERE id = b.entity_id FOR SHARE;
  IF e.ledger_start_date IS NULL THEN
    RAISE EXCEPTION 'gl: set the ledger start date for % first (Books, Opening balances)', e.name USING ERRCODE = 'check_violation';
  ELSIF b.bill_date > gl_today() THEN
    RAISE EXCEPTION 'gl: bill % is dated in the future (%); approve it on or after that day', b.bill_number, b.bill_date USING ERRCODE = 'check_violation';
  ELSIF b.is_opening AND b.bill_date >= e.ledger_start_date THEN
    RAISE EXCEPTION 'gl: this bill is not from before the ledger starts (%); untick that box', e.ledger_start_date USING ERRCODE = 'check_violation';
  ELSIF NOT b.is_opening AND b.bill_date < e.ledger_start_date THEN
    RAISE EXCEPTION 'gl: this bill is from before the ledger starts (%); tick that box and enter only what is still unpaid', e.ledger_start_date USING ERRCODE = 'check_violation';
  END IF;
  IF p_acknowledged IS NOT TRUE THEN
    SELECT w.message INTO v_text FROM ap_bill_warnings(b.id) w WHERE w.needs_ack LIMIT 1;
    IF v_text IS NOT NULL THEN
      RAISE EXCEPTION 'gl: confirm this before approving: %', v_text USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  v_date := ap_open_day(b.entity_id, CASE WHEN b.is_opening THEN e.ledger_start_date - 1 ELSE b.bill_date END);
  UPDATE bills SET status = 'approved', approved_by = p_by, approved_at = now(), posting_date = v_date WHERE id = b.id;
  SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', x.debit_cents, 'credit_cents', x.credit_cents, 'memo', x.memo) ORDER BY x.line_no)
    INTO v_lines FROM ap_bill_entry_lines(b.id) x;
  IF v_lines IS NOT NULL THEN
    PERFORM gl_post_document(b.entity_id, v_date, format('%s %s, %s', CASE b.kind WHEN 'bill' THEN 'Bill' ELSE 'Vendor credit' END, b.bill_number, (SELECT name FROM vendors WHERE id = b.vendor_id)),
      'bill', b.id, 'post', p_by, v_lines);
  END IF;
  PERFORM ap_check_bill(b.id);
  RETURN b.id;
END;
$$;

-- p_date: when to date the void (default today); moved to the next open day when that month is locked.
CREATE OR REPLACE FUNCTION ap_void_bill(p_bill_id UUID, p_date DATE, p_reason TEXT, p_by TEXT) RETURNS DATE
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
  v_date DATE;
  v_last DATE;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this bill no longer exists' USING ERRCODE = 'no_data_found';
  ELSIF b.status <> 'approved' THEN
    RAISE EXCEPTION 'gl: bill % is %; only an approved bill can be voided', b.bill_number, b.status USING ERRCODE = 'restrict_violation';
  ELSIF btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'gl: say why the bill is voided' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM bill_payment_applications a JOIN bill_payments p ON p.id = a.payment_id WHERE a.bill_id = b.id AND p.status = 'posted') THEN
    RAISE EXCEPTION 'gl: bill % has a payment or credit applied; void that first', b.bill_number USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT max(p.void_date) INTO v_last FROM bill_payment_applications a JOIN bill_payments p ON p.id = a.payment_id WHERE a.bill_id = b.id;
  IF b.is_opening THEN
    -- Nothing was posted, so the correction reaches back to the opening position, but never into a closed month.
    v_date := ap_open_day(b.entity_id, coalesce(v_last, b.posting_date));
  ELSE
    v_date := coalesce(p_date, gl_today());
    IF v_date < b.posting_date OR v_date < v_last OR v_date > gl_today() THEN
      RAISE EXCEPTION 'gl: date the void from % to today', GREATEST(b.posting_date, v_last) USING ERRCODE = 'check_violation';
    END IF;
    v_date := gl_first_open_date(b.entity_id, v_date);
  END IF;
  UPDATE bills SET status = 'void', voided_by = p_by, voided_at = now(), void_date = v_date, void_reason = btrim(p_reason) WHERE id = b.id;
  IF EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'bill' AND doc_id = b.id) THEN
    PERFORM gl_void_document('bill', b.id, 'post', 'void', v_date, format('Void of %s %s: %s', CASE b.kind WHEN 'bill' THEN 'bill' ELSE 'credit' END, b.bill_number, btrim(p_reason)), p_by);
  END IF;
  PERFORM ap_check_bill(b.id);
  RETURN v_date;
END;
$$;

-- p: {entity_id, vendor_id, payment_date, method, reference?, account_id?, memo?, request_id?, amount_cents,
--     applications: [{bill_id, amount_cents}]}. amount_cents is what left the bank and must equal bills less credits.
CREATE OR REPLACE FUNCTION ap_record_payment(p JSONB, p_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  r RECORD;
  a RECORD;
  v_id UUID;
  v_old bill_payments%ROWTYPE;
  v_start DATE;
  v_open BIGINT;
  v_sum BIGINT := 0;
  v_lines JSONB;
  v_ids UUID[];
BEGIN
  SELECT * INTO r FROM jsonb_to_record(p) AS x(entity_id UUID, vendor_id UUID, payment_date DATE, method TEXT, reference TEXT, account_id UUID, memo TEXT,
    request_id UUID, amount_cents BIGINT, applications JSONB);
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: record payments only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF jsonb_typeof(r.applications) IS DISTINCT FROM 'array' OR jsonb_array_length(r.applications) = 0 THEN
    RAISE EXCEPTION 'gl: choose at least one bill' USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(x.bill_id) INTO v_ids FROM jsonb_to_recordset(r.applications) AS x(bill_id UUID);
  IF cardinality(v_ids) <> (SELECT count(DISTINCT u) FROM unnest(v_ids) u) THEN
    RAISE EXCEPTION 'gl: a bill is listed twice on this payment' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM bills WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;
  -- Then the company, as approval does: the posting date below must not be chosen while a month is being signed.
  PERFORM 1 FROM gl_entities WHERE id = r.entity_id FOR SHARE;
  -- A repeated click or a retried request returns the payment already recorded.
  IF r.request_id IS NOT NULL THEN
    SELECT * INTO v_old FROM bill_payments WHERE request_id = r.request_id;
    IF FOUND THEN
      IF v_old.status = 'void' THEN
        RAISE EXCEPTION 'gl: this payment was recorded and has since been voided; start a new payment' USING ERRCODE = 'unique_violation';
      END IF;
      IF ROW(v_old.entity_id, v_old.vendor_id, v_old.amount_cents, v_old.payment_date, v_old.method, v_old.reference, v_old.account_id)
           IS NOT DISTINCT FROM ROW(r.entity_id, r.vendor_id, r.amount_cents, r.payment_date, r.method, NULLIF(btrim(r.reference), ''), r.account_id)
         AND cardinality(v_ids) = (SELECT count(*) FROM bill_payment_applications o WHERE o.payment_id = v_old.id)
         AND NOT EXISTS (SELECT x.bill_id, x.amount_cents FROM jsonb_to_recordset(r.applications) AS x(bill_id UUID, amount_cents BIGINT)
                         EXCEPT SELECT o.bill_id, o.amount_cents FROM bill_payment_applications o WHERE o.payment_id = v_old.id) THEN
        RETURN v_old.id;
      END IF;
      RAISE EXCEPTION 'gl: this payment was already recorded with other details; open it to check' USING ERRCODE = 'unique_violation';
    END IF;
  END IF;
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = r.entity_id;
  IF v_start IS NULL THEN
    RAISE EXCEPTION 'gl: set the ledger start date for this company first' USING ERRCODE = 'check_violation';
  ELSIF r.payment_date IS NULL OR r.payment_date > gl_today() THEN
    RAISE EXCEPTION 'gl: record a payment after it is made; % is in the future', r.payment_date USING ERRCODE = 'check_violation';
  ELSIF r.payment_date < v_start THEN
    RAISE EXCEPTION 'gl: payments before % belong to QuickBooks', v_start USING ERRCODE = 'check_violation';
  END IF;
  IF r.method = 'check' AND r.amount_cents > 0 AND EXISTS (SELECT 1 FROM bill_payments WHERE account_id = r.account_id AND method = 'check' AND amount_cents > 0
       AND status <> 'void' AND lower(btrim(reference)) = lower(btrim(r.reference))) THEN
    RAISE EXCEPTION 'gl: check % from this account is already recorded', r.reference USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO bill_payments (entity_id, vendor_id, payment_date, posting_date, method, reference, account_id, amount_cents, memo, request_id, created_by)
    VALUES (r.entity_id, r.vendor_id, r.payment_date, gl_first_open_date(r.entity_id, r.payment_date), r.method, NULLIF(btrim(r.reference), ''), r.account_id, r.amount_cents,
            NULLIF(btrim(r.memo), ''), r.request_id, p_by) RETURNING id INTO v_id;
  FOR a IN SELECT x.bill_id, x.amount_cents, b.kind, b.bill_number, b.status, b.total_cents, b.entity_id, b.vendor_id
             FROM jsonb_to_recordset(r.applications) AS x(bill_id UUID, amount_cents BIGINT) LEFT JOIN bills b ON b.id = x.bill_id ORDER BY x.bill_id LOOP
    IF a.status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'gl: bill % is %, not approved; it cannot be paid', coalesce(a.bill_number, ''), coalesce(a.status, 'missing') USING ERRCODE = 'check_violation';
    ELSIF a.entity_id <> r.entity_id OR a.vendor_id <> r.vendor_id THEN
      RAISE EXCEPTION 'gl: a payment covers bills of one vendor and one company' USING ERRCODE = 'check_violation';
    END IF;
    SELECT a.total_cents - coalesce(sum(o.amount_cents), 0) INTO v_open FROM bill_payment_applications o JOIN bill_payments q ON q.id = o.payment_id
     WHERE o.bill_id = a.bill_id AND q.status = 'posted';
    IF a.amount_cents IS NULL OR a.amount_cents <= 0 OR a.amount_cents > v_open THEN
      RAISE EXCEPTION 'gl: % has $% left; enter an amount up to that', a.bill_number, to_char(v_open / 100.0, 'FM999,999,999,990.00') USING ERRCODE = 'check_violation';
    END IF;
    v_sum := v_sum + CASE a.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END;
    INSERT INTO bill_payment_applications (entity_id, payment_id, bill_id, amount_cents) VALUES (r.entity_id, v_id, a.bill_id, a.amount_cents);
    -- Spread over what is left on each line, in proportion, to the cent (largest remainder; exact integers).
    INSERT INTO bill_payment_allocations (payment_id, bill_id, line_id, amount_cents)
      SELECT v_id, a.bill_id, z.id, z.c FROM (
        SELECT y.id, (y.q + CASE WHEN row_number() OVER (ORDER BY y.m DESC, y.line_no) <= a.amount_cents - sum(y.q) OVER () THEN 1 ELSE 0 END)::bigint AS c FROM (
          SELECT w.id, w.line_no, div(w.n - mod(mod(w.n, v_open) + v_open, v_open), v_open) AS q, mod(mod(w.n, v_open) + v_open, v_open) AS m FROM (
            SELECT l.id, l.line_no, (l.amount_cents - coalesce((SELECT sum(o.amount_cents) FROM bill_payment_allocations o JOIN bill_payments q ON q.id = o.payment_id
                                                                 WHERE o.line_id = l.id AND q.status = 'posted'), 0))::numeric * a.amount_cents AS n
              FROM bill_lines l WHERE l.bill_id = a.bill_id) w) y) z
       WHERE z.c <> 0;
  END LOOP;
  IF v_sum <> r.amount_cents THEN
    RAISE EXCEPTION 'gl: the bills less credits come to $%, not $%', to_char(v_sum / 100.0, 'FM999,999,999,990.00'), to_char(r.amount_cents / 100.0, 'FM999,999,999,990.00') USING ERRCODE = 'check_violation';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', x.debit_cents, 'credit_cents', x.credit_cents, 'memo', x.memo) ORDER BY x.line_no)
    INTO v_lines FROM ap_payment_entry_lines(v_id) x;
  IF v_lines IS NOT NULL THEN
    PERFORM gl_post_document(r.entity_id, gl_first_open_date(r.entity_id, r.payment_date),
      format('%s %s', CASE WHEN r.amount_cents < 0 THEN 'Refund from' WHEN r.amount_cents = 0 THEN 'Credit applied,' ELSE 'Paid' END, (SELECT name FROM vendors WHERE id = r.vendor_id)),
      'bill_payment', v_id, 'post', p_by, v_lines);
  END IF;
  PERFORM ap_check_payment(v_id);
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION ap_void_payment(p_payment_id UUID, p_date DATE, p_reason TEXT, p_by TEXT) RETURNS DATE
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  p bill_payments%ROWTYPE;
  v_date DATE;
BEGIN
  -- Bills before the payment, the order every other path takes, so two people cannot deadlock.
  PERFORM 1 FROM bills WHERE id IN (SELECT bill_id FROM bill_payment_applications WHERE payment_id = p_payment_id) ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM bill_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this payment does not exist' USING ERRCODE = 'no_data_found';
  ELSIF p.status = 'void' THEN
    RAISE EXCEPTION 'gl: this payment is already void' USING ERRCODE = 'restrict_violation';
  ELSIF btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'gl: say why the payment is voided' USING ERRCODE = 'check_violation';
  END IF;
  v_date := coalesce(p_date, gl_today());
  IF v_date < p.posting_date OR v_date > gl_today() THEN
    RAISE EXCEPTION 'gl: date the void from % to today', p.posting_date USING ERRCODE = 'check_violation';
  END IF;
  v_date := gl_first_open_date(p.entity_id, v_date);
  UPDATE bill_payments SET status = 'void', voided_by = p_by, voided_at = now(), void_date = v_date, void_reason = btrim(p_reason) WHERE id = p.id;
  IF EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'bill_payment' AND doc_id = p.id) THEN
    PERFORM gl_void_document('bill_payment', p.id, 'post', 'void', v_date, format('Void of payment to %s: %s', (SELECT name FROM vendors WHERE id = p.vendor_id), btrim(p_reason)), p_by);
  END IF;
  PERFORM ap_check_payment(p.id);
  RETURN v_date;
END;
$$;

CREATE OR REPLACE FUNCTION ap_set_tax_box(p_line_ids UUID[], p_box TEXT, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n INTEGER;
BEGIN
  UPDATE bill_lines SET tax_box = p_box, tax_box_set_by = p_by, tax_box_set_at = now() WHERE id = ANY (p_line_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> cardinality(p_line_ids) THEN
    RAISE EXCEPTION 'gl: one of these bill lines no longer exists' USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_n;
END;
$$;

-- ── Reads (one JSON value each: a single snapshot, and no 1,000-row cap) ───────────────────────
CREATE OR REPLACE FUNCTION ap_open_cents(p_bill_id UUID) RETURNS BIGINT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE b.status WHEN 'approved' THEN b.total_cents - coalesce((SELECT sum(a.amount_cents) FROM bill_payment_applications a JOIN bill_payments p ON p.id = a.payment_id
           WHERE a.bill_id = b.id AND p.status = 'posted'), 0) ELSE 0 END::bigint
    FROM bills b WHERE b.id = p_bill_id
$$;

-- p_view: all | draft | open | paid | void
CREATE OR REPLACE FUNCTION ap_bill_list(p_entity_id UUID, p_vendor_id UUID, p_view TEXT, p_search TEXT, p_limit INTEGER, p_offset INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH m AS (
    SELECT b.id, b.entity_id, e.name AS entity_name, b.vendor_id, v.name AS vendor_name, b.kind, b.bill_number, b.bill_date, b.due_date, b.total_cents, b.status, b.version,
           b.is_opening, ap_open_cents(b.id) AS open_cents
      FROM bills b JOIN gl_entities e ON e.id = b.entity_id JOIN vendors v ON v.id = b.vendor_id
     WHERE (p_entity_id IS NULL OR b.entity_id = p_entity_id) AND (p_vendor_id IS NULL OR b.vendor_id = p_vendor_id)
       AND (coalesce(p_search, '') = '' OR strpos(lower(v.name || ' ' || b.bill_number || ' ' || coalesce(b.memo, '')), lower(p_search)) > 0)
  ), f AS (
    SELECT * FROM m WHERE CASE p_view WHEN 'draft' THEN status = 'draft' WHEN 'open' THEN status = 'approved' AND open_cents > 0
      WHEN 'paid' THEN status = 'approved' AND open_cents = 0 WHEN 'void' THEN status = 'void' ELSE TRUE END
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM f),
    'open_cents', (SELECT coalesce(sum(CASE kind WHEN 'bill' THEN open_cents ELSE -open_cents END), 0) FROM f),
    'rows', coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.due_date, x.bill_date, x.id) FROM (SELECT * FROM f ORDER BY due_date, bill_date, id LIMIT LEAST(GREATEST(p_limit, 1), 500) OFFSET GREATEST(p_offset, 0)) x), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION ap_bill_detail(p_bill_id UUID) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT (to_jsonb(b) - 'number_key') || jsonb_build_object('entity_name', e.name, 'vendor_name', v.name, 'open_cents', ap_open_cents(b.id),
    'lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) || jsonb_build_object('account_name', a.qb_name, 'property_name', p.name) ORDER BY l.line_no), '[]'::jsonb)
                FROM bill_lines l JOIN gl_accounts a ON a.id = l.account_id LEFT JOIN properties p ON p.id = l.property_id WHERE l.bill_id = b.id),
    'payments', (SELECT coalesce(jsonb_agg(jsonb_build_object('payment_id', p.id, 'payment_date', p.payment_date, 'method', p.method, 'reference', p.reference, 'status', p.status,
                   'applied_cents', x.amount_cents, 'payment_cents', p.amount_cents, 'void_date', p.void_date) ORDER BY p.payment_date, p.created_at, p.id), '[]'::jsonb)
                   FROM bill_payment_applications x JOIN bill_payments p ON p.id = x.payment_id WHERE x.bill_id = b.id),
    'warnings', (SELECT coalesce(jsonb_agg(to_jsonb(w)), '[]'::jsonb) FROM ap_bill_warnings(b.id) w))
    FROM bills b JOIN gl_entities e ON e.id = b.entity_id JOIN vendors v ON v.id = b.vendor_id WHERE b.id = p_bill_id
$$;

CREATE OR REPLACE FUNCTION ap_payment_list(p_entity_id UUID, p_vendor_id UUID, p_limit INTEGER, p_offset INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH f AS (SELECT * FROM bill_payments WHERE (p_entity_id IS NULL OR entity_id = p_entity_id) AND (p_vendor_id IS NULL OR vendor_id = p_vendor_id))
  SELECT jsonb_build_object('total', (SELECT count(*) FROM f), 'rows', coalesce((
    SELECT jsonb_agg((to_jsonb(x) - 'posted_txid' - 'request_id') || jsonb_build_object('entity_name', e.name, 'vendor_name', v.name, 'account_name', a.qb_name,
             'bills', (SELECT jsonb_agg(jsonb_build_object('bill_id', b.id, 'bill_number', b.bill_number, 'kind', b.kind, 'amount_cents', y.amount_cents) ORDER BY b.bill_date, b.id)
                         FROM bill_payment_applications y JOIN bills b ON b.id = y.bill_id WHERE y.payment_id = x.id)) ORDER BY x.payment_date DESC, x.created_at DESC, x.id)
      FROM (SELECT * FROM f ORDER BY payment_date DESC, created_at DESC, id LIMIT LEAST(GREATEST(p_limit, 1), 500) OFFSET GREATEST(p_offset, 0)) x
      JOIN gl_entities e ON e.id = x.entity_id JOIN vendors v ON v.id = x.vendor_id LEFT JOIN gl_accounts a ON a.id = x.account_id), '[]'::jsonb))
$$;

-- Every open bill and credit as of a date, with the accounts payable balance in the ledger on that date.
-- open_cents is signed: a credit, or a payment dated before its bill, is negative.
CREATE OR REPLACE FUNCTION ap_aging(p_entity_id UUID, p_as_of DATE) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH role AS (SELECT account_id FROM gl_account_roles WHERE entity_id = p_entity_id AND role = 'accounts_payable'),
  o AS (
    SELECT b.id AS bill_id, b.vendor_id, v.name AS vendor_name, b.kind, b.bill_number, b.bill_date, b.due_date,
           (CASE b.kind WHEN 'bill' THEN 1 ELSE -1 END * (
             CASE WHEN b.posting_date <= p_as_of AND (b.void_date IS NULL OR b.void_date > p_as_of) THEN b.total_cents ELSE 0 END
             - coalesce((SELECT sum(a.amount_cents) FROM bill_payment_applications a JOIN bill_payments p ON p.id = a.payment_id
                          WHERE a.bill_id = b.id AND p.posting_date <= p_as_of AND (p.void_date IS NULL OR p.void_date > p_as_of)), 0)))::bigint AS open_cents
      FROM bills b JOIN vendors v ON v.id = b.vendor_id WHERE b.entity_id = p_entity_id AND b.status <> 'draft'
  )
  SELECT jsonb_build_object('entity_id', e.id, 'entity_name', e.name, 'basis', e.accounting_basis, 'as_of', p_as_of,
    'payable_account_id', (SELECT account_id FROM role),
    'total_cents', (SELECT coalesce(sum(open_cents), 0) FROM o),
    'ledger_cents', (SELECT -gl_account_balance(e.id, account_id, p_as_of) FROM role),
    'items', (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.vendor_name, o.due_date, o.bill_id), '[]'::jsonb) FROM o WHERE o.open_cents <> 0),
    -- What sits in the payable account without a bill behind it: the opening balance and journal entries.
    'other_entries', (SELECT coalesce(jsonb_agg(to_jsonb(j) ORDER BY j.entry_date, j.entry_id), '[]'::jsonb) FROM (
        SELECT je.id AS entry_id, je.entry_date, je.memo, je.source, sum(l.credit_cents - l.debit_cents)::bigint AS cents
          FROM gl_journal_lines l JOIN gl_journal_entries je ON je.id = l.entry_id JOIN role r ON r.account_id = l.account_id
         WHERE je.entity_id = p_entity_id AND je.entry_date <= p_as_of
           AND NOT EXISTS (SELECT 1 FROM gl_document_postings d WHERE d.entry_id = je.id AND d.doc_type IN ('bill', 'bill_payment'))
         GROUP BY je.id ORDER BY je.entry_date DESC, je.id LIMIT 100) j))
    FROM gl_entities e WHERE e.id = p_entity_id
$$;

-- Money paid in a calendar year by payment and 1099 box, on the date paid. Voided payments are left out.
CREATE OR REPLACE FUNCTION ap_1099_payments(p_year INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.payment_id, x.box), '[]'::jsonb) FROM (
    SELECT p.id AS payment_id, p.entity_id, p.vendor_id, p.payment_date, p.method, p.amount_cents, coalesce(l.tax_box, 'undecided') AS box,
           sum(CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END)::bigint AS cents
      FROM bill_payments p JOIN bill_payment_allocations a ON a.payment_id = p.id JOIN bill_lines l ON l.id = a.line_id JOIN bills b ON b.id = a.bill_id
     WHERE p.status = 'posted' AND p.payment_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31)
     GROUP BY p.id, coalesce(l.tax_box, 'undecided')) x
$$;

-- Payments of a year voided only after it ended: a form may already have gone out with them in it.
CREATE OR REPLACE FUNCTION ap_1099_late_voids(p_year INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('entity_id', entity_id, 'vendor_id', vendor_id, 'payment_date', payment_date, 'void_date', void_date, 'amount_cents', amount_cents) ORDER BY payment_date, id), '[]'::jsonb)
    FROM bill_payments WHERE status = 'void' AND amount_cents > 0 AND method NOT IN ('credit_card', 'payment_network')
     AND payment_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31) AND void_date > make_date(p_year, 12, 31)
$$;

-- Bill lines paid in the year with no 1099 box chosen (or, with p_all, every line paid), for one vendor.
CREATE OR REPLACE FUNCTION ap_1099_lines(p_year INTEGER, p_entity_id UUID, p_vendor_id UUID) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.bill_date, x.bill_number, x.line_no), '[]'::jsonb) FROM (
    SELECT l.id AS line_id, b.id AS bill_id, b.bill_number, b.kind, b.bill_date, l.line_no, l.memo, c.qb_name AS account_name, l.tax_box,
           sum(CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END)::bigint AS paid_cents
      FROM bill_payments p JOIN bill_payment_allocations a ON a.payment_id = p.id JOIN bill_lines l ON l.id = a.line_id JOIN bills b ON b.id = a.bill_id JOIN gl_accounts c ON c.id = l.account_id
     WHERE p.status = 'posted' AND p.entity_id = p_entity_id AND p.vendor_id = p_vendor_id AND p.payment_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31)
     GROUP BY l.id, b.id, c.qb_name) x
$$;

-- ── Month-end close: are the bills done? ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION close_check_bills(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_basis TEXT;
  v_drafts INTEGER;
  v_ap UUID;
  v_j JSONB;
  v_diff BIGINT;
  v_loose BIGINT;
BEGIN
  SELECT accounting_basis INTO v_basis FROM gl_entities WHERE id = p_entity_id;
  IF v_basis IS NULL OR p_month_end IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::bigint, 'Bills could not be checked: the company or month was not found.'::text;
    RETURN;
  END IF;
  -- Earlier drafts count too: a bill still unapproved from last month is just as missing.
  SELECT count(*) INTO v_drafts FROM bills WHERE entity_id = p_entity_id AND status = 'draft' AND bill_date <= p_month_end;
  IF v_drafts > 0 THEN
    RETURN QUERY SELECT FALSE, NULL::bigint, format('%s %s dated on or before %s not approved yet: approve or delete %s in Bills.', v_drafts,
      CASE WHEN v_drafts = 1 THEN 'bill is' ELSE 'bills are' END, p_month_end, CASE WHEN v_drafts = 1 THEN 'it' ELSE 'them' END);
    RETURN;
  END IF;
  SELECT account_id INTO v_ap FROM gl_account_roles WHERE entity_id = p_entity_id AND role = 'accounts_payable';
  IF v_ap IS NULL THEN
    SELECT coalesce(sum(abs(gl_account_balance(p_entity_id, a.id, p_month_end))), 0) INTO v_loose FROM gl_accounts a WHERE a.entity_id = p_entity_id AND a.qb_account_type = 'AP';
    IF v_loose <> 0 OR (v_basis = 'accrual' AND EXISTS (SELECT 1 FROM bills WHERE entity_id = p_entity_id AND status <> 'draft')) THEN
      RETURN QUERY SELECT FALSE, NULL::bigint, 'Choose the accounts payable account for this company in Bills, so open bills can be compared with it.'::text;
    ELSIF v_basis = 'cash' THEN
      RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'This company is on the cash basis, so unpaid bills are not in its ledger; every bill for the month is approved.'::text;
    ELSE
      RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'This company has no bills and no accounts payable account.'::text;
    END IF;
    RETURN;
  END IF;
  v_j := ap_aging(p_entity_id, p_month_end);
  SELECT CASE v_basis WHEN 'cash' THEN 0 ELSE x.total_cents END - x.ledger_cents INTO v_diff FROM jsonb_to_record(v_j) AS x(total_cents BIGINT, ledger_cents BIGINT);
  IF v_diff IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::bigint, 'Bills could not be compared with the accounts payable account.'::text;
  ELSIF v_diff <> 0 AND v_basis = 'cash' THEN
    RETURN QUERY SELECT FALSE, v_diff, format('This company is on the cash basis, but its accounts payable account holds $%s; clear it with a journal entry.', to_char(-v_diff / 100.0, 'FM999,999,999,990.00'));
  ELSIF v_diff <> 0 THEN
    RETURN QUERY SELECT FALSE, v_diff, format('Open bills and the accounts payable account differ by $%s: see Aged payables in Bills for entries with no bill behind them.', to_char(abs(v_diff) / 100.0, 'FM999,999,999,990.00'));
  ELSE
    RETURN QUERY SELECT TRUE, 0::bigint, CASE v_basis WHEN 'cash' THEN 'Every bill is approved, and accounts payable is zero as it should be on the cash basis.'
      ELSE 'Every bill is approved, and open bills match the accounts payable account.' END::text;
  END IF;
END;
$$;

-- ── Access (0042's pattern) ────────────────────────────────────────────────────────────────────
ALTER TABLE bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_payment_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_payment_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bills, bill_lines, bill_payments, bill_payment_applications, bill_payment_allocations FROM PUBLIC, anon, authenticated;
REVOKE TRIGGER, TRUNCATE, REFERENCES ON bills, bill_lines, bill_payments, bill_payment_applications, bill_payment_allocations FROM service_role;
REVOKE DELETE ON bill_payments FROM service_role;
REVOKE UPDATE, DELETE ON bill_payment_applications, bill_payment_allocations FROM service_role;
DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON bills, bill_lines, bill_payments, bill_payment_applications, bill_payment_allocations FROM service_role';
  END IF;
END $$;
DO $$
DECLARE f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'ap_bill_entry_lines(uuid)', 'ap_payment_entry_lines(uuid)', 'ap_verify_posting(uuid, uuid, text, text, date, date)', 'gl_verify_doc_bill(uuid)', 'gl_verify_doc_bill_payment(uuid)',
    'ap_open_day(uuid, date)', 'ap_date_ok(uuid, date, date)', 'ap_check_postings(text, uuid, boolean, boolean)', 'ap_check_bill(uuid)', 'ap_check_payment(uuid)',
    'ap_save_bill(jsonb, text)', 'ap_delete_bill(uuid)', 'ap_bill_warnings(uuid)', 'ap_approve_bill(uuid, integer, boolean, text)', 'ap_void_bill(uuid, date, text, text)',
    'ap_record_payment(jsonb, text)', 'ap_void_payment(uuid, date, text, text)', 'ap_set_tax_box(uuid[], text, text)', 'ap_open_cents(uuid)',
    'ap_bill_list(uuid, uuid, text, text, integer, integer)', 'ap_bill_detail(uuid)', 'ap_payment_list(uuid, uuid, integer, integer)', 'ap_aging(uuid, date)',
    'ap_1099_payments(integer)', 'ap_1099_late_voids(integer)', 'ap_1099_lines(integer, uuid, uuid)', 'close_check_bills(uuid, date)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE bills IS 'Vendor bills and credits. Draft, approved (posted for accrual companies) or void. Written only by ap_* functions.';
COMMENT ON TABLE bill_payments IS 'Payments already made at the bank against bills (negative = refund from the vendor). The app never moves money.';
