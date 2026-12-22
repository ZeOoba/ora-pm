-- 0049: QuickBooks comparison. A month's closed QuickBooks trial balance is stored next to the
-- ledger and compared account by account; a month is tied only when every difference is explained,
-- to the cent, by a named document and a reason.
--
-- Rules, enforced in the database (direct service_role SQL included):
--   Q1. Nothing here writes to the journal. An explanation never changes either set of books.
--   Q2. An imported trial balance balances, has one line per account of its own company, and never
--       changes. Lines are written only by the transaction that imported it. A re-import adds a new
--       copy; the latest one is compared and the earlier ones stay as history.
--   Q3. An explanation names a document and a reason, and is for a month that has a trial balance.
--       It is never edited or deleted; it can be withdrawn once.
--       Every write waits for a month-end close being signed for the company (foreign keys to
--       gl_entities, and a row lock when an explanation is withdrawn).
--   Q4. unexplained = the sum over accounts of |ledger - QuickBooks - explained|, in cents. An
--       explanation is an exact signed amount, so one that is too small, too large or out of date
--       leaves dollars unexplained.
--
-- QuickBooks shows income and expense from January 1 and puts earlier years in Retained Earnings.
-- The ledger is presented the same way here. Until a company chooses its retained earnings account
-- (gl_account_roles), earlier years' earnings show as a row with no account and stay unexplained.
--
-- ORDERING: requires 0043. Re-runnable. Functions pin search_path = public, pg_temp.

CREATE TABLE IF NOT EXISTS qb_trial_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  month DATE NOT NULL CONSTRAINT qb_trial_balances_month_start CHECK (EXTRACT(DAY FROM month) = 1),
  file_name TEXT NOT NULL CONSTRAINT qb_trial_balances_file_nonempty CHECK (btrim(file_name) <> ''),
  file_sha256 TEXT NOT NULL CONSTRAINT qb_trial_balances_sha_check CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  imported_by TEXT NOT NULL CONSTRAINT qb_trial_balances_by_nonempty CHECK (btrim(imported_by) <> ''),
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  import_no BIGINT GENERATED ALWAYS AS IDENTITY,
  import_txid BIGINT,
  CONSTRAINT qb_trial_balances_entity_id_key UNIQUE (entity_id, id)
);
CREATE INDEX IF NOT EXISTS qb_trial_balances_month_idx ON qb_trial_balances (entity_id, month, imported_at DESC, import_no DESC);

CREATE TABLE IF NOT EXISTS qb_trial_balance_lines (
  trial_balance_id UUID NOT NULL,
  entity_id UUID NOT NULL REFERENCES gl_entities(id), -- direct, so an insert waits for a close being signed
  account_id UUID NOT NULL,
  net_cents BIGINT NOT NULL CONSTRAINT qb_trial_balance_lines_nonzero CHECK (net_cents <> 0),
  PRIMARY KEY (trial_balance_id, account_id),
  CONSTRAINT qb_trial_balance_lines_tb_fk FOREIGN KEY (entity_id, trial_balance_id) REFERENCES qb_trial_balances (entity_id, id),
  CONSTRAINT qb_trial_balance_lines_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);

CREATE TABLE IF NOT EXISTS qb_difference_explanations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES gl_entities(id),
  month DATE NOT NULL,
  account_id UUID NOT NULL,
  -- Signed, debit positive: the part of (ledger - QuickBooks) this document accounts for.
  amount_cents BIGINT NOT NULL CONSTRAINT qb_explanations_amount_nonzero CHECK (amount_cents <> 0),
  document_name TEXT NOT NULL CONSTRAINT qb_explanations_document_named CHECK (length(btrim(document_name)) >= 3),
  document_page INTEGER CONSTRAINT qb_explanations_page_positive CHECK (document_page > 0),
  reason TEXT NOT NULL CONSTRAINT qb_explanations_reason_given CHECK (length(btrim(reason)) >= 10),
  created_by TEXT NOT NULL CONSTRAINT qb_explanations_by_nonempty CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  withdrawn_by TEXT,
  withdrawn_at TIMESTAMPTZ,
  CONSTRAINT qb_explanations_withdrawn_pair CHECK ((withdrawn_by IS NULL) = (withdrawn_at IS NULL) AND (withdrawn_by IS NULL OR btrim(withdrawn_by) <> '')),
  CONSTRAINT qb_explanations_account_fk FOREIGN KEY (entity_id, account_id) REFERENCES gl_accounts (entity_id, id)
);
CREATE INDEX IF NOT EXISTS qb_explanations_month_idx ON qb_difference_explanations (entity_id, month) WHERE withdrawn_at IS NULL;

-- ── Q2 ─────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION qb_guard_trial_balance() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_txid BIGINT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'gl: an imported QuickBooks trial balance cannot change; import a corrected file instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_TABLE_NAME = 'qb_trial_balances' THEN
    IF (NEW.month + INTERVAL '1 month')::date > gl_today() THEN
      RAISE EXCEPTION 'gl: % has not ended yet; compare it after month end', to_char(NEW.month, 'FMMonth YYYY') USING ERRCODE = 'check_violation';
    END IF;
    NEW.imported_at := clock_timestamp(); -- decides which import is the latest; import_no can be typed in by direct SQL
    NEW.import_txid := pg_current_xact_id()::text::bigint;
  ELSE
    SELECT import_txid INTO v_txid FROM qb_trial_balances WHERE id = NEW.trial_balance_id;
    IF v_txid IS DISTINCT FROM pg_current_xact_id()::text::bigint THEN
      RAISE EXCEPTION 'gl: lines cannot be added to a QuickBooks trial balance after it is imported' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS qb_trial_balances_guard ON qb_trial_balances;
CREATE TRIGGER qb_trial_balances_guard BEFORE INSERT OR UPDATE OR DELETE ON qb_trial_balances FOR EACH ROW EXECUTE FUNCTION qb_guard_trial_balance();
DROP TRIGGER IF EXISTS qb_trial_balance_lines_guard ON qb_trial_balance_lines;
CREATE TRIGGER qb_trial_balance_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON qb_trial_balance_lines FOR EACH ROW EXECUTE FUNCTION qb_guard_trial_balance();
DROP TRIGGER IF EXISTS qb_trial_balances_no_truncate ON qb_trial_balances;
CREATE TRIGGER qb_trial_balances_no_truncate BEFORE TRUNCATE ON qb_trial_balances FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();
DROP TRIGGER IF EXISTS qb_trial_balance_lines_no_truncate ON qb_trial_balance_lines;
CREATE TRIGGER qb_trial_balance_lines_no_truncate BEFORE TRUNCATE ON qb_trial_balance_lines FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

CREATE OR REPLACE FUNCTION qb_assert_trial_balance_balanced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
  v_lines INTEGER;
  v_net NUMERIC;
BEGIN
  IF TG_TABLE_NAME = 'qb_trial_balances' THEN
    v_id := NEW.id;
  ELSE
    v_id := NEW.trial_balance_id;
  END IF;
  SELECT count(*), COALESCE(sum(net_cents), 0) INTO v_lines, v_net FROM qb_trial_balance_lines WHERE trial_balance_id = v_id;
  IF v_lines < 2 OR v_net <> 0 THEN
    RAISE EXCEPTION 'gl: the QuickBooks trial balance does not balance (% accounts, off by % cents)', v_lines, v_net USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS qb_trial_balances_balanced ON qb_trial_balances;
CREATE CONSTRAINT TRIGGER qb_trial_balances_balanced AFTER INSERT ON qb_trial_balances
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qb_assert_trial_balance_balanced();
DROP TRIGGER IF EXISTS qb_trial_balance_lines_balanced ON qb_trial_balance_lines;
CREATE CONSTRAINT TRIGGER qb_trial_balance_lines_balanced AFTER INSERT ON qb_trial_balance_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qb_assert_trial_balance_balanced();

-- ── Q3 ─────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION qb_guard_explanation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: an explanation cannot be deleted; withdraw it instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM qb_trial_balances WHERE entity_id = NEW.entity_id AND month = NEW.month) THEN
      RAISE EXCEPTION 'gl: import the QuickBooks trial balance for this month before explaining differences' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'gl: a new explanation cannot already be withdrawn' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  -- Withdrawing can untie a month. An UPDATE alone would not wait for someone signing the close; this does.
  PERFORM 1 FROM gl_entities WHERE id = OLD.entity_id FOR SHARE;
  IF OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'gl: this explanation was already withdrawn' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'withdrawn_by' - 'withdrawn_at') IS DISTINCT FROM (to_jsonb(OLD) - 'withdrawn_by' - 'withdrawn_at') OR NEW.withdrawn_by IS NULL THEN
    RAISE EXCEPTION 'gl: an explanation cannot be edited; withdraw it and write a new one' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.withdrawn_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS qb_explanations_guard ON qb_difference_explanations;
CREATE TRIGGER qb_explanations_guard BEFORE INSERT OR UPDATE OR DELETE ON qb_difference_explanations FOR EACH ROW EXECUTE FUNCTION qb_guard_explanation();
DROP TRIGGER IF EXISTS qb_explanations_no_truncate ON qb_difference_explanations;
CREATE TRIGGER qb_explanations_no_truncate BEFORE TRUNCATE ON qb_difference_explanations FOR EACH STATEMENT EXECUTE FUNCTION gl_reject_truncate();

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
-- p_lines: [{account_id, debit_cents, credit_cents}], as planned by server/lib/compare.ts.
CREATE OR REPLACE FUNCTION qb_import_trial_balance(
  p_entity_id UUID, p_month DATE, p_file_name TEXT, p_file_sha256 TEXT, p_imported_by TEXT, p_lines JSONB
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'gl: lines must be a JSON array' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO qb_trial_balances (entity_id, month, file_name, file_sha256, imported_by)
    VALUES (p_entity_id, p_month, p_file_name, p_file_sha256, p_imported_by) RETURNING id INTO v_id;
  INSERT INTO qb_trial_balance_lines (trial_balance_id, entity_id, account_id, net_cents)
    SELECT v_id, p_entity_id, (l.value OPERATOR(pg_catalog.->>) 'account_id'::text)::uuid,
           COALESCE((l.value OPERATOR(pg_catalog.->>) 'debit_cents'::text)::bigint, 0) - COALESCE((l.value OPERATOR(pg_catalog.->>) 'credit_cents'::text)::bigint, 0)
      FROM jsonb_array_elements(p_lines) AS l(value);
  RETURN v_id;
END;
$$;

-- ── Reads ──────────────────────────────────────────────────────────────────────────────────────
-- The ledger's trial balance the way QuickBooks prints it. A NULL account is earlier years'
-- earnings when the company has not chosen its retained earnings account.
CREATE OR REPLACE FUNCTION qb_ledger_balances(p_entity_id UUID, p_as_of DATE)
RETURNS TABLE (account_id UUID, net_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT x.account_id, sum(x.net)::bigint
    FROM (
      SELECT CASE WHEN a.account_type IN ('income', 'expense') AND e.entry_date < pg_catalog.date_trunc('year', p_as_of::timestamp)::date
                  THEN (SELECT r.account_id FROM gl_account_roles r WHERE r.entity_id = p_entity_id AND r.role = 'retained_earnings')
                  ELSE l.account_id END AS account_id,
             l.debit_cents - l.credit_cents AS net
        FROM gl_journal_lines l
        JOIN gl_journal_entries e ON e.id = l.entry_id
        JOIN gl_accounts a ON a.id = l.account_id
       WHERE e.entity_id = p_entity_id AND e.entry_date <= p_as_of
    ) x
   GROUP BY x.account_id
  HAVING sum(x.net) <> 0
$$;

-- One row per account where either side has a balance or an explanation exists.
CREATE OR REPLACE FUNCTION qb_compare_rows(p_entity_id UUID, p_month DATE)
RETURNS TABLE (account_id UUID, ledger_cents BIGINT, qb_cents BIGINT, explained_cents BIGINT)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT u.account_id, sum(u.ledger)::bigint, sum(u.qb)::bigint, sum(u.explained)::bigint
    FROM (
      SELECT b.account_id, b.net_cents AS ledger, 0::bigint AS qb, 0::bigint AS explained
        FROM qb_ledger_balances(p_entity_id, (p_month + INTERVAL '1 month' - INTERVAL '1 day')::date) b
      UNION ALL
      SELECT l.account_id, 0, l.net_cents, 0
        FROM qb_trial_balance_lines l
       WHERE l.trial_balance_id = (SELECT t.id FROM qb_trial_balances t WHERE t.entity_id = p_entity_id AND t.month = p_month ORDER BY t.imported_at DESC, t.import_no DESC LIMIT 1)
      UNION ALL
      SELECT x.account_id, 0, 0, x.amount_cents
        FROM qb_difference_explanations x
       WHERE x.entity_id = p_entity_id AND x.month = p_month AND x.withdrawn_at IS NULL
    ) u
   GROUP BY u.account_id
$$;

-- JSON, so PostgREST's 1,000-row cap cannot cut a comparison short.
CREATE OR REPLACE FUNCTION qb_compare_month(p_entity_id UUID, p_month DATE) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('account_id', r.account_id, 'ledger_cents', r.ledger_cents, 'qb_cents', r.qb_cents, 'explained_cents', r.explained_cents)), '[]'::jsonb)
    FROM qb_compare_rows(p_entity_id, p_month) r
$$;

-- Q4. NULL when the month has no QuickBooks trial balance: not compared is not the same as tied.
CREATE OR REPLACE FUNCTION qb_unexplained_cents(p_entity_id UUID, p_month DATE) RETURNS BIGINT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM qb_trial_balances t WHERE t.entity_id = p_entity_id AND t.month = p_month)
    THEN (SELECT COALESCE(sum(abs(r.ledger_cents - r.qb_cents - r.explained_cents)), 0)::bigint FROM qb_compare_rows(p_entity_id, p_month) r) END
$$;

-- Every company and month in the range (at most 24 months).
CREATE OR REPLACE FUNCTION qb_compare_status(p_from DATE, p_to DATE) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_to < p_from OR p_to >= p_from + INTERVAL '24 months' THEN
    RAISE EXCEPTION 'gl: choose a range of at most 24 months' USING ERRCODE = 'check_violation';
  END IF;
  RETURN (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('entity_id', e.id, 'month', m.m::date, 'unexplained_cents', qb_unexplained_cents(e.id, m.m::date)) ORDER BY e.name, m.m), '[]'::jsonb)
      FROM gl_entities e
      CROSS JOIN generate_series(pg_catalog.date_trunc('month', p_from::timestamp), p_to::timestamp, INTERVAL '1 month') AS m(m));
END;
$$;

-- Month-end close contract: one row; ok NULL = no QuickBooks trial balance to compare with.
CREATE OR REPLACE FUNCTION close_check_quickbooks(p_entity_id UUID, p_month_end DATE)
RETURNS TABLE (ok BOOLEAN, difference_cents BIGINT, detail TEXT)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month DATE := pg_catalog.date_trunc('month', p_month_end::timestamp)::date;
  v_name TEXT := to_char(p_month_end, 'FMMonth YYYY');
  v_cents BIGINT;
  v_accounts INTEGER;
BEGIN
  IF p_month_end IS NULL OR p_month_end <> (v_month + INTERVAL '1 month' - INTERVAL '1 day')::date
     OR NOT EXISTS (SELECT 1 FROM gl_entities e WHERE e.id = p_entity_id) THEN
    RETURN QUERY SELECT FALSE, NULL::bigint, 'QuickBooks could not be compared: choose a company and the last day of a month.'::text;
    RETURN;
  END IF;
  v_cents := qb_unexplained_cents(p_entity_id, v_month);
  IF v_cents IS NULL THEN
    RETURN QUERY SELECT NULL::boolean, NULL::bigint, format('No QuickBooks trial balance was imported for %s, so there is nothing to compare.', v_name);
  ELSIF v_cents = 0 THEN
    RETURN QUERY SELECT TRUE, 0::bigint, format('Every difference from QuickBooks for %s is explained.', v_name);
  ELSE
    SELECT count(*) INTO v_accounts FROM qb_compare_rows(p_entity_id, v_month) r WHERE r.ledger_cents - r.qb_cents - r.explained_cents <> 0;
    RETURN QUERY SELECT FALSE, v_cents, format('%s account%s differ%s from QuickBooks for %s with no full explanation; open QuickBooks compare and explain or fix each one.',
      v_accounts, CASE WHEN v_accounts = 1 THEN '' ELSE 's' END, CASE WHEN v_accounts = 1 THEN 's' ELSE '' END, v_name);
  END IF;
END;
$$;

-- ── Access (0023's pattern) ────────────────────────────────────────────────────────────────────
ALTER TABLE qb_trial_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE qb_trial_balance_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE qb_difference_explanations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON qb_trial_balances, qb_trial_balance_lines, qb_difference_explanations FROM PUBLIC, anon, authenticated;
REVOKE TRIGGER, TRUNCATE, REFERENCES ON qb_trial_balances, qb_trial_balance_lines, qb_difference_explanations FROM service_role;
REVOKE UPDATE, DELETE ON qb_trial_balances, qb_trial_balance_lines FROM service_role;
REVOKE DELETE ON qb_difference_explanations FROM service_role;
DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON qb_trial_balances, qb_trial_balance_lines, qb_difference_explanations FROM service_role';
  END IF;
END $$;
DO $$
DECLARE f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'qb_import_trial_balance(uuid, date, text, text, text, jsonb)', 'qb_ledger_balances(uuid, date)', 'qb_compare_rows(uuid, date)',
    'qb_compare_month(uuid, date)', 'qb_unexplained_cents(uuid, date)', 'qb_compare_status(date, date)', 'close_check_quickbooks(uuid, date)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE qb_difference_explanations IS 'Why the ledger and QuickBooks differ on an account for a month: a signed amount, a document and a reason. Changes neither set of books.';
