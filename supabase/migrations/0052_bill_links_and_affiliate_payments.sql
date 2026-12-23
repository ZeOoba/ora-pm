-- 0052: one company paying another's bill, and work order costs on the bill that paid them.
--
-- ══ A BILL PAID BY ANOTHER COMPANY ══
-- The bill stays with the company that owes it. bill_payments.payer_entity_id / payer_account_id name the company
-- whose bank account the money left. One payment, one transaction, two entries:
--   company that owes   Dr accounts payable (accrual) or the bill's lines (cash) / Cr due to affiliates
--   company that paid   Dr due from affiliates                                    / Cr its bank (or card) account
-- so aged payables fall in the first, the bank line appears once in the second, and the two owe each other the
-- same amount. It is settled later with a transfer (0047, repayment).
--   A1. Both entries exist or neither does; a void reverses both, on one date (deferred check).
--   A2. Both entries carry the same date: the first day open in BOTH companies. So the pair nets to zero on
--       every date, and closed months of either company stay as signed.
--   A3. Only money out: a vendor's refund and a credit applied stay with the company that owes the bill.
--   A4. owner_affiliate_movements reads these entries like transfers, so close_check_affiliates, the affiliate
--       page and W5 (no repayment above what is owed, on any date; also when voiding here) cover them.
--   1099 data: see server/lib/tax-1099.ts. Payments carry both companies; tax_1099_choices holds, once per year for
--   every company, whose form they go on, so no payment is reported twice or by nobody.
--
-- ══ WORK ORDER COSTS AND BILLS ══
-- A tenant charged for a repair and every tenant sharing the same bill is paying twice. 0048 stops it once the cost
-- is linked to the bill (wo_link_bill). Here the unlinked look-alike is stopped too, in both orders:
--   L1. A bill shared with tenants cannot be approved while a cost that looks like it, on work a tenant was
--       charged for, is neither linked to a bill nor marked as different work.
--   L2. A tenant cannot be charged for work whose cost looks like an approved shared bill until the same is done.
--   Looks like: same company and property, same vendor (or the cost names none), and the same invoice number, or
--   the same amount within 60 days: a cost, or all of the order's costs, against the bill, one of its lines or its
--   share at the property. A cost already on another bill still counts. Marking as different needs a reason, which is
--   kept with who said it (work_order_bill_reviews); putting the cost on that bill after all replaces it, and
--   editing the draft bill, or adding a cost with the bill's own number, asks again.
--   L3. Costs cannot change under a live tenant charge so that L1 and L2 would have refused it: adding a cost that
--   looks like an approved shared bill, taking a cost off such a bill, or voiding the cost that was charged for.
--
-- ORDERING: requires 0045, 0047 and 0048. Replaces functions of theirs (named in place). Re-runnable; applying 0045,
-- 0047 or 0048 again afterwards needs this file again.

ALTER TABLE bill_payments ADD COLUMN IF NOT EXISTS payer_entity_id UUID REFERENCES gl_entities(id);
ALTER TABLE bill_payments ADD COLUMN IF NOT EXISTS payer_account_id UUID;
ALTER TABLE bill_payments DROP CONSTRAINT IF EXISTS bill_payments_payer_fk;
ALTER TABLE bill_payments ADD CONSTRAINT bill_payments_payer_fk FOREIGN KEY (payer_entity_id, payer_account_id) REFERENCES gl_accounts (entity_id, id);
ALTER TABLE bill_payments DROP CONSTRAINT IF EXISTS bill_payments_payer_pair;
ALTER TABLE bill_payments ADD CONSTRAINT bill_payments_payer_pair CHECK ((payer_entity_id IS NULL) = (payer_account_id IS NULL)
  AND (payer_entity_id IS NULL OR (payer_entity_id <> entity_id AND account_id IS NULL AND amount_cents > 0)));
ALTER TABLE bill_payments DROP CONSTRAINT IF EXISTS bill_payments_credit_only;
ALTER TABLE bill_payments ADD CONSTRAINT bill_payments_credit_only CHECK ((amount_cents = 0) = (method = 'credit')
  AND (amount_cents = 0) = (account_id IS NULL AND payer_account_id IS NULL));
CREATE INDEX IF NOT EXISTS bill_payments_payer_idx ON bill_payments (payer_entity_id, payment_date) WHERE payer_entity_id IS NOT NULL;
-- One check number per bank account, whoever's bill it paid.
DROP INDEX IF EXISTS bill_payments_check_once;
CREATE UNIQUE INDEX bill_payments_check_once ON bill_payments ((coalesce(account_id, payer_account_id)), lower(btrim(reference)))
  WHERE method = 'check' AND amount_cents > 0 AND status <> 'void';

-- A2: the first day from p_day that is open in both companies (p_payer NULL = one company).
CREATE OR REPLACE FUNCTION ap_open_day_both(p_entity_id UUID, p_payer UUID, p_day DATE) RETURNS DATE
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v DATE := ap_open_day(p_entity_id, p_day);
  v_last DATE;
BEGIN
  IF p_payer IS NULL THEN
    RETURN v;
  END IF;
  LOOP
    v_last := v;
    v := ap_open_day(p_entity_id, ap_open_day(p_payer, v));
    EXIT WHEN v IS NOT DISTINCT FROM v_last; -- a missing company or day gives NULL; the checks below refuse it
  END LOOP;
  RETURN v;
END;
$$;

-- Said before posting, so the person reads which company to fix.
CREATE OR REPLACE FUNCTION ap_check_payer(p_entity_id UUID, p_payer UUID, p_date DATE, p_cents BIGINT) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v RECORD;
BEGIN
  IF p_payer = p_entity_id THEN
    RAISE EXCEPTION 'gl: that is the company that owes the bill; leave out the paying company' USING ERRCODE = 'check_violation';
  ELSIF p_cents IS NULL OR p_cents <= 0 THEN
    RAISE EXCEPTION 'gl: record a refund or a credit in the company that owes the bill' USING ERRCODE = 'check_violation';
  END IF;
  SELECT name, ledger_start_date INTO v FROM gl_entities WHERE id = p_payer;
  IF v.name IS NULL THEN
    RAISE EXCEPTION 'gl: choose the company that paid' USING ERRCODE = 'check_violation';
  ELSIF v.ledger_start_date IS NULL OR p_date < v.ledger_start_date THEN
    RAISE EXCEPTION 'gl: the books of % do not cover % yet', v.name, p_date USING ERRCODE = 'check_violation';
  ELSIF NOT EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = p_payer AND role = 'due_from_affiliates') THEN
    RAISE EXCEPTION 'gl: choose the due from account of % first (Transfers and distributions)', v.name USING ERRCODE = 'check_violation';
  ELSIF NOT EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = p_entity_id AND role = 'due_to_affiliates') THEN
    RAISE EXCEPTION 'gl: choose the due to account of % first (Transfers and distributions)', (SELECT name FROM gl_entities WHERE id = p_entity_id) USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- The paying company's entry.
CREATE OR REPLACE FUNCTION ap_payer_entry_lines(p_payment_id UUID)
RETURNS TABLE (line_no INTEGER, account_id UUID, debit_cents BIGINT, credit_cents BIGINT, memo TEXT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT x.n, CASE x.n WHEN 1 THEN gl_role_account(p.payer_entity_id, 'due_from_affiliates') ELSE p.payer_account_id END,
         CASE x.n WHEN 1 THEN p.amount_cents ELSE 0 END, CASE x.n WHEN 2 THEN p.amount_cents ELSE 0 END,
         CASE x.n WHEN 1 THEN (SELECT name FROM gl_entities WHERE id = p.entity_id) ELSE btrim(replace(p.method, '_', ' ') || ' ' || coalesce(p.reference, '')) END
    FROM bill_payments p CROSS JOIN (VALUES (1), (2)) x(n) WHERE p.id = p_payment_id AND p.payer_entity_id IS NOT NULL ORDER BY x.n
$$;

-- Replaces 0045's: the payer's entry is checked here, the other by ap_verify_posting as before.
CREATE OR REPLACE FUNCTION gl_verify_doc_bill_payment(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bill_payments%ROWTYPE;
  v_post gl_document_postings%ROWTYPE;
  v_void BOOLEAN;
  v_date DATE;
BEGIN
  SELECT * INTO v_post FROM gl_document_postings WHERE id = p_posting_id;
  SELECT * INTO b FROM bill_payments WHERE id = v_post.doc_id;
  IF v_post.event NOT IN ('post_payer', 'void_payer') THEN
    PERFORM ap_verify_posting(p_posting_id, b.entity_id, b.status, 'posted', b.posting_date, b.void_date);
    IF v_post.reverses_posting_id IS NOT NULL AND (SELECT event FROM gl_document_postings WHERE id = v_post.reverses_posting_id) <> 'post' THEN
      RAISE EXCEPTION 'gl: a payment''s void reverses its own side' USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;
  v_void := v_post.event = 'void_payer';
  IF b.payer_entity_id IS NULL OR b.payer_entity_id <> v_post.entity_id OR v_void <> (v_post.reverses_posting_id IS NOT NULL)
     OR (v_void AND (b.status <> 'void' OR (SELECT event FROM gl_document_postings WHERE id = v_post.reverses_posting_id) <> 'post_payer')) THEN
    RAISE EXCEPTION 'gl: this posting does not belong to a payment made by this company' USING ERRCODE = 'check_violation';
  END IF;
  SELECT entry_date INTO v_date FROM gl_journal_entries WHERE id = v_post.entry_id;
  IF v_date IS DISTINCT FROM (CASE WHEN v_void THEN b.void_date ELSE b.posting_date END) THEN
    RAISE EXCEPTION 'gl: the bill payment entry is dated %, but its document says %', v_date, CASE WHEN v_void THEN b.void_date ELSE b.posting_date END USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    (SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END FROM ap_payer_entry_lines(b.id) x
     EXCEPT SELECT l.line_no, l.account_id, l.debit_cents, l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = v_post.entry_id)
    UNION ALL
    (SELECT l.line_no, l.account_id, l.debit_cents, l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = v_post.entry_id
     EXCEPT SELECT x.line_no, x.account_id, CASE WHEN v_void THEN x.credit_cents ELSE x.debit_cents END, CASE WHEN v_void THEN x.debit_cents ELSE x.credit_cents END FROM ap_payer_entry_lines(b.id) x)
  ) THEN
    RAISE EXCEPTION 'gl: the paying company''s entry does not match the payment line for line' USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- ── 0045 and 0047 functions, with the paying company added (otherwise unchanged) ───────────────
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
  v_note := btrim(replace(p.method, '_', ' ') || ' ' || coalesce(p.reference, '')) || coalesce(', paid by ' || (SELECT name FROM gl_entities WHERE id = p.payer_entity_id), '');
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
    RETURN QUERY SELECT v_n + 1, CASE WHEN p.payer_entity_id IS NULL THEN p.account_id ELSE gl_role_account(p.entity_id, 'due_to_affiliates') END, GREATEST(-p.amount_cents, 0)::bigint, GREATEST(p.amount_cents, 0)::bigint, v_note;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ap_guard_payment() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_void TEXT[] := ARRAY['status', 'voided_by', 'voided_at', 'void_date', 'void_reason'];
BEGIN
  -- Any change here can alter what someone signing the month-end close is looking at: wait for them.
  PERFORM 1 FROM gl_entities WHERE id IN (CASE WHEN TG_OP = 'INSERT' THEN NEW.entity_id ELSE OLD.entity_id END, CASE WHEN TG_OP = 'INSERT' THEN NEW.payer_entity_id ELSE OLD.payer_entity_id END) ORDER BY id FOR SHARE;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'posted' THEN
      RAISE EXCEPTION 'gl: a payment is recorded before it is voided' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.posting_date IS DISTINCT FROM ap_open_day_both(NEW.entity_id, NEW.payer_entity_id, NEW.payment_date) THEN
      RAISE EXCEPTION 'gl: the dates of this payment do not fit the ledger' USING ERRCODE = 'check_violation';
    END IF;
    NEW.posted_txid := pg_current_xact_id()::text::bigint;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'posted' AND NEW.status = 'void' AND to_jsonb(NEW) - v_void = to_jsonb(OLD) - v_void THEN
    IF NEW.void_date <> ap_open_day_both(NEW.entity_id, NEW.payer_entity_id, NEW.void_date) THEN
      RAISE EXCEPTION 'gl: % is in a closed month; date the void later', NEW.void_date USING ERRCODE = 'check_violation';
    END IF;
    NEW.voided_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'gl: a recorded payment cannot be changed; void it and record it again' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION ap_check_postings(p_doc_type TEXT, p_doc_id UUID, p_posts BOOLEAN, p_void BOOLEAN) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post INTEGER;
  v_void INTEGER;
BEGIN
  SELECT count(*) FILTER (WHERE event = 'post'), count(*) FILTER (WHERE event NOT IN ('post', 'post_payer', 'void_payer')) INTO v_post, v_void
    FROM gl_document_postings WHERE doc_type = p_doc_type AND doc_id = p_doc_id;
  IF v_post <> (CASE WHEN p_posts THEN 1 ELSE 0 END) OR v_void <> (CASE WHEN p_posts AND p_void THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'gl: this % and the ledger do not agree (posted % times, voided % times)', replace(p_doc_type, '_', ' '), v_post, v_void USING ERRCODE = 'check_violation';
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
  IF p.payment_date < e.ledger_start_date OR p.payment_date > gl_today() OR NOT (ap_date_ok(p.entity_id, p.payment_date, p.posting_date) OR coalesce(ap_date_ok(p.payer_entity_id, p.payment_date, p.posting_date), FALSE)) OR p.posting_date > gl_today()
     OR p.void_date < p.posting_date OR p.void_date > gl_today() THEN
    RAISE EXCEPTION 'gl: the dates of this payment do not fit the ledger' USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce(p.account_id, p.payer_account_id) IS NOT NULL THEN
    SELECT account_type, qb_account_type INTO v_type, v_qb FROM gl_accounts WHERE id = coalesce(p.account_id, p.payer_account_id);
    IF NOT ((v_type = 'asset' AND coalesce(v_qb, 'BANK') = 'BANK') OR (p.method = 'credit_card' AND v_type = 'liability' AND v_qb = 'CCARD')) THEN
      RAISE EXCEPTION 'gl: choose a bank account to pay from (or a credit card account for a card payment)' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  PERFORM ap_check_postings('bill_payment', p.id, e.accounting_basis = 'cash' OR p.amount_cents <> 0, p.status = 'void');
  -- A1: both companies' entries, or neither.
  IF (SELECT count(*) FROM gl_document_postings WHERE doc_type = 'bill_payment' AND doc_id = p.id AND event = 'post_payer') <> (CASE WHEN p.payer_entity_id IS NULL THEN 0 ELSE 1 END)
     OR (SELECT count(*) FROM gl_document_postings WHERE doc_type = 'bill_payment' AND doc_id = p.id AND event = 'void_payer') <> (CASE WHEN p.payer_entity_id IS NOT NULL AND p.status = 'void' THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'gl: a bill paid by another company posts in both companies, or in neither' USING ERRCODE = 'check_violation';
  END IF;
  IF p.payer_entity_id IS NOT NULL THEN
    PERFORM owner_assert_pair(p.payer_entity_id, p.entity_id);
  END IF;
END;
$$;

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
  SELECT * INTO r FROM jsonb_to_record(p) AS x(entity_id UUID, vendor_id UUID, payment_date DATE, method TEXT, reference TEXT, account_id UUID, payer_entity_id UUID, memo TEXT,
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
  -- With another company paying, both rows are taken at once and FOR UPDATE, as transfers do, so two cannot deadlock.
  IF r.payer_entity_id IS NULL THEN
    PERFORM 1 FROM gl_entities WHERE id = r.entity_id FOR SHARE;
  ELSE
    PERFORM 1 FROM gl_entities WHERE id IN (r.entity_id, r.payer_entity_id) ORDER BY id FOR UPDATE;
  END IF;
  -- A repeated click or a retried request returns the payment already recorded.
  IF r.request_id IS NOT NULL THEN
    SELECT * INTO v_old FROM bill_payments WHERE request_id = r.request_id;
    IF FOUND THEN
      IF v_old.status = 'void' THEN
        RAISE EXCEPTION 'gl: this payment was recorded and has since been voided; start a new payment' USING ERRCODE = 'unique_violation';
      END IF;
      IF ROW(v_old.entity_id, v_old.vendor_id, v_old.amount_cents, v_old.payment_date, v_old.method, v_old.reference, coalesce(v_old.account_id, v_old.payer_account_id), v_old.payer_entity_id)
           IS NOT DISTINCT FROM ROW(r.entity_id, r.vendor_id, r.amount_cents, r.payment_date, r.method, NULLIF(btrim(r.reference), ''), r.account_id, r.payer_entity_id)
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
  IF r.payer_entity_id IS NOT NULL THEN
    PERFORM ap_check_payer(r.entity_id, r.payer_entity_id, r.payment_date, r.amount_cents);
  END IF;
  IF r.method = 'check' AND r.amount_cents > 0 AND EXISTS (SELECT 1 FROM bill_payments WHERE coalesce(account_id, payer_account_id) = r.account_id AND method = 'check' AND amount_cents > 0
       AND status <> 'void' AND lower(btrim(reference)) = lower(btrim(r.reference))) THEN
    RAISE EXCEPTION 'gl: check % from this account is already recorded', r.reference USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO bill_payments (entity_id, vendor_id, payment_date, posting_date, method, reference, account_id, payer_entity_id, payer_account_id, amount_cents, memo, request_id, created_by)
    VALUES (r.entity_id, r.vendor_id, r.payment_date, ap_open_day_both(r.entity_id, r.payer_entity_id, r.payment_date), r.method, NULLIF(btrim(r.reference), ''),
            CASE WHEN r.payer_entity_id IS NULL THEN r.account_id END, r.payer_entity_id, CASE WHEN r.payer_entity_id IS NOT NULL THEN r.account_id END, r.amount_cents,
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
    PERFORM gl_post_document(r.entity_id, (SELECT posting_date FROM bill_payments WHERE id = v_id),
      format('%s %s', CASE WHEN r.amount_cents < 0 THEN 'Refund from' WHEN r.amount_cents = 0 THEN 'Credit applied,' ELSE 'Paid' END, (SELECT name FROM vendors WHERE id = r.vendor_id)),
      'bill_payment', v_id, 'post', p_by, v_lines);
  END IF;
  IF r.payer_entity_id IS NOT NULL THEN
    PERFORM gl_post_document(r.payer_entity_id, (SELECT posting_date FROM bill_payments WHERE id = v_id),
      format('Paid %s for %s', (SELECT name FROM vendors WHERE id = r.vendor_id), (SELECT name FROM gl_entities WHERE id = r.entity_id)), 'bill_payment', v_id, 'post_payer', p_by,
      (SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', x.debit_cents, 'credit_cents', x.credit_cents, 'memo', x.memo) ORDER BY x.line_no) FROM ap_payer_entry_lines(v_id) x));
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
  IF p.payer_entity_id IS NOT NULL THEN
    PERFORM 1 FROM gl_entities WHERE id IN (p.entity_id, p.payer_entity_id) ORDER BY id FOR UPDATE;
  END IF;
  v_date := coalesce(p_date, gl_today());
  IF v_date < p.posting_date OR v_date > gl_today() THEN
    RAISE EXCEPTION 'gl: date the void from % to today', p.posting_date USING ERRCODE = 'check_violation';
  END IF;
  v_date := ap_open_day_both(p.entity_id, p.payer_entity_id, v_date);
  UPDATE bill_payments SET status = 'void', voided_by = p_by, voided_at = now(), void_date = v_date, void_reason = btrim(p_reason) WHERE id = p.id;
  IF EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'bill_payment' AND doc_id = p.id) THEN
    PERFORM gl_void_document('bill_payment', p.id, 'post', 'void', v_date, format('Void of payment to %s: %s', (SELECT name FROM vendors WHERE id = p.vendor_id), btrim(p_reason)), p_by);
  END IF;
  IF p.payer_entity_id IS NOT NULL THEN
    PERFORM gl_void_document('bill_payment', p.id, 'post_payer', 'void_payer', v_date, format('Void of payment to %s for %s: %s', (SELECT name FROM vendors WHERE id = p.vendor_id),
      (SELECT name FROM gl_entities WHERE id = p.entity_id), btrim(p_reason)), p_by);
  END IF;
  PERFORM ap_check_payment(p.id);
  RETURN v_date;
END;
$$;

CREATE OR REPLACE FUNCTION owner_affiliate_movements(p_entity_id UUID, p_counterparty_id UUID)
RETURNS TABLE (entity_id UUID, counterparty_id UUID, moved_on DATE, due_from_cents BIGINT, due_to_cents BIGINT, transfer_id UUID)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT o.entity_id, o.counterparty_id, o.as_of, o.due_from_cents, o.due_to_cents, NULL::uuid
    FROM owner_affiliate_openings o
   WHERE o.voided_at IS NULL AND (p_entity_id IS NULL OR o.entity_id = p_entity_id) AND (p_counterparty_id IS NULL OR o.counterparty_id = p_counterparty_id)
  UNION ALL
  SELECT p.entity_id, x.cp, e.entry_date,
         coalesce(sum(l.debit_cents - l.credit_cents) FILTER (WHERE r.role = 'due_from_affiliates'), 0)::bigint,
         coalesce(sum(l.credit_cents - l.debit_cents) FILTER (WHERE r.role = 'due_to_affiliates'), 0)::bigint, t.id
    FROM gl_document_postings p
    JOIN owner_transfers t ON t.id = p.doc_id AND t.kind = 'intercompany' AND t.treatment IN ('loan', 'repayment')
    CROSS JOIN LATERAL (SELECT CASE WHEN p.entity_id = t.from_entity_id THEN t.to_entity_id ELSE t.from_entity_id END AS cp) x
    JOIN gl_journal_entries e ON e.id = p.entry_id
    JOIN gl_journal_lines l ON l.entry_id = e.id
    JOIN gl_account_roles r ON r.entity_id = p.entity_id AND r.account_id = l.account_id AND r.role IN ('due_from_affiliates', 'due_to_affiliates')
   WHERE p.doc_type = 'owner_transfer' AND (p_entity_id IS NULL OR p.entity_id = p_entity_id) AND (p_counterparty_id IS NULL OR x.cp = p_counterparty_id)
   GROUP BY p.entity_id, x.cp, e.entry_date, t.id, p.id
  UNION ALL
  -- 0052: one company's bill paid by another. Read from each company's own entry, as transfers are.
  SELECT p.entity_id, x.cp, e.entry_date,
         coalesce(sum(l.debit_cents - l.credit_cents) FILTER (WHERE r.role = 'due_from_affiliates'), 0)::bigint,
         coalesce(sum(l.credit_cents - l.debit_cents) FILTER (WHERE r.role = 'due_to_affiliates'), 0)::bigint, b.id
    FROM gl_document_postings p
    JOIN bill_payments b ON b.id = p.doc_id AND b.payer_entity_id IS NOT NULL
    CROSS JOIN LATERAL (SELECT CASE WHEN p.entity_id = b.payer_entity_id THEN b.entity_id ELSE b.payer_entity_id END AS cp) x
    JOIN gl_journal_entries e ON e.id = p.entry_id
    JOIN gl_journal_lines l ON l.entry_id = e.id
    JOIN gl_account_roles r ON r.entity_id = p.entity_id AND r.account_id = l.account_id AND r.role IN ('due_from_affiliates', 'due_to_affiliates')
   WHERE p.doc_type = 'bill_payment' AND (p_entity_id IS NULL OR p.entity_id = p_entity_id) AND (p_counterparty_id IS NULL OR x.cp = p_counterparty_id)
   GROUP BY p.entity_id, x.cp, e.entry_date, b.id, p.id
$$;

CREATE OR REPLACE FUNCTION ap_payment_list(p_entity_id UUID, p_vendor_id UUID, p_limit INTEGER, p_offset INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH f AS (SELECT * FROM bill_payments WHERE (p_entity_id IS NULL OR p_entity_id IN (entity_id, payer_entity_id)) AND (p_vendor_id IS NULL OR vendor_id = p_vendor_id))
  SELECT jsonb_build_object('total', (SELECT count(*) FROM f), 'rows', coalesce((
    SELECT jsonb_agg((to_jsonb(x) - 'posted_txid' - 'request_id') || jsonb_build_object('entity_name', e.name, 'vendor_name', v.name, 'account_name', a.qb_name, 'payer_name', y0.name,
             'bills', (SELECT jsonb_agg(jsonb_build_object('bill_id', b.id, 'bill_number', b.bill_number, 'kind', b.kind, 'amount_cents', y.amount_cents) ORDER BY b.bill_date, b.id)
                         FROM bill_payment_applications y JOIN bills b ON b.id = y.bill_id WHERE y.payment_id = x.id)) ORDER BY x.payment_date DESC, x.created_at DESC, x.id)
      FROM (SELECT * FROM f ORDER BY payment_date DESC, created_at DESC, id LIMIT LEAST(GREATEST(p_limit, 1), 500) OFFSET GREATEST(p_offset, 0)) x
      JOIN gl_entities e ON e.id = x.entity_id JOIN vendors v ON v.id = x.vendor_id LEFT JOIN gl_accounts a ON a.id = coalesce(x.account_id, x.payer_account_id) LEFT JOIN gl_entities y0 ON y0.id = x.payer_entity_id), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION ap_bill_detail(p_bill_id UUID) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT (to_jsonb(b) - 'number_key') || jsonb_build_object('entity_name', e.name, 'vendor_name', v.name, 'open_cents', ap_open_cents(b.id),
    'lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) || jsonb_build_object('account_name', a.qb_name, 'property_name', p.name) ORDER BY l.line_no), '[]'::jsonb)
                FROM bill_lines l JOIN gl_accounts a ON a.id = l.account_id LEFT JOIN properties p ON p.id = l.property_id WHERE l.bill_id = b.id),
    'payments', (SELECT coalesce(jsonb_agg(jsonb_build_object('payment_id', p.id, 'payment_date', p.payment_date, 'method', p.method, 'reference', p.reference, 'status', p.status,
                   'applied_cents', x.amount_cents, 'payment_cents', p.amount_cents, 'void_date', p.void_date, 'payer_name', (SELECT name FROM gl_entities WHERE id = p.payer_entity_id)) ORDER BY p.payment_date, p.created_at, p.id), '[]'::jsonb)
                   FROM bill_payment_applications x JOIN bill_payments p ON p.id = x.payment_id WHERE x.bill_id = b.id),
    'warnings', (SELECT coalesce(jsonb_agg(to_jsonb(w)), '[]'::jsonb) FROM ap_bill_warnings(b.id) w))
    FROM bills b JOIN gl_entities e ON e.id = b.entity_id JOIN vendors v ON v.id = b.vendor_id WHERE b.id = p_bill_id
$$;

CREATE OR REPLACE FUNCTION ap_1099_payments(p_year INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.payment_id, x.box), '[]'::jsonb) FROM (
    SELECT p.id AS payment_id, p.entity_id, p.payer_entity_id, p.vendor_id, p.payment_date, p.method, p.amount_cents, coalesce(l.tax_box, 'undecided') AS box,
           sum(CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END)::bigint AS cents
      FROM bill_payments p JOIN bill_payment_allocations a ON a.payment_id = p.id JOIN bill_lines l ON l.id = a.line_id JOIN bills b ON b.id = a.bill_id
     WHERE p.status = 'posted' AND p.payment_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31)
     GROUP BY p.id, coalesce(l.tax_box, 'undecided')) x
$$;

CREATE OR REPLACE FUNCTION ap_1099_late_voids(p_year INTEGER) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('entity_id', entity_id, 'payer_entity_id', payer_entity_id, 'vendor_id', vendor_id, 'payment_date', payment_date, 'void_date', void_date, 'amount_cents', amount_cents) ORDER BY payment_date, id), '[]'::jsonb)
    FROM bill_payments WHERE status = 'void' AND amount_cents > 0 AND method NOT IN ('credit_card', 'payment_network')
     AND payment_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31) AND void_date > make_date(p_year, 12, 31)
$$;

CREATE OR REPLACE FUNCTION ap_1099_lines_by(p_year INTEGER, p_entity_id UUID, p_vendor_id UUID, p_by_payer BOOLEAN) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.bill_date, x.bill_number, x.line_no), '[]'::jsonb) FROM (
    SELECT l.id AS line_id, b.id AS bill_id, b.bill_number, b.kind, b.bill_date, l.line_no, l.memo, c.qb_name AS account_name, l.tax_box,
           sum(CASE b.kind WHEN 'bill' THEN a.amount_cents ELSE -a.amount_cents END)::bigint AS paid_cents
      FROM bill_payments p JOIN bill_payment_allocations a ON a.payment_id = p.id JOIN bill_lines l ON l.id = a.line_id JOIN bills b ON b.id = a.bill_id JOIN gl_accounts c ON c.id = l.account_id
     WHERE p.status = 'posted' AND (CASE WHEN p_by_payer THEN coalesce(p.payer_entity_id, p.entity_id) ELSE p.entity_id END) = p_entity_id AND p.vendor_id = p_vendor_id AND p.payment_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31)
     GROUP BY l.id, b.id, c.qb_name) x
$$;

-- Whose 1099 a bill one company paid for another goes on: the company that paid, or the one that owed it.
CREATE TABLE IF NOT EXISTS tax_1099_choices (
  year INTEGER PRIMARY KEY CONSTRAINT tax_1099_choices_year CHECK (year BETWEEN 2020 AND 2100),
  affiliate_basis TEXT NOT NULL CONSTRAINT tax_1099_choices_basis CHECK (affiliate_basis IN ('paid', 'owed')),
  set_by TEXT NOT NULL CONSTRAINT tax_1099_choices_by CHECK (btrim(set_by) <> ''),
  set_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ══ Work order costs and bills ═════════════════════════════════════════════════════════════════
-- "This bill is not for this work", with the reason.
CREATE TABLE IF NOT EXISTS work_order_bill_reviews (
  work_order_id UUID NOT NULL REFERENCES work_orders(id),
  bill_id UUID NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  -- The bill as it read then: a draft edited since has to be looked at again.
  bill_version INTEGER NOT NULL,
  reason TEXT NOT NULL CONSTRAINT work_order_bill_reviews_reason CHECK (btrim(reason) <> '' AND length(reason) <= 500),
  created_by TEXT NOT NULL CONSTRAINT work_order_bill_reviews_by CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (work_order_id, bill_id)
);

-- Every bill that could be for a work order's cost, or the other way round (give one id, or both).
--   state   linked | different (someone said so, with reason) | open (undecided)
--   why     number | amount | vendor (only the vendor and property fit; never forced, offered to pick from)
--   shared  part of the bill at this property is shared with tenants
--   charged_cents  the live tenant charge on the work order
CREATE OR REPLACE FUNCTION wo_bill_matches(p_work_order_id UUID, p_bill_id UUID)
RETURNS TABLE (work_order_id UUID, cost_id UUID, bill_id UUID, why TEXT, state TEXT, reason TEXT, shared BOOLEAN, charged_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT x.wo, x.cost, x.bill, x.why, CASE WHEN x.linked THEN 'linked' WHEN r.reason IS NOT NULL THEN 'different' ELSE 'open' END, r.reason, x.shared,
         coalesce((SELECT sum(w.amount_cents) FROM work_order_charges w JOIN charges h ON h.id = w.charge_id WHERE w.work_order_id = x.wo AND h.voided_at IS NULL), 0)::bigint
    FROM (
      SELECT o.id AS wo, c.id AS cost, c.created_at, b.id AS bill, b.version, c.bill_id IS NOT DISTINCT FROM b.id AS linked, a.shared > 0 AS shared,
             -- On another live bill: not offered for picking, but a look-alike is still asked about.
             c.bill_id IS NOT NULL AND c.bill_id <> b.id AND NOT EXISTS (SELECT 1 FROM bills v WHERE v.id = c.bill_id AND v.status = 'void') AS elsewhere,
             CASE WHEN n.same THEN 'number'
                  WHEN n.near AND (c.amount_cents IN (b.total_cents, a.here, a.shared) OR s.cents IN (b.total_cents, a.here, a.shared)
                       OR EXISTS (SELECT 1 FROM bill_lines l WHERE l.bill_id = b.id AND l.property_id = o.property_id AND l.amount_cents = c.amount_cents)) THEN 'amount'
                  ELSE 'vendor' END AS why
        FROM work_order_costs c JOIN work_orders o ON o.id = c.work_order_id JOIN properties p ON p.id = o.property_id
        JOIN bills b ON b.kind = 'bill' AND b.status <> 'void' AND (b.vendor_id = c.vendor_id OR c.vendor_id IS NULL)
        CROSS JOIN LATERAL (SELECT regexp_replace(lower(coalesce(c.invoice_number, '')), '[^a-z0-9]', '', 'g') = b.number_key AS same, abs(c.cost_date - b.bill_date) <= 60 AS near) n
        CROSS JOIN LATERAL (SELECT coalesce(sum(l.amount_cents) FILTER (WHERE l.property_id = o.property_id), 0) AS here,
                                   coalesce(sum(l.amount_cents) FILTER (WHERE l.property_id = o.property_id AND l.recoverable), 0) AS shared,
                                   count(*) FILTER (WHERE l.property_id = o.property_id) AS lines_here, count(*) FILTER (WHERE l.property_id IS NULL) AS lines_nowhere
                              FROM bill_lines l WHERE l.bill_id = b.id) a
        CROSS JOIN LATERAL (SELECT sum(k.amount_cents) AS cents FROM work_order_costs k
                             WHERE k.work_order_id = o.id AND k.voided_at IS NULL AND (k.vendor_id = b.vendor_id OR k.vendor_id IS NULL)) s
       WHERE c.voided_at IS NULL AND (p_work_order_id IS NULL OR o.id = p_work_order_id) AND (p_bill_id IS NULL OR b.id = p_bill_id)
         AND (c.vendor_id IS NOT NULL OR n.near OR n.same)
         -- The property's own bill, even if the property has since moved to another company.
         AND (c.bill_id = b.id OR a.lines_here > 0 OR (a.lines_nowhere > 0 AND b.entity_id = p.gl_entity_id))
    ) x LEFT JOIN work_order_bill_reviews r ON r.work_order_id = x.wo AND r.bill_id = x.bill AND r.bill_version = x.version AND NOT (x.why = 'number' AND x.created_at > r.created_at)
   WHERE x.linked OR x.why <> 'vendor' OR (p_work_order_id IS NOT NULL AND NOT x.elsewhere)
$$;

-- Records that a bill is for other work than this order's.
CREATE OR REPLACE FUNCTION wo_mark_different(p_work_order_id UUID, p_bill_id UUID, p_reason TEXT, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM work_orders WHERE id = p_work_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: work order not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM 1 FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this bill no longer exists' USING ERRCODE = 'no_data_found';
  END IF;
  IF EXISTS (SELECT 1 FROM work_order_costs WHERE work_order_id = p_work_order_id AND bill_id = p_bill_id AND voided_at IS NULL) THEN
    RAISE EXCEPTION 'gl: a cost of this work order is on that bill; take it off first' USING ERRCODE = 'check_violation';
  END IF;
  IF btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'gl: say how the work is different' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO work_order_bill_reviews (work_order_id, bill_id, bill_version, reason, created_by) SELECT p_work_order_id, b.id, b.version, btrim(p_reason), p_actor FROM bills b WHERE b.id = p_bill_id
    ON CONFLICT (work_order_id, bill_id) DO UPDATE SET bill_version = EXCLUDED.bill_version, reason = EXCLUDED.reason, created_by = EXCLUDED.created_by, created_at = now();
  INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
    SELECT p_work_order_id, 'admin', p_actor, 'cost', jsonb_build_object('action', 'marked as different work from bill ' || b.bill_number, 'bill_id', b.id, 'reason', btrim(p_reason)) FROM bills b WHERE b.id = p_bill_id;
  UPDATE work_orders SET version = version + 1, last_actor_kind = 'admin', last_actor = p_actor WHERE id = p_work_order_id;
END;
$$;

CREATE OR REPLACE FUNCTION wo_link_replaces_review() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM work_order_bill_reviews WHERE work_order_id = NEW.work_order_id AND bill_id = NEW.bill_id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS work_order_costs_link_review ON work_order_costs;
CREATE TRIGGER work_order_costs_link_review AFTER UPDATE OF bill_id ON work_order_costs FOR EACH ROW WHEN (NEW.bill_id IS NOT NULL) EXECUTE FUNCTION wo_link_replaces_review();

-- Replaces 0048's: same matches, but a linked cost or a stated difference answers it.
CREATE OR REPLACE FUNCTION wo_bill_warnings(p_bill_id UUID) RETURNS TABLE (code TEXT, message TEXT, needs_ack BOOLEAN)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT 'tenant_charged'::text, format('A tenant at %s was already charged %s for the work order "%s", whose cost looks like this bill. Under Work orders below, put that cost on this bill or say why it is different work.',
           p.name, wo_dollars(m.charged_cents), o.title), TRUE
    FROM wo_bill_matches(NULL, p_bill_id) m JOIN work_orders o ON o.id = m.work_order_id JOIN properties p ON p.id = o.property_id
   WHERE m.shared AND m.charged_cents > 0 AND m.state = 'open'
$$;

-- One at a time per property, taken last: a bill entered and approved while a charge is being recorded (or the other
-- way round) is not yet visible to it, so locking the bills it can see is not enough.
CREATE OR REPLACE FUNCTION wo_lock_recovery(p_properties UUID[]) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v UUID;
BEGIN
  FOR v IN SELECT DISTINCT u FROM unnest(p_properties) u WHERE u IS NOT NULL ORDER BY u LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('wo_recovery:' || v::text, 0));
  END LOOP;
END;
$$;

-- L1. Runs after bills_guard (name order), which holds the bill row; a charge being recorded holds it too.
CREATE OR REPLACE FUNCTION wo_guard_shared_bill() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v TEXT;
BEGIN
  IF NEW.status = 'approved' AND OLD.status = 'draft' THEN
    PERFORM wo_lock_recovery(ARRAY(SELECT l.property_id FROM bill_lines l WHERE l.bill_id = NEW.id AND l.recoverable));
    SELECT w.message INTO v FROM wo_bill_warnings(NEW.id) w LIMIT 1;
    IF v IS NOT NULL THEN
      RAISE EXCEPTION 'gl: %', v USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bills_guard_work_orders ON bills;
CREATE TRIGGER bills_guard_work_orders BEFORE UPDATE OF status ON bills FOR EACH ROW EXECUTE FUNCTION wo_guard_shared_bill();

-- The approved shared bill that looks like this order's cost and is not answered yet, or NULL. The caller holds the order.
CREATE OR REPLACE FUNCTION wo_shared_lookalike(p_work_order_id UUID) RETURNS TEXT
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v TEXT;
BEGIN
  -- Drafts too: whoever is approving one of these finishes first, and is then seen below.
  PERFORM 1 FROM bills WHERE id IN (SELECT m.bill_id FROM wo_bill_matches(p_work_order_id, NULL) m WHERE m.why <> 'vendor') ORDER BY id FOR UPDATE;
  PERFORM wo_lock_recovery(ARRAY(SELECT property_id FROM work_orders WHERE id = p_work_order_id));
  SELECT format('bill %s from %s (%s, %s) looks like the cost of this work, and every tenant already shares it', b.bill_number, n.name, b.bill_date, wo_dollars(b.total_cents)) INTO v
    FROM wo_bill_matches(p_work_order_id, NULL) m JOIN bills b ON b.id = m.bill_id JOIN vendors n ON n.id = b.vendor_id
   WHERE m.why <> 'vendor' AND m.state = 'open' AND m.shared AND b.status = 'approved' ORDER BY b.bill_date, b.id LIMIT 1;
  RETURN v;
END;
$$;

-- L2. Runs after work_order_charges_guard, which holds the work order.
CREATE OR REPLACE FUNCTION wo_guard_charge_lookalike() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v TEXT := wo_shared_lookalike(NEW.work_order_id);
BEGIN
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'gl: %. Put the cost on that bill, or say why it is different work', v USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS work_order_charges_guard_lookalike ON work_order_charges;
CREATE TRIGGER work_order_charges_guard_lookalike BEFORE INSERT ON work_order_charges FOR EACH ROW EXECUTE FUNCTION wo_guard_charge_lookalike();

-- L3. Costs under a live charge.
CREATE OR REPLACE FUNCTION wo_guard_charged_cost() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_charged BIGINT;
  v TEXT;
BEGIN
  PERFORM 1 FROM work_orders WHERE id = NEW.work_order_id FOR UPDATE;
  SELECT sum(w.amount_cents) INTO v_charged FROM work_order_charges w JOIN charges h ON h.id = w.charge_id WHERE w.work_order_id = NEW.work_order_id AND h.voided_at IS NULL;
  IF v_charged IS NULL OR (TG_OP = 'UPDATE' AND NEW.bill_id IS NOT DISTINCT FROM OLD.bill_id AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at) THEN
    RETURN NULL;
  END IF;
  IF NEW.voided_at IS NOT NULL THEN
    IF (SELECT coalesce(sum(amount_cents), 0) FROM work_order_costs WHERE work_order_id = NEW.work_order_id AND voided_at IS NULL) < v_charged THEN
      RAISE EXCEPTION 'gl: the tenant is charged % for this cost. Add the right cost first, or void the tenant''s charge', wo_dollars(v_charged) USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NULL;
  END IF;
  v := wo_shared_lookalike(NEW.work_order_id);
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'gl: % while one tenant is charged for the work. Void the tenant''s charge first', v USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS work_order_costs_guard_charged ON work_order_costs;
CREATE TRIGGER work_order_costs_guard_charged AFTER INSERT OR UPDATE ON work_order_costs FOR EACH ROW EXECUTE FUNCTION wo_guard_charged_cost();

-- For the pages: matches with what a person needs to recognize them, best first.
CREATE OR REPLACE FUNCTION wo_bill_match_list(p_work_order_id UUID, p_bill_id UUID) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(z) ORDER BY z.rank, z.bill_date DESC, z.bill_id, z.cost_id), '[]'::jsonb) FROM (
    SELECT m.*, CASE WHEN m.state = 'linked' THEN 0 WHEN m.why = 'number' THEN 1 WHEN m.why = 'amount' THEN 2 ELSE 3 END AS rank,
           b.bill_number, b.bill_date, b.total_cents, b.status AS bill_status, n.name AS vendor_name,
           o.number AS work_order_number, o.title AS work_order_title, c.description AS cost_description, c.cost_date, c.amount_cents, c.invoice_number
      FROM wo_bill_matches(p_work_order_id, p_bill_id) m JOIN bills b ON b.id = m.bill_id JOIN vendors n ON n.id = b.vendor_id
      JOIN work_orders o ON o.id = m.work_order_id JOIN work_order_costs c ON c.id = m.cost_id
     WHERE p_work_order_id IS NOT NULL OR p_bill_id IS NOT NULL
     ORDER BY rank, b.bill_date DESC, b.id LIMIT 100) z
$$;

-- ── Access (0044's pattern) ────────────────────────────────────────────────────────────────────
ALTER TABLE work_order_bill_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_1099_choices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON work_order_bill_reviews, tax_1099_choices FROM PUBLIC, anon, authenticated;
REVOKE TRIGGER, TRUNCATE, REFERENCES ON work_order_bill_reviews, tax_1099_choices FROM service_role;
DO $$
DECLARE f TEXT;
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON work_order_bill_reviews, tax_1099_choices FROM service_role';
  END IF;
  FOREACH f IN ARRAY ARRAY['ap_open_day_both(uuid, uuid, date)', 'ap_check_payer(uuid, uuid, date, bigint)', 'ap_payer_entry_lines(uuid)', 'ap_1099_lines_by(integer, uuid, uuid, boolean)',
    'wo_lock_recovery(uuid[])', 'wo_shared_lookalike(uuid)', 'wo_bill_matches(uuid, uuid)', 'wo_mark_different(uuid, uuid, text, text)', 'wo_bill_match_list(uuid, uuid)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;
COMMENT ON COLUMN bill_payments.payer_entity_id IS 'Set when another company paid this bill from its own bank account (payer_account_id). NULL = the company that owes it paid.';
COMMENT ON TABLE work_order_bill_reviews IS 'A person said a bill that looks like a work order''s cost is for other work, and why.';
