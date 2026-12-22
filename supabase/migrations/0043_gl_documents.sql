-- 0043: document postings — the shared foundation for bills, bank items, deposits, transfers,
-- distributions and every later subledger, plus vendors, account roles and account-month totals.
--
-- 0028/0029 link tenant charges and payments to the journal with their own tables. Every other
-- document uses ONE mechanism instead: gl_document_postings links (doc_type, doc_id, event) to the
-- journal entry it produced, at most once, and the database verifies the pair at commit.
--
-- Money rules, enforced in the database (direct service_role SQL included):
--   D1. A journal entry with source 'document' exists only as the target of exactly one
--       gl_document_postings row (deferred check).
--   D2. A document event posts at most once: UNIQUE (doc_type, doc_id, event).
--   D3. Every posting is verified against its document at commit, by the module that owns the type:
--       public.gl_verify_doc_<doc_type>(posting_id uuid) must exist and must RAISE when the entry
--       does not match the document (entity, date, accounts, exact cents). No verifier, no posting.
--       A line added later in the same transaction re-runs the verifier.
--   D4. A document entry is reversed only by gl_void_document, which records a reversing posting in
--       the same transaction; journal reversal by hand is refused, so subledger and ledger agree.
--   D5. gl_document_postings is insert-only.
--   D6. Account roles (gl_account_roles) are type-checked, and fixed once a document of the entity
--       has posted to that account. A change waits for anyone posting to, or signing the close of,
--       that company (it holds the gl_entities row). The account keeps the type it was chosen for,
--       and an account whose balance one page keeps (payables, deposits, due to/from, receivables,
--       undeposited funds, prepaid rent) has no second role: each page's month-end check compares the
--       whole account.
--   D7. ledger_start_date is fixed once ANY entry other than an opening balance and its reversal
--       exists (0027 checked manual entries only).
--
-- ORDERING: requires 0023, 0027–0029, 0032. Re-runnable. Functions pin search_path = public, pg_temp.

ALTER TABLE gl_journal_entries DROP CONSTRAINT IF EXISTS gl_journal_entries_source_check;
ALTER TABLE gl_journal_entries ADD CONSTRAINT gl_journal_entries_source_check
  CHECK (source IN ('manual', 'reversal', 'opening_balance', 'ar_posting', 'document'));

-- ── Vendors (shared by bills, 1099 data and work orders) ───────────────────────────────────────
-- Never a full taxpayer id: only its last four digits and whether a signed W-9 is on file.
CREATE TABLE IF NOT EXISTS vendors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CONSTRAINT vendors_name_nonempty CHECK (btrim(name) <> ''),
  legal_name TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  trade TEXT,
  tax_classification TEXT CONSTRAINT vendors_tax_class_check CHECK (tax_classification IN (
    'individual', 'partnership', 'c_corp', 's_corp', 'llc_disregarded', 'llc_partnership', 'llc_corp', 'exempt', 'other')),
  is_attorney BOOLEAN NOT NULL DEFAULT FALSE,
  tin_last4 TEXT CONSTRAINT vendors_tin_last4_check CHECK (tin_last4 ~ '^[0-9]{4}$'),
  w9_received_on DATE,
  coi_expires_on DATE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One vendor entered twice hides duplicate bills and splits a 1099 total, so spaces, case and punctuation do
-- not make a new name (a name with none of a-z or 0-9 is compared as typed).
CREATE UNIQUE INDEX IF NOT EXISTS vendors_name_key ON vendors ((coalesce(nullif(regexp_replace(lower(name), '[^a-z0-9]', '', 'g'), ''), lower(btrim(name)))));

-- ── D6: account roles ──────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gl_account_roles (
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  role TEXT NOT NULL CONSTRAINT gl_account_roles_role_check CHECK (role IN (
    'accounts_payable', 'deposits_held', 'retained_earnings', 'due_from_affiliates', 'due_to_affiliates',
    'member_contributions', 'member_distributions', 'bank_fees', 'interest_income')),
  account_id UUID NOT NULL,
  updated_by TEXT NOT NULL CONSTRAINT gl_account_roles_by_nonempty CHECK (btrim(updated_by) <> ''),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (entity_id, role),
  CONSTRAINT gl_account_roles_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);

-- ── D2, D5: links ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gl_document_postings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  doc_type TEXT NOT NULL CONSTRAINT gl_document_postings_type_check CHECK (doc_type ~ '^[a-z][a-z_]{1,40}$'),
  doc_id UUID NOT NULL,
  event TEXT NOT NULL CONSTRAINT gl_document_postings_event_check CHECK (event ~ '^[a-z][a-z_]{0,40}(#[0-9]{1,4})?$'),
  entry_id UUID NOT NULL UNIQUE,
  reverses_posting_id UUID UNIQUE REFERENCES gl_document_postings(id),
  posted_by TEXT NOT NULL CONSTRAINT gl_document_postings_by_nonempty CHECK (btrim(posted_by) <> ''),
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gl_document_postings_once UNIQUE (doc_type, doc_id, event),
  CONSTRAINT gl_document_postings_entry_fk FOREIGN KEY (entity_id, entry_id) REFERENCES gl_journal_entries (entity_id, id)
);
CREATE INDEX IF NOT EXISTS gl_document_postings_doc_idx ON gl_document_postings (doc_type, doc_id);
CREATE INDEX IF NOT EXISTS gl_document_postings_entity_idx ON gl_document_postings (entity_id, doc_type);

DROP TRIGGER IF EXISTS gl_document_postings_immutable ON gl_document_postings;
CREATE TRIGGER gl_document_postings_immutable BEFORE UPDATE OR DELETE ON gl_document_postings FOR EACH ROW EXECUTE FUNCTION gl_reject_change();
DROP TRIGGER IF EXISTS gl_document_postings_no_truncate ON gl_document_postings;
CREATE TRIGGER gl_document_postings_no_truncate BEFORE TRUNCATE ON gl_document_postings FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

CREATE OR REPLACE FUNCTION gl_guard_account_role() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_type TEXT;
  v_want TEXT;
BEGIN
  -- FOR UPDATE, not SHARE: a document being posted holds this row SHARE, and it must finish before the
  -- check below can say whether anything has posted. An older snapshot would miss it (0027's rule).
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: change an account role only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM gl_entities WHERE id = OLD.entity_id FOR UPDATE;
  ELSE
    PERFORM 1 FROM gl_entities WHERE id = NEW.entity_id FOR UPDATE;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.entity_id <> OLD.entity_id OR NEW.role <> OLD.role) THEN
    RAISE EXCEPTION 'gl: an account role''s entity and role cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW.account_id <> OLD.account_id)) AND EXISTS (
    SELECT 1 FROM gl_document_postings p JOIN gl_journal_lines l ON l.entry_id = p.entry_id
     WHERE p.entity_id = OLD.entity_id AND l.account_id = OLD.account_id
  ) THEN
    RAISE EXCEPTION 'gl: documents have posted to the % account; it can no longer change', OLD.role USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  v_want := CASE
    WHEN NEW.role IN ('accounts_payable', 'deposits_held', 'due_to_affiliates') THEN 'liability'
    WHEN NEW.role IN ('retained_earnings', 'member_contributions', 'member_distributions') THEN 'equity'
    WHEN NEW.role = 'due_from_affiliates' THEN 'asset'
    WHEN NEW.role = 'bank_fees' THEN 'expense'
    ELSE 'income' END;
  SELECT account_type INTO v_type FROM gl_accounts WHERE id = NEW.account_id AND entity_id = NEW.entity_id;
  IF v_type IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'gl: the % role needs an % account (got %)', NEW.role, v_want, coalesce(v_type, 'none') USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_account_roles_guard ON gl_account_roles;
CREATE TRIGGER gl_account_roles_guard BEFORE INSERT OR UPDATE OR DELETE ON gl_account_roles FOR EACH ROW EXECUTE FUNCTION gl_guard_account_role();

-- D6 across both role tables (0028's tenant-side one too) and the account itself. The entity row orders
-- two people choosing accounts at once.
CREATE OR REPLACE FUNCTION gl_guard_role_use() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_kept CONSTANT TEXT[] := ARRAY['accounts_payable', 'deposits_held', 'due_from_affiliates', 'due_to_affiliates', 'ar', 'undeposited_funds', 'prepaid_rent', 'security_deposit'];
  v_other TEXT;
BEGIN
  IF TG_TABLE_NAME = 'gl_accounts' THEN
    IF NEW.account_type = OLD.account_type THEN RETURN NEW; END IF;
    PERFORM 1 FROM gl_entities WHERE id = OLD.entity_id FOR UPDATE;
    SELECT x.role INTO v_other FROM (SELECT role FROM gl_account_roles WHERE account_id = OLD.id UNION ALL SELECT role FROM gl_ar_accounts WHERE account_id = OLD.id) x ORDER BY 1 LIMIT 1;
    IF v_other IS NOT NULL THEN
      RAISE EXCEPTION 'gl: % is chosen as the % account; choose another account for that before changing its type', OLD.qb_name, replace(v_other, '_', ' ') USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- A company set up before this rule can still save its other roles.
  IF TG_OP = 'UPDATE' AND NEW.account_id = OLD.account_id THEN RETURN NEW; END IF;
  PERFORM 1 FROM gl_entities WHERE id = NEW.entity_id FOR UPDATE;
  SELECT x.role INTO v_other FROM (
    SELECT role FROM gl_account_roles WHERE entity_id = NEW.entity_id AND account_id = NEW.account_id
    UNION ALL SELECT role FROM gl_ar_accounts WHERE entity_id = NEW.entity_id AND account_id = NEW.account_id) x
   WHERE x.role <> NEW.role AND (x.role = ANY (v_kept) OR NEW.role = ANY (v_kept))
     -- 0046 S1: deposits held and the tenant-side deposit role are the same account.
     AND NOT (x.role IN ('deposits_held', 'security_deposit') AND NEW.role IN ('deposits_held', 'security_deposit'))
   ORDER BY 1 LIMIT 1;
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'gl: that is already the % account; the % account needs one of its own', replace(v_other, '_', ' '), replace(NEW.role, '_', ' ') USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gl_accounts_role_use_guard ON gl_accounts;
CREATE TRIGGER gl_accounts_role_use_guard BEFORE UPDATE ON gl_accounts FOR EACH ROW EXECUTE FUNCTION gl_guard_role_use();
-- AFTER: once the whole save is in, so two accounts chosen the wrong way round can be swapped in one save.
DROP TRIGGER IF EXISTS gl_account_roles_use_guard ON gl_account_roles;
CREATE TRIGGER gl_account_roles_use_guard AFTER INSERT OR UPDATE ON gl_account_roles FOR EACH ROW EXECUTE FUNCTION gl_guard_role_use();
DROP TRIGGER IF EXISTS gl_ar_accounts_role_use_guard ON gl_ar_accounts;
CREATE TRIGGER gl_ar_accounts_role_use_guard AFTER INSERT OR UPDATE ON gl_ar_accounts FOR EACH ROW EXECUTE FUNCTION gl_guard_role_use();

CREATE OR REPLACE FUNCTION gl_role_account(p_entity_id UUID, p_role TEXT) RETURNS UUID
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v UUID;
BEGIN
  SELECT account_id INTO v FROM gl_account_roles WHERE entity_id = p_entity_id AND role = p_role;
  IF v IS NULL THEN
    RAISE EXCEPTION 'gl: choose the % account for this company first', replace(p_role, '_', ' ') USING ERRCODE = 'check_violation';
  END IF;
  RETURN v;
END;
$$;

-- ── D1, D3, D4: verification at commit ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_check_document_posting(p_posting_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post gl_document_postings%ROWTYPE;
  v_entry gl_journal_entries%ROWTYPE;
  v_target gl_document_postings%ROWTYPE;
  v_fn TEXT;
BEGIN
  SELECT * INTO v_post FROM gl_document_postings WHERE id = p_posting_id;
  SELECT * INTO v_entry FROM gl_journal_entries WHERE id = v_post.entry_id;
  IF v_post.reverses_posting_id IS NOT NULL THEN
    SELECT * INTO v_target FROM gl_document_postings WHERE id = v_post.reverses_posting_id;
    IF v_target.reverses_posting_id IS NOT NULL OR v_target.doc_type <> v_post.doc_type OR v_target.doc_id <> v_post.doc_id
       OR v_target.entity_id <> v_post.entity_id OR v_entry.source <> 'reversal' OR v_entry.reverses_entry_id IS DISTINCT FROM v_target.entry_id THEN
      RAISE EXCEPTION 'gl: posting % does not reverse the document posting it names', p_posting_id USING ERRCODE = 'check_violation';
    END IF;
  ELSIF v_entry.source <> 'document' THEN
    RAISE EXCEPTION 'gl: posting % must link a document entry, not a % entry', p_posting_id, v_entry.source USING ERRCODE = 'check_violation';
  END IF;
  v_fn := 'public.gl_verify_doc_' || v_post.doc_type;
  IF to_regprocedure(v_fn || '(uuid)') IS NULL THEN
    RAISE EXCEPTION 'gl: document type % has no verifier; it cannot post', v_post.doc_type USING ERRCODE = 'check_violation';
  END IF;
  EXECUTE 'SELECT ' || v_fn || '($1)' USING p_posting_id;
END;
$$;

CREATE OR REPLACE FUNCTION gl_assert_document_posting() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF TG_TABLE_NAME = 'gl_document_postings' THEN
    PERFORM gl_check_document_posting(NEW.id);
  ELSIF TG_TABLE_NAME = 'gl_journal_lines' THEN
    SELECT id INTO v_id FROM gl_document_postings WHERE entry_id = NEW.entry_id;
    IF v_id IS NOT NULL THEN
      PERFORM gl_check_document_posting(v_id);
    END IF;
  ELSIF NEW.source = 'document' AND NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE entry_id = NEW.id) THEN
    RAISE EXCEPTION 'gl: entry % is a document entry with no document', NEW.id USING ERRCODE = 'check_violation';
  ELSIF NEW.source = 'reversal'
        AND (SELECT source FROM gl_journal_entries WHERE id = NEW.reverses_entry_id) = 'document'
        AND NOT EXISTS (SELECT 1 FROM gl_document_postings WHERE entry_id = NEW.id) THEN
    RAISE EXCEPTION 'gl: entry % came from a document; void the document instead', NEW.reverses_entry_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS gl_document_postings_verify ON gl_document_postings;
CREATE CONSTRAINT TRIGGER gl_document_postings_verify AFTER INSERT ON gl_document_postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_assert_document_posting();
DROP TRIGGER IF EXISTS gl_journal_entries_doc_linked ON gl_journal_entries;
CREATE CONSTRAINT TRIGGER gl_journal_entries_doc_linked AFTER INSERT ON gl_journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_assert_document_posting();
DROP TRIGGER IF EXISTS gl_journal_lines_doc_verify ON gl_journal_lines;
CREATE CONSTRAINT TRIGGER gl_journal_lines_doc_verify AFTER INSERT ON gl_journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_assert_document_posting();

-- ── D7 ─────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gl_guard_entity_start_date() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.ledger_start_date IS NOT DISTINCT FROM OLD.ledger_start_date THEN
    RETURN NEW;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gl: change a ledger start date only at READ COMMITTED isolation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM gl_journal_entries WHERE entity_id = OLD.id AND source IN ('manual', 'document', 'ar_posting')) THEN
    RAISE EXCEPTION 'gl: entity % has posted entries; its ledger start date cannot change', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM gl_journal_entries o
     WHERE o.entity_id = OLD.id AND o.source = 'opening_balance'
       AND NOT EXISTS (SELECT 1 FROM gl_journal_entries r WHERE r.reverses_entry_id = o.id)
  ) THEN
    RAISE EXCEPTION 'gl: entity % has an opening balance; reverse it before changing the ledger start date', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
-- Modules call these from their own functions, in the transaction that writes the document.
-- p_lines: [{account_id, debit_cents, credit_cents, memo?}], as gl_post_entry.
CREATE OR REPLACE FUNCTION gl_post_document(
  p_entity_id UUID, p_entry_date DATE, p_memo TEXT, p_doc_type TEXT, p_doc_id UUID, p_event TEXT, p_posted_by TEXT, p_lines JSONB
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entry UUID;
BEGIN
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'gl: lines must be a JSON array' USING ERRCODE = 'check_violation';
  END IF;
  IF p_entry_date > gl_today() THEN
    RAISE EXCEPTION 'gl: % is in the future', p_entry_date USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS gl_journal_entries_balanced, gl_journal_lines_balanced, gl_document_postings_verify, gl_journal_entries_doc_linked, gl_journal_lines_doc_verify DEFERRED;
  INSERT INTO gl_journal_entries (entity_id, entry_date, memo, source, posted_by)
    VALUES (p_entity_id, p_entry_date, p_memo, 'document', p_posted_by) RETURNING id INTO v_entry;
  INSERT INTO gl_journal_lines (entry_id, entity_id, account_id, line_no, debit_cents, credit_cents, memo)
    SELECT v_entry, p_entity_id, (l.value OPERATOR(pg_catalog.->>) 'account_id'::text)::uuid, l.ordinality::int,
           COALESCE((l.value OPERATOR(pg_catalog.->>) 'debit_cents'::text)::bigint, 0),
           COALESCE((l.value OPERATOR(pg_catalog.->>) 'credit_cents'::text)::bigint, 0),
           NULLIF(btrim(l.value OPERATOR(pg_catalog.->>) 'memo'::text), '')
      FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS l(value, ordinality);
  INSERT INTO gl_document_postings (entity_id, doc_type, doc_id, event, entry_id, posted_by)
    VALUES (p_entity_id, p_doc_type, p_doc_id, p_event, v_entry, p_posted_by);
  SET CONSTRAINTS gl_journal_entries_balanced, gl_journal_lines_balanced IMMEDIATE;
  SET CONSTRAINTS gl_journal_entries_balanced, gl_journal_lines_balanced DEFERRED;
  RETURN v_entry;
END;
$$;

-- Reverses the live posting of (doc_type, doc_id, p_event) as event p_void_event.
CREATE OR REPLACE FUNCTION gl_void_document(
  p_doc_type TEXT, p_doc_id UUID, p_event TEXT, p_void_event TEXT, p_entry_date DATE, p_memo TEXT, p_posted_by TEXT
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post gl_document_postings%ROWTYPE;
  v_date DATE;
  v_entry UUID;
BEGIN
  SELECT * INTO v_post FROM gl_document_postings WHERE doc_type = p_doc_type AND doc_id = p_doc_id AND event = p_event;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: this document has no % posting to void', p_event USING ERRCODE = 'no_data_found';
  END IF;
  SELECT entry_date INTO v_date FROM gl_journal_entries WHERE id = v_post.entry_id;
  IF p_entry_date < v_date OR p_entry_date > gl_today() THEN
    RAISE EXCEPTION 'gl: a void is dated from % to today, not %', v_date, p_entry_date USING ERRCODE = 'check_violation';
  END IF;
  SET CONSTRAINTS gl_document_postings_verify, gl_journal_entries_doc_linked, gl_journal_lines_doc_verify DEFERRED;
  v_entry := gl_reverse_entry(v_post.entry_id, p_entry_date, p_memo, p_posted_by);
  INSERT INTO gl_document_postings (entity_id, doc_type, doc_id, event, entry_id, reverses_posting_id, posted_by)
    VALUES (v_post.entity_id, p_doc_type, p_doc_id, p_void_event, v_entry, v_post.id, p_posted_by);
  RETURN v_entry;
END;
$$;

-- ── Reads ──────────────────────────────────────────────────────────────────────────────────────
-- Debits and credits per account per month, aggregated in the database (PostgREST caps rows at 1,000).
CREATE OR REPLACE FUNCTION gl_account_months(p_entity_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (account_id UUID, month DATE, debit_cents BIGINT, credit_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT l.account_id, pg_catalog.date_trunc('month', e.entry_date::timestamp)::date, sum(l.debit_cents)::bigint, sum(l.credit_cents)::bigint
    FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
   WHERE e.entity_id = p_entity_id AND e.entry_date BETWEEN p_from AND p_to
   GROUP BY 1, 2 ORDER BY 1, 2
$$;

CREATE OR REPLACE FUNCTION gl_account_balance(p_entity_id UUID, p_account_id UUID, p_as_of DATE) RETURNS BIGINT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(sum(l.debit_cents - l.credit_cents), 0)::bigint
    FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
   WHERE e.entity_id = p_entity_id AND l.account_id = p_account_id AND e.entry_date <= p_as_of
$$;

-- ── Access (0023's pattern) ────────────────────────────────────────────────────────────────────
ALTER TABLE vendors ENABLE ROW LEVEL SECURITY;
ALTER TABLE gl_account_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE gl_document_postings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON vendors, gl_account_roles, gl_document_postings FROM PUBLIC, anon, authenticated;
REVOKE TRIGGER, TRUNCATE, REFERENCES ON gl_account_roles, gl_document_postings FROM service_role;
REVOKE UPDATE, DELETE ON gl_document_postings FROM service_role;
DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON gl_account_roles, gl_document_postings FROM service_role';
  END IF;
END $$;
DO $$
DECLARE f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'gl_role_account(uuid, text)', 'gl_check_document_posting(uuid)',
    'gl_post_document(uuid, date, text, text, uuid, text, text, jsonb)',
    'gl_void_document(text, uuid, text, text, date, text, text)',
    'gl_account_months(uuid, date, date)', 'gl_account_balance(uuid, uuid, date)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE gl_document_postings IS 'One row per document event posted to the journal. Verified at commit by gl_verify_doc_<doc_type>.';
COMMENT ON TABLE vendors IS 'Vendors for bills, 1099 data and work orders. Holds only the last four digits of a taxpayer id.';
