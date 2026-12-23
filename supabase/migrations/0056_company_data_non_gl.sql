-- 0056: company data — places for facts the app had none for, and one function that loads reviewed company data.
--
-- Tables (records only: none of them posts to the books, bills a tenant or is read by billing):
--   company_details              state, type, owners as a note, active; one row per company (gl_entities)
--   property_facts               year built, parcel, manager, bought, sold, owned/managed/sold; one row per property
--   property_loans               lender, amount, rate, dates, payment, balance as of a day
--   property_insurance_policies  the owner's own policies (tenants' certificates stay in insurance_certificates)
--   property_tax_bills           one row per bill or installment
--   property_record_links        one policy, loan or tax bill over several properties; the record itself, and its amounts, exist once
--   record_questions             a figure loaded while the papers disagree, and what only the owner can say; open until confirmed
--   company_loads                one row per load: who, when, which files (names and hashes, never their content)
--   company_load_items           where each loaded value came from: record, change, paper, place, quote, confidence
--
-- critical_dates gains three kinds: loan_maturity (from 180 days out), policy_expiration and property_tax_due (from 90
-- days out), each until 30 days past. A policy that has been followed by a later one, a loan paid off and a paid tax bill
-- are not listed. A derived rent-step reminder is listed only while the lease's schedule still has a step that day, so a
-- replaced schedule needs no deletion. Everything else in the view is 0041's, unchanged.
--
-- apply_company_load(p): writes one reviewed plan (server/lib/company-data/plan.ts) in one transaction, all or nothing.
--   - Only the tables and columns listed in company_load_columns. Charges, payments, the ledger, lease status, autopay and
--     sign-in columns are not among them, so a load cannot bill, post, collect or notify, whatever the caller sends.
--   - It can add and change rows, never delete one.
--   - It takes the tables it reads and writes against other writers, then refuses unless company_load_state() is still
--     what it was before the plan was made. So nothing another person did in between is overwritten or duplicated.
--   - It refuses to leave a unit it touched with two open leases on the same days.
--
-- Money in the new tables is BIGINT cents; the lease tables keep their NUMERIC dollars.
-- RLS on, no policies; service role only; the load log can be added to and read, not changed.
-- RE-RUNNABLE. Named _non_gl because it needs the app's tables, which the ledger-only test database does not have.
-- DEPLOY ORDER: apply before deploying the code that uses it.

CREATE TABLE IF NOT EXISTS company_details (
  entity_id UUID PRIMARY KEY REFERENCES gl_entities(id),
  state TEXT,
  company_type TEXT,
  members_note TEXT,
  is_active BOOLEAN,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS property_facts (
  property_id UUID PRIMARY KEY REFERENCES properties(id),
  year_built INTEGER CONSTRAINT property_facts_year_range CHECK (year_built BETWEEN 1700 AND 2200),
  parcel TEXT,
  manager TEXT,
  bought_on DATE,
  sold_on DATE,
  holding TEXT CONSTRAINT property_facts_holding_check CHECK (holding IN ('owned', 'managed', 'sold')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT property_facts_dates_valid CHECK (sold_on >= bought_on)
);

CREATE TABLE IF NOT EXISTS property_loans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID REFERENCES properties(id),
  entity_id UUID REFERENCES gl_entities(id),
  lender TEXT NOT NULL CONSTRAINT property_loans_lender_nonempty CHECK (btrim(lender) <> ''),
  kind TEXT,
  original_cents BIGINT CONSTRAINT property_loans_original_range CHECK (original_cents BETWEEN 0 AND 100000000000000),
  rate_pct NUMERIC(9,6) CONSTRAINT property_loans_rate_range CHECK (rate_pct BETWEEN 0 AND 100),
  start_date DATE,
  maturity_date DATE,
  payment_cents BIGINT CONSTRAINT property_loans_payment_range CHECK (payment_cents BETWEEN 0 AND 100000000000000),
  prepayment TEXT,
  balance_cents BIGINT CONSTRAINT property_loans_balance_range CHECK (balance_cents BETWEEN 0 AND 100000000000000),
  balance_on DATE,
  paid_off_on DATE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  covers_several BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT property_loans_held CHECK (property_id IS NOT NULL OR entity_id IS NOT NULL OR covers_several),
  CONSTRAINT property_loans_dates_valid CHECK (maturity_date >= start_date)
);
CREATE INDEX IF NOT EXISTS property_loans_property_idx ON property_loans (property_id);
CREATE INDEX IF NOT EXISTS property_loans_entity_idx ON property_loans (entity_id);

CREATE TABLE IF NOT EXISTS property_insurance_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID REFERENCES properties(id),
  entity_id UUID REFERENCES gl_entities(id),
  carrier TEXT NOT NULL CONSTRAINT property_policies_carrier_nonempty CHECK (btrim(carrier) <> ''),
  kind TEXT,
  policy_last4 TEXT CONSTRAINT property_policies_last4_check CHECK (policy_last4 ~ '^[0-9A-Za-z]{1,4}$'),
  starts_on DATE,
  ends_on DATE,
  premium_cents BIGINT CONSTRAINT property_policies_premium_range CHECK (premium_cents BETWEEN 0 AND 100000000000000),
  limits_note TEXT,
  deductible_note TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  covers_several BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT property_policies_held CHECK (property_id IS NOT NULL OR entity_id IS NOT NULL OR covers_several),
  CONSTRAINT property_policies_dates_valid CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS property_policies_property_idx ON property_insurance_policies (property_id);
CREATE INDEX IF NOT EXISTS property_policies_entity_idx ON property_insurance_policies (entity_id);

CREATE TABLE IF NOT EXISTS property_tax_bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID REFERENCES properties(id),
  covers_several BOOLEAN NOT NULL DEFAULT FALSE,
  parcel TEXT,
  tax_year INTEGER NOT NULL CONSTRAINT property_tax_bills_year_range CHECK (tax_year BETWEEN 1950 AND 2100),
  assessed_cents BIGINT CONSTRAINT property_tax_bills_assessed_range CHECK (assessed_cents BETWEEN 0 AND 100000000000000),
  tax_cents BIGINT CONSTRAINT property_tax_bills_tax_range CHECK (tax_cents BETWEEN 0 AND 100000000000000),
  due_on DATE,
  paid_on DATE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT property_tax_bills_held CHECK (property_id IS NOT NULL OR covers_several)
);
CREATE INDEX IF NOT EXISTS property_tax_bills_property_idx ON property_tax_bills (property_id, tax_year);

CREATE TABLE IF NOT EXISTS property_record_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  policy_id UUID REFERENCES property_insurance_policies(id),
  loan_id UUID REFERENCES property_loans(id),
  tax_bill_id UUID REFERENCES property_tax_bills(id),
  CONSTRAINT property_record_links_one CHECK (num_nonnulls(policy_id, loan_id, tax_bill_id) = 1),
  CONSTRAINT property_record_links_once UNIQUE NULLS NOT DISTINCT (property_id, policy_id, loan_id, tax_bill_id)
);

-- record_table and record_id name the record (as in company_load_items). Nothing here changes the figure itself.
CREATE TABLE IF NOT EXISTS record_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  record_table TEXT NOT NULL,
  record_id UUID NOT NULL,
  conflict_key TEXT NOT NULL,
  field TEXT,
  label TEXT NOT NULL,
  question TEXT NOT NULL CONSTRAINT record_questions_nonempty CHECK (btrim(question) <> ''),
  value_used TEXT NOT NULL,
  choices JSONB NOT NULL,
  why_used TEXT,
  money_at_stake TEXT,
  key_date TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  confirmed_by TEXT,
  answer TEXT,
  CONSTRAINT record_questions_once UNIQUE (record_table, record_id, conflict_key),
  CONSTRAINT record_questions_confirmed CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL))
);

CREATE TABLE IF NOT EXISTS company_loads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  loaded_by TEXT NOT NULL CONSTRAINT company_loads_by_nonempty CHECK (btrim(loaded_by) <> ''),
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  plan_hash TEXT NOT NULL CONSTRAINT company_loads_hash_format CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  files JSONB NOT NULL,
  counts JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS company_load_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  load_id UUID NOT NULL REFERENCES company_loads(id),
  record_table TEXT NOT NULL,
  record_id UUID NOT NULL,
  action TEXT NOT NULL CONSTRAINT company_load_items_action_check CHECK (action IN ('added', 'changed')),
  changes JSONB NOT NULL,
  details JSONB NOT NULL,
  source_file TEXT,
  source_row INTEGER,
  source_uri TEXT,
  source_name TEXT,
  source_place TEXT,
  quote TEXT,
  confidence TEXT
);
CREATE INDEX IF NOT EXISTS company_load_items_record_idx ON company_load_items (record_table, record_id);
CREATE INDEX IF NOT EXISTS company_load_items_load_idx ON company_load_items (load_id);

-- ── What a load may write ──────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION company_load_columns(p_table TEXT, p_update BOOLEAN) RETURNS TEXT[]
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_table
    WHEN 'gl_entities' THEN CASE WHEN p_update THEN ARRAY['name'] ELSE ARRAY['id', 'name', 'accounting_basis'] END
    WHEN 'company_details' THEN ARRAY['state', 'company_type', 'members_note', 'is_active'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['entity_id'] END
    WHEN 'properties' THEN ARRAY['name', 'address', 'city', 'state', 'zip', 'total_sf', 'property_type', 'entity_llc', 'gl_entity_id'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id'] END
    WHEN 'property_facts' THEN ARRAY['year_built', 'parcel', 'manager', 'bought_on', 'sold_on', 'holding'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['property_id'] END
    WHEN 'units' THEN ARRAY['suite', 'sf', 'status'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'property_id'] END
    WHEN 'tenants' THEN ARRAY['name', 'legal_name', 'contact_name', 'contact_email', 'contact_phone', 'billing_address', 'guarantor_name', 'notes'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'dba'] END
    WHEN 'leases' THEN ARRAY['unit_id', 'start_date', 'end_date', 'rent_type', 'cam_estimate_monthly', 'security_deposit', 'proportionate_share_pct']
      || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'tenant_id', 'status', 'base_rent_monthly', 'notes', 'cam_reconciled', 'cam_exclusion_reason'] END
    WHEN 'lease_rent_schedule' THEN CASE WHEN p_update THEN ARRAY['superseded_at'] ELSE ARRAY['id', 'lease_id', 'effective_start', 'effective_end', 'base_rent_monthly', 'rent_psf_annual', 'source', 'abstract_id', 'note'] END
    WHEN 'lease_recurring_charges' THEN CASE WHEN p_update THEN ARRAY['superseded_at']
      ELSE ARRAY['id', 'lease_id', 'type', 'charge_code', 'description', 'amount_monthly', 'effective_start', 'effective_end', 'source', 'abstract_id', 'clause_ref'] END
    WHEN 'lease_provisions' THEN ARRAY['summary', 'notice_deadline'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'lease_id', 'category', 'verbatim_excerpt', 'source'] END
    WHEN 'lease_amendments' THEN ARRAY['effective_date', 'changes'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'lease_id', 'description'] END
    WHEN 'lease_critical_dates' THEN ARRAY['critical_date', 'description'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'lease_id', 'provision_id', 'kind', 'source'] END
    WHEN 'renewals' THEN ARRAY['expiration_date'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'lease_id', 'status'] END
    WHEN 'lease_move_events' THEN CASE WHEN p_update THEN NULL ELSE ARRAY['id', 'lease_id', 'event_type', 'effective_date', 'from_unit_id', 'to_unit_id', 'notes'] END
    WHEN 'vendors' THEN ARRAY['name', 'trade', 'email', 'phone', 'address', 'notes'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id'] END
    WHEN 'property_loans' THEN ARRAY['lender', 'kind', 'original_cents', 'rate_pct', 'start_date', 'maturity_date', 'payment_cents', 'prepayment', 'balance_cents', 'balance_on'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'property_id', 'entity_id', 'covers_several', 'notes'] END
    WHEN 'property_insurance_policies' THEN ARRAY['carrier', 'kind', 'policy_last4', 'starts_on', 'ends_on', 'premium_cents', 'limits_note', 'deductible_note'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'property_id', 'entity_id', 'covers_several', 'notes'] END
    WHEN 'property_tax_bills' THEN ARRAY['parcel', 'assessed_cents', 'tax_cents', 'due_on'] || CASE WHEN p_update THEN '{}'::text[] ELSE ARRAY['id', 'property_id', 'covers_several', 'tax_year', 'notes'] END
    WHEN 'property_record_links' THEN CASE WHEN p_update THEN NULL ELSE ARRAY['id', 'property_id', 'policy_id', 'loan_id', 'tax_bill_id'] END
    WHEN 'record_questions' THEN CASE WHEN p_update THEN NULL
      ELSE ARRAY['id', 'record_table', 'record_id', 'conflict_key', 'field', 'label', 'question', 'value_used', 'choices', 'why_used', 'money_at_stake', 'key_date', 'confirmed_at', 'confirmed_by', 'answer'] END
  END
$$;

-- One value that changes when anything a plan is made from changes.
CREATE OR REPLACE FUNCTION company_load_state() RETURNS TEXT
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  t TEXT;
  v_one TEXT;
  v_all TEXT := '';
BEGIN
  FOREACH t IN ARRAY ARRAY['gl_entities', 'company_details', 'properties', 'property_facts', 'units', 'tenants', 'leases', 'lease_rent_schedule', 'lease_recurring_charges', 'lease_concessions',
    'lease_provisions', 'lease_amendments', 'lease_critical_dates', 'renewals', 'balance_forwards', 'vendors', 'property_loans', 'property_insurance_policies', 'property_tax_bills', 'property_record_links', 'record_questions'] LOOP
    -- Hash of each row, then of the hashes in order, so column order and row order cannot matter.
    EXECUTE pg_catalog.format('SELECT pg_catalog.md5(coalesce(pg_catalog.string_agg(h, '''' ORDER BY h), '''')) FROM (SELECT pg_catalog.md5(pg_catalog.to_jsonb(x)::text) AS h FROM public.%I x) r', t) INTO v_one;
    v_all := v_all || v_one;
  END LOOP;
  RETURN pg_catalog.md5(v_all);
END;
$$;

CREATE OR REPLACE FUNCTION apply_company_load(p JSONB) RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
SET statement_timeout = '120s'
AS $$
DECLARE
  v_op JSONB;
  v_table TEXT;
  v_update BOOLEAN;
  v_cols TEXT[];
  v_bad TEXT;
  v_list TEXT;
  v_key TEXT;
  v_n BIGINT;
  v_load UUID;
  v_added INTEGER := 0;
  v_changed INTEGER := 0;
  v_leases UUID[] := '{}';
  v_clash RECORD;
  v_until TIMESTAMPTZ := clock_timestamp() + INTERVAL '15 seconds';
BEGIN
  IF p IS NULL OR jsonb_typeof(p->'ops') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'items') IS DISTINCT FROM 'array' OR jsonb_typeof(p->'files') IS DISTINCT FROM 'array'
     OR coalesce(p->>'state', '') = '' OR coalesce(btrim(p->>'loaded_by'), '') = '' THEN
    RAISE EXCEPTION 'company data: the load is missing a required part' USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_array_length(p->'ops') = 0 THEN
    RAISE EXCEPTION 'company data: there is nothing to load' USING ERRCODE = 'check_violation';
  END IF;

  -- Other writers wait until this load is done or refused. Readers do not.
  -- All of these locks at once or none: a load that waited for one while holding another could deadlock with a billing run
  -- (0034 locks a unit, then its leases), and Postgres may end the billing run. EXCLUSIVE also waits for row locks taken by
  -- SELECT ... FOR UPDATE. A balance forward (0030, 0032) locks its lease first, so it waits here too; service_role has no
  -- right to lock that table itself.
  LOOP
    BEGIN
      LOCK TABLE gl_entities, properties, units, tenants, leases, lease_rent_schedule, lease_recurring_charges, lease_concessions, lease_provisions, lease_amendments, lease_critical_dates, renewals,
        vendors, company_details, property_facts, property_loans, property_insurance_policies, property_tax_bills, property_record_links IN EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > v_until THEN
        RAISE EXCEPTION 'company data: the app is busy with something else, such as a billing run. Nothing was loaded. Try again in a minute.' USING ERRCODE = 'unique_violation';
      END IF;
    END;
    PERFORM pg_sleep(0.1);
  END LOOP;
  IF company_load_state() <> p->>'state' THEN
    RAISE EXCEPTION 'company data: something in the app changed while this was being prepared. Nothing was loaded. Check the preview again.' USING ERRCODE = 'unique_violation';
  END IF;

  FOR v_op IN SELECT value FROM jsonb_array_elements(p->'ops') LOOP
    v_table := v_op->>'table';
    v_update := v_op->>'op' = 'update';
    v_cols := company_load_columns(v_table, v_update);
    IF v_cols IS NULL OR v_op->>'op' NOT IN ('insert', 'update') OR jsonb_typeof(v_op->'row') IS DISTINCT FROM 'object' OR v_op->'row' = '{}'::jsonb THEN
      RAISE EXCEPTION 'company data: a load may not write to %', coalesce(v_table, 'an unnamed table') USING ERRCODE = 'check_violation';
    END IF;
    -- One change of a lease's status is allowed: an active lease whose last day has passed is marked ended.
    IF v_table = 'leases' AND v_update AND v_op->'row'->>'status' = 'expired' AND EXISTS (
      SELECT 1 FROM leases l WHERE l.id = (v_op->>'id')::uuid AND l.status = 'active'
        AND coalesce((v_op->'row'->>'end_date')::date, l.end_date) < (now() AT TIME ZONE 'America/New_York')::date) THEN
      v_cols := v_cols || ARRAY['status'];
    END IF;
    SELECT k INTO v_bad FROM jsonb_object_keys(v_op->'row') k WHERE k <> ALL (v_cols) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'company data: a load may not write %.%', v_table, v_bad USING ERRCODE = 'check_violation';
    END IF;
    SELECT string_agg(format('%I', k), ', ' ORDER BY k) INTO v_list FROM jsonb_object_keys(v_op->'row') k;
    IF v_update THEN
      v_key := CASE v_table WHEN 'company_details' THEN 'entity_id' WHEN 'property_facts' THEN 'property_id' ELSE 'id' END;
      EXECUTE format('UPDATE public.%I SET (%s) = ROW(%s) FROM jsonb_populate_record(NULL::public.%I, $1) n WHERE %I.%I = $2', v_table, v_list,
        (SELECT string_agg(format('n.%I', k), ', ' ORDER BY k) FROM jsonb_object_keys(v_op->'row') k), v_table, v_table, v_key) USING v_op->'row', (v_op->>'id')::uuid;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      IF v_n <> 1 THEN
        RAISE EXCEPTION 'company data: a record to change is not there any more. Nothing was loaded.' USING ERRCODE = 'unique_violation';
      END IF;
      v_changed := v_changed + 1;
    ELSE
      EXECUTE format('INSERT INTO public.%I (%s) SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1)', v_table, v_list, v_list, v_table) USING v_op->'row';
      v_added := v_added + 1;
    END IF;
    IF v_table = 'leases' THEN v_leases := v_leases || (v_op->>'id')::uuid; END IF;
  END LOOP;

  -- Two open leases on one unit on the same day would bill both, or neither.
  SELECT t.name AS tenant, u.suite INTO v_clash
    FROM leases a JOIN leases b ON b.unit_id = a.unit_id AND b.id <> a.id AND b.status IN ('active', 'pending') AND b.start_date <= a.end_date AND b.end_date >= a.start_date
    JOIN units u ON u.id = a.unit_id JOIN tenants t ON t.id = b.tenant_id
   WHERE a.id = ANY (v_leases) AND a.status IN ('active', 'pending') LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'company data: unit % would have two leases at the same time (one is %''s). Nothing was loaded.', v_clash.suite, v_clash.tenant USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO company_loads (loaded_by, plan_hash, files, counts)
    VALUES (btrim(p->>'loaded_by'), p->>'plan_hash', p->'files', jsonb_build_object('added', v_added, 'changed', v_changed)) RETURNING id INTO v_load;
  INSERT INTO company_load_items (load_id, record_table, record_id, action, changes, details, source_file, source_row, source_uri, source_name, source_place, quote, confidence)
    SELECT v_load, i->>'record_table', (i->>'record_id')::uuid, i->>'action', i->'changes', i->'details', i->'source'->>'file', (i->'source'->>'row')::int, i->'source'->>'uri', i->'source'->>'name', i->'source'->>'place', i->'source'->>'quote', i->'source'->>'confidence'
      FROM jsonb_array_elements(p->'items') i;
  RETURN jsonb_build_object('load_id', v_load, 'added', v_added, 'changed', v_changed);
END;
$$;

-- What a person needs to say whether leases ended: p is [{"lease_id", "last_day"}]. Reads only.
CREATE OR REPLACE FUNCTION company_lease_endings(p JSONB) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_object_agg(l.id, jsonb_build_object(
    'balance_cents', coalesce((SELECT round(a.balance * 100)::bigint FROM ar_ledger a WHERE a.lease_id = l.id), 0),
    'after_cents', coalesce((SELECT sum(round(c.amount * 100))::bigint FROM charges c WHERE c.lease_id = l.id AND c.voided_at IS NULL AND c.charge_date > x.last_day), 0),
    'after', coalesce((SELECT jsonb_agg(jsonb_build_object('charge_date', c.charge_date, 'type', c.type, 'description', c.description, 'cents', round(c.amount * 100)::bigint) ORDER BY c.charge_date, c.amount DESC, c.id)
                         FROM charges c WHERE c.lease_id = l.id AND c.voided_at IS NULL AND c.charge_date > x.last_day), '[]'::jsonb),
    -- As the Deposits page works it out (0047).
    'deposit_held_cents', CASE WHEN e.id IS NOT NULL THEN coalesce((SELECT sum(m.cents)::bigint FROM deposit_movements(e.id, l.id) m WHERE m.moved_on <= gl_today()), 0) END,
    'deposit_uncollected_cents', CASE WHEN e.id IS NOT NULL THEN (SELECT d.in_books FROM deposit_unpaid(l.id, gl_today(), NULL) d) ELSE 0 END,
    'stated_deposit_cents', round(coalesce(l.security_deposit, 0) * 100)::bigint)), '{}'::jsonb)
  FROM jsonb_to_recordset(p) AS x(lease_id UUID, last_day DATE)
  JOIN leases l ON l.id = x.lease_id
  CROSS JOIN LATERAL (SELECT gl_lease_entity(l.id) AS id) e
$$;

-- The properties a record covers, by name: its own one, or each it is linked to.
CREATE OR REPLACE FUNCTION property_record_names(p_property UUID, p_policy UUID, p_loan UUID, p_tax UUID) RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN p_property IS NOT NULL THEN (SELECT p.name FROM properties p WHERE p.id = p_property)
    ELSE (SELECT string_agg(p.name, '; ' ORDER BY p.name) FROM property_record_links l JOIN properties p ON p.id = l.property_id
           WHERE l.policy_id = p_policy OR l.loan_id = p_loan OR l.tax_bill_id = p_tax) END
$$;

-- ── Critical dates ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE VIEW critical_dates WITH (security_invoker = true) AS
WITH due AS (
  SELECT
    'lease_expiration'::text AS date_type, l.id AS reference_id, t.name AS tenant_name, p.name AS property_name,
    u.suite, l.end_date AS critical_date, NULL::text AS description, l.id AS lease_id
  FROM leases l
  JOIN tenants t ON t.id = l.tenant_id
  JOIN units u ON u.id = l.unit_id
  JOIN properties p ON p.id = u.property_id
  WHERE l.status = 'active' AND l.end_date <= CURRENT_DATE + INTERVAL '90 days'

  UNION ALL

  SELECT 'insurance_expiry', ic.id, t.name, NULL, NULL, ic.expiration_date, NULL, NULL
  FROM insurance_certificates ic
  JOIN tenants t ON t.id = ic.tenant_id
  WHERE ic.expiration_date <= CURRENT_DATE + INTERVAL '90 days'

  UNION ALL

  SELECT CASE WHEN cd.kind = 'other' AND cd.provision_id IS NOT NULL THEN 'notice_deadline' ELSE cd.kind END,
    cd.id, t.name, p.name, u.suite, cd.critical_date, cd.description, l.id
  FROM lease_critical_dates cd
  JOIN leases l ON l.id = cd.lease_id
  JOIN tenants t ON t.id = l.tenant_id
  JOIN units u ON u.id = l.unit_id
  JOIN properties p ON p.id = u.property_id
  WHERE l.status IN ('active', 'pending')
    AND cd.kind <> 'expiration'
    AND cd.critical_date <= CURRENT_DATE + CASE WHEN cd.kind IN ('option_notice', 'termination_notice') OR (cd.kind = 'other' AND cd.provision_id IS NOT NULL) THEN 180 ELSE 90 END
    AND cd.critical_date >= CURRENT_DATE - CASE WHEN cd.kind IN ('rent_step', 'concession_end') THEN 0 ELSE 30 END
    -- 0056: a step reminder written from a schedule that was since replaced.
    AND NOT (cd.kind = 'rent_step' AND cd.source = 'derived'
      AND EXISTS (SELECT 1 FROM lease_rent_schedule s WHERE s.lease_id = cd.lease_id AND s.superseded_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM lease_rent_schedule s WHERE s.lease_id = cd.lease_id AND s.superseded_at IS NULL AND s.effective_start = cd.critical_date))

  UNION ALL

  SELECT 'cpi_adjustment', md5(c.rule_id::text || ':' || c.adj::text)::uuid, c.tenant_name, c.property_name, c.suite, c.adj,
    'CPI rent adjustment: calculate the new rent and add it to the rent schedule (never posted automatically)'
      || COALESCE('; floor ' || round(c.cpi_floor * 100, 2)::text || '%', '')
      || COALESCE('; cap ' || round(c.cpi_cap * 100, 2)::text || '%', ''),
    c.lease_id
  FROM (
    -- Each date is counted from first_adjustment_date, so a month-end date does not drift.
    SELECT r.id AS rule_id, r.lease_id, r.cadence_months, r.cpi_floor, r.cpi_cap, t.name AS tenant_name,
      p.name AS property_name, u.suite, LEAST(r.applies_until, l.end_date) AS until_date,
      (r.created_at AT TIME ZONE 'America/New_York')::date AS entered,
      (r.first_adjustment_date + make_interval(months => n * r.cadence_months))::date AS adj
    FROM lease_escalation_rules r
    JOIN leases l ON l.id = r.lease_id
    JOIN tenants t ON t.id = l.tenant_id
    JOIN units u ON u.id = l.unit_id
    JOIN properties p ON p.id = u.property_id
    CROSS JOIN LATERAL generate_series(0,
      ((EXTRACT(YEAR FROM age(l.end_date, r.first_adjustment_date)) * 12
        + EXTRACT(MONTH FROM age(l.end_date, r.first_adjustment_date)))::int / r.cadence_months)) AS n
    WHERE r.kind = 'cpi' AND r.superseded_at IS NULL AND l.status IN ('active', 'pending')
  ) c
  WHERE c.adj <= c.until_date
    AND c.adj >= c.entered
    AND c.adj <= CURRENT_DATE + 90
    AND (c.adj + make_interval(months => c.cadence_months))::date > CURRENT_DATE
    AND NOT EXISTS (
      SELECT 1 FROM lease_rent_schedule s
      WHERE s.lease_id = c.lease_id AND s.superseded_at IS NULL
        AND s.effective_start >= c.adj - 31
        AND s.effective_start < c.adj + make_interval(months => c.cadence_months)
    )

  UNION ALL

  -- 0056. The party (lender, carrier) stands where a lease row shows the tenant.
  SELECT 'loan_maturity', n.id, n.lender, coalesce(property_record_names(n.property_id, NULL, n.id, NULL), e.name), NULL, n.maturity_date, 'Loan matures', NULL
  FROM property_loans n
  LEFT JOIN gl_entities e ON e.id = n.entity_id
  WHERE n.paid_off_on IS NULL AND n.maturity_date BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + 180

  UNION ALL

  SELECT 'policy_expiration', i.id, i.carrier, coalesce(property_record_names(i.property_id, i.id, NULL, NULL), e.name), NULL, i.ends_on, coalesce(i.kind || ' policy', 'Policy') || ' ends', NULL
  FROM property_insurance_policies i
  LEFT JOIN gl_entities e ON e.id = i.entity_id
  WHERE i.ends_on BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + 90
    AND NOT EXISTS (
      SELECT 1 FROM property_insurance_policies x
      WHERE x.id <> i.id AND property_record_names(x.property_id, x.id, NULL, NULL) IS NOT DISTINCT FROM property_record_names(i.property_id, i.id, NULL, NULL)
        AND (i.property_id IS NOT NULL OR i.covers_several OR x.entity_id = i.entity_id)
        AND lower(btrim(coalesce(x.kind, ''))) = lower(btrim(coalesce(i.kind, ''))) AND x.ends_on > i.ends_on
        -- A later one, not one that runs beside it.
        AND (x.starts_on IS NULL OR x.starts_on >= i.ends_on - 31)
    )

  UNION ALL

  SELECT 'property_tax_due', b.id, b.tax_year || ' property tax', property_record_names(b.property_id, NULL, NULL, b.id), NULL, b.due_on,
    concat_ws(', ', 'Property tax bill due', 'parcel ' || b.parcel, '$' || to_char(b.tax_cents::numeric / 100, 'FM999,999,999,990.00')), NULL
  FROM property_tax_bills b
  WHERE b.paid_on IS NULL AND b.due_on BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + 90
)
SELECT
  date_type, reference_id, tenant_name, property_name, suite, critical_date,
  (critical_date - CURRENT_DATE) AS days_until,
  CASE
    WHEN critical_date < CURRENT_DATE THEN 'overdue'
    WHEN critical_date - CURRENT_DATE <= 30 THEN 'urgent'
    WHEN critical_date - CURRENT_DATE <= 60 THEN 'warning'
    ELSE 'notice'
  END AS urgency,
  description, lease_id
FROM due
ORDER BY days_until ASC;

-- ── Access ─────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE company_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_loans ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_insurance_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_tax_bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_record_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_loads ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_load_items ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t TEXT; f TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_details', 'property_facts', 'property_loans', 'property_insurance_policies', 'property_tax_bills', 'property_record_links', 'record_questions', 'company_loads', 'company_load_items'] LOOP
    EXECUTE 'REVOKE ALL ON ' || t || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'REVOKE TRIGGER, TRUNCATE, REFERENCES ON ' || t || ' FROM service_role';
    IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN EXECUTE 'REVOKE MAINTAIN ON ' || t || ' FROM service_role'; END IF;
  END LOOP;
  -- The log of what was loaded is added to, never edited.
  REVOKE UPDATE, DELETE ON company_loads, company_load_items FROM service_role;
  -- A question is answered, never reworded or removed.
  REVOKE UPDATE, DELETE ON record_questions FROM service_role;
  GRANT UPDATE (confirmed_at, confirmed_by, answer) ON record_questions TO service_role;
  FOREACH f IN ARRAY ARRAY['property_record_names(uuid, uuid, uuid, uuid)', 'company_load_columns(text, boolean)', 'company_load_state()', 'apply_company_load(jsonb)', 'company_lease_endings(jsonb)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;
COMMENT ON COLUMN leases.end_date IS 'Inclusive last day. 2099-12-31 means month to month, no end agreed (server/lib/open-end.ts).';
COMMENT ON TABLE company_load_items IS 'Where each loaded value came from. details holds what the papers said that the app has no field for.';

-- Rollback: DROP FUNCTION apply_company_load(jsonb), company_load_state(), company_load_columns(text, boolean), property_record_names(uuid, uuid, uuid, uuid); restore the
-- critical_dates view from 0041; then drop the nine tables (export them first).
