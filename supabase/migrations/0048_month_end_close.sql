-- 0048: the month-end close — one set of checks per company and month, sign-off, then the lock;
-- plus recurring month-end entries (depreciation, prepaid insurance) with an end date and a cap.
--
-- CHECKS (gl_close_catalog). BLOCKING: the month cannot be signed while one fails; there is no
-- override, because each has a page that fixes it (or, for bank and QuickBooks differences, a place
-- to explain them). WARNING: a person may be right and the check wrong, so it can be acknowledged
-- with a written reason. The reason is tied to exactly what was shown (a fingerprint): if the result
-- changes, the acknowledgment no longer counts.
--   blocking  trial_balance      the opening balance is posted and every entry balances
--   blocking  previous_locked    every earlier month of this ledger is locked (an entry dated in an
--                                open earlier month would change this month's balances after sign-off)
--   blocking  tenant_activity    no tenant charge, void, payment or return dated in the month is unposted
--   blocking  tenant_balances    accrual: open tenant balances = the receivables account;
--                                cash: tenant credits = the prepaid rent account
--   blocking  bills, bank, deposits, affiliates, quickbooks
--                                other modules' close_check_<key>(entity, month end), found by name. A
--                                function that is missing, errors, or returns no row or two is a FAILED
--                                check with a plain message. ok = NULL means "does not apply".
--   blocking  recurring_entries  every recurring month-end entry due this month is posted
--   warning   undeposited_funds  receipts older than undeposited_days (default 7) at month end. A
--                                warning: a held check can be legitimate, and the bank check blocks anyway
--   warning   usual_accounts     accounts used in most recent months but not this one (a missing
--                                mortgage payment or utility bill); only a person knows if it is right
--   warning   account_signs      an account on the wrong side of zero. Equity is skipped (losses and
--                                distributions make debits normal); known contra accounts are recorded once
--   warning   tenant_exceptions  tenant items the posting run can never place (added after the
--                                tie-out with an earlier date, a disputed payment), or no property assigned
--
-- MONEY RULES, enforced in the database (direct service_role SQL included):
--   M1. A sign-off row computes its own content. The BEFORE INSERT trigger takes the locks, runs every
--       check in ONE snapshot, builds the trial balance and refuses unless every blocking check passes
--       and every warning is acknowledged. The caller supplies only who signs and the state_hash they
--       looked at; a different hash means something changed since, and is refused.
--   M2. Nothing can change between looking and locking. The trigger holds the entity row FOR UPDATE
--       (any insert of a row that references the entity — bills, bank items, deposits — takes KEY SHARE
--       on it, so it waits), charges and payments in SHARE mode, and the period row FOR UPDATE (every
--       journal insert takes it FOR SHARE).
--   M3. A sign-off exists only with its lock: at commit the month and every earlier month of the ledger
--       (including the opening balance's) must be locked, and the trial balance must still equal the
--       stored one. gl_close_sign locks through 0023's gl_lock_period.
--   M4. Once a company has ADOPTED the close (gl_close_settings.adopted_from; the first sign-off does it,
--       or gl_close_adopt), a month from then on can be locked only with its sign-off, by any path,
--       including the older POST /api/gl/periods/lock. Companies that have not adopted it are unaffected.
--       adopted_from never changes once set.
--   M5. Sign-offs, acknowledgments and notes are insert-only.
--   R1. A recurring template posts at most once per month (unique while not voided), only from its start
--       to its end month, never beyond its total cap; the last month also takes a rounding remainder of
--       at most one cent per month. Terms are fixed; a template can only be stopped.
--   R2. Each entry goes through gl_post_document; gl_verify_doc_recurring_entry recomputes it exactly.
--       A document without its posting, or a void without its reversal, is refused at commit.
--   R3. Recurring entries may not touch accounts another page keeps (receivables, undeposited funds,
--       prepaid rent, deposits, payables, due to/from).
--
-- ORDERING: requires 0023, 0027–0029, 0032, 0043. Does not require 0044–0046 or 0049 (their checks fail
-- until they exist); with 0045 the undeposited funds check names each receipt. Re-runnable. Functions are SECURITY INVOKER, search_path = public, pg_temp.

-- ── Settings and adoption (M4) ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gl_close_settings (
  entity_id UUID PRIMARY KEY REFERENCES gl_entities(id),
  adopted_from DATE CONSTRAINT gl_close_settings_month CHECK (EXTRACT(DAY FROM adopted_from) = 1),
  adopted_at TIMESTAMPTZ,
  undeposited_days INTEGER NOT NULL DEFAULT 7 CONSTRAINT gl_close_settings_days CHECK (undeposited_days BETWEEN 0 AND 60),
  updated_by TEXT NOT NULL CONSTRAINT gl_close_settings_by CHECK (btrim(updated_by) <> ''),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Accounts that normally run on the other side (accumulated depreciation), recorded once with a reason.
CREATE TABLE IF NOT EXISTS gl_close_contra_accounts (
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  account_id UUID NOT NULL,
  reason TEXT NOT NULL CONSTRAINT gl_close_contra_reason CHECK (btrim(reason) <> ''),
  set_by TEXT NOT NULL CONSTRAINT gl_close_contra_by CHECK (btrim(set_by) <> ''),
  set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (entity_id, account_id),
  CONSTRAINT gl_close_contra_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);

CREATE TABLE IF NOT EXISTS gl_close_acks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  period_start DATE NOT NULL CONSTRAINT gl_close_acks_month CHECK (EXTRACT(DAY FROM period_start) = 1),
  check_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  reason TEXT NOT NULL CONSTRAINT gl_close_acks_reason CHECK (length(btrim(reason)) BETWEEN 3 AND 1000),
  acknowledged_by TEXT NOT NULL CONSTRAINT gl_close_acks_by CHECK (btrim(acknowledged_by) <> ''),
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gl_close_acks_idx ON gl_close_acks (entity_id, period_start, check_key);

CREATE TABLE IF NOT EXISTS gl_close_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  period_start DATE NOT NULL CONSTRAINT gl_close_notes_month CHECK (EXTRACT(DAY FROM period_start) = 1),
  note TEXT NOT NULL CONSTRAINT gl_close_notes_note CHECK (length(btrim(note)) BETWEEN 1 AND 4000),
  created_by TEXT NOT NULL CONSTRAINT gl_close_notes_by CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gl_close_notes_idx ON gl_close_notes (entity_id, period_start);

CREATE TABLE IF NOT EXISTS gl_close_signoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  period_start DATE NOT NULL CONSTRAINT gl_close_signoffs_month CHECK (EXTRACT(DAY FROM period_start) = 1),
  state_hash TEXT NOT NULL,
  checks JSONB NOT NULL,
  trial_balance JSONB NOT NULL,
  notes JSONB NOT NULL,
  -- Days after the last day of the month: signed on the 2nd of the next month = 2.
  days_to_close INTEGER NOT NULL,
  signed_by TEXT NOT NULL CONSTRAINT gl_close_signoffs_by CHECK (btrim(signed_by) <> ''),
  signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gl_close_signoffs_once UNIQUE (entity_id, period_start)
);

-- ── Recurring month-end entries (R1–R3) ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gl_recurring_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  name TEXT NOT NULL CONSTRAINT gl_recurring_templates_name CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  debit_account_id UUID NOT NULL,
  credit_account_id UUID NOT NULL,
  monthly_cents BIGINT NOT NULL CONSTRAINT gl_recurring_templates_monthly CHECK (monthly_cents BETWEEN 1 AND 100000000000000),
  total_cap_cents BIGINT NOT NULL CONSTRAINT gl_recurring_templates_cap CHECK (total_cap_cents BETWEEN 1 AND 100000000000000),
  start_month DATE NOT NULL CONSTRAINT gl_recurring_templates_start CHECK (EXTRACT(DAY FROM start_month) = 1),
  end_month DATE NOT NULL CONSTRAINT gl_recurring_templates_end CHECK (EXTRACT(DAY FROM end_month) = 1),
  created_by TEXT NOT NULL CONSTRAINT gl_recurring_templates_by CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stopped_at TIMESTAMPTZ,
  stopped_by TEXT,
  stop_reason TEXT,
  CONSTRAINT gl_recurring_templates_months CHECK (end_month >= start_month AND end_month <= DATE '2100-12-01'),
  CONSTRAINT gl_recurring_templates_two_accounts CHECK (debit_account_id <> credit_account_id),
  CONSTRAINT gl_recurring_templates_stop CHECK (
    (stopped_at IS NULL AND stopped_by IS NULL AND stop_reason IS NULL)
    OR (stopped_at IS NOT NULL AND stopped_by IS NOT NULL AND btrim(stopped_by) <> '' AND stop_reason IS NOT NULL AND btrim(stop_reason) <> '')),
  CONSTRAINT gl_recurring_templates_entity_key UNIQUE (entity_id, id),
  CONSTRAINT gl_recurring_templates_dr_fk FOREIGN KEY (entity_id, debit_account_id) REFERENCES gl_accounts (entity_id, id),
  CONSTRAINT gl_recurring_templates_cr_fk FOREIGN KEY (entity_id, credit_account_id) REFERENCES gl_accounts (entity_id, id)
);

CREATE TABLE IF NOT EXISTS gl_recurring_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id UUID NOT NULL,
  entity_id UUID NOT NULL,
  period_start DATE NOT NULL CONSTRAINT gl_recurring_entries_month CHECK (EXTRACT(DAY FROM period_start) = 1),
  entry_date DATE NOT NULL,
  amount_cents BIGINT NOT NULL CONSTRAINT gl_recurring_entries_amount CHECK (amount_cents > 0),
  debit_account_id UUID NOT NULL,
  credit_account_id UUID NOT NULL,
  posted_by TEXT NOT NULL CONSTRAINT gl_recurring_entries_by CHECK (btrim(posted_by) <> ''),
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  void_date DATE,
  voided_by TEXT,
  void_reason TEXT,
  CONSTRAINT gl_recurring_entries_void CHECK (
    (void_date IS NULL AND voided_by IS NULL AND void_reason IS NULL)
    OR (void_date IS NOT NULL AND voided_by IS NOT NULL AND btrim(voided_by) <> '' AND void_reason IS NOT NULL AND btrim(void_reason) <> '')),
  CONSTRAINT gl_recurring_entries_template_fk FOREIGN KEY (entity_id, template_id) REFERENCES gl_recurring_templates (entity_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS gl_recurring_entries_once ON gl_recurring_entries (template_id, period_start) WHERE void_date IS NULL;

-- What a template posts for a month, in cents (0 = nothing left, stopped, or outside its months).
CREATE OR REPLACE FUNCTION gl_recurring_amount(p_template_id UUID, p_month DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  t gl_recurring_templates%ROWTYPE;
  v_left BIGINT;
  v_months INTEGER;
BEGIN
  SELECT * INTO t FROM gl_recurring_templates WHERE id = p_template_id;
  IF NOT FOUND OR t.stopped_at IS NOT NULL OR p_month < t.start_month OR p_month > t.end_month THEN
    RETURN 0;
  END IF;
  SELECT t.total_cap_cents - COALESCE(sum(e.amount_cents), 0)::bigint INTO v_left
    FROM gl_recurring_entries e WHERE e.template_id = t.id AND e.void_date IS NULL AND e.period_start <> p_month;
  v_months := (EXTRACT(YEAR FROM t.end_month) - EXTRACT(YEAR FROM t.start_month))::int * 12
            + (EXTRACT(MONTH FROM t.end_month) - EXTRACT(MONTH FROM t.start_month))::int + 1;
  -- 10,000.00 over 12 months is 833.33 a month and 833.37 in the last.
  IF p_month = t.end_month AND v_left - t.monthly_cents BETWEEN 1 AND v_months THEN
    RETURN v_left;
  END IF;
  RETURN GREATEST(0, LEAST(t.monthly_cents, v_left));
END;
$$;

CREATE OR REPLACE FUNCTION gl_guard_recurring_template() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: a recurring entry cannot be deleted; stop it instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.stopped_at IS NOT NULL OR NEW.stopped_by IS NULL
       OR (NEW.id, NEW.entity_id, NEW.name, NEW.debit_account_id, NEW.credit_account_id, NEW.monthly_cents, NEW.total_cap_cents, NEW.start_month, NEW.end_month, NEW.created_by, NEW.created_at)
          IS DISTINCT FROM
          (OLD.id, OLD.entity_id, OLD.name, OLD.debit_account_id, OLD.credit_account_id, OLD.monthly_cents, OLD.total_cap_cents, OLD.start_month, OLD.end_month, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'gl: a recurring entry''s terms cannot change; stop it and set up a new one' USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.stopped_at := now();
    RETURN NEW;
  END IF;
  IF NEW.stopped_at IS NOT NULL THEN
    RAISE EXCEPTION 'gl: a new recurring entry starts active' USING ERRCODE = 'check_violation';
  END IF;
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = NEW.entity_id FOR SHARE;
  IF v_start IS NULL OR NEW.start_month < v_start THEN
    RAISE EXCEPTION 'gl: a recurring entry cannot start before this company''s books do (%)', COALESCE(v_start::text, 'no start date yet') USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM gl_periods WHERE entity_id = NEW.entity_id AND period_start = NEW.start_month AND status = 'locked') THEN
    RAISE EXCEPTION 'gl: % is locked; start the recurring entry in an open month', pg_catalog.to_char(NEW.start_month::timestamp, 'FMMonth YYYY') USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT count(*) FROM gl_accounts WHERE entity_id = NEW.entity_id AND id IN (NEW.debit_account_id, NEW.credit_account_id) AND is_active) <> 2 THEN
    RAISE EXCEPTION 'gl: choose two active accounts of this company' USING ERRCODE = 'check_violation';
  END IF;
  -- R3.
  IF EXISTS (SELECT 1 FROM gl_ar_accounts WHERE entity_id = NEW.entity_id AND account_id IN (NEW.debit_account_id, NEW.credit_account_id)
                AND role IN ('ar', 'undeposited_funds', 'prepaid_rent', 'security_deposit'))
     OR EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = NEW.entity_id AND account_id IN (NEW.debit_account_id, NEW.credit_account_id)
                AND role IN ('accounts_payable', 'deposits_held', 'due_from_affiliates', 'due_to_affiliates')) THEN
    RAISE EXCEPTION 'gl: receivables, payables, deposits, undeposited funds and due to/from accounts are kept by their own pages; choose other accounts'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_recurring_templates_guard ON gl_recurring_templates;
CREATE TRIGGER gl_recurring_templates_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_recurring_templates FOR EACH ROW EXECUTE FUNCTION gl_guard_recurring_template();
DROP TRIGGER IF EXISTS gl_recurring_templates_no_truncate ON gl_recurring_templates;
CREATE TRIGGER gl_recurring_templates_no_truncate BEFORE TRUNCATE ON gl_recurring_templates FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

CREATE OR REPLACE FUNCTION gl_guard_recurring_entry() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  t gl_recurring_templates%ROWTYPE;
  v_amount BIGINT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: a posted recurring entry cannot be deleted; void it instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.void_date IS NOT NULL OR NEW.void_date IS NULL
       OR (NEW.id, NEW.template_id, NEW.entity_id, NEW.period_start, NEW.entry_date, NEW.amount_cents, NEW.debit_account_id, NEW.credit_account_id, NEW.posted_by, NEW.posted_at)
          IS DISTINCT FROM
          (OLD.id, OLD.template_id, OLD.entity_id, OLD.period_start, OLD.entry_date, OLD.amount_cents, OLD.debit_account_id, OLD.credit_account_id, OLD.posted_by, OLD.posted_at) THEN
      RAISE EXCEPTION 'gl: a posted recurring entry cannot change; void it instead' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: post recurring entries only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  -- One poster per template at a time, so the cap is never read stale.
  SELECT * INTO t FROM gl_recurring_templates WHERE id = NEW.template_id FOR UPDATE;
  v_amount := gl_recurring_amount(NEW.template_id, NEW.period_start);
  IF t.id IS NULL OR v_amount = 0 THEN
    RAISE EXCEPTION 'gl: this recurring entry has nothing to post for that month' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.entity_id, NEW.entry_date, NEW.amount_cents, NEW.debit_account_id, NEW.credit_account_id, NEW.void_date)
     IS DISTINCT FROM (t.entity_id, (NEW.period_start + interval '1 month' - interval '1 day')::date, v_amount, t.debit_account_id, t.credit_account_id, NULL::date) THEN
    RAISE EXCEPTION 'gl: a recurring entry must match its setup: % on the last day of the month', (v_amount / 100.0)::numeric(20, 2) USING ERRCODE = 'check_violation';
  END IF;
  NEW.posted_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_recurring_entries_guard ON gl_recurring_entries;
CREATE TRIGGER gl_recurring_entries_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_recurring_entries FOR EACH ROW EXECUTE FUNCTION gl_guard_recurring_entry();
DROP TRIGGER IF EXISTS gl_recurring_entries_no_truncate ON gl_recurring_entries;
CREATE TRIGGER gl_recurring_entries_no_truncate BEFORE TRUNCATE ON gl_recurring_entries FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

-- R2: a document row stands only with its posting (and a void with its reversal).
CREATE OR REPLACE FUNCTION gl_assert_recurring_posted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'recurring_entry' AND doc_id = NEW.id AND event = 'post')
     OR (NEW.void_date IS NOT NULL AND NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'recurring_entry' AND doc_id = NEW.id AND event = 'void')) THEN
    RAISE EXCEPTION 'gl: a recurring entry is saved only together with its journal posting' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS gl_recurring_entries_posted ON gl_recurring_entries;
CREATE CONSTRAINT TRIGGER gl_recurring_entries_posted AFTER INSERT OR UPDATE ON gl_recurring_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_assert_recurring_posted();

CREATE OR REPLACE FUNCTION gl_verify_doc_recurring_entry(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  p gl_document_postings%ROWTYPE;
  e gl_journal_entries%ROWTYPE;
  d gl_recurring_entries%ROWTYPE;
  v_void BOOLEAN;
  v_dr UUID;
  v_cr UUID;
BEGIN
  SELECT * INTO p FROM gl_document_postings WHERE id = p_posting_id;
  SELECT * INTO e FROM gl_journal_entries WHERE id = p.entry_id;
  SELECT * INTO d FROM gl_recurring_entries WHERE id = p.doc_id;
  v_void := p.reverses_posting_id IS NOT NULL;
  IF d.id IS NULL OR p.event <> (CASE WHEN v_void THEN 'void' ELSE 'post' END) THEN
    RAISE EXCEPTION 'gl: this posting does not belong to a recurring entry' USING ERRCODE = 'check_violation';
  END IF;
  v_dr := CASE WHEN v_void THEN d.credit_account_id ELSE d.debit_account_id END;
  v_cr := CASE WHEN v_void THEN d.debit_account_id ELSE d.credit_account_id END;
  IF p.entity_id <> d.entity_id OR e.entity_id <> d.entity_id
     OR e.entry_date IS DISTINCT FROM (CASE WHEN v_void THEN d.void_date ELSE d.entry_date END)
     OR (SELECT count(*) FROM gl_journal_lines WHERE entry_id = e.id) <> 2
     OR NOT EXISTS (SELECT 1 FROM gl_journal_lines WHERE entry_id = e.id AND account_id = v_dr AND debit_cents = d.amount_cents AND credit_cents = 0)
     OR NOT EXISTS (SELECT 1 FROM gl_journal_lines WHERE entry_id = e.id AND account_id = v_cr AND credit_cents = d.amount_cents AND debit_cents = 0) THEN
    RAISE EXCEPTION 'gl: the journal entry does not match recurring entry %', d.id USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- Everything due and unposted for a month, across companies. problem = why it cannot post now.
CREATE OR REPLACE FUNCTION gl_recurring_due(p_month DATE) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'template_id', x.id, 'entity_id', x.entity_id, 'entity_name', x.entity_name, 'name', x.name,
           'entry_date', x.entry_date, 'amount_cents', x.amount, 'total_cap_cents', x.total_cap_cents, 'posted_cents', x.posted,
           'debit_account', x.dr_name, 'credit_account', x.cr_name, 'problem', x.problem)
         ORDER BY x.entity_name, x.name, x.id), '[]'::jsonb)
    FROM (
      SELECT t.id, t.entity_id, n.name AS entity_name, t.name, t.total_cap_cents,
             (p_month + interval '1 month' - interval '1 day')::date AS entry_date, gl_recurring_amount(t.id, p_month) AS amount,
             (SELECT COALESCE(sum(e.amount_cents), 0)::bigint FROM gl_recurring_entries e WHERE e.template_id = t.id AND e.void_date IS NULL) AS posted,
             concat_ws(' ', dr.number, dr.qb_name) AS dr_name, concat_ws(' ', cr.number, cr.qb_name) AS cr_name,
             CASE WHEN (p_month + interval '1 month' - interval '1 day')::date > gl_today() THEN 'The month has not ended yet.'
                  WHEN EXISTS (SELECT 1 FROM gl_periods g WHERE g.entity_id = t.entity_id AND g.period_start = p_month AND g.status = 'locked') THEN 'This month is locked.'
                  WHEN NOT dr.is_active OR NOT cr.is_active THEN 'One of its accounts is inactive. Stop it and set up a new one.' END AS problem
        FROM gl_recurring_templates t
        JOIN gl_entities n ON n.id = t.entity_id
        JOIN gl_accounts dr ON dr.id = t.debit_account_id
        JOIN gl_accounts cr ON cr.id = t.credit_account_id
       WHERE t.stopped_at IS NULL AND p_month BETWEEN t.start_month AND t.end_month
         AND NOT EXISTS (SELECT 1 FROM gl_recurring_entries e WHERE e.template_id = t.id AND e.period_start = p_month AND e.void_date IS NULL)
    ) x WHERE x.amount > 0
$$;

-- p_items: [{template_id, amount_cents}] exactly as previewed. All or nothing.
CREATE OR REPLACE FUNCTION gl_post_recurring_entries(p_month DATE, p_items JSONB, p_posted_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item RECORD;
  t gl_recurring_templates%ROWTYPE;
  v_doc UUID;
  v_date DATE := (p_month + interval '1 month' - interval '1 day')::date;
  v_n INTEGER := 0;
BEGIN
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'gl: items must be a JSON array' USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS gl_recurring_entries_posted DEFERRED;
  -- One global order, so two runs cannot deadlock.
  FOR v_item IN
    SELECT (i.value OPERATOR(pg_catalog.->>) 'template_id'::text)::uuid AS template_id, (i.value OPERATOR(pg_catalog.->>) 'amount_cents'::text)::bigint AS amount
      FROM jsonb_array_elements(p_items) i ORDER BY 1
  LOOP
    SELECT * INTO t FROM gl_recurring_templates WHERE id = v_item.template_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gl: recurring entry not found' USING ERRCODE = 'no_data_found';
    END IF;
    INSERT INTO gl_recurring_entries (template_id, entity_id, period_start, entry_date, amount_cents, debit_account_id, credit_account_id, posted_by)
      VALUES (t.id, t.entity_id, p_month, v_date, v_item.amount, t.debit_account_id, t.credit_account_id, p_posted_by) RETURNING id INTO v_doc;
    PERFORM gl_post_document(t.entity_id, v_date, t.name, 'recurring_entry', v_doc, 'post', p_posted_by, jsonb_build_array(
      jsonb_build_object('account_id', t.debit_account_id, 'debit_cents', v_item.amount),
      jsonb_build_object('account_id', t.credit_account_id, 'credit_cents', v_item.amount)));
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- Dated on the entry's own day, or the first open day after it when that month is locked.
CREATE OR REPLACE FUNCTION gl_void_recurring_entry(p_id UUID, p_reason TEXT, p_voided_by TEXT) RETURNS DATE
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  d gl_recurring_entries%ROWTYPE;
  v_date DATE;
BEGIN
  SELECT * INTO d FROM gl_recurring_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: recurring entry not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF d.void_date IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this recurring entry is already voided' USING ERRCODE = 'check_violation';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'gl: say why this entry is being voided' USING ERRCODE = 'check_violation';
  END IF;
  v_date := gl_first_open_date(d.entity_id, d.entry_date);
  SET CONSTRAINTS gl_recurring_entries_posted DEFERRED;
  UPDATE gl_recurring_entries SET void_date = v_date, voided_by = p_voided_by, void_reason = btrim(p_reason) WHERE id = p_id;
  PERFORM gl_void_document('recurring_entry', p_id, 'post', 'void', v_date, 'Void: ' || btrim(p_reason), p_voided_by);
  RETURN v_date;
END;
$$;

-- ── Helpers ────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_close_money(p_cents BIGINT) RETURNS TEXT
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT CASE WHEN p_cents < 0 THEN '-' ELSE '' END || '$' || pg_catalog.to_char(abs(p_cents) / 100.0, 'FM999,999,999,999,999,990.00') $$;

CREATE OR REPLACE FUNCTION gl_close_month_name(p_day DATE) RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT pg_catalog.to_char(p_day::timestamp, 'FMMonth YYYY') $$;

CREATE OR REPLACE FUNCTION gl_close_entity_leases(p_entity_id UUID) RETURNS TABLE (lease_id UUID)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT l.id FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id WHERE p.gl_entity_id = p_entity_id
$$;

-- Tenant items dated by p_month_end that are not in the ledger: the same rules as planArRun and
-- planCashArRun (tests/routes/close.test.ts compares them on random histories). A cash-basis item is
-- listed by its OWN date even when it replays later, because its cash belongs in this month.
CREATE OR REPLACE FUNCTION gl_close_ar_pending(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (kind TEXT, source_id UUID, item_date DATE, cents BIGINT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ent gl_entities%ROWTYPE;
  v_start DATE;
BEGIN
  SELECT * INTO v_ent FROM gl_entities WHERE id = p_entity_id;
  v_start := v_ent.ledger_start_date;
  IF v_start IS NULL OR NOT EXISTS (SELECT 1 FROM gl_ar_tieouts x WHERE x.entity_id = p_entity_id) THEN
    RETURN;
  END IF;
  IF v_ent.accounting_basis = 'accrual' THEN
    RETURN QUERY
    WITH c AS (
      SELECT c.id, c.charge_date, gl_exact_cents(c.amount) AS amt, gl_central_date(c.voided_at) AS void_on, i.counted,
             EXISTS (SELECT 1 FROM gl_ar_postings g WHERE g.kind = 'charge' AND g.source_id = c.id) AS posted,
             EXISTS (SELECT 1 FROM gl_ar_postings g WHERE g.kind IN ('charge_void', 'charge_void_pre') AND g.source_id = c.id) AS void_posted
        FROM charges c LEFT JOIN gl_ar_tieout_items i ON i.kind = 'charge' AND i.source_id = c.id
       WHERE c.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x) AND c.charge_date <= p_month_end
    ), p AS (
      SELECT p.id, p.payment_date, gl_exact_cents(p.amount) AS amt, gl_central_date(p.status_changed_at) AS status_on, i.counted,
             gl_payment_counts(p.method, p.stripe_status) IS TRUE AS received,
             COALESCE(p.method = 'ach_stripe' AND p.stripe_status IN ('failed', 'returned'), false) AS failed,
             EXISTS (SELECT 1 FROM gl_ar_postings g WHERE g.kind = 'payment' AND g.source_id = p.id) AS posted,
             EXISTS (SELECT 1 FROM gl_ar_postings g WHERE g.kind IN ('payment_return', 'payment_return_pre') AND g.source_id = p.id) AS return_posted
        FROM payments p LEFT JOIN gl_ar_tieout_items i ON i.kind = 'payment' AND i.source_id = p.id
       WHERE p.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x) AND p.payment_date <= p_month_end
    ), due AS (
      SELECT 'charge'::text AS k, c.id, gl_first_open_date(p_entity_id, c.charge_date) AS d, c.amt FROM c
       WHERE c.charge_date >= v_start AND NOT c.posted AND c.amt > 0 AND (c.void_on IS NULL OR c.void_on > p_month_end)
      UNION ALL
      SELECT 'charge_void', c.id, gl_first_open_date(p_entity_id, GREATEST(c.void_on, c.charge_date)), c.amt FROM c
       WHERE c.charge_date >= v_start AND c.posted AND c.void_on IS NOT NULL AND NOT c.void_posted
      UNION ALL
      SELECT 'charge_void_pre', c.id, gl_first_open_date(p_entity_id, GREATEST(c.void_on, v_start)), c.amt FROM c
       WHERE c.charge_date < v_start AND c.counted AND c.void_on IS NOT NULL AND NOT c.void_posted
      UNION ALL
      SELECT 'payment', p.id, gl_first_open_date(p_entity_id, GREATEST(p.payment_date, v_start)), p.amt FROM p
       WHERE p.received AND NOT p.posted AND (p.payment_date >= v_start OR p.counted IS FALSE)
      UNION ALL
      SELECT 'payment_return', p.id, gl_first_open_date(p_entity_id, GREATEST(COALESCE(p.status_on, p_month_end), p.payment_date, v_start)), p.amt FROM p
       WHERE p.failed AND p.posted AND NOT p.return_posted
      UNION ALL
      SELECT 'payment_return_pre', p.id, gl_first_open_date(p_entity_id, GREATEST(COALESCE(p.status_on, v_start), v_start)), p.amt FROM p
       WHERE p.failed AND p.payment_date < v_start AND p.counted AND NOT p.posted AND NOT p.return_posted
    ) SELECT due.k, due.id, due.d, due.amt FROM due WHERE due.d <= p_month_end;
  ELSE
    RETURN QUERY
    WITH c AS (
      SELECT c.id, c.charge_date, gl_exact_cents(c.amount) AS amt, gl_central_date(c.voided_at) AS void_on,
             CASE WHEN c.charge_date < v_start THEN CASE WHEN i.counted THEN v_start END
                  ELSE (SELECT g.alloc_date FROM gl_ar_cash_events g WHERE g.kind = 'charge' AND g.source_id = c.id) END AS live_on,
             EXISTS (SELECT 1 FROM gl_ar_cash_events g WHERE g.kind = 'charge_void' AND g.source_id = c.id) AS void_posted
        FROM charges c LEFT JOIN gl_ar_tieout_items i ON i.kind = 'charge' AND i.source_id = c.id
       WHERE c.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x) AND c.charge_date <= p_month_end
    ), p AS (
      SELECT p.id, p.payment_date, gl_exact_cents(p.amount) AS amt, gl_central_date(p.status_changed_at) AS status_on, i.counted,
             gl_payment_counts(p.method, p.stripe_status) IS TRUE AS received,
             COALESCE(p.method = 'ach_stripe' AND p.stripe_status IN ('failed', 'returned'), false) AS failed,
             CASE WHEN i.counted THEN v_start
                  ELSE (SELECT g.event_date FROM gl_ar_cash_events g WHERE g.kind = 'payment' AND g.source_id = p.id) END AS in_on,
             EXISTS (SELECT 1 FROM gl_ar_cash_events g WHERE g.kind = 'payment_return' AND g.source_id = p.id) AS return_posted
        FROM payments p LEFT JOIN gl_ar_tieout_items i ON i.kind = 'payment' AND i.source_id = p.id
       WHERE p.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x) AND p.payment_date <= p_month_end
    ), due AS (
      -- The open date is looked up only for charges not posted yet: once for each of years of them was slow.
      SELECT 'charge'::text AS k, n.id, n.natural_on AS d, n.amt FROM (
        SELECT q.*, gl_first_open_date(p_entity_id, q.charge_date) AS natural_on
          FROM (SELECT * FROM c WHERE c.charge_date >= v_start AND c.live_on IS NULL AND c.amt > 0 OFFSET 0) q) n
       WHERE n.void_on IS NULL OR n.void_on > n.natural_on
      UNION ALL
      SELECT 'charge_void', c.id, gl_first_open_date(p_entity_id, GREATEST(c.void_on, c.live_on)), c.amt FROM c
       WHERE c.live_on IS NOT NULL AND c.void_on IS NOT NULL AND NOT c.void_posted
      UNION ALL
      SELECT 'payment', p.id, gl_first_open_date(p_entity_id, GREATEST(p.payment_date, v_start)), p.amt FROM p
       WHERE p.received AND p.in_on IS NULL AND (p.payment_date >= v_start OR p.counted IS FALSE)
      UNION ALL
      SELECT 'payment_return', p.id, gl_first_open_date(p_entity_id, GREATEST(COALESCE(p.status_on, p_month_end), p.in_on)), p.amt FROM p
       WHERE p.failed AND p.in_on IS NOT NULL AND NOT p.return_posted
    ) SELECT due.k, due.id, due.d, due.amt FROM due WHERE due.d <= p_month_end;
  END IF;
END;
$$;

-- What tenants owe at month end by the tenant ledger (accrual), or hold in credit (cash), in cents.
CREATE OR REPLACE FUNCTION gl_close_tenant_balance(p_entity_id UUID, p_month_end DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ent gl_entities%ROWTYPE;
  v_start DATE;
  v_charges BIGINT;
  v_payments BIGINT;
  v_forwards BIGINT;
BEGIN
  SELECT * INTO v_ent FROM gl_entities WHERE id = p_entity_id;
  v_start := v_ent.ledger_start_date;
  IF v_ent.accounting_basis = 'cash' THEN
    -- Each lease's credit after its last replayed event of the month, plus cash received this month
    -- that replays later (0029 parks it in prepaid rent until then).
    RETURN (
      SELECT COALESCE(sum(
          (SELECT a.cents FROM gl_ar_cash_alloc(x.lease_id, COALESCE((SELECT max(g.seq) FROM gl_ar_cash_events g WHERE g.lease_id = x.lease_id AND g.alloc_date <= p_month_end), 0)) a WHERE a.role = 'prepaid_rent')
          + COALESCE((SELECT sum(gl_exact_cents(p.amount) * CASE g.kind WHEN 'payment' THEN 1 ELSE -1 END)
                        FROM gl_ar_cash_events g JOIN payments p ON p.id = g.source_id
                       WHERE g.lease_id = x.lease_id AND g.kind IN ('payment', 'payment_return') AND g.event_date <= p_month_end AND g.alloc_date > p_month_end), 0)
        ), 0)::bigint
        FROM gl_close_entity_leases(p_entity_id) x);
  END IF;
  SELECT COALESCE(sum(gl_exact_cents(c.amount)), 0)::bigint INTO v_charges
    FROM charges c LEFT JOIN gl_ar_tieout_items i ON i.kind = 'charge' AND i.source_id = c.id
   WHERE c.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x) AND c.charge_date <= p_month_end
     AND CASE WHEN c.charge_date < v_start AND i.source_id IS NULL THEN c.voided_at IS NULL
              WHEN c.charge_date < v_start AND NOT i.counted THEN false
              ELSE c.voided_at IS NULL OR gl_central_date(c.voided_at) > p_month_end END;
  SELECT COALESCE(sum(gl_exact_cents(p.amount)), 0)::bigint INTO v_payments
    FROM payments p LEFT JOIN gl_ar_tieout_items i ON i.kind = 'payment' AND i.source_id = p.id
   WHERE p.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x) AND p.payment_date <= p_month_end
     AND (gl_payment_counts(p.method, p.stripe_status) IS TRUE
          -- In the ledger as received, and not yet failed or returned by month end.
          OR ((COALESCE(i.counted AND p.payment_date < v_start, false) OR EXISTS (SELECT 1 FROM gl_ar_postings g WHERE g.kind = 'payment' AND g.source_id = p.id))
              AND NOT COALESCE(p.stripe_status IN ('failed', 'returned')
                               AND COALESCE(gl_central_date(p.status_changed_at), CASE WHEN p.payment_date < v_start THEN v_start ELSE p_month_end END) <= p_month_end, false)));
  SELECT COALESCE(sum(i.cents), 0)::bigint INTO v_forwards
    FROM gl_ar_tieout_items i WHERE i.entity_id = p_entity_id AND i.kind = 'balance_forward' AND i.counted;
  RETURN v_charges - v_payments + v_forwards;
END;
$$;

-- Journal lines through a date, leaving out entries reversed by then together with their reversals.
CREATE OR REPLACE FUNCTION gl_close_live_lines(p_entity_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (account_id UUID, entry_date DATE, debit_cents BIGINT, credit_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT l.account_id, e.entry_date, l.debit_cents, l.credit_cents
    FROM gl_journal_entries e JOIN gl_journal_lines l ON l.entry_id = e.id
   WHERE e.entity_id = p_entity_id AND e.entry_date BETWEEN p_from AND p_to AND e.source <> 'reversal'
     AND NOT EXISTS (SELECT 1 FROM gl_journal_entries r WHERE r.reverses_entry_id = e.id AND r.entry_date <= p_to)
$$;

-- ── The checks this migration owns ─────────────────────────────────────────────────────────────
-- Each: (ok, difference_cents, detail, items). ok NULL = does not apply. items = what to look at.
CREATE OR REPLACE FUNCTION gl_close_check_trial_balance(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_diff BIGINT;
  v_bad BIGINT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM gl_journal_entries o WHERE o.entity_id = p_entity_id AND o.source = 'opening_balance' AND o.entry_date <= p_month_end
                   AND NOT EXISTS (SELECT 1 FROM gl_journal_entries r WHERE r.reverses_entry_id = o.id)) THEN
    RETURN QUERY SELECT false, NULL::bigint, 'No opening balance is posted. Import it on the Opening balances page.'::text, NULL::jsonb;
    RETURN;
  END IF;
  SELECT COALESCE(sum(x.net), 0)::bigint, count(*) FILTER (WHERE x.net <> 0) INTO v_diff, v_bad FROM (
    SELECT COALESCE(sum(l.debit_cents - l.credit_cents), 0) AS net
      FROM gl_journal_entries e LEFT JOIN gl_journal_lines l ON l.entry_id = e.id
     WHERE e.entity_id = p_entity_id AND e.entry_date <= p_month_end GROUP BY e.id) x;
  RETURN QUERY SELECT v_diff = 0 AND v_bad = 0, v_diff,
    CASE WHEN v_diff = 0 AND v_bad = 0 THEN 'Debits equal credits.'
         ELSE 'Debits and credits differ by ' || gl_close_money(v_diff) || ' (' || v_bad || ' entries out of balance). Report this before closing.' END, NULL::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION gl_close_check_previous_locked(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
  v_month DATE := pg_catalog.date_trunc('month', p_month_end::timestamp)::date;
  v_open DATE[];
BEGIN
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = p_entity_id;
  IF v_start IS NULL OR v_month < v_start THEN
    RETURN QUERY SELECT false, NULL::bigint, 'This company''s books do not cover this month.'::text, NULL::jsonb;
    RETURN;
  ELSIF v_month = v_start THEN
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'First month in these books. Signing also locks the opening balance.'::text, NULL::jsonb;
    RETURN;
  END IF;
  SELECT array_agg(m.d::date ORDER BY m.d) INTO v_open
    FROM pg_catalog.generate_series(v_start::timestamp, v_month::timestamp - interval '1 month', interval '1 month') m(d)
   WHERE NOT EXISTS (SELECT 1 FROM gl_periods g WHERE g.entity_id = p_entity_id AND g.period_start = m.d::date AND g.status = 'locked');
  IF v_open IS NULL THEN
    RETURN QUERY SELECT true, NULL::bigint, 'Every earlier month is locked.'::text, NULL::jsonb;
  ELSE
    RETURN QUERY SELECT false, NULL::bigint,
      'Close ' || gl_close_month_name(v_open[1]) || ' first' || CASE WHEN array_length(v_open, 1) > 1 THEN ' (' || array_length(v_open, 1) || ' earlier months are open).' ELSE '.' END,
      jsonb_build_object('months', to_jsonb(v_open));
  END IF;
END;
$$;

-- Shared: why tenant checks cannot run or do not apply; NULL when they can.
CREATE OR REPLACE FUNCTION gl_close_tenant_setup(p_entity_id UUID, OUT applies BOOLEAN, OUT problem TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  applies := true;
  IF EXISTS (SELECT 1 FROM gl_ar_tieouts t WHERE t.entity_id = p_entity_id) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM charges c WHERE c.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x))
     AND NOT EXISTS (SELECT 1 FROM payments c WHERE c.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x))
     AND NOT EXISTS (SELECT 1 FROM balance_forwards c WHERE c.voided_at IS NULL AND c.lease_id IN (SELECT x.lease_id FROM gl_close_entity_leases(p_entity_id) x)) THEN
    applies := false;
    problem := 'No tenant charges or payments belong to this company.';
  ELSE
    problem := 'The tenant tie-out is not confirmed, so tenant activity is not in the ledger. Confirm it on the AR posting page.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION gl_close_check_tenant_activity(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_setup RECORD;
  v_n BIGINT;
  v_items JSONB;
  v_through DATE := p_month_end;
BEGIN
  SELECT * INTO v_setup FROM gl_close_tenant_setup(p_entity_id);
  IF v_setup.problem IS NOT NULL THEN
    RETURN QUERY SELECT CASE WHEN v_setup.applies THEN false END, NULL::bigint, v_setup.problem, NULL::jsonb;
    RETURN;
  END IF;
  SELECT count(*), jsonb_agg(jsonb_build_object('kind', x.kind, 'id', x.source_id, 'date', x.item_date, 'cents', x.cents) ORDER BY x.item_date, x.kind, x.source_id) FILTER (WHERE x.rn <= 20)
    INTO v_n, v_items
    FROM (SELECT q.*, row_number() OVER (ORDER BY q.item_date, q.kind, q.source_id) AS rn FROM gl_close_ar_pending(p_entity_id, p_month_end) q) x;
  IF v_n = 0 THEN
    RETURN QUERY SELECT true, 0::bigint, 'All tenant charges and payments through month end are posted.'::text, NULL::jsonb;
    RETURN;
  END IF;
  -- Cash basis: a lease already replayed into the next month needs a run through that date.
  IF (SELECT accounting_basis FROM gl_entities WHERE id = p_entity_id) = 'cash' THEN
    SELECT GREATEST(p_month_end, COALESCE(max(g.alloc_date), p_month_end)) INTO v_through FROM gl_ar_cash_events g WHERE g.entity_id = p_entity_id;
  END IF;
  RETURN QUERY SELECT false, NULL::bigint,
    v_n || CASE WHEN v_n = 1 THEN ' tenant item is' ELSE ' tenant items are' END || ' not posted. Post tenant activity through ' || v_through || '.', v_items;
END;
$$;

CREATE OR REPLACE FUNCTION gl_close_check_tenant_balances(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_setup RECORD;
  v_accrual BOOLEAN;
  v_app BIGINT;
  v_gl BIGINT;
BEGIN
  SELECT * INTO v_setup FROM gl_close_tenant_setup(p_entity_id);
  IF v_setup.problem IS NOT NULL THEN
    RETURN QUERY SELECT CASE WHEN v_setup.applies THEN false END, NULL::bigint, v_setup.problem, NULL::jsonb;
    RETURN;
  END IF;
  SELECT accounting_basis = 'accrual' INTO v_accrual FROM gl_entities WHERE id = p_entity_id;
  v_app := gl_close_tenant_balance(p_entity_id, p_month_end);
  v_gl := gl_account_balance(p_entity_id, gl_ar_account(p_entity_id, CASE WHEN v_accrual THEN 'ar' ELSE 'prepaid_rent' END), p_month_end);
  IF NOT v_accrual THEN v_gl := -v_gl; END IF;
  RETURN QUERY SELECT v_app = v_gl, v_app - v_gl,
    CASE WHEN v_accrual THEN 'Tenants owe ' || gl_close_money(v_app) || '; the receivables account shows ' || gl_close_money(v_gl)
         ELSE 'Tenant credits are ' || gl_close_money(v_app) || '; the prepaid rent account shows ' || gl_close_money(v_gl) END
    || CASE WHEN v_app = v_gl THEN '.' ELSE '. Difference ' || gl_close_money(v_app - v_gl) || ': post tenant activity, then look for entries made by hand to that account.' END,
    NULL::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION gl_close_check_tenant_exceptions(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
  v_cash BOOLEAN;
  v_n BIGINT;
  v_items JSONB;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM properties p WHERE p.gl_entity_id = p_entity_id) THEN
    RETURN QUERY SELECT false, NULL::bigint, 'No property is assigned to this company, so tenant checks see nothing. Assign it on the AR posting page, or confirm the company has no property.'::text, NULL::jsonb;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_ar_tieouts t WHERE t.entity_id = p_entity_id) THEN
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'Applies once the tenant tie-out is confirmed.'::text, NULL::jsonb;
    RETURN;
  END IF;
  SELECT ledger_start_date, accounting_basis = 'cash' INTO v_start, v_cash FROM gl_entities WHERE id = p_entity_id;
  SELECT count(*), jsonb_agg(jsonb_build_object('kind', x.k, 'id', x.id, 'date', x.d, 'cents', x.c, 'why', x.why) ORDER BY x.d, x.id) INTO v_n, v_items FROM (
    SELECT 'charge' AS k, c.id, c.charge_date AS d, gl_exact_cents(c.amount) AS c, 'dated before the books start but added after the tie-out' AS why
      FROM charges c
     WHERE c.lease_id IN (SELECT l.lease_id FROM gl_close_entity_leases(p_entity_id) l) AND c.charge_date < v_start AND c.voided_at IS NULL AND c.amount > 0
       AND NOT EXISTS (SELECT 1 FROM gl_ar_tieout_items i WHERE i.kind = 'charge' AND i.source_id = c.id)
    UNION ALL
    SELECT 'payment', p.id, p.payment_date, gl_exact_cents(p.amount), 'dated before the books start but added after the tie-out'
      FROM payments p
     WHERE p.lease_id IN (SELECT l.lease_id FROM gl_close_entity_leases(p_entity_id) l) AND p.payment_date < v_start AND gl_payment_counts(p.method, p.stripe_status) IS TRUE
       AND NOT EXISTS (SELECT 1 FROM gl_ar_tieout_items i WHERE i.kind = 'payment' AND i.source_id = p.id)
    UNION ALL
    SELECT 'payment', p.id, p.payment_date, gl_exact_cents(p.amount), 'in the ledger as received but now ' || COALESCE(p.stripe_status, 'unknown')
      FROM payments p
     WHERE p.lease_id IN (SELECT l.lease_id FROM gl_close_entity_leases(p_entity_id) l) AND p.payment_date <= p_month_end
       AND p.method = 'ach_stripe' AND (p.stripe_status IS NULL OR p.stripe_status NOT IN ('succeeded', 'failed', 'returned'))
       AND (EXISTS (SELECT 1 FROM gl_ar_tieout_items i WHERE i.kind = 'payment' AND i.source_id = p.id AND i.counted)
            OR EXISTS (SELECT 1 FROM gl_ar_postings g WHERE g.kind = 'payment' AND g.source_id = p.id)
            OR (v_cash AND EXISTS (SELECT 1 FROM gl_ar_cash_events g WHERE g.kind = 'payment' AND g.source_id = p.id)))
    UNION ALL
    SELECT 'balance_forward', b.id, b.as_of, gl_exact_cents(b.amount), 'balance forward the tie-out did not count'
      FROM balance_forwards b
     WHERE b.voided_at IS NULL AND b.lease_id IN (SELECT l.lease_id FROM gl_close_entity_leases(p_entity_id) l)
       AND NOT EXISTS (SELECT 1 FROM gl_ar_tieout_items i WHERE i.kind = 'balance_forward' AND i.source_id = b.id)
  ) x;
  IF v_n = 0 THEN
    RETURN QUERY SELECT true, NULL::bigint, 'No tenant item needs a decision.'::text, NULL::jsonb;
  ELSE
    RETURN QUERY SELECT false, NULL::bigint, v_n || CASE WHEN v_n = 1 THEN ' tenant item cannot' ELSE ' tenant items cannot' END || ' be posted automatically: ' || (v_items -> 0 ->> 'why'::text) || CASE WHEN v_n > 1 THEN ', and more' ELSE '' END || '.', v_items;
  END IF;
END;
$$;

-- Receipts still in Undeposited Funds at a date, exactly, from what bank matching (0045) says each deposit
-- held. A receipt and its return cancel. NULL when it cannot be exact: no bank matching installed, or
-- someone credited the account by hand, and which receipts that covered is not recorded.
CREATE OR REPLACE FUNCTION gl_close_receipts_waiting(p_entity_id UUID, p_account_id UUID, p_as_of DATE) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_items JSONB;
  v_by_hand BOOLEAN;
BEGIN
  IF to_regclass('public.bank_item_sources') IS NULL THEN
    RETURN NULL;
  END IF;
  -- Deposited amounts are added up once for the company, not looked up receipt by receipt.
  WITH deposited AS MATERIALIZED (
    SELECT s.journal_line_id, sum(s.amount_cents) AS cents FROM bank_items i JOIN bank_item_sources s ON s.item_id = i.id
     WHERE i.entity_id = p_entity_id AND i.entry_date <= p_as_of AND (i.void_date IS NULL OR i.void_date > p_as_of) GROUP BY s.journal_line_id
  ), uf AS (
    SELECT l.id, l.entry_id, l.line_no, e.entry_date, e.reverses_entry_id, e.source, e.memo, (l.debit_cents - l.credit_cents - COALESCE(x.cents, 0))::bigint AS net
      FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id LEFT JOIN deposited x ON x.journal_line_id = l.id
     WHERE l.entity_id = p_entity_id AND l.account_id = p_account_id AND e.entry_date <= p_as_of
       AND NOT EXISTS (SELECT 1 FROM gl_document_postings d WHERE d.entry_id = l.entry_id AND d.doc_type = 'bank_item')
  ), waiting AS (
    SELECT u.* FROM uf u WHERE u.net <> 0
       AND NOT EXISTS (SELECT 1 FROM uf r WHERE r.line_no = u.line_no AND r.net = -u.net AND (r.reverses_entry_id = u.entry_id OR r.entry_id = u.reverses_entry_id))
       AND NOT bank_never_deposited(u.entry_id)
       -- Cash companies post a payment's return as an entry of its own, not as a reversal. Online payments only: one that
       -- failed never reached the bank, while a returned check is two bank lines, and the close waits for both.
       AND NOT EXISTS (SELECT 1 FROM gl_ar_cash_entries c JOIN gl_ar_cash_events v ON v.id = c.event_id AND v.kind IN ('payment', 'payment_return')
                         JOIN payments p ON p.id = v.source_id AND p.method = 'ach_stripe'
                         JOIN gl_ar_cash_events o ON o.source_id = v.source_id AND o.kind IN ('payment', 'payment_return') AND o.kind <> v.kind
                         JOIN gl_ar_cash_entries d ON d.event_id = o.id JOIN uf r ON r.entry_id = d.entry_id
                        WHERE c.entry_id = u.entry_id AND r.net = -u.net)
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', w.id, 'name', w.memo, 'date', w.entry_date, 'cents', w.net) ORDER BY w.entry_date, w.id), '[]'::jsonb),
         COALESCE(bool_or(w.net < 0 AND w.source = 'manual'), false)
    INTO v_items, v_by_hand FROM waiting w;
  RETURN CASE WHEN v_by_hand THEN NULL ELSE v_items END;
END;
$$;

CREATE OR REPLACE FUNCTION gl_close_check_undeposited_funds(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct UUID;
  v_days INTEGER;
  v_bal BIGINT;
  v_old BIGINT;
  v_recent BIGINT[];
  v_sums BIGINT[] := ARRAY[0::bigint];
  v_x BIGINT;
  v_waiting JSONB;
  v_items JSONB;
BEGIN
  SELECT account_id INTO v_acct FROM gl_ar_accounts WHERE entity_id = p_entity_id AND role = 'undeposited_funds';
  IF v_acct IS NULL THEN
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'No undeposited funds account is set for this company.'::text, NULL::jsonb;
    RETURN;
  END IF;
  v_days := COALESCE((SELECT s.undeposited_days FROM gl_close_settings s WHERE s.entity_id = p_entity_id), 7);
  v_bal := gl_account_balance(p_entity_id, v_acct, p_month_end);
  v_waiting := gl_close_receipts_waiting(p_entity_id, v_acct, p_month_end);
  IF v_waiting IS NOT NULL THEN
    -- Exact: each old receipt by name, so a reason covers those receipts and no others.
    SELECT jsonb_agg(w.value ORDER BY w.ordinality), COALESCE(sum((w.value ->> 'cents'::text)::bigint), 0)::bigint INTO v_items, v_old
      FROM jsonb_array_elements(v_waiting) WITH ORDINALITY w WHERE (w.value ->> 'date'::text)::date <= p_month_end - v_days;
    IF v_items IS NOT NULL THEN
      RETURN QUERY SELECT false, v_old, gl_close_money(v_old) || ' received more than ' || v_days || ' days before month end is not deposited (' || jsonb_array_length(v_items)
        || CASE WHEN jsonb_array_length(v_items) = 1 THEN ' receipt' ELSE ' receipts' END || '). Match the deposit, or say where the money is.', v_items;
      RETURN;
    END IF;
    RETURN QUERY SELECT true, 0::bigint, CASE WHEN v_bal = 0 THEN 'Every receipt has been deposited.' ELSE gl_close_money(v_bal) || ' received in the last ' || v_days || ' days is waiting for deposit.' END, NULL::jsonb;
    RETURN;
  END IF;
  IF v_bal = 0 THEN
    RETURN QUERY SELECT true, 0::bigint, 'Every receipt has been deposited.'::text, NULL::jsonb;
    RETURN;
  END IF;
  -- Deposits entered by hand do not say which receipts they held. What is certain: whatever recent receipts
  -- cannot explain is old. Then, unless some set of recent receipts adds to the balance exactly, say so.
  -- items: the account's latest movements, so a reason does not carry over once anything moves.
  SELECT GREATEST(0, v_bal - COALESCE(sum(l.debit_cents) FILTER (WHERE l.entry_date > p_month_end - v_days), 0))::bigint,
         (array_agg(l.debit_cents ORDER BY l.entry_date DESC, l.debit_cents) FILTER (WHERE l.entry_date > p_month_end - v_days AND l.debit_cents > 0))[1:14]
    INTO v_old, v_recent
    FROM gl_close_live_lines(p_entity_id, DATE '2000-01-01', p_month_end) l WHERE l.account_id = v_acct;
  SELECT jsonb_agg(jsonb_build_object('id', x.id, 'name', x.memo, 'date', x.entry_date, 'cents', x.net) ORDER BY x.entry_date DESC, x.id) INTO v_items FROM (
    SELECT l.id, e.memo, e.entry_date, l.debit_cents - l.credit_cents AS net FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE l.entity_id = p_entity_id AND l.account_id = v_acct AND e.entry_date <= p_month_end ORDER BY e.entry_date DESC, l.id LIMIT 20) x;
  IF v_old > 0 OR v_bal < 0 THEN
    RETURN QUERY SELECT false, CASE WHEN v_bal < 0 THEN v_bal ELSE v_old END,
      CASE WHEN v_bal < 0 THEN 'More was deposited than received: undeposited funds is ' || gl_close_money(v_bal) || '. Check the matched deposits.'
           ELSE gl_close_money(v_old) || ' received more than ' || v_days || ' days before month end is not deposited. Match the deposit, or say where the money is.' END, v_items;
    RETURN;
  END IF;
  FOREACH v_x IN ARRAY COALESCE(v_recent, '{}'::bigint[]) LOOP
    SELECT array_agg(DISTINCT s.v) INTO v_sums FROM (SELECT unnest(v_sums) AS v UNION ALL SELECT u + v_x FROM unnest(v_sums) u) s WHERE s.v <= v_bal;
  END LOOP;
  IF v_bal = ANY (v_sums) THEN
    RETURN QUERY SELECT true, 0::bigint, gl_close_money(v_bal) || ' received in the last ' || v_days || ' days is waiting for deposit.', NULL::jsonb;
  ELSE
    RETURN QUERY SELECT false, v_bal, gl_close_money(v_bal) || ' is undeposited and does not match the last ' || v_days || ' days of receipts, so part of it may be older. Check which receipts are waiting.', v_items;
  END IF;
END;
$$;

-- Accounts used in more than half of the last four months (at least two) but not this month.
CREATE OR REPLACE FUNCTION gl_close_check_usual_accounts(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month DATE := pg_catalog.date_trunc('month', p_month_end::timestamp)::date;
  v_from DATE;
  v_have INTEGER;
  v_items JSONB;
  v_n INTEGER;
BEGIN
  SELECT GREATEST(ledger_start_date, (v_month - interval '4 months')::date) INTO v_from FROM gl_entities WHERE id = p_entity_id;
  v_have := (SELECT count(*) FROM pg_catalog.generate_series(v_from::timestamp, v_month::timestamp - interval '1 month', interval '1 month'));
  IF v_from IS NULL OR v_have < 2 THEN
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'Needs two earlier months to compare with.'::text, NULL::jsonb;
    RETURN;
  END IF;
  SELECT count(*), jsonb_agg(jsonb_build_object('account_id', x.id, 'account', x.name, 'months', x.months, 'last_cents', x.last_cents) ORDER BY x.name, x.id) INTO v_n, v_items FROM (
    SELECT a.id, concat_ws(' ', a.number, a.qb_name) AS name, m.months, m.last_cents
      FROM gl_accounts a JOIN (
        SELECT q.account_id, count(*) AS months, (array_agg(q.net ORDER BY q.mon DESC))[1] AS last_cents FROM (
          SELECT l.account_id, pg_catalog.date_trunc('month', l.entry_date::timestamp) AS mon, sum(l.debit_cents - l.credit_cents)::bigint AS net
            FROM gl_close_live_lines(p_entity_id, v_from, v_month - 1) l GROUP BY 1, 2) q GROUP BY q.account_id) m ON m.account_id = a.id
     WHERE a.entity_id = p_entity_id AND a.is_active AND m.months > v_have / 2
       AND NOT EXISTS (SELECT 1 FROM gl_close_live_lines(p_entity_id, v_month, p_month_end) l WHERE l.account_id = a.id)
  ) x;
  IF v_n = 0 THEN
    RETURN QUERY SELECT true, NULL::bigint, 'Every account that is usually used was used this month.'::text, NULL::jsonb;
  ELSE
    RETURN QUERY SELECT false, NULL::bigint, 'Nothing this month in ' || (v_items -> 0 ->> 'account'::text) || CASE WHEN v_n > 1 THEN ' and ' || (v_n - 1) || ' more' ELSE '' END
      || ', used in most recent months. Enter what is missing, or confirm it is right.', v_items;
  END IF;
END;
$$;

-- Assets and expenses should be debits, liabilities and income credits. Income and expense are judged
-- on the calendar year (nothing closes them at year end).
CREATE OR REPLACE FUNCTION gl_close_check_account_signs(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_items JSONB;
  v_n INTEGER;
BEGIN
  SELECT count(*), jsonb_agg(jsonb_build_object('account_id', x.id, 'account', x.name, 'account_type', x.account_type, 'net_cents', x.net) ORDER BY x.name, x.id) INTO v_n, v_items FROM (
    SELECT a.id, concat_ws(' ', a.number, a.qb_name) AS name, a.account_type, sum(l.debit_cents - l.credit_cents)::bigint AS net,
           (a.account_type IN ('asset', 'expense'))
             <> (EXISTS (SELECT 1 FROM gl_close_contra_accounts k WHERE k.account_id = a.id)
                 OR (a.account_type = 'asset' AND a.qb_name ~* 'accum[a-z.]* *(depr|amort)')) AS wants_debit
      FROM gl_accounts a JOIN gl_journal_lines l ON l.account_id = a.id JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE a.entity_id = p_entity_id AND a.account_type <> 'equity' AND e.entry_date <= p_month_end
       AND (a.account_type IN ('asset', 'liability') OR e.entry_date >= pg_catalog.date_trunc('year', p_month_end::timestamp)::date)
     GROUP BY a.id, a.number, a.qb_name, a.account_type
  ) x WHERE CASE WHEN x.wants_debit THEN x.net < 0 ELSE x.net > 0 END;
  IF v_n = 0 THEN
    RETURN QUERY SELECT true, NULL::bigint, 'Every account is on its usual side.'::text, NULL::jsonb;
  ELSE
    RETURN QUERY SELECT false, NULL::bigint, (v_items -> 0 ->> 'account'::text) || CASE WHEN v_n > 1 THEN ' and ' || (v_n - 1) || ' more' ELSE '' END
      || CASE WHEN v_n > 1 THEN ' have' ELSE ' has' END || ' a balance on the wrong side. Fix the entry, or confirm it is right.', v_items;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION gl_close_check_recurring_entries(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT, items JSONB)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month DATE := pg_catalog.date_trunc('month', p_month_end::timestamp)::date;
  v_items JSONB;
  v_n INTEGER;
BEGIN
  SELECT count(*), jsonb_agg(jsonb_build_object('template_id', t.id, 'name', t.name, 'cents', gl_recurring_amount(t.id, v_month)) ORDER BY t.name, t.id) INTO v_n, v_items
    FROM gl_recurring_templates t
   WHERE t.entity_id = p_entity_id AND gl_recurring_amount(t.id, v_month) > 0
     AND NOT EXISTS (SELECT 1 FROM gl_recurring_entries e WHERE e.template_id = t.id AND e.period_start = v_month AND e.void_date IS NULL);
  IF v_n > 0 THEN
    RETURN QUERY SELECT false, NULL::bigint, (v_items -> 0 ->> 'name'::text) || CASE WHEN v_n > 1 THEN ' and ' || (v_n - 1) || ' more are' ELSE ' is' END || ' not posted for this month. Post under Recurring entries.', v_items;
  ELSIF EXISTS (SELECT 1 FROM gl_recurring_entries e WHERE e.entity_id = p_entity_id AND e.period_start = v_month AND e.void_date IS NULL) THEN
    RETURN QUERY SELECT true, NULL::bigint, 'All recurring entries are posted.'::text, NULL::jsonb;
  ELSE
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'No recurring entries are due this month.'::text, NULL::jsonb;
  END IF;
END;
$$;

-- ── Running them ───────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_close_catalog() RETURNS TABLE (sort INTEGER, key TEXT, label TEXT, severity TEXT, fn TEXT)
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  VALUES (1, 'trial_balance', 'Trial balance', 'blocking', 'gl_close_check_trial_balance'),
         (2, 'previous_locked', 'Earlier months locked', 'blocking', 'gl_close_check_previous_locked'),
         (3, 'tenant_activity', 'Tenant activity posted', 'blocking', 'gl_close_check_tenant_activity'),
         (4, 'tenant_balances', 'Tenant balances', 'blocking', 'gl_close_check_tenant_balances'),
         (5, 'bills', 'Bills', 'blocking', 'close_check_bills'),
         (6, 'bank', 'Bank reconciled', 'blocking', 'close_check_bank'),
         (7, 'deposits', 'Security deposits', 'blocking', 'close_check_deposits'),
         (8, 'affiliates', 'Due to and from', 'blocking', 'close_check_affiliates'),
         (9, 'quickbooks', 'QuickBooks differences', 'blocking', 'close_check_quickbooks'),
         (10, 'recurring_entries', 'Recurring entries', 'blocking', 'gl_close_check_recurring_entries'),
         (11, 'undeposited_funds', 'Undeposited funds', 'warning', 'gl_close_check_undeposited_funds'),
         (12, 'usual_accounts', 'Usual items present', 'warning', 'gl_close_check_usual_accounts'),
         (13, 'account_signs', 'Unusual balances', 'warning', 'gl_close_check_account_signs'),
         (14, 'tenant_exceptions', 'Tenant items to review', 'warning', 'gl_close_check_tenant_exceptions')
$$;

-- Every check for one company and month, as JSON. status: passed, not_applicable, acknowledged,
-- needs_reason (a warning without a current reason), failed (blocking).
CREATE OR REPLACE FUNCTION gl_close_run_checks(p_entity_id UUID, p_month DATE) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  k RECORD;
  v_end DATE := (p_month + interval '1 month' - interval '1 day')::date;
  v_ok BOOLEAN;
  v_diff BIGINT;
  v_detail TEXT;
  v_items JSONB;
  v_print TEXT;
  v_ack JSONB;
  v_out JSONB := '[]'::jsonb;
BEGIN
  FOR k IN SELECT * FROM gl_close_catalog() c ORDER BY c.sort LOOP
    v_ok := false; v_diff := NULL; v_detail := NULL; v_items := NULL; v_ack := NULL;
    IF to_regprocedure('public.' || k.fn || '(uuid, date)') IS NULL THEN
      v_detail := 'This check is not installed, so it counts as failed.';
    ELSE
      BEGIN
        -- STRICT: no row, or two, is an error and so a failed check.
        EXECUTE pg_catalog.format('SELECT t.ok, t.difference_cents, t.detail, %s FROM public.%I($1, $2) t', CASE WHEN k.fn LIKE 'gl\_%' THEN 't.items' ELSE 'NULL::jsonb' END, k.fn)
          INTO STRICT v_ok, v_diff, v_detail, v_items USING p_entity_id, v_end;
      EXCEPTION WHEN OTHERS THEN
        v_ok := false; v_diff := NULL; v_items := NULL;
        v_detail := CASE WHEN SQLERRM LIKE 'gl: %' THEN 'This check could not finish: ' || pg_catalog.substr(SQLERRM, 5) ELSE 'This check could not run, so it counts as failed. Report it to support.' END;
      END;
      v_detail := COALESCE(NULLIF(btrim(v_detail), ''), 'No explanation was given.');
    END IF;
    v_print := pg_catalog.md5(jsonb_build_array(k.key, v_ok, v_diff, v_detail, v_items)::text);
    IF v_ok IS FALSE AND k.severity = 'warning' THEN
      SELECT jsonb_build_object('reason', a.reason, 'by', a.acknowledged_by, 'at', a.acknowledged_at) INTO v_ack
        FROM gl_close_acks a WHERE a.entity_id = p_entity_id AND a.period_start = p_month AND a.check_key = k.key AND a.fingerprint = v_print
       ORDER BY a.acknowledged_at DESC, a.id DESC LIMIT 1;
    END IF;
    v_out := v_out || jsonb_build_object('key', k.key, 'label', k.label, 'severity', k.severity, 'ok', v_ok, 'difference_cents', v_diff, 'detail', v_detail,
      'items', v_items, 'fingerprint', v_print, 'acknowledged', v_ack,
      'status', CASE WHEN v_ok THEN 'passed' WHEN v_ok IS NULL THEN 'not_applicable' WHEN k.severity = 'blocking' THEN 'failed' WHEN v_ack IS NULL THEN 'needs_reason' ELSE 'acknowledged' END);
  END LOOP;
  RETURN v_out;
END;
$$;

-- Accounts with any activity through a date: total debits, credits and the debit-positive net.
CREATE OR REPLACE FUNCTION gl_close_trial_balance(p_entity_id UUID, p_as_of DATE) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object('as_of', p_as_of, 'debit_cents', COALESCE(sum(x.d), 0)::bigint, 'credit_cents', COALESCE(sum(x.c), 0)::bigint,
           'rows', COALESCE(jsonb_agg(jsonb_build_object('account_id', x.id, 'number', x.number, 'qb_name', x.qb_name, 'account_type', x.account_type,
                                        'debit_cents', x.d, 'credit_cents', x.c, 'net_cents', x.d - x.c) ORDER BY x.number NULLS LAST, x.qb_name, x.id), '[]'::jsonb))
    FROM (SELECT a.id, a.number, a.qb_name, a.account_type, sum(l.debit_cents)::bigint AS d, sum(l.credit_cents)::bigint AS c
            FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
           WHERE e.entity_id = p_entity_id AND e.entry_date <= p_as_of GROUP BY a.id) x
$$;

-- Everything a sign-off records, from one snapshot. state_hash identifies exactly this content.
CREATE OR REPLACE FUNCTION gl_close_state(p_entity_id UUID, p_month DATE) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_checks JSONB := gl_close_run_checks(p_entity_id, p_month);
  v_tb JSONB := gl_close_trial_balance(p_entity_id, (p_month + interval '1 month' - interval '1 day')::date);
  v_notes JSONB;
BEGIN
  SELECT COALESCE(jsonb_agg(jsonb_build_object('note', n.note, 'by', n.created_by, 'at', n.created_at) ORDER BY n.created_at, n.id), '[]'::jsonb) INTO v_notes
    FROM gl_close_notes n WHERE n.entity_id = p_entity_id AND n.period_start = p_month;
  RETURN jsonb_build_object('checks', v_checks, 'trial_balance', v_tb, 'notes', v_notes,
    'state_hash', pg_catalog.md5(jsonb_build_array(p_entity_id, p_month, v_checks, v_tb, v_notes)::text));
END;
$$;

-- ── Sign-off (M1–M3) ───────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_close_signoff_build() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ent gl_entities%ROWTYPE;
  v_status TEXT;
  v_state JSONB;
  v_bad TEXT;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: sign a close only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  -- M2. Entity first, then tables, then the period: the order every poster uses.
  SELECT * INTO v_ent FROM gl_entities WHERE id = NEW.entity_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: company not found' USING ERRCODE = 'no_data_found';
  END IF;
  LOCK TABLE charges, payments IN SHARE MODE;
  INSERT INTO gl_periods (entity_id, period_start) VALUES (NEW.entity_id, NEW.period_start) ON CONFLICT (entity_id, period_start) DO NOTHING;
  SELECT status INTO v_status FROM gl_periods WHERE entity_id = NEW.entity_id AND period_start = NEW.period_start FOR UPDATE;
  IF v_status = 'locked' THEN
    RAISE EXCEPTION 'gl: % is already locked for this company', gl_close_month_name(NEW.period_start) USING ERRCODE = 'unique_violation';
  END IF;
  IF v_ent.ledger_start_date IS NULL OR NEW.period_start < v_ent.ledger_start_date THEN
    RAISE EXCEPTION 'gl: this company''s books do not cover %', gl_close_month_name(NEW.period_start) USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.period_start >= pg_catalog.date_trunc('month', gl_today()::timestamp)::date THEN
    RAISE EXCEPTION 'gl: % has not ended yet', gl_close_month_name(NEW.period_start) USING ERRCODE = 'check_violation';
  END IF;
  -- One STABLE call: every check, the trial balance and the notes read the same snapshot, taken after
  -- the locks above were granted.
  v_state := gl_close_state(NEW.entity_id, NEW.period_start);
  SELECT string_agg(c.value ->> 'label'::text, ', ' ORDER BY c.ordinality) INTO v_bad
    FROM jsonb_array_elements(v_state -> 'checks'::text) WITH ORDINALITY c WHERE c.value ->> 'status'::text = 'failed';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this month cannot be closed yet. Fix: %', v_bad USING ERRCODE = 'check_violation';
  END IF;
  SELECT string_agg(c.value ->> 'label'::text, ', ' ORDER BY c.ordinality) INTO v_bad
    FROM jsonb_array_elements(v_state -> 'checks'::text) WITH ORDINALITY c WHERE c.value ->> 'status'::text NOT IN ('passed', 'not_applicable', 'acknowledged');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'gl: give a reason first for: %', v_bad USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state_hash IS DISTINCT FROM v_state ->> 'state_hash'::text THEN
    RAISE EXCEPTION 'gl: something changed since you looked at this close. Review it again, then sign' USING ERRCODE = 'unique_violation';
  END IF;
  NEW.checks := v_state -> 'checks'::text;
  NEW.trial_balance := v_state -> 'trial_balance'::text;
  NEW.notes := v_state -> 'notes'::text;
  NEW.signed_at := now();
  NEW.days_to_close := gl_today() - (NEW.period_start + interval '1 month' - interval '1 day')::date;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_close_signoffs_build ON gl_close_signoffs;
CREATE TRIGGER gl_close_signoffs_build BEFORE INSERT ON gl_close_signoffs FOR EACH ROW EXECUTE FUNCTION gl_close_signoff_build();

CREATE OR REPLACE FUNCTION gl_close_signoff_verify() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
BEGIN
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = NEW.entity_id;
  IF NOT EXISTS (SELECT 1 FROM gl_periods g WHERE g.entity_id = NEW.entity_id AND g.period_start = NEW.period_start AND g.status = 'locked' AND g.locked_by = NEW.signed_by) THEN
    RAISE EXCEPTION 'gl: a sign-off is saved only together with its lock' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.generate_series(v_start::timestamp - interval '1 month', NEW.period_start::timestamp, interval '1 month') m(d)
              WHERE NOT EXISTS (SELECT 1 FROM gl_periods g WHERE g.entity_id = NEW.entity_id AND g.period_start = m.d::date AND g.status = 'locked')) THEN
    RAISE EXCEPTION 'gl: every earlier month, and the opening balance, must be locked with this close' USING ERRCODE = 'check_violation';
  END IF;
  IF gl_close_trial_balance(NEW.entity_id, (NEW.period_start + interval '1 month' - interval '1 day')::date) IS DISTINCT FROM NEW.trial_balance THEN
    RAISE EXCEPTION 'gl: the trial balance changed while signing. Review it again' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS gl_close_signoffs_verify ON gl_close_signoffs;
CREATE CONSTRAINT TRIGGER gl_close_signoffs_verify AFTER INSERT ON gl_close_signoffs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_close_signoff_verify();

-- M4: the lock itself, by any path.
CREATE OR REPLACE FUNCTION gl_close_guard_lock() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'locked' AND OLD.status <> 'locked'
     AND EXISTS (SELECT 1 FROM gl_close_settings s WHERE s.entity_id = NEW.entity_id AND s.adopted_from <= NEW.period_start)
     -- A sign-off row exists only in, or after, the transaction that locks its month (M3).
     AND NOT EXISTS (SELECT 1 FROM gl_close_signoffs s WHERE s.entity_id = NEW.entity_id AND s.period_start = NEW.period_start) THEN
    RAISE EXCEPTION 'gl: % is locked by signing its month-end close (Books, Month-end close), not on its own', gl_close_month_name(NEW.period_start)
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_periods_needs_close ON gl_periods;
CREATE TRIGGER gl_periods_needs_close BEFORE UPDATE ON gl_periods FOR EACH ROW EXECUTE FUNCTION gl_close_guard_lock();

CREATE OR REPLACE FUNCTION gl_guard_close_settings() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: close settings cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.entity_id <> OLD.entity_id OR (OLD.adopted_from IS NOT NULL AND NEW.adopted_from IS DISTINCT FROM OLD.adopted_from)) THEN
    RAISE EXCEPTION 'gl: this company closes its months here from % on; that cannot be undone', gl_close_month_name(OLD.adopted_from) USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.adopted_from IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.adopted_from IS NULL) THEN
    SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = NEW.entity_id;
    IF v_start IS NULL OR NEW.adopted_from < v_start OR NEW.adopted_from > gl_today() THEN
      RAISE EXCEPTION 'gl: the close can start between the first month of this company''s books and this month' USING ERRCODE = 'check_violation';
    END IF;
    NEW.adopted_at := now();
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.adopted_at := OLD.adopted_at;
  ELSE
    NEW.adopted_at := NULL;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_close_settings_guard ON gl_close_settings;
CREATE TRIGGER gl_close_settings_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_close_settings FOR EACH ROW EXECUTE FUNCTION gl_guard_close_settings();

-- Reasons and notes belong to an open close. The entity row orders them against a signer.
CREATE OR REPLACE FUNCTION gl_guard_close_input() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM gl_entities WHERE id = NEW.entity_id FOR SHARE;
  IF EXISTS (SELECT 1 FROM gl_periods WHERE entity_id = NEW.entity_id AND period_start = NEW.period_start AND status = 'locked') THEN
    RAISE EXCEPTION 'gl: % is already locked for this company', gl_close_month_name(NEW.period_start) USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'gl_close_acks' THEN
    NEW.acknowledged_at := pg_catalog.clock_timestamp();
  ELSE
    NEW.created_at := pg_catalog.clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_close_acks_guard ON gl_close_acks;
CREATE TRIGGER gl_close_acks_guard BEFORE INSERT ON gl_close_acks FOR EACH ROW EXECUTE FUNCTION gl_guard_close_input();
DROP TRIGGER IF EXISTS gl_close_notes_guard ON gl_close_notes;
CREATE TRIGGER gl_close_notes_guard BEFORE INSERT ON gl_close_notes FOR EACH ROW EXECUTE FUNCTION gl_guard_close_input();

-- M5.
CREATE OR REPLACE FUNCTION gl_close_reject_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'gl: month-end close records cannot be changed or removed' USING ERRCODE = 'restrict_violation';
END;
$$;
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['gl_close_signoffs', 'gl_close_acks', 'gl_close_notes'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION gl_close_reject_change()', t || '_immutable', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['gl_close_signoffs', 'gl_close_acks', 'gl_close_notes', 'gl_close_settings'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate()', t || '_no_truncate', t);
  END LOOP;
END $$;

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_close_acknowledge(p_entity_id UUID, p_month DATE, p_key TEXT, p_fingerprint TEXT, p_reason TEXT, p_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_check JSONB;
  v_id UUID;
BEGIN
  SELECT c.value INTO v_check FROM jsonb_array_elements(gl_close_run_checks(p_entity_id, p_month)) c WHERE c.value ->> 'key'::text = p_key;
  IF v_check IS NULL OR v_check ->> 'severity'::text <> 'warning' THEN
    RAISE EXCEPTION 'gl: this check cannot be explained away; it has to be fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF v_check ->> 'fingerprint'::text IS DISTINCT FROM p_fingerprint OR (v_check ->> 'ok'::text)::boolean IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'gl: this result changed since you looked. Review it again' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO gl_close_acks (entity_id, period_start, check_key, fingerprint, reason, acknowledged_by)
    VALUES (p_entity_id, p_month, p_key, p_fingerprint, btrim(p_reason), p_by) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Requires the close for these companies from p_month (or their first month, if later) on. Companies
-- whose books have not started, or that already require it, are left alone. Returns how many changed.
CREATE OR REPLACE FUNCTION gl_close_adopt(p_entity_ids UUID[], p_month DATE, p_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n INTEGER;
BEGIN
  INSERT INTO gl_close_settings AS s (entity_id, adopted_from, updated_by)
    SELECT e.id, GREATEST(p_month, e.ledger_start_date), p_by FROM gl_entities e
     WHERE e.id = ANY (p_entity_ids) AND e.ledger_start_date <= gl_today() ORDER BY e.id
  ON CONFLICT (entity_id) DO UPDATE SET adopted_from = EXCLUDED.adopted_from, updated_by = EXCLUDED.updated_by WHERE s.adopted_from IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- Signs and locks one month in one transaction. The API allows only GL_PERIOD_LOCK_EMAILS here.
CREATE OR REPLACE FUNCTION gl_close_sign(p_entity_id UUID, p_month DATE, p_state_hash TEXT, p_signed_by TEXT) RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
SET lock_timeout = '10s'
AS $$
DECLARE
  v_start DATE;
  v_opening DATE;
  v_row gl_close_signoffs%ROWTYPE;
BEGIN
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = p_entity_id FOR UPDATE;
  SET CONSTRAINTS gl_close_signoffs_verify DEFERRED;
  INSERT INTO gl_close_signoffs (entity_id, period_start, state_hash, checks, trial_balance, notes, days_to_close, signed_by)
    VALUES (p_entity_id, p_month, p_state_hash, '[]', '{}', '[]', 0, p_signed_by) RETURNING * INTO v_row;
  -- The opening balance is dated the day before the books start; lock that month with the first close.
  v_opening := (v_start - interval '1 month')::date;
  IF NOT EXISTS (SELECT 1 FROM gl_periods WHERE entity_id = p_entity_id AND period_start = v_opening AND status = 'locked') THEN
    PERFORM gl_lock_period(p_entity_id, v_opening, p_signed_by);
  END IF;
  PERFORM gl_lock_period(p_entity_id, p_month, p_signed_by);
  PERFORM gl_close_adopt(ARRAY[p_entity_id], p_month, p_signed_by);
  SET CONSTRAINTS gl_close_signoffs_verify IMMEDIATE;
  RETURN jsonb_build_object('id', v_row.id, 'days_to_close', v_row.days_to_close, 'signed_at', v_row.signed_at, 'state_hash', v_row.state_hash);
END;
$$;

-- ── Reads ──────────────────────────────────────────────────────────────────────────────────────
-- One company and month: the stored record once signed, otherwise the live state.
-- status: not_started (books do not cover it), open (month not ended), blocked, ready, closed,
-- locked (locked without a close).
CREATE OR REPLACE FUNCTION gl_close_package(p_entity_id UUID, p_month DATE) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ent gl_entities%ROWTYPE;
  v_set gl_close_settings%ROWTYPE;
  v_sign gl_close_signoffs%ROWTYPE;
  v_period gl_periods%ROWTYPE;
  v_end DATE := (p_month + interval '1 month' - interval '1 day')::date;
  v_state JSONB;
  v_status TEXT;
BEGIN
  SELECT * INTO v_ent FROM gl_entities WHERE id = p_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: company not found' USING ERRCODE = 'no_data_found';
  END IF;
  SELECT * INTO v_set FROM gl_close_settings WHERE entity_id = p_entity_id;
  SELECT * INTO v_sign FROM gl_close_signoffs WHERE entity_id = p_entity_id AND period_start = p_month;
  SELECT * INTO v_period FROM gl_periods WHERE entity_id = p_entity_id AND period_start = p_month AND status = 'locked';
  IF v_sign.id IS NOT NULL THEN
    v_status := 'closed';
    v_state := jsonb_build_object('checks', v_sign.checks, 'trial_balance', v_sign.trial_balance, 'notes', v_sign.notes, 'state_hash', v_sign.state_hash);
  ELSIF v_ent.ledger_start_date IS NULL OR p_month < v_ent.ledger_start_date THEN
    v_status := 'not_started';
    v_state := jsonb_build_object('checks', '[]'::jsonb, 'trial_balance', NULL, 'notes', '[]'::jsonb, 'state_hash', NULL);
  ELSE
    v_state := gl_close_state(p_entity_id, p_month);
    v_status := CASE WHEN v_period.entity_id IS NOT NULL THEN 'locked'
                     WHEN v_end >= gl_today() THEN 'open'
                     WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_state -> 'checks'::text) c WHERE c.value ->> 'status'::text IN ('failed', 'needs_reason')) THEN 'blocked'
                     ELSE 'ready' END;
  END IF;
  RETURN v_state || jsonb_build_object(
    'entity', jsonb_build_object('id', v_ent.id, 'name', v_ent.name, 'accounting_basis', v_ent.accounting_basis, 'ledger_start_date', v_ent.ledger_start_date),
    'month', p_month, 'month_end', v_end, 'status', v_status,
    'adopted_from', v_set.adopted_from, 'undeposited_days', COALESCE(v_set.undeposited_days, 7),
    'signed_by', COALESCE(v_sign.signed_by, v_period.locked_by), 'signed_at', COALESCE(v_sign.signed_at, v_period.locked_at),
    'days_to_close', COALESCE(v_sign.days_to_close, gl_central_date(v_period.locked_at) - v_end));
END;
$$;

-- These companies (NULL: every one) for a month, without the trial balances. The page asks for a few at a
-- time: one statement over every company took longer than the API lets a statement run.
DROP FUNCTION IF EXISTS gl_close_board(DATE);
CREATE OR REPLACE FUNCTION gl_close_board(p_month DATE, p_entity_ids UUID[] DEFAULT NULL) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(gl_close_package(e.id, p_month) - 'trial_balance'::text ORDER BY e.name, e.id), '[]'::jsonb) FROM gl_entities e
   WHERE p_entity_ids IS NULL OR e.id = ANY (p_entity_ids)
$$;

-- Properties with tenant activity in the month that belong to no company. No company's checks can see them.
CREATE OR REPLACE FUNCTION gl_close_unassigned(p_month DATE) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) ORDER BY p.name, p.id), '[]'::jsonb)
    FROM properties p
   WHERE p.gl_entity_id IS NULL AND EXISTS (
     SELECT 1 FROM units u JOIN leases l ON l.unit_id = u.id
      WHERE u.property_id = p.id
        AND (EXISTS (SELECT 1 FROM charges c WHERE c.lease_id = l.id AND c.voided_at IS NULL AND c.amount > 0 AND c.charge_date >= p_month AND c.charge_date < (p_month + interval '1 month')::date)
          OR EXISTS (SELECT 1 FROM payments y WHERE y.lease_id = l.id AND y.payment_date >= p_month AND y.payment_date < (p_month + interval '1 month')::date)))
$$;

-- Days from month end to the lock, per company and month. how: closed (signed) or locked (no close).
CREATE OR REPLACE FUNCTION gl_close_history(p_from DATE, p_to DATE) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('entity_id', g.entity_id, 'month', g.period_start, 'how', CASE WHEN s.id IS NULL THEN 'locked' ELSE 'closed' END,
           'closed_on', gl_central_date(g.locked_at),
           'days_to_close', COALESCE(s.days_to_close, gl_central_date(g.locked_at) - (g.period_start + interval '1 month' - interval '1 day')::date)) ORDER BY g.period_start, g.entity_id), '[]'::jsonb)
    FROM gl_periods g JOIN gl_entities e ON e.id = g.entity_id LEFT JOIN gl_close_signoffs s ON s.entity_id = g.entity_id AND s.period_start = g.period_start
   WHERE g.status = 'locked' AND g.period_start BETWEEN p_from AND p_to AND g.period_start >= e.ledger_start_date
$$;

-- ── Access (0043's pattern) ────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
  f RECORD;
BEGIN
  FOREACH t IN ARRAY ARRAY['gl_close_settings', 'gl_close_contra_accounts', 'gl_close_acks', 'gl_close_notes', 'gl_close_signoffs', 'gl_recurring_templates', 'gl_recurring_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('REVOKE TRIGGER, TRUNCATE, REFERENCES ON %I FROM service_role', t);
    IF t <> 'gl_close_contra_accounts' THEN
      EXECUTE format('REVOKE DELETE ON %I FROM service_role', t);
    END IF;
    IF t IN ('gl_close_acks', 'gl_close_notes', 'gl_close_signoffs') THEN
      EXECUTE format('REVOKE UPDATE ON %I FROM service_role', t);
    END IF;
    IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
      EXECUTE format('REVOKE MAINTAIN ON %I FROM service_role', t);
    END IF;
  END LOOP;
  FOR f IN
    SELECT p.oid::regprocedure::text AS sig FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND (p.proname LIKE 'gl\_close\_%' OR p.proname IN ('gl_recurring_amount', 'gl_recurring_due', 'gl_post_recurring_entries', 'gl_void_recurring_entry',
            'gl_verify_doc_recurring_entry', 'gl_guard_recurring_template', 'gl_guard_recurring_entry', 'gl_assert_recurring_posted', 'gl_guard_close_settings', 'gl_guard_close_input'))
  LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f.sig || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f.sig || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE gl_close_signoffs IS 'One row per company and month closed: every check, the trial balance and notes as signed. Built by its own trigger; immutable.';
COMMENT ON TABLE gl_close_settings IS 'Month-end close per company. From adopted_from on, a month can be locked only by signing its close.';
COMMENT ON TABLE gl_recurring_templates IS 'Recurring month-end entries: one debit and one credit account, a monthly amount, an end month and a total cap.';
