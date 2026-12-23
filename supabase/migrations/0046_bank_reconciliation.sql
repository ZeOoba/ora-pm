-- 0046: bank accounts, statement lines, matching and reconciliation.
--
-- Money rules, enforced in the database (direct service_role SQL included):
--   K1. A bank account is one asset account of one company, used by no other bank account and by no
--       tenant-side role. Only the last four digits of its number are stored, anywhere: long digit
--       runs are refused in names, file names, descriptions, and the bank's own line id is a hash.
--   K2. A statement line (bank_transactions) never changes. It can be removed (kept, marked) while it
--       is unmatched and not in a frozen reconciliation. Identical lines on one day are told apart by
--       occurrence, UNIQUE per account, so two imports at once cannot both add the same line.
--   K3. A match ties statement lines to ledger lines on that bank's own account (or to checks and
--       deposits outstanding at the start), and commits only when the two sides are equal to the cent
--       and one side is a single line. A line is in at most one live match.
--   K4. bank_items are the ledger entries made FROM a statement line: moving tenant payments out of
--       Undeposited Funds, or posting a fee, interest, loan payment or owner transfer. Entry, document
--       and match commit together or not at all; gl_verify_doc_bank_item recomputes every line.
--       A payment is deposited once: the amounts taken from a ledger line never exceed that line.
--   K5. Control accounts kept by another module (receivables, prepaid rent, security deposits, payables)
--       cannot be posted from a bank line; record the payment or bill, then match it.
--   K6. A reconciliation freezes only when opening balance + lines = closing balance, every line
--       through its date is matched, and book balance - outstanding items = closing balance. Frozen, it
--       and its lines cannot change. It reopens only with a reason, latest first, while its month is
--       unlocked. Every freeze and reopen is logged.
--   K7. Every writer holds the bank_accounts row FOR UPDATE at READ COMMITTED, so an import, a match and
--       a freeze on one account happen one at a time.
--   K8. Every writer first takes the company's gl_entities row FOR SHARE, and every table close_check_bank
--       reads carries a foreign key to it, so nothing here changes while a month-end close is being signed.
--
-- ORDERING: requires 0023, 0025, 0027-0029, 0032, 0044. Independent of 0045. Re-runnable.

-- ── Tables ─────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bank_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  account_id UUID NOT NULL,
  name TEXT NOT NULL CONSTRAINT bank_accounts_name_check CHECK (btrim(name) <> '' AND name !~ '[0-9]{5,}'),
  last4 TEXT NOT NULL CONSTRAINT bank_accounts_last4_check CHECK (last4 ~ '^[0-9]{4}$'),
  -- The statement balance at the end of opening_date, the day before the first line we import.
  opening_date DATE NOT NULL,
  opening_balance_cents BIGINT NOT NULL,
  -- The CSV layout a person last confirmed: {signature, mapping}.
  csv_layout JSONB,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL CONSTRAINT bank_accounts_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT bank_accounts_account_once UNIQUE (account_id),
  CONSTRAINT bank_accounts_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);
CREATE INDEX IF NOT EXISTS bank_accounts_entity_idx ON bank_accounts (entity_id);

-- Checks and deposits still outstanding at opening_date: they are inside the opening book balance.
CREATE TABLE IF NOT EXISTS bank_opening_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),  -- set by trigger from the bank account (K8)
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  item_date DATE NOT NULL,
  description TEXT NOT NULL CONSTRAINT bank_opening_items_text CHECK (btrim(description) <> '' AND description !~ '[0-9]{8,}'),
  check_number TEXT CONSTRAINT bank_opening_items_check_no CHECK (check_number ~ '^[1-9][0-9]{0,6}$'),
  amount_cents BIGINT NOT NULL CONSTRAINT bank_opening_items_nonzero CHECK (amount_cents <> 0),
  created_by TEXT NOT NULL CONSTRAINT bank_opening_items_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bank_opening_items_account_idx ON bank_opening_items (bank_account_id);

CREATE TABLE IF NOT EXISTS bank_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  file_name TEXT NOT NULL CONSTRAINT bank_imports_file_check CHECK (btrim(file_name) <> '' AND file_name !~ '[0-9]{8,}'),
  file_format TEXT NOT NULL CONSTRAINT bank_imports_format_check CHECK (file_format IN ('csv', 'ofx')),
  file_sha256 TEXT NOT NULL CONSTRAINT bank_imports_sha_check CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  line_count INTEGER NOT NULL,
  ending_balance_cents BIGINT,
  ending_balance_date DATE,
  imported_by TEXT NOT NULL CONSTRAINT bank_imports_by_nonempty CHECK (btrim(imported_by) <> ''),
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT bank_imports_ending_pair CHECK ((ending_balance_cents IS NULL) = (ending_balance_date IS NULL))
);
CREATE INDEX IF NOT EXISTS bank_imports_account_idx ON bank_imports (bank_account_id, imported_at);

CREATE TABLE IF NOT EXISTS bank_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),  -- set by trigger from the bank account (K8)
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  import_id UUID NOT NULL REFERENCES bank_imports(id),
  posted_date DATE NOT NULL,
  -- Money in is positive, money out is negative.
  amount_cents BIGINT NOT NULL CONSTRAINT bank_transactions_nonzero CHECK (amount_cents <> 0),
  description TEXT NOT NULL CONSTRAINT bank_transactions_text CHECK (btrim(description) <> '' AND description !~ '[0-9]{8,}'),
  check_number TEXT CONSTRAINT bank_transactions_check_no CHECK (check_number ~ '^[1-9][0-9]{0,6}$'),
  -- Hash of the bank's own line id (OFX FITID); the raw id can contain the account number.
  bank_ref TEXT CONSTRAINT bank_transactions_ref_check CHECK (bank_ref ~ '^[0-9a-f]{32}$'),
  occurrence INTEGER NOT NULL DEFAULT 1 CONSTRAINT bank_transactions_occurrence_check CHECK (occurrence > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  removed_at TIMESTAMPTZ,
  removed_by TEXT,
  removed_reason TEXT,
  CONSTRAINT bank_transactions_removed CHECK (
    (removed_at IS NULL AND removed_by IS NULL AND removed_reason IS NULL)
    OR (removed_at IS NOT NULL AND coalesce(btrim(removed_by), '') <> '' AND coalesce(btrim(removed_reason), '') <> ''))
);
CREATE UNIQUE INDEX IF NOT EXISTS bank_transactions_once ON bank_transactions
  (bank_account_id, posted_date, amount_cents, description, (coalesce(check_number, '')), (coalesce(bank_ref, '')), occurrence) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS bank_transactions_date_idx ON bank_transactions (bank_account_id, posted_date);
CREATE INDEX IF NOT EXISTS bank_transactions_import_idx ON bank_transactions (import_id);

CREATE TABLE IF NOT EXISTS bank_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  bank_transaction_id UUID NOT NULL REFERENCES bank_transactions(id),
  kind TEXT NOT NULL CONSTRAINT bank_items_kind_check CHECK (kind IN ('deposit', 'posting')),
  entry_date DATE NOT NULL,
  memo TEXT NOT NULL CONSTRAINT bank_items_memo_nonempty CHECK (btrim(memo) <> '' AND memo !~ '[0-9]{8,}'),
  amount_cents BIGINT NOT NULL,
  posted_by TEXT NOT NULL CONSTRAINT bank_items_by_nonempty CHECK (btrim(posted_by) <> ''),
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_txid BIGINT,
  voided_at TIMESTAMPTZ,
  void_date DATE,
  CONSTRAINT bank_items_void_pair CHECK ((voided_at IS NULL) = (void_date IS NULL))
);
CREATE INDEX IF NOT EXISTS bank_items_txn_idx ON bank_items (bank_transaction_id);

-- The other side of the entry. Debits are positive, credits negative.
CREATE TABLE IF NOT EXISTS bank_item_lines (
  item_id UUID NOT NULL REFERENCES bank_items(id),
  line_no INTEGER NOT NULL CONSTRAINT bank_item_lines_no_check CHECK (line_no > 0),
  account_id UUID NOT NULL REFERENCES gl_accounts(id),
  net_cents BIGINT NOT NULL CONSTRAINT bank_item_lines_nonzero CHECK (net_cents <> 0),
  memo TEXT CONSTRAINT bank_item_lines_memo_check CHECK (memo !~ '[0-9]{8,}'),
  PRIMARY KEY (item_id, line_no)
);

-- The Undeposited Funds lines a deposit moved (or, negative, a returned payment took back).
CREATE TABLE IF NOT EXISTS bank_item_sources (
  item_id UUID NOT NULL REFERENCES bank_items(id),
  journal_line_id UUID NOT NULL,  -- gl_journal_lines.id (checked by trigger; journal lines are never deleted)
  amount_cents BIGINT NOT NULL CONSTRAINT bank_item_sources_nonzero CHECK (amount_cents <> 0),
  live BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (item_id, journal_line_id)
);
CREATE INDEX IF NOT EXISTS bank_item_sources_line_idx ON bank_item_sources (journal_line_id) WHERE live;

CREATE TABLE IF NOT EXISTS bank_matches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),  -- set by trigger from the bank account (K8)
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  -- ledger: existing ledger lines. deposit / posting: made from the bank line (item_id).
  -- offset: ledger lines that cancel each other and will never reach the bank.
  kind TEXT NOT NULL CONSTRAINT bank_matches_kind_check CHECK (kind IN ('ledger', 'deposit', 'posting', 'offset')),
  item_id UUID UNIQUE REFERENCES bank_items(id),
  automatic BOOLEAN NOT NULL DEFAULT FALSE,
  confidence INTEGER CONSTRAINT bank_matches_confidence_check CHECK (confidence BETWEEN 0 AND 100),
  reason TEXT,
  matched_by TEXT NOT NULL CONSTRAINT bank_matches_by_nonempty CHECK (btrim(matched_by) <> ''),
  matched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_txid BIGINT,
  undone_at TIMESTAMPTZ,
  undone_by TEXT,
  undone_reason TEXT,
  CONSTRAINT bank_matches_item_pair CHECK ((kind IN ('deposit', 'posting')) = (item_id IS NOT NULL)),
  CONSTRAINT bank_matches_undone CHECK (
    (undone_at IS NULL AND undone_by IS NULL AND undone_reason IS NULL)
    OR (undone_at IS NOT NULL AND coalesce(btrim(undone_by), '') <> '' AND coalesce(btrim(undone_reason), '') <> ''))
);
CREATE INDEX IF NOT EXISTS bank_matches_account_idx ON bank_matches (bank_account_id);

CREATE TABLE IF NOT EXISTS bank_match_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),  -- set by trigger from the bank account (K8)
  match_id UUID NOT NULL REFERENCES bank_matches(id),
  bank_transaction_id UUID REFERENCES bank_transactions(id),
  journal_line_id UUID,  -- gl_journal_lines.id (checked by trigger; journal lines are never deleted)
  opening_item_id UUID REFERENCES bank_opening_items(id),
  live BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT bank_match_lines_one CHECK (num_nonnulls(bank_transaction_id, journal_line_id, opening_item_id) = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS bank_match_lines_txn_once ON bank_match_lines (bank_transaction_id) WHERE live AND bank_transaction_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bank_match_lines_ledger_once ON bank_match_lines (journal_line_id) WHERE live AND journal_line_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bank_match_lines_opening_once ON bank_match_lines (opening_item_id) WHERE live AND opening_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bank_match_lines_match_idx ON bank_match_lines (match_id);

-- Saved suggestions for lines with no ledger counterpart. A rule never posts by itself.
CREATE TABLE IF NOT EXISTS bank_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  name TEXT NOT NULL CONSTRAINT bank_rules_name_nonempty CHECK (btrim(name) <> '' AND name !~ '[0-9]{8,}'),
  match_text TEXT NOT NULL CONSTRAINT bank_rules_text_check CHECK (length(btrim(match_text)) >= 3 AND match_text !~ '[0-9]{8,}'),
  direction TEXT NOT NULL CONSTRAINT bank_rules_direction_check CHECK (direction IN ('in', 'out')),
  memo TEXT NOT NULL CONSTRAINT bank_rules_memo_nonempty CHECK (btrim(memo) <> '' AND memo !~ '[0-9]{8,}'),
  lines JSONB NOT NULL CONSTRAINT bank_rules_lines_check CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bank_rules_account_idx ON bank_rules (bank_account_id);

CREATE TABLE IF NOT EXISTS bank_reconciliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),  -- set by trigger from the bank account (K8)
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  statement_date DATE NOT NULL,
  closing_balance_cents BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CONSTRAINT bank_reconciliations_status_check CHECK (status IN ('open', 'frozen')),
  saved_by TEXT NOT NULL CONSTRAINT bank_reconciliations_by_nonempty CHECK (btrim(saved_by) <> ''),
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Set by the database when it freezes.
  frozen_by TEXT,
  frozen_at TIMESTAMPTZ,
  opening_balance_cents BIGINT,
  book_balance_cents BIGINT,
  snapshot JSONB,
  reopened_by TEXT,
  reopen_reason TEXT,
  CONSTRAINT bank_reconciliations_date_once UNIQUE (bank_account_id, statement_date)
);
CREATE TABLE IF NOT EXISTS bank_reconciliation_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_id UUID NOT NULL REFERENCES bank_reconciliations(id),
  action TEXT NOT NULL CONSTRAINT bank_reconciliation_log_action CHECK (action IN ('frozen', 'reopened')),
  acted_by TEXT NOT NULL,
  reason TEXT,
  snapshot JSONB,
  acted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bank_reconciliation_log_idx ON bank_reconciliation_log (reconciliation_id);

-- ── K7 ─────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION bank_lock_account(p_bank_account_id UUID) RETURNS bank_accounts
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v bank_accounts%ROWTYPE;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: change bank records only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  -- K8, before the account row, in the order every other writer takes them.
  PERFORM 1 FROM gl_entities WHERE id = (SELECT entity_id FROM bank_accounts WHERE id = p_bank_account_id) FOR SHARE;
  SELECT * INTO v FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: bank account not found' USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v;
END;
$$;

-- The latest frozen statement date, or NULL.
CREATE OR REPLACE FUNCTION bank_frozen_through(p_bank_account_id UUID) RETURNS DATE
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT max(statement_date) FROM bank_reconciliations WHERE bank_account_id = p_bank_account_id AND status = 'frozen' $$;

-- ── K1: accounts and opening items ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION bank_guard_account() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_type TEXT;
  v_start DATE;
BEGIN
  PERFORM 1 FROM gl_entities WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.entity_id ELSE NEW.entity_id END FOR SHARE;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM bank_imports WHERE bank_account_id = OLD.id) OR EXISTS (SELECT 1 FROM bank_reconciliations WHERE bank_account_id = OLD.id) THEN
      RAISE EXCEPTION 'gl: this bank account has statements; make it inactive instead' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'gl: change bank records only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.id <> OLD.id OR NEW.entity_id <> OLD.entity_id THEN
      RAISE EXCEPTION 'gl: a bank account cannot move to another company' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.account_id <> OLD.account_id AND EXISTS (SELECT 1 FROM bank_imports WHERE bank_account_id = OLD.id) THEN
      RAISE EXCEPTION 'gl: this bank account has statements; its ledger account cannot change' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.opening_date <> OLD.opening_date OR NEW.opening_balance_cents <> OLD.opening_balance_cents THEN
      IF bank_frozen_through(OLD.id) IS NOT NULL THEN
        RAISE EXCEPTION 'gl: a statement is reconciled; the starting balance cannot change' USING ERRCODE = 'restrict_violation';
      END IF;
      IF NEW.opening_date <> OLD.opening_date AND (
           EXISTS (SELECT 1 FROM bank_transactions WHERE bank_account_id = OLD.id AND removed_at IS NULL)
        OR EXISTS (SELECT 1 FROM bank_matches WHERE bank_account_id = OLD.id AND undone_at IS NULL)
        OR EXISTS (SELECT 1 FROM bank_reconciliations WHERE bank_account_id = OLD.id)
        OR EXISTS (SELECT 1 FROM bank_opening_items WHERE bank_account_id = OLD.id AND item_date > NEW.opening_date)) THEN
        RAISE EXCEPTION 'gl: statement lines are already imported; the starting date cannot change' USING ERRCODE = 'restrict_violation';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.account_id = OLD.account_id AND NEW.opening_date = OLD.opening_date THEN
    RETURN NEW;
  END IF;
  SELECT account_type INTO v_type FROM gl_accounts WHERE id = NEW.account_id AND entity_id = NEW.entity_id;
  IF v_type IS DISTINCT FROM 'asset' THEN
    RAISE EXCEPTION 'gl: a bank account needs an asset account from this company''s chart' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM gl_ar_accounts WHERE entity_id = NEW.entity_id AND account_id = NEW.account_id AND role IN ('ar', 'undeposited_funds'))
     OR EXISTS (SELECT 1 FROM gl_account_roles WHERE entity_id = NEW.entity_id AND account_id = NEW.account_id) THEN
    RAISE EXCEPTION 'gl: that account is used for something other than bank money; choose the checking or savings account' USING ERRCODE = 'check_violation';
  END IF;
  SELECT ledger_start_date INTO v_start FROM gl_entities WHERE id = NEW.entity_id;
  IF v_start IS NULL THEN
    RAISE EXCEPTION 'gl: set this company''s ledger start date (Opening balances) before adding a bank account' USING ERRCODE = 'check_violation';
  END IF;
  IF (TG_OP = 'INSERT' OR NEW.opening_date <> OLD.opening_date) AND (NEW.opening_date < v_start - 1 OR NEW.opening_date > gl_today()) THEN
    RAISE EXCEPTION 'gl: the starting statement date must be from % to today', v_start - 1 USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_accounts_guard ON bank_accounts;
CREATE TRIGGER bank_accounts_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_accounts FOR EACH ROW EXECUTE FUNCTION bank_guard_account();

CREATE OR REPLACE FUNCTION bank_guard_opening_item() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct bank_accounts%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'gl: remove the starting item and add it again' USING ERRCODE = 'restrict_violation';
  END IF;
  v_acct := bank_lock_account(CASE WHEN TG_OP = 'DELETE' THEN OLD.bank_account_id ELSE NEW.bank_account_id END);
  IF bank_frozen_through(v_acct.id) IS NOT NULL THEN
    RAISE EXCEPTION 'gl: a statement is reconciled; items outstanding at the start cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM bank_match_lines WHERE opening_item_id = OLD.id) THEN
      RAISE EXCEPTION 'gl: this starting item has been matched and cannot be removed' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.item_date > v_acct.opening_date THEN
    RAISE EXCEPTION 'gl: an item outstanding at the start is dated on or before %', v_acct.opening_date USING ERRCODE = 'check_violation';
  END IF;
  NEW.entity_id := v_acct.entity_id;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_opening_items_guard ON bank_opening_items;
CREATE TRIGGER bank_opening_items_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_opening_items FOR EACH ROW EXECUTE FUNCTION bank_guard_opening_item();

-- ── K2: statement lines ────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION bank_guard_transaction() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct bank_accounts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: statement lines are kept; remove the import instead' USING ERRCODE = 'restrict_violation';
  END IF;
  v_acct := bank_lock_account(NEW.bank_account_id);
  IF NEW.posted_date <= bank_frozen_through(v_acct.id) THEN
    RAISE EXCEPTION 'gl: % is in a reconciled statement; reopen that reconciliation first', NEW.posted_date USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL THEN
      RAISE EXCEPTION 'gl: a new statement line cannot already be removed' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.posted_date <= v_acct.opening_date OR NEW.posted_date > gl_today() THEN
      RAISE EXCEPTION 'gl: statement lines are dated after % and not in the future (got %)', v_acct.opening_date, NEW.posted_date USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM bank_imports WHERE id = NEW.import_id AND bank_account_id = NEW.bank_account_id) THEN
      RAISE EXCEPTION 'gl: that import belongs to another bank account' USING ERRCODE = 'check_violation';
    END IF;
    NEW.entity_id := v_acct.entity_id;
    RETURN NEW;
  END IF;
  IF OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL
     OR (NEW.id, NEW.entity_id, NEW.bank_account_id, NEW.import_id, NEW.posted_date, NEW.amount_cents, NEW.description, NEW.check_number, NEW.bank_ref, NEW.occurrence, NEW.created_at)
        IS DISTINCT FROM
        (OLD.id, OLD.entity_id, OLD.bank_account_id, OLD.import_id, OLD.posted_date, OLD.amount_cents, OLD.description, OLD.check_number, OLD.bank_ref, OLD.occurrence, OLD.created_at) THEN
    RAISE EXCEPTION 'gl: a statement line cannot be edited' USING ERRCODE = 'restrict_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM bank_match_lines WHERE bank_transaction_id = OLD.id AND live) THEN
    RAISE EXCEPTION 'gl: the % line for % is matched; undo its match before removing it', OLD.posted_date, (OLD.amount_cents / 100.0)::numeric(18, 2) USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.removed_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_transactions_guard ON bank_transactions;
CREATE TRIGGER bank_transactions_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_transactions FOR EACH ROW EXECUTE FUNCTION bank_guard_transaction();

-- ── K4, K5: entries made from a bank line ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION bank_undeposited_account(p_entity_id UUID) RETURNS UUID
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT account_id FROM gl_ar_accounts WHERE entity_id = p_entity_id AND role = 'undeposited_funds' $$;

-- A security deposit applied to rent (0047) passes through Undeposited Funds without touching a bank: a
-- payments row keyed 'deposit-apply:<deposit event>' puts it in, and the deposit's own entry takes it out.
-- Neither side is ever part of a bank deposit.
CREATE OR REPLACE FUNCTION bank_never_deposited(p_entry_id UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM gl_ar_postings x JOIN payments p ON p.id = x.source_id WHERE x.entry_id = p_entry_id AND x.kind LIKE 'payment%' AND p.idempotency_key LIKE 'deposit-apply:%')
      OR EXISTS (SELECT 1 FROM gl_ar_cash_entries c JOIN gl_ar_cash_events v ON v.id = c.event_id JOIN payments p ON p.id = v.source_id
                  WHERE c.entry_id = p_entry_id AND v.kind LIKE 'payment%' AND p.idempotency_key LIKE 'deposit-apply:%')
      OR EXISTS (SELECT 1 FROM gl_document_postings d JOIN payments p ON p.idempotency_key = 'deposit-apply:' || d.doc_id::text
                  WHERE d.entry_id = p_entry_id AND d.doc_type = 'deposit_event')
$$;

CREATE OR REPLACE FUNCTION bank_guard_item() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct bank_accounts%ROWTYPE;
  v_txn bank_transactions%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: posted bank items are kept; undo the match instead' USING ERRCODE = 'restrict_violation';
  END IF;
  v_acct := bank_lock_account(NEW.bank_account_id);
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO v_txn FROM bank_transactions WHERE id = NEW.bank_transaction_id;
    IF v_txn.bank_account_id IS DISTINCT FROM NEW.bank_account_id OR v_acct.entity_id <> NEW.entity_id OR NEW.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'gl: that statement line belongs to another bank account' USING ERRCODE = 'check_violation';
    END IF;
    NEW.amount_cents := v_txn.amount_cents;
    -- A line in a locked month posts on the first day of the next open month.
    NEW.entry_date := gl_first_open_date(NEW.entity_id, v_txn.posted_date);
    NEW.posted_at := now();
    NEW.created_txid := pg_current_xact_id()::text::bigint;
    RETURN NEW;
  END IF;
  IF OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
     OR (NEW.id, NEW.entity_id, NEW.bank_account_id, NEW.bank_transaction_id, NEW.kind, NEW.entry_date, NEW.memo, NEW.amount_cents, NEW.posted_by, NEW.posted_at, NEW.created_txid)
        IS DISTINCT FROM
        (OLD.id, OLD.entity_id, OLD.bank_account_id, OLD.bank_transaction_id, OLD.kind, OLD.entry_date, OLD.memo, OLD.amount_cents, OLD.posted_by, OLD.posted_at, OLD.created_txid) THEN
    RAISE EXCEPTION 'gl: a posted bank item cannot be edited; undo the match and post it again' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.voided_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_items_guard ON bank_items;
CREATE TRIGGER bank_items_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_items FOR EACH ROW EXECUTE FUNCTION bank_guard_item();

CREATE OR REPLACE FUNCTION bank_guard_item_part() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item bank_items%ROWTYPE;
  v_role TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'bank_item_sources' THEN
    IF OLD.live AND NOT NEW.live AND NEW.item_id = OLD.item_id AND NEW.journal_line_id = OLD.journal_line_id AND NEW.amount_cents = OLD.amount_cents THEN
      RETURN NEW;  -- released with its item (checked at commit)
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'gl: a posted bank item cannot be edited; undo the match and post it again' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT * INTO v_item FROM bank_items WHERE id = NEW.item_id;
  IF v_item.created_txid IS DISTINCT FROM pg_current_xact_id()::text::bigint THEN
    RAISE EXCEPTION 'gl: a posted bank item cannot be edited; undo the match and post it again' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_TABLE_NAME = 'bank_item_sources' THEN
    IF NOT NEW.live THEN
      RAISE EXCEPTION 'gl: a deposit starts with its payments attached' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM gl_journal_lines WHERE id = NEW.journal_line_id) THEN
      RAISE EXCEPTION 'gl: ledger line not found' USING ERRCODE = 'no_data_found';
    END IF;
    -- Two bank accounts of one company share Undeposited Funds: one deposit at a time per company.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bank_undeposited:' || v_item.entity_id::text, 0));
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_accounts WHERE id = NEW.account_id AND entity_id = v_item.entity_id) THEN
    RAISE EXCEPTION 'gl: choose an account from this company''s chart' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.account_id = (SELECT account_id FROM bank_accounts WHERE id = v_item.bank_account_id) THEN
    RAISE EXCEPTION 'gl: the other side of a bank line cannot be the same bank account' USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.role INTO v_role FROM (
    SELECT role FROM gl_ar_accounts WHERE entity_id = v_item.entity_id AND account_id = NEW.account_id AND role IN ('ar', 'undeposited_funds', 'prepaid_rent', 'security_deposit')
    UNION ALL
    SELECT role FROM gl_account_roles WHERE entity_id = v_item.entity_id AND account_id = NEW.account_id AND role IN ('accounts_payable', 'deposits_held')) x LIMIT 1;
  IF v_role IS NOT NULL THEN
    RAISE EXCEPTION 'gl: % is kept by its own page. Record this under %, then match the bank line to it',
      (SELECT qb_name FROM gl_accounts WHERE id = NEW.account_id),
      CASE WHEN v_role IN ('security_deposit', 'deposits_held') THEN 'Books, Security deposits' WHEN v_role = 'accounts_payable' THEN 'Bills' ELSE 'Payments' END
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_item_lines_guard ON bank_item_lines;
CREATE TRIGGER bank_item_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_item_lines FOR EACH ROW EXECUTE FUNCTION bank_guard_item_part();
DROP TRIGGER IF EXISTS bank_item_sources_guard ON bank_item_sources;
CREATE TRIGGER bank_item_sources_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_item_sources FOR EACH ROW EXECUTE FUNCTION bank_guard_item_part();

-- The entry an item must post: bank line, Undeposited Funds, then the chosen accounts.
CREATE OR REPLACE FUNCTION bank_item_expected(p_item_id UUID) RETURNS TABLE (line_no INTEGER, account_id UUID, net_cents BIGINT, memo TEXT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT 1, a.account_id, t.amount_cents, NULL::text
    FROM bank_items i JOIN bank_accounts a ON a.id = i.bank_account_id JOIN bank_transactions t ON t.id = i.bank_transaction_id WHERE i.id = p_item_id
  UNION ALL
  SELECT 2, bank_undeposited_account(i.entity_id), -s.total, NULL::text
    FROM bank_items i, LATERAL (SELECT sum(amount_cents)::bigint AS total, count(*) AS n FROM bank_item_sources WHERE item_id = i.id) s
   WHERE i.id = p_item_id AND s.n > 0 AND s.total <> 0
  UNION ALL
  SELECT 100 + l.line_no, l.account_id, l.net_cents, l.memo FROM bank_item_lines l WHERE l.item_id = p_item_id
$$;

CREATE OR REPLACE FUNCTION gl_verify_doc_bank_item(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post gl_document_postings%ROWTYPE;
  v_item bank_items%ROWTYPE;
  v_date DATE;
BEGIN
  SELECT * INTO v_post FROM gl_document_postings WHERE id = p_posting_id;
  SELECT * INTO v_item FROM bank_items WHERE id = v_post.doc_id;
  IF NOT FOUND OR v_item.entity_id <> v_post.entity_id THEN
    RAISE EXCEPTION 'gl: a bank item posting has no matching bank item' USING ERRCODE = 'check_violation';
  END IF;
  SELECT entry_date INTO v_date FROM gl_journal_entries WHERE id = v_post.entry_id;
  IF v_post.reverses_posting_id IS NOT NULL THEN
    IF v_post.event <> 'void' OR v_item.voided_at IS NULL OR v_item.void_date <> v_date THEN
      RAISE EXCEPTION 'gl: undo the bank match to void this entry' USING ERRCODE = 'check_violation';
    END IF;
    RETURN;  -- 0023 checks that a reversal mirrors its entry line by line
  END IF;
  IF v_post.event <> 'post' OR v_date <> v_item.entry_date THEN
    RAISE EXCEPTION 'gl: the entry for this bank line must be dated %', v_item.entry_date USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    (SELECT x.account_id, x.net_cents FROM bank_item_expected(v_item.id) x
     EXCEPT ALL SELECT l.account_id, l.debit_cents - l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = v_post.entry_id)
    UNION ALL
    (SELECT l.account_id, l.debit_cents - l.credit_cents FROM gl_journal_lines l WHERE l.entry_id = v_post.entry_id
     EXCEPT ALL SELECT x.account_id, x.net_cents FROM bank_item_expected(v_item.id) x)) THEN
    RAISE EXCEPTION 'gl: the entry does not match the bank line it came from' USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION bank_check_item(p_item_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item bank_items%ROWTYPE;
  v_n INTEGER;
  r RECORD;
BEGIN
  SELECT * INTO v_item FROM bank_items WHERE id = p_item_id;
  SELECT count(*) INTO v_n FROM bank_item_sources WHERE item_id = p_item_id;
  IF (v_item.kind = 'deposit') <> (v_n > 0) THEN
    RAISE EXCEPTION 'gl: a deposit lists its payments; any other bank item lists none' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'bank_item' AND doc_id = p_item_id AND event = 'post') THEN
    RAISE EXCEPTION 'gl: a bank item must post to the ledger' USING ERRCODE = 'check_violation';
  END IF;
  IF (v_item.voided_at IS NOT NULL) <> EXISTS (SELECT 1 FROM gl_document_postings WHERE doc_type = 'bank_item' AND doc_id = p_item_id AND event = 'void')
     OR (v_item.voided_at IS NULL) <> EXISTS (SELECT 1 FROM bank_matches WHERE item_id = p_item_id AND undone_at IS NULL)
     OR EXISTS (SELECT 1 FROM bank_item_sources WHERE item_id = p_item_id AND live <> (v_item.voided_at IS NULL)) THEN
    RAISE EXCEPTION 'gl: a bank item, its entry and its match are undone together' USING ERRCODE = 'check_violation';
  END IF;
  -- Each source is a line on Undeposited Funds that no deposit made, used at most once in total.
  FOR r IN
    SELECT s.journal_line_id, l.account_id, l.entity_id, e.source, l.debit_cents - l.credit_cents AS net,
           (SELECT coalesce(sum(o.amount_cents), 0) FROM bank_item_sources o WHERE o.journal_line_id = s.journal_line_id AND o.live) AS used,
           s.amount_cents, EXISTS (SELECT 1 FROM gl_document_postings p WHERE p.entry_id = l.entry_id AND p.doc_type = 'bank_item') OR bank_never_deposited(l.entry_id) AS own
      FROM bank_item_sources s JOIN gl_journal_lines l ON l.id = s.journal_line_id JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE s.item_id = p_item_id AND s.live
  LOOP
    IF r.entity_id <> v_item.entity_id OR r.account_id IS DISTINCT FROM bank_undeposited_account(v_item.entity_id) OR r.own THEN
      RAISE EXCEPTION 'gl: only this company''s undeposited payments can go in a deposit' USING ERRCODE = 'check_violation';
    END IF;
    IF sign(r.amount_cents) <> sign(r.net) OR abs(r.used) > abs(r.net) THEN
      RAISE EXCEPTION 'gl: one of these payments is already in another deposit' USING ERRCODE = 'unique_violation';
    END IF;
    IF r.source <> 'opening_balance' AND r.amount_cents <> r.net THEN
      RAISE EXCEPTION 'gl: a payment is deposited in full, not in part' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END;
$$;

-- ── K3: matches ────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION bank_guard_match() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct bank_accounts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: matches are kept; undo the match instead' USING ERRCODE = 'restrict_violation';
  END IF;
  v_acct := bank_lock_account(NEW.bank_account_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.undone_at IS NOT NULL THEN
      RAISE EXCEPTION 'gl: a new match cannot already be undone' USING ERRCODE = 'check_violation';
    END IF;
    NEW.entity_id := v_acct.entity_id;
    NEW.matched_at := now();
    NEW.created_txid := pg_current_xact_id()::text::bigint;
    RETURN NEW;
  END IF;
  IF OLD.undone_at IS NOT NULL OR NEW.undone_at IS NULL
     OR (NEW.id, NEW.entity_id, NEW.bank_account_id, NEW.kind, NEW.item_id, NEW.automatic, NEW.confidence, NEW.reason, NEW.matched_by, NEW.matched_at, NEW.created_txid)
        IS DISTINCT FROM
        (OLD.id, OLD.entity_id, OLD.bank_account_id, OLD.kind, OLD.item_id, OLD.automatic, OLD.confidence, OLD.reason, OLD.matched_by, OLD.matched_at, OLD.created_txid) THEN
    RAISE EXCEPTION 'gl: a match cannot be edited; undo it and match again' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.undone_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_matches_guard ON bank_matches;
CREATE TRIGGER bank_matches_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_matches FOR EACH ROW EXECUTE FUNCTION bank_guard_match();

CREATE OR REPLACE FUNCTION bank_guard_match_line() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_match bank_matches%ROWTYPE;
  v_date DATE;
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (NOT OLD.live OR NEW.live
      OR (NEW.id, NEW.entity_id, NEW.match_id, NEW.bank_transaction_id, NEW.journal_line_id, NEW.opening_item_id)
         IS DISTINCT FROM (OLD.id, OLD.entity_id, OLD.match_id, OLD.bank_transaction_id, OLD.journal_line_id, OLD.opening_item_id))) THEN
    RAISE EXCEPTION 'gl: a match cannot be edited; undo it and match again' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT * INTO v_match FROM bank_matches WHERE id = NEW.match_id;
  PERFORM bank_lock_account(v_match.bank_account_id);
  IF TG_OP = 'INSERT' AND (NOT NEW.live OR v_match.created_txid IS DISTINCT FROM pg_current_xact_id()::text::bigint) THEN
    RAISE EXCEPTION 'gl: a match cannot be edited; undo it and match again' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.entity_id := v_match.entity_id;
  IF NEW.journal_line_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM gl_journal_lines WHERE id = NEW.journal_line_id) THEN
    RAISE EXCEPTION 'gl: ledger line not found' USING ERRCODE = 'no_data_found';
  END IF;
  -- K6: lines of a frozen statement stay as they were reconciled.
  IF NEW.bank_transaction_id IS NOT NULL THEN
    SELECT posted_date INTO v_date FROM bank_transactions WHERE id = NEW.bank_transaction_id;
    IF v_date <= bank_frozen_through(v_match.bank_account_id) THEN
      RAISE EXCEPTION 'gl: % is in a reconciled statement; reopen that reconciliation first', v_date USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_match_lines_guard ON bank_match_lines;
CREATE TRIGGER bank_match_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_match_lines FOR EACH ROW EXECUTE FUNCTION bank_guard_match_line();

CREATE OR REPLACE FUNCTION bank_check_match(p_match_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_m bank_matches%ROWTYPE;
  v_a bank_accounts%ROWTYPE;
  v_bank BIGINT; v_book BIGINT; v_open BIGINT;
  n_bank INTEGER; n_book INTEGER; n_open INTEGER;
  v_bad BOOLEAN;
BEGIN
  SELECT * INTO v_m FROM bank_matches WHERE id = p_match_id;
  IF EXISTS (SELECT 1 FROM bank_match_lines WHERE match_id = p_match_id AND live <> (v_m.undone_at IS NULL)) THEN
    RAISE EXCEPTION 'gl: a match and its lines are undone together' USING ERRCODE = 'check_violation';
  END IF;
  IF v_m.item_id IS NOT NULL THEN
    PERFORM bank_check_item(v_m.item_id);
  END IF;
  IF v_m.undone_at IS NOT NULL THEN
    RETURN;
  END IF;
  SELECT * INTO v_a FROM bank_accounts WHERE id = v_m.bank_account_id;
  SELECT count(*), coalesce(sum(t.amount_cents), 0), coalesce(bool_or(t.bank_account_id <> v_a.id OR t.removed_at IS NOT NULL), FALSE)
    INTO n_bank, v_bank, v_bad FROM bank_match_lines x JOIN bank_transactions t ON t.id = x.bank_transaction_id WHERE x.match_id = p_match_id;
  IF v_bad THEN
    RAISE EXCEPTION 'gl: a match uses statement lines of its own bank account only' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), coalesce(sum(l.debit_cents - l.credit_cents), 0), coalesce(bool_or(l.account_id <> v_a.account_id OR e.entry_date <= v_a.opening_date), FALSE)
    INTO n_book, v_book, v_bad FROM bank_match_lines x JOIN gl_journal_lines l ON l.id = x.journal_line_id JOIN gl_journal_entries e ON e.id = l.entry_id
   WHERE x.match_id = p_match_id;
  IF v_bad THEN
    RAISE EXCEPTION 'gl: a match uses ledger lines on its own bank account, dated after its starting balance' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), coalesce(sum(o.amount_cents), 0), coalesce(bool_or(o.bank_account_id <> v_a.id), FALSE)
    INTO n_open, v_open, v_bad FROM bank_match_lines x JOIN bank_opening_items o ON o.id = x.opening_item_id WHERE x.match_id = p_match_id;
  IF v_bad THEN
    RAISE EXCEPTION 'gl: that starting item belongs to another bank account' USING ERRCODE = 'check_violation';
  END IF;
  n_book := n_book + n_open;
  IF v_bank <> v_book + v_open THEN
    RAISE EXCEPTION 'gl: the bank side is % and the book side is %; they must be equal',
      (v_bank / 100.0)::numeric(18, 2), ((v_book + v_open) / 100.0)::numeric(18, 2) USING ERRCODE = 'check_violation';
  END IF;
  IF v_m.kind = 'offset' THEN
    IF n_bank <> 0 OR n_book < 2 THEN
      RAISE EXCEPTION 'gl: an offset cancels two or more ledger lines and uses no bank line' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF n_bank < 1 OR n_book < 1 OR (n_bank > 1 AND n_book > 1) THEN
    RAISE EXCEPTION 'gl: match one bank line to one or more ledger lines, or several bank lines to one ledger line' USING ERRCODE = 'check_violation';
  END IF;
  IF v_m.item_id IS NOT NULL AND (n_bank <> 1 OR n_book <> 1 OR NOT EXISTS (
       SELECT 1 FROM bank_items i
         JOIN gl_document_postings p ON p.doc_type = 'bank_item' AND p.doc_id = i.id AND p.event = 'post'
         JOIN gl_journal_lines l ON l.entry_id = p.entry_id
         JOIN bank_match_lines x ON x.match_id = p_match_id AND x.journal_line_id = l.id
         JOIN bank_match_lines y ON y.match_id = p_match_id AND y.bank_transaction_id = i.bank_transaction_id
        WHERE i.id = v_m.item_id AND i.bank_account_id = v_a.id AND i.kind = v_m.kind)) THEN
    RAISE EXCEPTION 'gl: a posted bank line matches its own entry' USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION bank_assert_match() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'bank_matches' THEN
    PERFORM bank_check_match(NEW.id);
  ELSIF TG_TABLE_NAME = 'bank_match_lines' THEN
    PERFORM bank_check_match(NEW.match_id);
  ELSIF TG_TABLE_NAME = 'bank_items' THEN
    PERFORM bank_check_item(NEW.id);
  ELSE
    PERFORM bank_check_item(NEW.item_id);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS bank_matches_verify ON bank_matches;
CREATE CONSTRAINT TRIGGER bank_matches_verify AFTER INSERT OR UPDATE ON bank_matches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank_assert_match();
DROP TRIGGER IF EXISTS bank_match_lines_verify ON bank_match_lines;
CREATE CONSTRAINT TRIGGER bank_match_lines_verify AFTER INSERT OR UPDATE ON bank_match_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank_assert_match();
DROP TRIGGER IF EXISTS bank_items_verify ON bank_items;
CREATE CONSTRAINT TRIGGER bank_items_verify AFTER INSERT OR UPDATE ON bank_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank_assert_match();
DROP TRIGGER IF EXISTS bank_item_sources_verify ON bank_item_sources;
CREATE CONSTRAINT TRIGGER bank_item_sources_verify AFTER INSERT OR UPDATE ON bank_item_sources DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank_assert_match();

-- ── Outstanding items and the reconciliation arithmetic ────────────────────────────────────────
-- Everything that separates the book balance from the statement balance at the end of p_as_of:
--   outstanding_check / deposit_in_transit  in the books by then, not at the bank by then
--   recorded_later                          at the bank by then, matched to an entry dated afterwards
--   unmatched_bank_line                     at the bank by then, not explained by any entry
-- An entry and its reversal, neither ever at the bank, cancel and are not listed.
CREATE OR REPLACE FUNCTION bank_outstanding(p_bank_account_id UUID, p_as_of DATE)
RETURNS TABLE (kind TEXT, ref_id UUID, item_date DATE, description TEXT, amount_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH a AS (
    SELECT * FROM bank_accounts WHERE id = p_bank_account_id
  ), jl AS (
    SELECT l.id, l.entry_id, l.line_no, e.entry_date, e.reverses_entry_id, coalesce(l.memo, e.memo) AS memo, l.debit_cents - l.credit_cents AS net, x.match_id
      FROM a JOIN gl_journal_lines l ON l.entity_id = a.entity_id AND l.account_id = a.account_id
      JOIN gl_journal_entries e ON e.id = l.entry_id
      LEFT JOIN bank_match_lines x ON x.journal_line_id = l.id AND x.live
     WHERE e.entry_date > a.opening_date AND e.entry_date <= p_as_of
  ), book AS (
    SELECT jl.id, jl.entry_date AS d, jl.memo, jl.net, jl.match_id FROM jl
     WHERE jl.match_id IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM jl o WHERE o.match_id IS NULL AND o.line_no = jl.line_no AND (o.reverses_entry_id = jl.entry_id OR o.entry_id = jl.reverses_entry_id))
    UNION ALL
    SELECT o.id, o.item_date, o.description, o.amount_cents, x.match_id
      FROM bank_opening_items o LEFT JOIN bank_match_lines x ON x.opening_item_id = o.id AND x.live
     WHERE o.bank_account_id = p_bank_account_id
  ), bank AS (
    SELECT t.id, t.posted_date AS d, t.description AS memo, t.amount_cents AS net, x.match_id
      FROM bank_transactions t LEFT JOIN bank_match_lines x ON x.bank_transaction_id = t.id AND x.live
     WHERE t.bank_account_id = p_bank_account_id AND t.removed_at IS NULL AND t.posted_date <= p_as_of
  ), m AS (
    SELECT s.match_id, sum(s.book_net) AS book_net, sum(s.bank_net) AS bank_net, sum(s.nb) AS n_book, sum(s.nk) AS n_bank,
           min(s.d) AS d, (array_agg(s.id ORDER BY s.id))[1] AS id, min(s.memo) AS memo,
           (SELECT k.kind FROM bank_matches k WHERE k.id = s.match_id) AS kind
      FROM (SELECT match_id, id, d, memo, net AS book_net, 0 AS bank_net, 1 AS nb, 0 AS nk FROM book WHERE match_id IS NOT NULL
            UNION ALL SELECT match_id, id, d, memo, 0, net, 0, 1 FROM bank WHERE match_id IS NOT NULL) s
     GROUP BY s.match_id
  )
  SELECT CASE WHEN b.net < 0 THEN 'outstanding_check' ELSE 'deposit_in_transit' END, b.id, b.d, b.memo, b.net::bigint
    FROM book b LEFT JOIN m ON m.match_id = b.match_id
   WHERE b.match_id IS NULL OR (m.n_bank = 0 AND NOT (m.kind = 'offset' AND m.book_net = 0))
  UNION ALL
  SELECT 'recorded_later', k.id, k.d, k.memo, k.net::bigint FROM bank k JOIN m ON m.match_id = k.match_id WHERE m.n_book = 0
  UNION ALL
  -- One side only partly through by this date (a check paid in two pieces across the month end).
  SELECT CASE WHEN sign(m.book_net - m.bank_net) = sign(m.book_net) THEN CASE WHEN m.book_net < 0 THEN 'outstanding_check' ELSE 'deposit_in_transit' END ELSE 'recorded_later' END,
         m.id, m.d, m.memo,
         (CASE WHEN sign(m.book_net - m.bank_net) = sign(m.book_net) THEN m.book_net - m.bank_net ELSE m.bank_net - m.book_net END)::bigint
    FROM m WHERE m.n_book > 0 AND m.n_bank > 0 AND m.book_net <> m.bank_net
  UNION ALL
  SELECT 'unmatched_bank_line', k.id, k.d, k.memo, k.net::bigint FROM bank k WHERE k.match_id IS NULL
$$;

-- One statement's arithmetic. unexplained_cents is NULL when no closing balance is given.
CREATE OR REPLACE FUNCTION bank_statement_summary(p_bank_account_id UUID, p_as_of DATE, p_closing_cents BIGINT)
RETURNS TABLE (previous_date DATE, opening_balance_cents BIGINT, money_in_cents BIGINT, money_out_cents BIGINT, line_count BIGINT,
               computed_closing_cents BIGINT, unmatched_count BIGINT, unmatched_cents BIGINT, book_balance_cents BIGINT,
               outstanding_checks_cents BIGINT, deposits_in_transit_cents BIGINT, recorded_later_cents BIGINT, starting_difference_cents BIGINT,
               unexplained_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH a AS (
    SELECT * FROM bank_accounts WHERE id = p_bank_account_id
  ), prev AS (
    SELECT coalesce(r.statement_date, a.opening_date) AS d, coalesce(r.closing_balance_cents, a.opening_balance_cents) AS bal
      FROM a LEFT JOIN LATERAL (SELECT statement_date, closing_balance_cents FROM bank_reconciliations
                                 WHERE bank_account_id = a.id AND status = 'frozen' AND statement_date < p_as_of ORDER BY statement_date DESC LIMIT 1) r ON TRUE
  ), t AS (
    SELECT coalesce(sum(amount_cents) FILTER (WHERE amount_cents > 0), 0)::bigint AS inn, coalesce(sum(amount_cents) FILTER (WHERE amount_cents < 0), 0)::bigint AS outt, count(*) AS n
      FROM bank_transactions, prev WHERE bank_account_id = p_bank_account_id AND removed_at IS NULL AND posted_date > prev.d AND posted_date <= p_as_of
  ), o AS (
    SELECT coalesce(sum(amount_cents) FILTER (WHERE kind = 'outstanding_check'), 0)::bigint AS chk,
           coalesce(sum(amount_cents) FILTER (WHERE kind = 'deposit_in_transit'), 0)::bigint AS dep,
           coalesce(sum(amount_cents) FILTER (WHERE kind = 'recorded_later'), 0)::bigint AS later,
           coalesce(sum(amount_cents) FILTER (WHERE kind = 'unmatched_bank_line'), 0)::bigint AS un,
           count(*) FILTER (WHERE kind = 'unmatched_bank_line') AS un_n
      FROM bank_outstanding(p_bank_account_id, p_as_of)
  ), b AS (
    SELECT gl_account_balance(a.entity_id, a.account_id, p_as_of) AS book,
           gl_account_balance(a.entity_id, a.account_id, a.opening_date) - a.opening_balance_cents
             - (SELECT coalesce(sum(amount_cents), 0)::bigint FROM bank_opening_items WHERE bank_account_id = a.id) AS start_diff
      FROM a
  )
  SELECT prev.d, prev.bal, t.inn, t.outt, t.n, prev.bal + t.inn + t.outt, o.un_n, o.un, b.book, o.chk, o.dep, o.later, b.start_diff,
         p_closing_cents - (b.book - o.chk - o.dep + o.later)
    FROM prev, t, o, b
$$;

-- For the month-end close: each bank account of a company at a month end.
-- reconciled = a frozen reconciliation exists for exactly that date and nothing is unexplained now.
CREATE OR REPLACE FUNCTION bank_month_end(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (bank_account_id UUID, name TEXT, last4 TEXT, account_id UUID, is_active BOOLEAN, reconciliation_id UUID, reconciled BOOLEAN,
               statement_balance_cents BIGINT, imported_balance_cents BIGINT, book_balance_cents BIGINT,
               outstanding_checks_cents BIGINT, deposits_in_transit_cents BIGINT, recorded_later_cents BIGINT,
               unmatched_count BIGINT, unmatched_cents BIGINT, unexplained_cents BIGINT, book_changed_since_frozen BOOLEAN, outstanding_items JSONB)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT a.id, a.name, a.last4, a.account_id, a.is_active, r.id,
         coalesce(r.status = 'frozen' AND s.unexplained_cents = 0 AND s.unmatched_count = 0, FALSE),
         r.closing_balance_cents, s.computed_closing_cents, s.book_balance_cents, s.outstanding_checks_cents, s.deposits_in_transit_cents,
         s.recorded_later_cents, s.unmatched_count, s.unmatched_cents, s.unexplained_cents,
         CASE WHEN r.status = 'frozen' THEN r.book_balance_cents <> s.book_balance_cents ELSE FALSE END,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', o.kind, 'ref_id', o.ref_id, 'date', o.item_date, 'description', o.description, 'amount_cents', o.amount_cents)
                                    ORDER BY o.kind, o.item_date, o.ref_id), '[]'::jsonb) FROM bank_outstanding(a.id, p_month_end) o)
    FROM bank_accounts a
    LEFT JOIN bank_reconciliations r ON r.bank_account_id = a.id AND r.statement_date = p_month_end
    CROSS JOIN LATERAL bank_statement_summary(a.id, p_month_end, r.closing_balance_cents) s
   WHERE a.entity_id = p_entity_id AND a.opening_date < p_month_end
   ORDER BY a.name, a.id
$$;

-- The close's yes/no (BUILDER contract). difference_cents adds up absolute differences, so an error in
-- one account never hides an opposite error in another; NULL when a balance is still unknown.
CREATE OR REPLACE FUNCTION close_check_bank(p_entity_id UUID, p_month_end DATE) RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_total BIGINT := 0;
  v_problems TEXT[] := '{}';
  v_n INTEGER := 0;
  v_changed INTEGER := 0;
  r RECORD;
  o RECORD;
BEGIN
  -- Money sitting in a bank-type account nobody registered cannot have been reconciled.
  FOR r IN
    SELECT g.qb_name, gl_account_balance(p_entity_id, g.id, p_month_end) AS bal FROM gl_accounts g
     WHERE g.entity_id = p_entity_id AND (g.qb_account_type = 'BANK'
            OR (g.account_type = 'asset' AND g.qb_account_type IS NULL AND g.qb_name ~* '\m(checking|savings|money market|bank account)\M'
                AND NOT EXISTS (SELECT 1 FROM gl_account_roles x WHERE x.entity_id = p_entity_id AND x.account_id = g.id)))
       AND NOT EXISTS (SELECT 1 FROM gl_ar_accounts u WHERE u.entity_id = p_entity_id AND u.account_id = g.id AND u.role = 'undeposited_funds')
       AND NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.account_id = g.id AND b.opening_date < p_month_end)
       AND EXISTS (SELECT 1 FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
                    WHERE l.entity_id = p_entity_id AND l.account_id = g.id AND e.entry_date <= p_month_end)
       AND (gl_account_balance(p_entity_id, g.id, p_month_end) <> 0 OR EXISTS (
            SELECT 1 FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
             WHERE l.entity_id = p_entity_id AND l.account_id = g.id AND e.entry_date > (p_month_end - 31) AND e.entry_date <= p_month_end))
     ORDER BY g.qb_name
  LOOP
    v_problems := v_problems || format('%s has activity but no statements under Bank matching for this month', r.qb_name);
    v_total := NULL;
  END LOOP;
  FOR r IN SELECT m.*, bank_frozen_through(m.bank_account_id) AS frozen_through FROM bank_month_end(p_entity_id, p_month_end) m LOOP
    -- A closed account, reconciled to zero, with nothing since, needs no more statements.
    CONTINUE WHEN NOT r.is_active AND r.book_balance_cents = 0 AND r.imported_balance_cents = 0 AND r.frozen_through IS NOT NULL
      AND r.frozen_through < p_month_end AND r.unmatched_count = 0 AND jsonb_array_length(r.outstanding_items) = 0
      AND NOT EXISTS (SELECT 1 FROM bank_transactions t WHERE t.bank_account_id = r.bank_account_id AND t.removed_at IS NULL AND t.posted_date > r.frozen_through AND t.posted_date <= p_month_end);
    v_n := v_n + 1;
    v_total := v_total + abs(r.unexplained_cents);
    IF r.book_changed_since_frozen THEN v_changed := v_changed + 1; END IF;
    -- A deposit reaches the bank within days. Older ones, and reversals of entries the bank did clear, are
    -- errors in the books that the arithmetic alone would carry as outstanding for ever.
    FOR o IN
      SELECT i.item_date, i.description, i.amount_cents FROM bank_outstanding(r.bank_account_id, p_month_end) i
       WHERE i.item_date < p_month_end - 10 AND (i.kind = 'deposit_in_transit' OR (i.kind = 'outstanding_check' AND EXISTS (
         SELECT 1 FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
           JOIN gl_journal_lines c ON c.entry_id = e.reverses_entry_id AND c.line_no = l.line_no
           JOIN bank_match_lines x ON x.journal_line_id = c.id AND x.live
           JOIN bank_match_lines y ON y.match_id = x.match_id AND y.bank_transaction_id IS NOT NULL
          WHERE l.id = i.ref_id)))
       ORDER BY i.item_date, i.ref_id
    LOOP
      v_total := v_total + abs(o.amount_cents);
      v_problems := v_problems || format('%s (%s): %s from %s (%s) never reached the bank; correct it in the books', r.name, r.last4, (o.amount_cents / 100.0)::numeric(18, 2), o.item_date, o.description);
    END LOOP;
    IF r.reconciled THEN
      CONTINUE;
    ELSIF r.reconciliation_id IS NULL AND r.frozen_through > p_month_end THEN
      -- Statements that end mid-month: the month end needs its own balance, entered before the later statement is finished.
      v_problems := v_problems || format('%s (%s) was reconciled through %s without stopping at %s; reopen that statement, finish %s with the balance on that day, then finish it again', r.name, r.last4, r.frozen_through, p_month_end, p_month_end);
    ELSIF r.reconciliation_id IS NULL THEN
      v_problems := v_problems || format('%s (%s) has no statement balance for %s', r.name, r.last4, p_month_end);
    ELSIF r.unexplained_cents <> 0 THEN
      v_problems := v_problems || format('%s (%s) is off by %s with %s bank lines not matched', r.name, r.last4, (r.unexplained_cents / 100.0)::numeric(18, 2), r.unmatched_count);
    ELSE
      v_problems := v_problems || format('%s (%s) agrees but its reconciliation is not finished', r.name, r.last4);
    END IF;
  END LOOP;
  IF cardinality(v_problems) > 0 THEN
    RETURN QUERY SELECT FALSE, v_total, array_to_string(v_problems, '; ') || '.';
  ELSIF v_n > 0 THEN
    RETURN QUERY SELECT TRUE, v_total, format('%s bank account%s reconciled through %s with nothing unexplained%s.', v_n, CASE WHEN v_n = 1 THEN '' ELSE 's' END, p_month_end,
      CASE WHEN v_changed > 0 THEN '; entries dated in this month were added since, and are listed as outstanding' ELSE '' END);
  ELSIF EXISTS (SELECT 1 FROM bank_accounts WHERE entity_id = p_entity_id AND opening_date < p_month_end) THEN
    RETURN QUERY SELECT TRUE, 0::bigint, 'Every bank account is closed and was reconciled to zero.'::text;
  ELSIF EXISTS (SELECT 1 FROM gl_journal_entries WHERE entity_id = p_entity_id AND entry_date <= p_month_end) THEN
    RETURN QUERY SELECT FALSE, NULL::bigint, 'This company has ledger entries but no bank account under Bank matching; add its bank account.'::text;
  ELSE
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, 'This company has no ledger activity through this month, so there is no bank account to reconcile.'::text;
  END IF;
END;
$$;

-- ── K6: reconciliations ────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION bank_guard_reconciliation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct bank_accounts%ROWTYPE;
  s RECORD;
BEGIN
  v_acct := bank_lock_account(CASE WHEN TG_OP = 'DELETE' THEN OLD.bank_account_id ELSE NEW.bank_account_id END);
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'frozen' OR EXISTS (SELECT 1 FROM bank_reconciliation_log WHERE reconciliation_id = OLD.id) THEN
      RAISE EXCEPTION 'gl: a reconciliation that was finished is kept' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.frozen_at IS NOT NULL OR NEW.snapshot IS NOT NULL THEN
      RAISE EXCEPTION 'gl: a reconciliation starts open' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.statement_date <= v_acct.opening_date OR NEW.statement_date > gl_today() THEN
      RAISE EXCEPTION 'gl: the statement date must be after % and not in the future', v_acct.opening_date USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.statement_date <= bank_frozen_through(v_acct.id) THEN
      RAISE EXCEPTION 'gl: this account is already reconciled through %', bank_frozen_through(v_acct.id) USING ERRCODE = 'check_violation';
    END IF;
    NEW.entity_id := v_acct.entity_id;
    NEW.saved_at := now();
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.entity_id <> OLD.entity_id OR NEW.bank_account_id <> OLD.bank_account_id OR NEW.statement_date <> OLD.statement_date THEN
    RAISE EXCEPTION 'gl: a reconciliation''s account and date cannot change' USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.status = 'frozen' THEN
    IF NEW.status <> 'open' THEN
      RAISE EXCEPTION 'gl: this reconciliation is finished; reopen it to change it' USING ERRCODE = 'restrict_violation';
    END IF;
    IF coalesce(btrim(NEW.reopened_by), '') = '' OR coalesce(btrim(NEW.reopen_reason), '') = '' THEN
      RAISE EXCEPTION 'gl: give a reason for reopening this reconciliation' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.statement_date < bank_frozen_through(OLD.bank_account_id) THEN
      RAISE EXCEPTION 'gl: reopen the later reconciliation (%) first', bank_frozen_through(OLD.bank_account_id) USING ERRCODE = 'restrict_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM gl_periods WHERE entity_id = v_acct.entity_id AND status = 'locked'
                  AND period_start = pg_catalog.date_trunc('month', OLD.statement_date::timestamp)::date) THEN
      RAISE EXCEPTION 'gl: % is locked, so its reconciliation cannot be reopened', to_char(OLD.statement_date, 'FMMonth YYYY') USING ERRCODE = 'restrict_violation';
    END IF;
    PERFORM gl_hold_open_period(v_acct.entity_id, OLD.statement_date);  -- a lock cannot slip in before commit
    INSERT INTO bank_reconciliation_log (reconciliation_id, action, acted_by, reason, snapshot) VALUES (OLD.id, 'reopened', NEW.reopened_by, NEW.reopen_reason, OLD.snapshot);
    NEW.closing_balance_cents := OLD.closing_balance_cents;
    NEW.frozen_by := NULL; NEW.frozen_at := NULL; NEW.opening_balance_cents := NULL; NEW.book_balance_cents := NULL; NEW.snapshot := NULL;
    RETURN NEW;
  END IF;

  IF NEW.status = 'open' THEN
    NEW.frozen_by := NULL; NEW.frozen_at := NULL; NEW.opening_balance_cents := NULL; NEW.book_balance_cents := NULL; NEW.snapshot := NULL;
    NEW.saved_at := now();
    RETURN NEW;
  END IF;

  -- open -> frozen: the database does the arithmetic itself.
  IF coalesce(btrim(NEW.frozen_by), '') = '' THEN
    RAISE EXCEPTION 'gl: finishing a reconciliation needs a name' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.statement_date <= bank_frozen_through(OLD.bank_account_id) THEN
    RAISE EXCEPTION 'gl: this account is already reconciled through %', bank_frozen_through(OLD.bank_account_id) USING ERRCODE = 'check_violation';
  END IF;
  NEW.closing_balance_cents := OLD.closing_balance_cents;
  SELECT * INTO s FROM bank_statement_summary(OLD.bank_account_id, OLD.statement_date, OLD.closing_balance_cents);
  IF s.computed_closing_cents <> OLD.closing_balance_cents THEN
    RAISE EXCEPTION 'gl: opening balance plus the imported lines is %, but the statement says %; a line is missing or extra',
      (s.computed_closing_cents / 100.0)::numeric(18, 2), (OLD.closing_balance_cents / 100.0)::numeric(18, 2) USING ERRCODE = 'check_violation';
  END IF;
  IF s.unmatched_count > 0 THEN
    RAISE EXCEPTION 'gl: % bank lines through % are not matched yet', s.unmatched_count, OLD.statement_date USING ERRCODE = 'check_violation';
  END IF;
  IF s.unexplained_cents <> 0 THEN
    RAISE EXCEPTION 'gl: the books differ from the statement by % that no outstanding item explains%', (s.unexplained_cents / 100.0)::numeric(18, 2),
      CASE WHEN s.starting_difference_cents <> 0 THEN '; check the starting balance and the items outstanding at the start' ELSE '' END USING ERRCODE = 'check_violation';
  END IF;
  NEW.frozen_at := now();
  NEW.opening_balance_cents := s.opening_balance_cents;
  NEW.book_balance_cents := s.book_balance_cents;
  NEW.reopened_by := NULL; NEW.reopen_reason := NULL;
  NEW.snapshot := to_jsonb(s) || jsonb_build_object('closing_balance_cents', OLD.closing_balance_cents, 'items',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', o.kind, 'ref_id', o.ref_id, 'date', o.item_date, 'description', o.description, 'amount_cents', o.amount_cents)
                               ORDER BY o.kind, o.item_date, o.ref_id), '[]'::jsonb) FROM bank_outstanding(OLD.bank_account_id, OLD.statement_date) o));
  INSERT INTO bank_reconciliation_log (reconciliation_id, action, acted_by, snapshot) VALUES (OLD.id, 'frozen', NEW.frozen_by, NEW.snapshot);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bank_reconciliations_guard ON bank_reconciliations;
CREATE TRIGGER bank_reconciliations_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_reconciliations FOR EACH ROW EXECUTE FUNCTION bank_guard_reconciliation();

-- Insert-only tables, and no TRUNCATE anywhere.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_imports', 'bank_reconciliation_log'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION gl_reject_change()', t || '_immutable', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['bank_accounts', 'bank_opening_items', 'bank_imports', 'bank_transactions', 'bank_items', 'bank_item_lines', 'bank_item_sources',
                           'bank_matches', 'bank_match_lines', 'bank_reconciliations', 'bank_reconciliation_log'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate()', t || '_no_truncate', t);
  END LOOP;
END $$;

-- ── Write path (one transaction each) ──────────────────────────────────────────────────────────
-- p_rows: [{posted_date, amount_cents, description, check_number, bank_ref}]. p_expected_count is the
-- number of lines the preview saw, so an import that finished in between is never double-counted.
CREATE OR REPLACE FUNCTION bank_import_statement(
  p_bank_account_id UUID, p_file_name TEXT, p_file_format TEXT, p_file_sha256 TEXT, p_rows JSONB, p_expected_count BIGINT,
  p_ending_balance_cents BIGINT, p_ending_balance_date DATE, p_csv_layout JSONB, p_imported_by TEXT
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_import UUID;
BEGIN
  PERFORM bank_lock_account(p_bank_account_id);
  IF (SELECT count(*) FROM bank_transactions WHERE bank_account_id = p_bank_account_id AND removed_at IS NULL) <> p_expected_count THEN
    RAISE EXCEPTION 'gl: the statement lines changed since the preview; preview again' USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'gl: there are no new lines to import' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO bank_imports (bank_account_id, file_name, file_format, file_sha256, line_count, ending_balance_cents, ending_balance_date, imported_by)
    VALUES (p_bank_account_id, p_file_name, p_file_format, p_file_sha256, jsonb_array_length(p_rows), p_ending_balance_cents, p_ending_balance_date, p_imported_by)
    RETURNING id INTO v_import;
  INSERT INTO bank_transactions (bank_account_id, import_id, posted_date, amount_cents, description, check_number, bank_ref, occurrence)
    SELECT p_bank_account_id, v_import, r.d, r.c, r.t, r.k, r.f,
           row_number() OVER (PARTITION BY r.d, r.c, r.t, r.k, r.f ORDER BY r.n)
             + coalesce((SELECT max(x.occurrence) FROM bank_transactions x
                          WHERE x.bank_account_id = p_bank_account_id AND x.removed_at IS NULL AND x.posted_date = r.d AND x.amount_cents = r.c AND x.description = r.t
                            AND x.check_number IS NOT DISTINCT FROM r.k AND x.bank_ref IS NOT DISTINCT FROM r.f), 0)
      FROM (SELECT (v.value OPERATOR(pg_catalog.->>) 'posted_date'::text)::date AS d, (v.value OPERATOR(pg_catalog.->>) 'amount_cents'::text)::bigint AS c,
                   v.value OPERATOR(pg_catalog.->>) 'description'::text AS t, v.value OPERATOR(pg_catalog.->>) 'check_number'::text AS k,
                   v.value OPERATOR(pg_catalog.->>) 'bank_ref'::text AS f, v.ordinality AS n
              FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS v(value, ordinality)) r;
  IF p_csv_layout IS NOT NULL THEN
    UPDATE bank_accounts SET csv_layout = p_csv_layout WHERE id = p_bank_account_id;
  END IF;
  RETURN v_import;
END;
$$;

CREATE OR REPLACE FUNCTION bank_remove_import(p_import_id UUID, p_reason TEXT, p_removed_by TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct UUID;
  v_n INTEGER;
BEGIN
  SELECT bank_account_id INTO v_acct FROM bank_imports WHERE id = p_import_id;
  IF v_acct IS NULL THEN
    RAISE EXCEPTION 'gl: import not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM bank_lock_account(v_acct);
  UPDATE bank_transactions SET removed_at = now(), removed_by = p_removed_by, removed_reason = p_reason WHERE import_id = p_import_id AND removed_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- p_matches: [{transaction_ids, journal_line_ids, opening_item_ids, sources: [{journal_line_id, amount_cents}],
--              lines: [{account_id, net_cents, memo}], memo, reason, confidence}]
-- With sources or lines, the bank line posts an entry and is matched to it; otherwise the listed
-- lines are matched as they are. All of them commit, or none.
CREATE OR REPLACE FUNCTION bank_apply_matches(p_bank_account_id UUID, p_matches JSONB, p_automatic BOOLEAN, p_matched_by TEXT) RETURNS UUID[]
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct bank_accounts%ROWTYPE;
  v_one JSONB;
  v_txns UUID[];
  v_item UUID;
  v_match UUID;
  v_entry UUID;
  v_kind TEXT;
  v_memo TEXT;
  v_date DATE;
  v_lines JSONB;
  v_out UUID[] := '{}';
BEGIN
  v_acct := bank_lock_account(p_bank_account_id);
  IF jsonb_typeof(p_matches) IS DISTINCT FROM 'array' OR jsonb_array_length(p_matches) = 0 THEN
    RAISE EXCEPTION 'gl: nothing to match' USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS bank_matches_verify, bank_match_lines_verify, bank_items_verify, bank_item_sources_verify DEFERRED;
  FOR v_one IN SELECT value FROM jsonb_array_elements(p_matches) LOOP
    v_item := NULL;
    v_txns := ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(coalesce(v_one OPERATOR(pg_catalog.->) 'transaction_ids'::text, '[]'::jsonb)));
    IF EXISTS (SELECT 1 FROM bank_match_lines WHERE bank_transaction_id = ANY (v_txns) AND live) THEN
      RAISE EXCEPTION 'gl: one of these bank lines is already matched; refresh the page' USING ERRCODE = 'unique_violation';
    END IF;
    v_kind := CASE WHEN jsonb_array_length(coalesce(v_one OPERATOR(pg_catalog.->) 'sources'::text, '[]'::jsonb)) > 0 THEN 'deposit'
                   WHEN jsonb_array_length(coalesce(v_one OPERATOR(pg_catalog.->) 'lines'::text, '[]'::jsonb)) > 0 THEN 'posting'
                   WHEN cardinality(v_txns) = 0 THEN 'offset' ELSE 'ledger' END;
    IF v_kind IN ('deposit', 'posting') THEN
      IF cardinality(v_txns) <> 1 THEN
        RAISE EXCEPTION 'gl: post one bank line at a time' USING ERRCODE = 'check_violation';
      END IF;
      v_memo := coalesce(nullif(btrim(v_one OPERATOR(pg_catalog.->>) 'memo'::text), ''), (SELECT description FROM bank_transactions WHERE id = v_txns[1]), 'Bank line');
      INSERT INTO bank_items (entity_id, bank_account_id, bank_transaction_id, kind, entry_date, memo, amount_cents, posted_by)
        VALUES (v_acct.entity_id, v_acct.id, v_txns[1], v_kind, gl_today(), v_memo, 0, p_matched_by) RETURNING id, entry_date INTO v_item, v_date;
      INSERT INTO bank_item_sources (item_id, journal_line_id, amount_cents)
        SELECT v_item, (s.value OPERATOR(pg_catalog.->>) 'journal_line_id'::text)::uuid, (s.value OPERATOR(pg_catalog.->>) 'amount_cents'::text)::bigint
          FROM jsonb_array_elements(coalesce(v_one OPERATOR(pg_catalog.->) 'sources'::text, '[]'::jsonb)) s;
      INSERT INTO bank_item_lines (item_id, line_no, account_id, net_cents, memo)
        SELECT v_item, l.ordinality::int, (l.value OPERATOR(pg_catalog.->>) 'account_id'::text)::uuid, (l.value OPERATOR(pg_catalog.->>) 'net_cents'::text)::bigint,
               nullif(btrim(l.value OPERATOR(pg_catalog.->>) 'memo'::text), '')
          FROM jsonb_array_elements(coalesce(v_one OPERATOR(pg_catalog.->) 'lines'::text, '[]'::jsonb)) WITH ORDINALITY AS l(value, ordinality);
      IF (SELECT sum(x.net_cents) FROM bank_item_expected(v_item) x) <> 0 THEN
        RAISE EXCEPTION 'gl: the amounts chosen do not add up to the bank line; they are off by %',
          (abs((SELECT sum(x.net_cents) FROM bank_item_expected(v_item) x)) / 100.0)::numeric(18, 2) USING ERRCODE = 'check_violation';
      END IF;
      SELECT jsonb_agg(jsonb_build_object('account_id', x.account_id, 'debit_cents', greatest(x.net_cents, 0), 'credit_cents', greatest(-x.net_cents, 0), 'memo', x.memo) ORDER BY x.line_no)
        INTO v_lines FROM bank_item_expected(v_item) x;
      v_entry := gl_post_document(v_acct.entity_id, v_date, v_memo, 'bank_item', v_item, 'post', p_matched_by, v_lines);
    END IF;
    INSERT INTO bank_matches (bank_account_id, kind, item_id, automatic, confidence, reason, matched_by)
      VALUES (v_acct.id, v_kind, v_item, p_automatic, (v_one OPERATOR(pg_catalog.->>) 'confidence'::text)::int, v_one OPERATOR(pg_catalog.->>) 'reason'::text, p_matched_by)
      RETURNING id INTO v_match;
    INSERT INTO bank_match_lines (match_id, bank_transaction_id) SELECT v_match, unnest(v_txns);
    IF v_item IS NOT NULL THEN
      INSERT INTO bank_match_lines (match_id, journal_line_id) SELECT v_match, id FROM gl_journal_lines WHERE entry_id = v_entry AND account_id = v_acct.account_id;
    ELSE
      IF EXISTS (SELECT 1 FROM bank_match_lines x WHERE x.live AND (
             x.journal_line_id IN (SELECT value::uuid FROM jsonb_array_elements_text(coalesce(v_one OPERATOR(pg_catalog.->) 'journal_line_ids'::text, '[]'::jsonb)))
          OR x.opening_item_id IN (SELECT value::uuid FROM jsonb_array_elements_text(coalesce(v_one OPERATOR(pg_catalog.->) 'opening_item_ids'::text, '[]'::jsonb))))) THEN
        RAISE EXCEPTION 'gl: one of these ledger lines is already matched; refresh the page' USING ERRCODE = 'unique_violation';
      END IF;
      INSERT INTO bank_match_lines (match_id, journal_line_id)
        SELECT v_match, value::uuid FROM jsonb_array_elements_text(coalesce(v_one OPERATOR(pg_catalog.->) 'journal_line_ids'::text, '[]'::jsonb));
      INSERT INTO bank_match_lines (match_id, opening_item_id)
        SELECT v_match, value::uuid FROM jsonb_array_elements_text(coalesce(v_one OPERATOR(pg_catalog.->) 'opening_item_ids'::text, '[]'::jsonb));
    END IF;
    v_out := v_out || v_match;
  END LOOP;
  RETURN v_out;
END;
$$;

-- Undoes a match. An entry made from the bank line is voided with it, on its own date or, when that
-- month is locked, on the first open day after it.
CREATE OR REPLACE FUNCTION bank_undo_match(p_match_id UUID, p_reason TEXT, p_undone_by TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_m bank_matches%ROWTYPE;
  v_item bank_items%ROWTYPE;
  v_date DATE;
BEGIN
  SELECT * INTO v_m FROM bank_matches WHERE id = p_match_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: match not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM bank_lock_account(v_m.bank_account_id);
  SELECT * INTO v_m FROM bank_matches WHERE id = p_match_id;
  IF v_m.undone_at IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this match was already undone' USING ERRCODE = 'restrict_violation';
  END IF;
  IF coalesce(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'gl: give a reason for undoing the match' USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS bank_matches_verify, bank_match_lines_verify, bank_items_verify, bank_item_sources_verify DEFERRED;
  UPDATE bank_match_lines SET live = FALSE WHERE match_id = p_match_id;
  UPDATE bank_matches SET undone_at = now(), undone_by = p_undone_by, undone_reason = p_reason WHERE id = p_match_id;
  IF v_m.item_id IS NOT NULL THEN
    SELECT * INTO v_item FROM bank_items WHERE id = v_m.item_id;
    v_date := gl_first_open_date(v_item.entity_id, v_item.entry_date);
    UPDATE bank_items SET voided_at = now(), void_date = v_date WHERE id = v_m.item_id;
    UPDATE bank_item_sources SET live = FALSE WHERE item_id = v_m.item_id;
    PERFORM gl_void_document('bank_item', v_m.item_id, 'post', 'void', v_date, 'Bank match undone: ' || p_reason, p_undone_by);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION bank_save_statement(p_bank_account_id UUID, p_statement_date DATE, p_closing_cents BIGINT, p_saved_by TEXT) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row bank_reconciliations%ROWTYPE;
BEGIN
  PERFORM bank_lock_account(p_bank_account_id);
  SELECT * INTO v_row FROM bank_reconciliations WHERE bank_account_id = p_bank_account_id AND statement_date = p_statement_date;
  IF NOT FOUND THEN
    INSERT INTO bank_reconciliations (bank_account_id, statement_date, closing_balance_cents, saved_by)
      VALUES (p_bank_account_id, p_statement_date, p_closing_cents, p_saved_by) RETURNING * INTO v_row;
  ELSE
    UPDATE bank_reconciliations SET closing_balance_cents = p_closing_cents, saved_by = p_saved_by WHERE id = v_row.id;
  END IF;
  RETURN v_row.id;
END;
$$;

CREATE OR REPLACE FUNCTION bank_freeze_reconciliation(p_id UUID, p_closing_cents BIGINT, p_frozen_by TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row bank_reconciliations%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM bank_reconciliations WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: reconciliation not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM bank_lock_account(v_row.bank_account_id);
  SELECT * INTO v_row FROM bank_reconciliations WHERE id = p_id;
  IF v_row.closing_balance_cents IS DISTINCT FROM p_closing_cents THEN
    RAISE EXCEPTION 'gl: the closing balance changed since you looked; check it and finish again' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE bank_reconciliations SET status = 'frozen', frozen_by = p_frozen_by WHERE id = p_id;
END;
$$;

CREATE OR REPLACE FUNCTION bank_reopen_reconciliation(p_id UUID, p_reason TEXT, p_reopened_by TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row bank_reconciliations%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM bank_reconciliations WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: reconciliation not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM bank_lock_account(v_row.bank_account_id);
  IF (SELECT status FROM bank_reconciliations WHERE id = p_id) <> 'frozen' THEN
    RAISE EXCEPTION 'gl: this reconciliation is already open' USING ERRCODE = 'restrict_violation';
  END IF;
  UPDATE bank_reconciliations SET status = 'open', reopened_by = p_reopened_by, reopen_reason = p_reason WHERE id = p_id;
END;
$$;

-- Ledger lines a bank line could match: this account's own open lines, items outstanding at the
-- start, and undeposited tenant payments. One row per line; an entry and its reversal cancel out.
CREATE OR REPLACE FUNCTION bank_open_items(p_bank_account_id UUID)
RETURNS TABLE (item_id UUID, source TEXT, item_date DATE, amount_cents BIGINT, description TEXT, party TEXT, method TEXT, check_number TEXT, can_split BOOLEAN)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH a AS (
    SELECT b.*, nullif(bank_undeposited_account(b.entity_id), b.account_id) AS uf FROM bank_accounts b WHERE b.id = p_bank_account_id
  ), own AS (
    SELECT l.id, l.entry_id, l.line_no, e.entry_date, e.reverses_entry_id, CASE WHEN l.memo IS NULL THEN e.memo ELSE e.memo || ' ' || l.memo END AS memo,
           l.debit_cents - l.credit_cents AS net
      FROM a JOIN gl_journal_lines l ON l.entity_id = a.entity_id AND l.account_id = a.account_id JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE e.entry_date > a.opening_date AND NOT EXISTS (SELECT 1 FROM bank_match_lines x WHERE x.journal_line_id = l.id AND x.live)
  ), uf AS (
    SELECT l.id, l.entry_id, l.line_no, e.entry_date, e.reverses_entry_id, e.source, e.memo,
           l.debit_cents - l.credit_cents - coalesce((SELECT sum(s.amount_cents) FROM bank_item_sources s WHERE s.journal_line_id = l.id AND s.live), 0)::bigint AS net
      FROM a JOIN gl_journal_lines l ON l.entity_id = a.entity_id AND l.account_id = a.uf JOIN gl_journal_entries e ON e.id = l.entry_id
     WHERE NOT EXISTS (SELECT 1 FROM gl_document_postings p WHERE p.entry_id = l.entry_id AND p.doc_type = 'bank_item') AND NOT bank_never_deposited(l.entry_id)
  ), ufo AS (
    SELECT uf.*, coalesce(
             (SELECT x.source_id FROM gl_ar_postings x WHERE x.entry_id = uf.entry_id AND x.kind LIKE 'payment%' LIMIT 1),
             (SELECT ev.source_id FROM gl_ar_cash_entries c JOIN gl_ar_cash_events ev ON ev.id = c.event_id WHERE c.entry_id = uf.entry_id AND ev.kind LIKE 'payment%' LIMIT 1)) AS payment_id
      FROM uf WHERE net <> 0
  )
  SELECT o.id, 'ledger', o.entry_date, o.net::bigint, o.memo, NULL::text, NULL::text, NULL::text, FALSE FROM own o
   WHERE NOT EXISTS (SELECT 1 FROM own r WHERE r.line_no = o.line_no AND (r.reverses_entry_id = o.entry_id OR r.entry_id = o.reverses_entry_id))
  UNION ALL
  SELECT i.id, 'opening', i.item_date, i.amount_cents, i.description, NULL, NULL, i.check_number, FALSE FROM bank_opening_items i
   WHERE i.bank_account_id = p_bank_account_id AND NOT EXISTS (SELECT 1 FROM bank_match_lines x WHERE x.opening_item_id = i.id AND x.live)
  UNION ALL
  SELECT u.id, 'undeposited', u.entry_date, u.net::bigint, u.memo, tn.name, p.method,
         to_jsonb(p) OPERATOR(pg_catalog.->>) 'check_number'::text, u.source = 'opening_balance'
    FROM ufo u
    LEFT JOIN payments p ON p.id = u.payment_id
    LEFT JOIN leases ls ON ls.id = p.lease_id
    LEFT JOIN tenants tn ON tn.id = ls.tenant_id
   WHERE NOT EXISTS (SELECT 1 FROM ufo r WHERE r.line_no = u.line_no AND (r.reverses_entry_id = u.entry_id OR r.entry_id = u.reverses_entry_id))
     -- Cash companies post a failed payment's return as an entry of its own, not as a reversal.
     AND NOT EXISTS (SELECT 1 FROM ufo r WHERE r.payment_id = u.payment_id AND r.net = -u.net)
$$;

-- Statement lines with what each is matched to. NULL dates mean no limit.
CREATE OR REPLACE FUNCTION bank_lines(p_bank_account_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (id UUID, import_id UUID, posted_date DATE, amount_cents BIGINT, description TEXT, check_number TEXT, bank_ref TEXT,
               match_id UUID, match_kind TEXT, match_reason TEXT, automatic BOOLEAN, matched_by TEXT, matched_to TEXT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT t.id, t.import_id, t.posted_date, t.amount_cents, t.description, t.check_number, t.bank_ref, m.id, m.kind, m.reason, m.automatic, m.matched_by,
         -- A deposit names its payers, a posting its accounts, any other match its ledger entries.
         CASE WHEN m.item_id IS NOT NULL THEN concat_ws('; ',
           (SELECT string_agg(coalesce(tn.name, e.memo), '; ' ORDER BY coalesce(tn.name, e.memo)) FROM bank_item_sources s
              JOIN gl_journal_lines l ON l.id = s.journal_line_id JOIN gl_journal_entries e ON e.id = l.entry_id
              LEFT JOIN payments p ON p.id = coalesce((SELECT g.source_id FROM gl_ar_postings g WHERE g.entry_id = e.id AND g.kind LIKE 'payment%' LIMIT 1),
                (SELECT v.source_id FROM gl_ar_cash_entries c JOIN gl_ar_cash_events v ON v.id = c.event_id WHERE c.entry_id = e.id AND v.kind LIKE 'payment%' LIMIT 1))
              LEFT JOIN leases ls ON ls.id = p.lease_id LEFT JOIN tenants tn ON tn.id = ls.tenant_id
             WHERE s.item_id = m.item_id),
           (SELECT string_agg(g.qb_name, '; ' ORDER BY i.line_no) FROM bank_item_lines i JOIN gl_accounts g ON g.id = i.account_id WHERE i.item_id = m.item_id))
         ELSE (SELECT string_agg(DISTINCT coalesce(e.memo, o.description), '; ') FROM bank_match_lines y
            LEFT JOIN gl_journal_lines l ON l.id = y.journal_line_id LEFT JOIN gl_journal_entries e ON e.id = l.entry_id
            LEFT JOIN bank_opening_items o ON o.id = y.opening_item_id
           WHERE y.match_id = m.id AND y.bank_transaction_id IS NULL) END
    FROM bank_transactions t LEFT JOIN bank_match_lines x ON x.bank_transaction_id = t.id AND x.live LEFT JOIN bank_matches m ON m.id = x.match_id
   WHERE t.bank_account_id = p_bank_account_id AND t.removed_at IS NULL
     AND (p_from IS NULL OR t.posted_date >= p_from) AND (p_to IS NULL OR t.posted_date <= p_to)
$$;

-- ── Access (0023's pattern) ────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
  f TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_accounts', 'bank_opening_items', 'bank_imports', 'bank_transactions', 'bank_items', 'bank_item_lines', 'bank_item_sources',
                           'bank_matches', 'bank_match_lines', 'bank_rules', 'bank_reconciliations', 'bank_reconciliation_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('REVOKE TRIGGER, TRUNCATE, REFERENCES ON %I FROM service_role', t);
    IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
      EXECUTE format('REVOKE MAINTAIN ON %I FROM service_role', t);
    END IF;
  END LOOP;
  REVOKE UPDATE, DELETE ON bank_imports, bank_item_lines, bank_reconciliation_log FROM service_role;
  REVOKE DELETE ON bank_transactions, bank_items, bank_item_sources, bank_matches, bank_match_lines FROM service_role;
  FOREACH f IN ARRAY ARRAY[
    'bank_lock_account(uuid)', 'bank_frozen_through(uuid)', 'bank_undeposited_account(uuid)', 'bank_item_expected(uuid)', 'bank_never_deposited(uuid)',
    'gl_verify_doc_bank_item(uuid)', 'bank_check_item(uuid)', 'bank_check_match(uuid)',
    'bank_outstanding(uuid, date)', 'bank_statement_summary(uuid, date, bigint)', 'bank_month_end(uuid, date)', 'close_check_bank(uuid, date)',
    'bank_import_statement(uuid, text, text, text, jsonb, bigint, bigint, date, jsonb, text)', 'bank_remove_import(uuid, text, text)',
    'bank_apply_matches(uuid, jsonb, boolean, text)', 'bank_undo_match(uuid, text, text)',
    'bank_save_statement(uuid, date, bigint, text)', 'bank_freeze_reconciliation(uuid, bigint, text)', 'bank_reopen_reconciliation(uuid, text, text)',
    'bank_open_items(uuid)', 'bank_lines(uuid, date, date)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE bank_accounts IS 'One bank account per ledger asset account. Holds only the last four digits of the account number.';
COMMENT ON TABLE bank_transactions IS 'Statement lines as the bank reported them. Never edited; removed_at marks a line taken out by a person.';
COMMENT ON TABLE bank_items IS 'Ledger entries made from a statement line (doc_type bank_item): deposits of tenant payments, fees, interest, loan payments, transfers.';
COMMENT ON TABLE bank_reconciliations IS 'One per statement date. The database checks the arithmetic when it freezes and keeps the outstanding list in snapshot.';
