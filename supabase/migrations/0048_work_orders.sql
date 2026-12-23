-- 0048: work orders — repair requests, vendors' work, preventive maintenance, costs and chargebacks.
--
-- A work order posts nothing to the journal itself. Vendor invoices post as bills (work_order_costs.bill_id
-- links one), and a chargeback is an ordinary tenant charge (type 'other') that the receivables posting
-- (0028/0029) picks up like any other charge.
--
-- Rules, enforced in the database (direct service_role SQL included):
--   W1. Status moves only along wo_can_move(); assigned work needs a vendor or a named person, scheduled
--       work a date. Where the work is and who asked for it never change.
--   W2. Every change is written to work_order_events by trigger, with who made it. Events are insert-only
--       and work orders are never deleted. An update must raise version by one and name its actor.
--   W3. Work whose estimate or recorded cost is above the approval limit cannot be scheduled, started,
--       finished or closed until an administrator has approved at least that amount; nor cancelled when the
--       recorded cost is. A closed or cancelled order takes no cost that would put it above.
--   W4. A schedule occurrence creates one work order, ever: UNIQUE (schedule_id, schedule_due_on).
--   W5. Costs are integer cents, fixed once recorded, corrected by voiding. work_orders.cost_cents is
--       always recomputed from them.
--   W6. A work order has at most one live tenant charge. The link names an 'other' charge of the same
--       lease, cents and key, and that charge can then only be voided, never edited (due date and wording
--       included), revived or deleted.
--   W7. A tenant's actions reach only a request of that tenant that is shared with it, and can only add a
--       note while it is open, or cancel a request the tenant opened before work is assigned or paid for.
--   W8. A cost goes on a live bill of the same vendor and company that is large enough for it. What one
--       tenant is charged for and what the same bill shares with all tenants never pass the bill
--       (wo_bill_conflict; checked when charging, when linking and, in 0045, when approving the bill).
--
-- ORDERING: requires 0016, 0023 (gl_today), 0044 (vendors) and 0045 (bills). Re-runnable. SECURITY INVOKER functions
-- with search_path = public, pg_temp. Messages for the user start with 'gl: '.

CREATE TABLE IF NOT EXISTS work_order_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CONSTRAINT work_order_settings_one_row CHECK (id),
  -- NULL = no limit chosen yet: every estimate and cost needs approval.
  approval_limit_cents BIGINT CONSTRAINT work_order_settings_limit CHECK (approval_limit_cents BETWEEN 0 AND 1000000000),
  emergency_respond_hours INTEGER NOT NULL DEFAULT 2,
  emergency_complete_hours INTEGER NOT NULL DEFAULT 24,
  urgent_respond_hours INTEGER NOT NULL DEFAULT 24,
  urgent_complete_hours INTEGER NOT NULL DEFAULT 72,
  routine_respond_hours INTEGER NOT NULL DEFAULT 48,
  routine_complete_hours INTEGER NOT NULL DEFAULT 240,
  low_respond_hours INTEGER NOT NULL DEFAULT 120,
  low_complete_hours INTEGER NOT NULL DEFAULT 720,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_order_settings_hours CHECK (
    emergency_respond_hours > 0 AND emergency_complete_hours >= emergency_respond_hours AND emergency_complete_hours <= 8760
    AND urgent_respond_hours > 0 AND urgent_complete_hours >= urgent_respond_hours AND urgent_complete_hours <= 8760
    AND routine_respond_hours > 0 AND routine_complete_hours >= routine_respond_hours AND routine_complete_hours <= 8760
    AND low_respond_hours > 0 AND low_complete_hours >= low_respond_hours AND low_complete_hours <= 8760)
);
INSERT INTO work_order_settings (id, updated_by) VALUES (TRUE, 'default') ON CONFLICT (id) DO NOTHING;

-- ── Preventive maintenance ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS work_order_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE,
  property_id UUID NOT NULL REFERENCES properties(id),
  unit_id UUID REFERENCES units(id),
  title TEXT NOT NULL CONSTRAINT work_order_schedules_title CHECK (btrim(title) <> '' AND length(title) <= 150),
  description TEXT NOT NULL CONSTRAINT work_order_schedules_description CHECK (btrim(description) <> '' AND length(description) <= 4000),
  category TEXT NOT NULL CONSTRAINT work_order_schedules_category CHECK (category IN (
    'hvac', 'plumbing', 'electrical', 'roof', 'doors_docks', 'structure', 'parking_grounds', 'life_safety', 'pest', 'cleaning', 'other')),
  urgency TEXT NOT NULL DEFAULT 'routine' CONSTRAINT work_order_schedules_urgency CHECK (urgency IN ('emergency', 'urgent', 'routine', 'low')),
  vendor_id UUID REFERENCES vendors(id),
  estimate_cents BIGINT CONSTRAINT work_order_schedules_estimate CHECK (estimate_cents BETWEEN 1 AND 1000000000),
  every_n INTEGER NOT NULL CONSTRAINT work_order_schedules_every_n CHECK (every_n BETWEEN 1 AND 60),
  every_unit TEXT NOT NULL CONSTRAINT work_order_schedules_every_unit CHECK (every_unit IN ('week', 'month', 'year')),
  first_due_on DATE NOT NULL CONSTRAINT work_order_schedules_first CHECK (first_due_on >= '2000-01-01'),
  -- Occurrences due before this day are never created (set on creation and again on resuming a paused one).
  active_from DATE NOT NULL,
  ends_on DATE,
  lead_days INTEGER NOT NULL DEFAULT 14 CONSTRAINT work_order_schedules_lead CHECK (lead_days BETWEEN 0 AND 90),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL CONSTRAINT work_order_schedules_by CHECK (btrim(created_by) <> ''),
  updated_by TEXT NOT NULL CONSTRAINT work_order_schedules_updated_by CHECK (btrim(updated_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_order_schedules_ends CHECK (ends_on IS NULL OR ends_on >= first_due_on)
);

-- ── Work orders ────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS work_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number BIGINT GENERATED ALWAYS AS IDENTITY,
  request_id UUID NOT NULL UNIQUE,
  property_id UUID NOT NULL REFERENCES properties(id),
  unit_id UUID REFERENCES units(id),
  lease_id UUID REFERENCES leases(id),
  tenant_id UUID REFERENCES tenants(id),
  opened_by_kind TEXT NOT NULL CONSTRAINT work_orders_opened_kind CHECK (opened_by_kind IN ('admin', 'tenant', 'system')),
  opened_by TEXT NOT NULL CONSTRAINT work_orders_opened_by CHECK (btrim(opened_by) <> ''),
  title TEXT NOT NULL CONSTRAINT work_orders_title CHECK (btrim(title) <> '' AND length(title) <= 150),
  description TEXT NOT NULL CONSTRAINT work_orders_description CHECK (btrim(description) <> '' AND length(description) <= 4000),
  access_notes TEXT CONSTRAINT work_orders_access CHECK (length(access_notes) <= 1000),
  category TEXT NOT NULL CONSTRAINT work_orders_category CHECK (category IN (
    'hvac', 'plumbing', 'electrical', 'roof', 'doors_docks', 'structure', 'parking_grounds', 'life_safety', 'pest', 'cleaning', 'other')),
  requested_urgency TEXT NOT NULL,
  urgency TEXT NOT NULL CONSTRAINT work_orders_urgency CHECK (urgency IN ('emergency', 'urgent', 'routine', 'low')),
  status TEXT NOT NULL DEFAULT 'new' CONSTRAINT work_orders_status CHECK (status IN (
    'new', 'triaged', 'assigned', 'scheduled', 'in_progress', 'done', 'closed', 'cancelled')),
  tenant_visible BOOLEAN NOT NULL DEFAULT FALSE,
  vendor_id UUID REFERENCES vendors(id),
  assignee TEXT CONSTRAINT work_orders_assignee CHECK (btrim(assignee) <> '' AND length(assignee) <= 200),
  scheduled_start TIMESTAMPTZ,
  scheduled_end TIMESTAMPTZ,
  estimate_cents BIGINT CONSTRAINT work_orders_estimate CHECK (estimate_cents BETWEEN 1 AND 1000000000),
  approved_cents BIGINT CONSTRAINT work_orders_approved CHECK (approved_cents BETWEEN 1 AND 1000000000000),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  payer TEXT NOT NULL DEFAULT 'undecided' CONSTRAINT work_orders_payer CHECK (payer IN ('undecided', 'landlord', 'tenant', 'shared')),
  payer_reason TEXT CONSTRAINT work_orders_payer_reason CHECK (length(payer_reason) <= 1000),
  cost_cents BIGINT NOT NULL DEFAULT 0,
  respond_by TIMESTAMPTZ,
  complete_by TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  schedule_id UUID REFERENCES work_order_schedules(id),
  schedule_due_on DATE,
  version INTEGER NOT NULL DEFAULT 1,
  last_actor_kind TEXT NOT NULL CONSTRAINT work_orders_actor_kind CHECK (last_actor_kind IN ('admin', 'tenant', 'system')),
  last_actor TEXT NOT NULL CONSTRAINT work_orders_actor CHECK (btrim(last_actor) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_orders_number_key UNIQUE (number),
  CONSTRAINT work_orders_occurrence_once UNIQUE (schedule_id, schedule_due_on),
  CONSTRAINT work_orders_occurrence_pair CHECK ((schedule_id IS NULL) = (schedule_due_on IS NULL)),
  CONSTRAINT work_orders_lease_tenant CHECK ((lease_id IS NULL) = (tenant_id IS NULL)),
  CONSTRAINT work_orders_shared_needs_tenant CHECK (NOT tenant_visible OR tenant_id IS NOT NULL),
  CONSTRAINT work_orders_tenant_opened CHECK (opened_by_kind <> 'tenant' OR (tenant_id IS NOT NULL AND tenant_visible)),
  CONSTRAINT work_orders_window CHECK (scheduled_end IS NULL OR (scheduled_start IS NOT NULL AND scheduled_end >= scheduled_start))
);
CREATE INDEX IF NOT EXISTS work_orders_property_idx ON work_orders (property_id);
CREATE INDEX IF NOT EXISTS work_orders_tenant_idx ON work_orders (tenant_id);
CREATE INDEX IF NOT EXISTS work_orders_status_idx ON work_orders (status);

CREATE TABLE IF NOT EXISTS work_order_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  work_order_id UUID NOT NULL REFERENCES work_orders(id),
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_kind TEXT NOT NULL CONSTRAINT work_order_events_actor_kind CHECK (actor_kind IN ('admin', 'tenant', 'system')),
  actor TEXT NOT NULL CONSTRAINT work_order_events_actor CHECK (btrim(actor) <> ''),
  kind TEXT NOT NULL CONSTRAINT work_order_events_kind CHECK (kind IN (
    'status', 'note', 'assigned', 'scheduled', 'estimate', 'approval', 'urgency', 'category', 'payer', 'sharing', 'cost', 'charge')),
  from_status TEXT,
  to_status TEXT,
  note TEXT CONSTRAINT work_order_events_note CHECK (btrim(note) <> '' AND length(note) <= 4000),
  details JSONB,
  -- Only status moves and notes can be shared; money, vendors and approvals never are.
  visible_to_tenant BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT work_order_events_shared_kinds CHECK (NOT visible_to_tenant OR (kind IN ('status', 'note') AND details IS NULL))
);
CREATE INDEX IF NOT EXISTS work_order_events_order_idx ON work_order_events (work_order_id, seq);

-- What the photos are, not the photos: the app stores no image files for work orders.
CREATE TABLE IF NOT EXISTS work_order_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id UUID NOT NULL REFERENCES work_orders(id),
  file_name TEXT NOT NULL CONSTRAINT work_order_photos_name CHECK (btrim(file_name) <> '' AND length(file_name) <= 200),
  content_type TEXT NOT NULL CONSTRAINT work_order_photos_type CHECK (content_type IN ('image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp')),
  size_bytes BIGINT NOT NULL CONSTRAINT work_order_photos_size CHECK (size_bytes > 0),
  caption TEXT CONSTRAINT work_order_photos_caption CHECK (length(caption) <= 300),
  added_by_kind TEXT NOT NULL CONSTRAINT work_order_photos_by_kind CHECK (added_by_kind IN ('admin', 'tenant')),
  added_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS work_order_photos_order_idx ON work_order_photos (work_order_id);

CREATE TABLE IF NOT EXISTS work_order_costs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id),
  vendor_id UUID REFERENCES vendors(id),
  cost_date DATE NOT NULL,
  amount_cents BIGINT NOT NULL CONSTRAINT work_order_costs_amount CHECK (amount_cents BETWEEN 1 AND 1000000000),
  invoice_number TEXT CONSTRAINT work_order_costs_invoice CHECK (length(invoice_number) <= 100),
  description TEXT NOT NULL CONSTRAINT work_order_costs_description CHECK (btrim(description) <> '' AND length(description) <= 500),
  -- The bill that pays this cost (0045). Deleting a draft bill lets go of its costs.
  bill_id UUID REFERENCES bills(id) ON DELETE SET NULL,
  created_by TEXT NOT NULL CONSTRAINT work_order_costs_by CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_actor TEXT NOT NULL,
  voided_at TIMESTAMPTZ,
  void_reason TEXT,
  CONSTRAINT work_order_costs_void_pair CHECK ((voided_at IS NULL) = (void_reason IS NULL) AND (void_reason IS NULL OR btrim(void_reason) <> ''))
);
CREATE INDEX IF NOT EXISTS work_order_costs_order_idx ON work_order_costs (work_order_id);
CREATE INDEX IF NOT EXISTS work_order_costs_bill_idx ON work_order_costs (bill_id);

-- One row per tenant charge made from a work order. Whether it is still live is charges.voided_at.
CREATE TABLE IF NOT EXISTS work_order_charges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id UUID NOT NULL REFERENCES work_orders(id),
  attempt INTEGER NOT NULL CONSTRAINT work_order_charges_attempt_pos CHECK (attempt >= 1),
  charge_id UUID NOT NULL UNIQUE REFERENCES charges(id),
  lease_id UUID NOT NULL REFERENCES leases(id),
  amount_cents BIGINT NOT NULL CONSTRAINT work_order_charges_amount CHECK (amount_cents BETWEEN 1 AND 1000000000),
  cost_cents BIGINT NOT NULL,
  over_cost_reason TEXT,
  created_by TEXT NOT NULL CONSTRAINT work_order_charges_by CHECK (btrim(created_by) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_order_charges_attempt_once UNIQUE (work_order_id, attempt),
  CONSTRAINT work_order_charges_over_cost CHECK (amount_cents <= cost_cents OR (over_cost_reason IS NOT NULL AND btrim(over_cost_reason) <> ''))
);

-- ── Helpers ────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wo_dollars(p_cents BIGINT) RETURNS TEXT
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT to_char(p_cents / 100.0, 'FM$999,999,999,990.00') $$;

-- W1. Mirrored by TRANSITIONS in server/lib/work-orders.ts (tests/routes/work-orders.test.ts compares them).
CREATE OR REPLACE FUNCTION wo_can_move(p_from TEXT, p_to TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_from
    WHEN 'new' THEN p_to IN ('triaged', 'assigned', 'cancelled')
    WHEN 'triaged' THEN p_to IN ('assigned', 'cancelled')
    WHEN 'assigned' THEN p_to IN ('triaged', 'scheduled', 'in_progress', 'done', 'cancelled')
    WHEN 'scheduled' THEN p_to IN ('assigned', 'in_progress', 'done', 'cancelled')
    WHEN 'in_progress' THEN p_to IN ('scheduled', 'done', 'cancelled')
    WHEN 'done' THEN p_to IN ('in_progress', 'closed')
    WHEN 'closed' THEN p_to = 'in_progress'
    WHEN 'cancelled' THEN p_to = 'triaged'
    ELSE FALSE END
$$;

CREATE OR REPLACE FUNCTION wo_reject_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'gl: % rows are kept as recorded and cannot be changed or deleted', replace(TG_TABLE_NAME, '_', ' ') USING ERRCODE = 'restrict_violation';
END;
$$;

-- ── W1, W2, W3, W5: work order guard ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wo_guard_order() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_set work_order_settings%ROWTYPE;
  v_unit UUID;
  v_property UUID;
  v_tenant UUID;
  v_respond INTEGER;
  v_complete INTEGER;
  v_limit BIGINT;
  v_need BIGINT;
BEGIN
  SELECT * INTO v_set FROM work_order_settings WHERE id;
  v_respond := CASE NEW.urgency WHEN 'emergency' THEN v_set.emergency_respond_hours WHEN 'urgent' THEN v_set.urgent_respond_hours
    WHEN 'routine' THEN v_set.routine_respond_hours ELSE v_set.low_respond_hours END;
  v_complete := CASE NEW.urgency WHEN 'emergency' THEN v_set.emergency_complete_hours WHEN 'urgent' THEN v_set.urgent_complete_hours
    WHEN 'routine' THEN v_set.routine_complete_hours ELSE v_set.low_complete_hours END;

  IF TG_OP = 'INSERT' THEN
    IF NEW.unit_id IS NOT NULL THEN
      SELECT property_id INTO v_property FROM units WHERE id = NEW.unit_id;
      IF v_property IS DISTINCT FROM NEW.property_id THEN
        RAISE EXCEPTION 'gl: that unit is not in this property' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW.lease_id IS NOT NULL THEN
      SELECT l.unit_id, u.property_id, l.tenant_id INTO v_unit, v_property, v_tenant
        FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = NEW.lease_id;
      IF v_property IS DISTINCT FROM NEW.property_id OR (NEW.unit_id IS NOT NULL AND v_unit IS DISTINCT FROM NEW.unit_id)
         OR v_tenant IS DISTINCT FROM NEW.tenant_id THEN
        RAISE EXCEPTION 'gl: that lease does not match the unit, property and tenant' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.status := 'new';
    NEW.version := 1;
    NEW.created_at := now();
    NEW.requested_urgency := NEW.urgency;
    NEW.cost_cents := 0;
    NEW.vendor_id := NULL; NEW.assignee := NULL; NEW.scheduled_start := NULL; NEW.scheduled_end := NULL;
    NEW.approved_cents := NULL; NEW.approved_by := NULL; NEW.approved_at := NULL;
    NEW.responded_at := NULL; NEW.completed_at := NULL; NEW.closed_at := NULL;
    NEW.last_actor_kind := NEW.opened_by_kind;
    NEW.last_actor := NEW.opened_by;
    IF NEW.schedule_id IS NULL THEN
      NEW.respond_by := NEW.created_at + make_interval(hours => v_respond);
      NEW.complete_by := NEW.created_at + make_interval(hours => v_complete);
    ELSE
      -- Planned work is due by the end of its due day, US Central.
      NEW.respond_by := NULL;
      NEW.complete_by := (NEW.schedule_due_on + 1)::timestamp AT TIME ZONE 'America/Chicago';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'gl: this work order changed while you were looking at it; reload and try again' USING ERRCODE = 'unique_violation';
  END IF;
  IF ROW(NEW.id, NEW.number, NEW.request_id, NEW.property_id, NEW.unit_id, NEW.lease_id, NEW.tenant_id, NEW.opened_by_kind, NEW.opened_by,
         NEW.title, NEW.description, NEW.access_notes, NEW.requested_urgency, NEW.schedule_id, NEW.schedule_due_on, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.number, OLD.request_id, OLD.property_id, OLD.unit_id, OLD.lease_id, OLD.tenant_id, OLD.opened_by_kind, OLD.opened_by,
         OLD.title, OLD.description, OLD.access_notes, OLD.requested_urgency, OLD.schedule_id, OLD.schedule_due_on, OLD.created_at) THEN
    RAISE EXCEPTION 'gl: the original request, its place and its tenant cannot change; cancel it and open a new one' USING ERRCODE = 'restrict_violation';
  END IF;
  -- W7
  IF NEW.last_actor_kind = 'tenant' AND (
       NEW.status <> 'cancelled' OR OLD.status NOT IN ('new', 'triaged') OR NOT OLD.tenant_visible
       OR OLD.opened_by_kind <> 'tenant' OR OLD.cost_cents > 0
       OR ROW(NEW.urgency, NEW.category, NEW.tenant_visible, NEW.vendor_id, NEW.assignee, NEW.scheduled_start, NEW.scheduled_end,
              NEW.estimate_cents, NEW.approved_cents, NEW.payer, NEW.payer_reason)
          IS DISTINCT FROM
          ROW(OLD.urgency, OLD.category, OLD.tenant_visible, OLD.vendor_id, OLD.assignee, OLD.scheduled_start, OLD.scheduled_end,
              OLD.estimate_cents, OLD.approved_cents, OLD.payer, OLD.payer_reason)) THEN
    RAISE EXCEPTION 'gl: this request is already being worked on; add a note instead' USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.opened_by_kind = 'tenant' AND NOT NEW.tenant_visible THEN
    RAISE EXCEPTION 'gl: the tenant opened this request, so it stays visible to them' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_visible AND NEW.tenant_id IS NULL THEN
    RAISE EXCEPTION 'gl: this work order has no tenant to share it with' USING ERRCODE = 'check_violation';
  END IF;

  -- Derived columns: whatever the caller sent is replaced.
  SELECT COALESCE(sum(amount_cents), 0)::bigint INTO NEW.cost_cents FROM work_order_costs WHERE work_order_id = NEW.id AND voided_at IS NULL;
  NEW.respond_by := OLD.respond_by;
  NEW.complete_by := OLD.complete_by;
  IF NEW.urgency <> OLD.urgency AND NEW.schedule_id IS NULL THEN
    -- An answer already given is judged by the target it was given under.
    IF OLD.responded_at IS NULL THEN
      NEW.respond_by := NEW.created_at + make_interval(hours => v_respond);
    END IF;
    NEW.complete_by := NEW.created_at + make_interval(hours => v_complete);
  END IF;
  NEW.responded_at := OLD.responded_at;
  NEW.completed_at := OLD.completed_at;
  NEW.closed_at := OLD.closed_at;
  IF NEW.approved_cents IS DISTINCT FROM OLD.approved_cents THEN
    IF NEW.last_actor_kind <> 'admin' THEN
      RAISE EXCEPTION 'gl: only an administrator can approve the cost' USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.approved_by := CASE WHEN NEW.approved_cents IS NULL THEN NULL ELSE NEW.last_actor END;
    NEW.approved_at := CASE WHEN NEW.approved_cents IS NULL THEN NULL ELSE now() END;
  ELSE
    NEW.approved_by := OLD.approved_by;
    NEW.approved_at := OLD.approved_at;
  END IF;
  IF NEW.vendor_id IS NOT NULL AND NEW.vendor_id IS DISTINCT FROM OLD.vendor_id
     AND NOT EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND is_active) THEN
    RAISE EXCEPTION 'gl: that vendor is not active' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payer <> OLD.payer AND NEW.payer NOT IN ('tenant', 'shared')
     AND EXISTS (SELECT 1 FROM work_order_charges w JOIN charges c ON c.id = w.charge_id WHERE w.work_order_id = NEW.id AND c.voided_at IS NULL) THEN
    RAISE EXCEPTION 'gl: the tenant is charged for this work; void the charge first' USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.status <> OLD.status THEN
    IF NOT wo_can_move(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'gl: a work order cannot go from % to %', replace(OLD.status, '_', ' '), replace(NEW.status, '_', ' ') USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.responded_at IS NULL AND OLD.status = 'new' THEN
      NEW.responded_at := now();
    END IF;
    NEW.completed_at := CASE WHEN NEW.status = 'done' THEN now() WHEN NEW.status = 'closed' THEN OLD.completed_at ELSE NULL END;
    NEW.closed_at := CASE WHEN NEW.status IN ('closed', 'cancelled') THEN now() ELSE NULL END;
    v_limit := COALESCE(v_set.approval_limit_cents, 0);
    -- Cancelled work costs what was already spent, not what was estimated.
    v_need := GREATEST(CASE WHEN NEW.status = 'cancelled' THEN 0 ELSE COALESCE(NEW.estimate_cents, 0) END, NEW.cost_cents);
    IF NEW.status IN ('scheduled', 'in_progress', 'done', 'closed', 'cancelled') AND v_need > v_limit AND COALESCE(NEW.approved_cents, 0) < v_need THEN
      RAISE EXCEPTION 'gl: approve % first; it is above your limit of %', wo_dollars(v_need), wo_dollars(v_limit) USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.status IN ('assigned', 'scheduled', 'in_progress', 'done', 'closed') AND NEW.vendor_id IS NULL AND NEW.assignee IS NULL THEN
    RAISE EXCEPTION 'gl: choose a vendor or name who will do the work' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'scheduled' AND NEW.scheduled_start IS NULL THEN
    RAISE EXCEPTION 'gl: choose the date and time of the visit' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS work_orders_guard ON work_orders;
CREATE TRIGGER work_orders_guard BEFORE INSERT OR UPDATE ON work_orders FOR EACH ROW EXECUTE FUNCTION wo_guard_order();
DROP TRIGGER IF EXISTS work_orders_no_delete ON work_orders;
CREATE TRIGGER work_orders_no_delete BEFORE DELETE ON work_orders FOR EACH ROW EXECUTE FUNCTION wo_reject_change();

-- ── W2: history ────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wo_log_order() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_vendor vendors%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, to_status, visible_to_tenant)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'status', 'new', TRUE);
    RETURN NULL;
  END IF;
  IF NEW.vendor_id IS DISTINCT FROM OLD.vendor_id OR NEW.assignee IS DISTINCT FROM OLD.assignee THEN
    SELECT * INTO v_vendor FROM vendors WHERE id = NEW.vendor_id;
    -- The vendor's paperwork as it stood when the work was given to them.
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details) VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'assigned',
      jsonb_build_object('vendor_id', NEW.vendor_id, 'vendor', v_vendor.name, 'assignee', NEW.assignee,
        'insurance_expires_on', v_vendor.coi_expires_on, 'w9_received_on', v_vendor.w9_received_on));
  END IF;
  IF NEW.urgency <> OLD.urgency THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'urgency', jsonb_build_object('from', OLD.urgency, 'to', NEW.urgency));
  END IF;
  IF NEW.category <> OLD.category THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'category', jsonb_build_object('from', OLD.category, 'to', NEW.category));
  END IF;
  IF NEW.estimate_cents IS DISTINCT FROM OLD.estimate_cents THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'estimate', jsonb_build_object('from_cents', OLD.estimate_cents, 'to_cents', NEW.estimate_cents));
  END IF;
  IF NEW.approved_cents IS DISTINCT FROM OLD.approved_cents THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'approval', jsonb_build_object('from_cents', OLD.approved_cents, 'to_cents', NEW.approved_cents));
  END IF;
  IF NEW.payer <> OLD.payer OR NEW.payer_reason IS DISTINCT FROM OLD.payer_reason THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'payer', jsonb_build_object('from', OLD.payer, 'to', NEW.payer, 'reason', NEW.payer_reason));
  END IF;
  IF NEW.tenant_visible <> OLD.tenant_visible THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'sharing', jsonb_build_object('shared_with_tenant', NEW.tenant_visible));
  END IF;
  IF NEW.scheduled_start IS DISTINCT FROM OLD.scheduled_start OR NEW.scheduled_end IS DISTINCT FROM OLD.scheduled_end THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'scheduled', jsonb_build_object('start', NEW.scheduled_start, 'end', NEW.scheduled_end));
  END IF;
  IF NEW.status <> OLD.status THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, from_status, to_status, visible_to_tenant)
      VALUES (NEW.id, NEW.last_actor_kind, NEW.last_actor, 'status', OLD.status, NEW.status, TRUE);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS work_orders_log ON work_orders;
CREATE TRIGGER work_orders_log AFTER INSERT OR UPDATE ON work_orders FOR EACH ROW EXECUTE FUNCTION wo_log_order();

DROP TRIGGER IF EXISTS work_order_events_immutable ON work_order_events;
CREATE TRIGGER work_order_events_immutable BEFORE UPDATE OR DELETE ON work_order_events FOR EACH ROW EXECUTE FUNCTION wo_reject_change();
DROP TRIGGER IF EXISTS work_order_photos_immutable ON work_order_photos;
CREATE TRIGGER work_order_photos_immutable BEFORE UPDATE OR DELETE ON work_order_photos FOR EACH ROW EXECUTE FUNCTION wo_reject_change();

-- Why a bill (0045) and the tenant charges for its work orders recover the same money twice, or NULL. A line
-- shared with tenants goes to all of them; a chargeback bills one. Together they may not pass the bill.
-- p_work_order_id, p_charge_cents: a charge about to be recorded.
CREATE OR REPLACE FUNCTION wo_bill_conflict(p_bill_id UUID, p_work_order_id UUID, p_charge_cents BIGINT) RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN x.shared > 0 AND x.charged > 0 AND x.shared + x.charged > b.total_cents THEN
           format('one tenant is charged for %s of the work on bill %s, and %s of that bill is shared with tenants: together more than the bill. Mark that part of the bill as not shared, or do not charge the one tenant',
             wo_dollars(x.charged), b.bill_number, wo_dollars(x.shared)) END
    FROM bills b, LATERAL (
      SELECT (SELECT coalesce(sum(l.amount_cents), 0) FROM bill_lines l WHERE l.bill_id = b.id AND l.recoverable)::bigint AS shared,
             (SELECT coalesce(sum(LEAST(k.cost, k.charge)), 0) FROM (
                SELECT sum(c.amount_cents) AS cost, CASE WHEN c.work_order_id = p_work_order_id THEN p_charge_cents ELSE
                         coalesce((SELECT sum(w.amount_cents) FROM work_order_charges w JOIN charges h ON h.id = w.charge_id WHERE w.work_order_id = c.work_order_id AND h.voided_at IS NULL), 0) END AS charge
                  FROM work_order_costs c WHERE c.bill_id = b.id AND c.voided_at IS NULL GROUP BY c.work_order_id) k)::bigint AS charged) x
   WHERE b.id = p_bill_id
$$;

-- Called by ap_bill_warnings (0045): a draft that shares a cost which looks like work a tenant was charged for.
CREATE OR REPLACE FUNCTION wo_bill_warnings(p_bill_id UUID) RETURNS TABLE (code TEXT, message TEXT, needs_ack BOOLEAN)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT 'tenant_charged'::text, format('A tenant at %s was already charged %s for the work order "%s", whose cost looks like this bill. If it is the same work, do not share it with tenants, or it is paid for twice.', p.name, wo_dollars(w.amount_cents), o.title), TRUE
    FROM bills b JOIN bill_lines l ON l.bill_id = b.id AND l.recoverable JOIN properties p ON p.id = l.property_id
    JOIN work_orders o ON o.property_id = l.property_id
    JOIN work_order_costs c ON c.work_order_id = o.id AND c.voided_at IS NULL AND c.bill_id IS DISTINCT FROM b.id
    JOIN work_order_charges w ON w.work_order_id = o.id JOIN charges h ON h.id = w.charge_id AND h.voided_at IS NULL
   WHERE b.id = p_bill_id AND b.kind = 'bill' AND (c.vendor_id IS NULL OR c.vendor_id = b.vendor_id)
     AND (regexp_replace(lower(coalesce(c.invoice_number, '')), '[^a-z0-9]', '', 'g') = b.number_key
          OR (c.amount_cents IN (b.total_cents, l.amount_cents) AND abs(c.cost_date - b.bill_date) <= 60))
$$;

-- ── W5: costs ──────────────────────────────────────────────────────────────────────────────────
-- The bill a cost is put on: live, from the same vendor and company, and large enough for its costs.
CREATE OR REPLACE FUNCTION wo_check_cost_bill(p_work_order_id UUID, p_cost_id UUID, p_vendor_id UUID, p_amount_cents BIGINT, p_bill_id UUID) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF NOT FOUND OR b.status = 'void' OR b.kind <> 'bill' THEN
    RAISE EXCEPTION 'gl: choose a bill that is entered and not void' USING ERRCODE = 'check_violation';
  ELSIF p_vendor_id IS NOT NULL AND p_vendor_id <> b.vendor_id THEN
    RAISE EXCEPTION 'gl: that bill is from another vendor' USING ERRCODE = 'check_violation';
  ELSIF b.entity_id IS DISTINCT FROM (SELECT p.gl_entity_id FROM work_orders w JOIN properties p ON p.id = w.property_id WHERE w.id = p_work_order_id) THEN
    RAISE EXCEPTION 'gl: that bill belongs to another company' USING ERRCODE = 'check_violation';
  ELSIF p_amount_cents + (SELECT coalesce(sum(amount_cents), 0) FROM work_order_costs WHERE bill_id = b.id AND voided_at IS NULL AND id <> p_cost_id) > b.total_cents THEN
    RAISE EXCEPTION 'gl: the costs on bill % would come to more than the bill', b.bill_number USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION wo_guard_cost() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_wo work_orders%ROWTYPE;
  v_limit BIGINT;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.bill_id IS NOT NULL THEN
    RAISE EXCEPTION 'gl: add the cost first, then put it on its bill' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- W3: finished orders leave the open list, so a cost that needs approval must reopen one first.
    SELECT * INTO v_wo FROM work_orders WHERE id = NEW.work_order_id FOR UPDATE;
    SELECT COALESCE(approval_limit_cents, 0) INTO v_limit FROM work_order_settings WHERE id;
    IF v_wo.status IN ('closed', 'cancelled') AND v_wo.cost_cents + NEW.amount_cents > GREATEST(v_limit, COALESCE(v_wo.approved_cents, 0)) THEN
      RAISE EXCEPTION 'gl: this brings the cost to %, which needs approval; reopen the work order first', wo_dollars(v_wo.cost_cents + NEW.amount_cents) USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.cost_date > gl_today() THEN
      RAISE EXCEPTION 'gl: the cost date % is in the future', NEW.cost_date USING ERRCODE = 'check_violation';
    END IF;
    NEW.voided_at := NULL;
    NEW.void_reason := NULL;
    NEW.last_actor := NEW.created_by;
    RETURN NEW;
  END IF;
  IF OLD.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'gl: a voided cost cannot change; add it again instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF ROW(NEW.id, NEW.request_id, NEW.work_order_id, NEW.vendor_id, NEW.cost_date, NEW.amount_cents, NEW.invoice_number, NEW.description, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.request_id, OLD.work_order_id, OLD.vendor_id, OLD.cost_date, OLD.amount_cents, OLD.invoice_number, OLD.description, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'gl: a recorded cost cannot change; void it and add the right one' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.bill_id IS NOT NULL AND NEW.bill_id IS DISTINCT FROM OLD.bill_id THEN
    PERFORM wo_check_cost_bill(NEW.work_order_id, NEW.id, NEW.vendor_id, NEW.amount_cents, NEW.bill_id);
  END IF;
  IF NEW.voided_at IS NOT NULL AND EXISTS (SELECT 1 FROM bills WHERE id IN (OLD.bill_id, NEW.bill_id) AND status <> 'void') THEN
    RAISE EXCEPTION 'gl: this cost is on a bill; take it off the bill first' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS work_order_costs_guard ON work_order_costs;
CREATE TRIGGER work_order_costs_guard BEFORE INSERT OR UPDATE ON work_order_costs FOR EACH ROW EXECUTE FUNCTION wo_guard_cost();
DROP TRIGGER IF EXISTS work_order_costs_no_delete ON work_order_costs;
CREATE TRIGGER work_order_costs_no_delete BEFORE DELETE ON work_order_costs FOR EACH ROW EXECUTE FUNCTION wo_reject_change();

CREATE OR REPLACE FUNCTION wo_log_cost() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
    VALUES (NEW.work_order_id, 'admin', NEW.last_actor, 'cost', jsonb_build_object('cost_id', NEW.id, 'amount_cents', NEW.amount_cents,
      'action', CASE WHEN TG_OP = 'INSERT' THEN 'added' WHEN NEW.voided_at IS NOT NULL THEN 'voided' ELSE 'bill link changed' END,
      'reason', NEW.void_reason, 'bill_id', NEW.bill_id));
  -- The guard on work_orders recomputes cost_cents.
  UPDATE work_orders SET version = version + 1, last_actor_kind = 'admin', last_actor = NEW.last_actor WHERE id = NEW.work_order_id;
  -- Checked once the link is in place. A draft bill is checked again when it is approved.
  IF TG_OP = 'UPDATE' AND NEW.bill_id IS DISTINCT FROM OLD.bill_id AND EXISTS (SELECT 1 FROM bills WHERE id = NEW.bill_id AND status = 'approved')
     AND wo_bill_conflict(NEW.bill_id, NULL, 0) IS NOT NULL THEN
    RAISE EXCEPTION 'gl: %', wo_bill_conflict(NEW.bill_id, NULL, 0) USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS work_order_costs_log ON work_order_costs;
CREATE TRIGGER work_order_costs_log AFTER INSERT OR UPDATE ON work_order_costs FOR EACH ROW EXECUTE FUNCTION wo_log_cost();

-- ── W6: chargebacks ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wo_guard_charge_link() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_wo work_orders%ROWTYPE;
  v_c charges%ROWTYPE;
  v_conflict TEXT;
BEGIN
  SELECT * INTO v_wo FROM work_orders WHERE id = NEW.work_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: work order not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_wo.status NOT IN ('done', 'closed', 'cancelled') THEN
    RAISE EXCEPTION 'gl: finish the work before charging the tenant' USING ERRCODE = 'check_violation';
  END IF;
  IF v_wo.payer NOT IN ('tenant', 'shared') THEN
    RAISE EXCEPTION 'gl: decide first that the tenant pays for this work' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM leases l JOIN units u ON u.id = l.unit_id
     WHERE l.id = NEW.lease_id AND u.property_id = v_wo.property_id AND (v_wo.unit_id IS NULL OR l.unit_id = v_wo.unit_id)
       AND (v_wo.tenant_id IS NULL OR l.tenant_id = v_wo.tenant_id)
  ) THEN
    RAISE EXCEPTION 'gl: that lease is not for this work order''s unit and tenant' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM work_order_charges w JOIN charges c ON c.id = w.charge_id WHERE w.work_order_id = NEW.work_order_id AND c.voided_at IS NULL) THEN
    RAISE EXCEPTION 'gl: the tenant is already charged for this work order; void that charge first' USING ERRCODE = 'unique_violation';
  END IF;
  SELECT * INTO v_c FROM charges WHERE id = NEW.charge_id;
  IF v_c.type IS DISTINCT FROM 'other' OR v_c.lease_id IS DISTINCT FROM NEW.lease_id OR v_c.amount * 100 IS DISTINCT FROM NEW.amount_cents::numeric
     OR v_c.voided_at IS NOT NULL OR v_c.idempotency_key IS DISTINCT FROM 'work_order:' || NEW.work_order_id::text || ':' || NEW.attempt::text THEN
    RAISE EXCEPTION 'gl: the tenant charge does not match this work order' USING ERRCODE = 'check_violation';
  END IF;
  -- FOR UPDATE: approval holds the same rows, so a bill cannot be approved as shared while this is recorded.
  PERFORM 1 FROM bills WHERE id IN (SELECT bill_id FROM work_order_costs WHERE work_order_id = NEW.work_order_id AND voided_at IS NULL) ORDER BY id FOR UPDATE;
  SELECT min(wo_bill_conflict(b.id, NEW.work_order_id, NEW.amount_cents)) INTO v_conflict FROM bills b
   WHERE b.status = 'approved' AND b.id IN (SELECT bill_id FROM work_order_costs WHERE work_order_id = NEW.work_order_id AND voided_at IS NULL);
  IF v_conflict IS NOT NULL THEN
    RAISE EXCEPTION 'gl: %', v_conflict USING ERRCODE = 'check_violation';
  END IF;
  NEW.cost_cents := v_wo.cost_cents;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS work_order_charges_guard ON work_order_charges;
CREATE TRIGGER work_order_charges_guard BEFORE INSERT ON work_order_charges FOR EACH ROW EXECUTE FUNCTION wo_guard_charge_link();
DROP TRIGGER IF EXISTS work_order_charges_immutable ON work_order_charges;
CREATE TRIGGER work_order_charges_immutable BEFORE UPDATE OR DELETE ON work_order_charges FOR EACH ROW EXECUTE FUNCTION wo_reject_change();

-- A tenant charge made from a work order can be voided and nothing else.
CREATE OR REPLACE FUNCTION wo_guard_linked_charge() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM work_order_charges WHERE charge_id = OLD.id) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'gl: this charge came from a work order; void it there instead' USING ERRCODE = 'restrict_violation';
  END IF;
  IF to_jsonb(NEW) - ARRAY['voided_at', 'void_reason'] IS DISTINCT FROM to_jsonb(OLD) - ARRAY['voided_at', 'void_reason']
     OR (OLD.voided_at IS NOT NULL AND NEW.voided_at IS DISTINCT FROM OLD.voided_at) THEN
    RAISE EXCEPTION 'gl: this charge came from a work order; void it there and charge again' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS charges_work_order_guard ON charges;
CREATE TRIGGER charges_work_order_guard BEFORE UPDATE OR DELETE ON charges FOR EACH ROW EXECUTE FUNCTION wo_guard_linked_charge();

-- ── W4: schedules ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wo_guard_schedule() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.unit_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM units WHERE id = NEW.unit_id AND property_id = NEW.property_id) THEN
      RAISE EXCEPTION 'gl: that unit is not in this property' USING ERRCODE = 'check_violation';
    END IF;
    NEW.active_from := COALESCE(NEW.active_from, gl_today());
    RETURN NEW;
  END IF;
  IF ROW(NEW.id, NEW.request_id, NEW.property_id, NEW.unit_id, NEW.first_due_on, NEW.every_n, NEW.every_unit, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.request_id, OLD.property_id, OLD.unit_id, OLD.first_due_on, OLD.every_n, OLD.every_unit, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'gl: a schedule''s place, first date and interval cannot change; pause it and add a new one' USING ERRCODE = 'restrict_violation';
  END IF;
  -- What came due while it was paused is skipped, not created in a burst.
  -- The same when a schedule that had ended is given a later last date.
  NEW.active_from := CASE WHEN (NEW.is_active AND NOT OLD.is_active) OR (OLD.ends_on < gl_today() AND NEW.ends_on IS DISTINCT FROM OLD.ends_on) THEN GREATEST(OLD.active_from, gl_today()) ELSE OLD.active_from END;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS work_order_schedules_guard ON work_order_schedules;
CREATE TRIGGER work_order_schedules_guard BEFORE INSERT OR UPDATE ON work_order_schedules FOR EACH ROW EXECUTE FUNCTION wo_guard_schedule();
DROP TRIGGER IF EXISTS work_order_schedules_no_delete ON work_order_schedules;
CREATE TRIGGER work_order_schedules_no_delete BEFORE DELETE ON work_order_schedules FOR EACH ROW EXECUTE FUNCTION wo_reject_change();

-- The k-th due date, always counted from the first one (Jan 31, Feb 28, Mar 31: no drift).
CREATE OR REPLACE FUNCTION wo_occurrence(p_first DATE, p_every_n INTEGER, p_every_unit TEXT, p_k INTEGER) RETURNS DATE
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_every_unit
    WHEN 'week' THEN p_first + 7 * p_every_n * p_k
    WHEN 'month' THEN (p_first::timestamp + make_interval(months => p_every_n * p_k))::date
    WHEN 'year' THEN (p_first::timestamp + make_interval(months => 12 * p_every_n * p_k))::date END
$$;

-- Occurrences that should have a work order by p_as_of and do not.
CREATE OR REPLACE FUNCTION wo_due_occurrences(p_as_of DATE)
RETURNS TABLE (schedule_id UUID, due_on DATE)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  s work_order_schedules%ROWTYPE;
  k INTEGER;
  d DATE;
BEGIN
  FOR s IN SELECT * FROM work_order_schedules WHERE is_active ORDER BY id LOOP
    k := 0;
    LOOP
      d := wo_occurrence(s.first_due_on, s.every_n, s.every_unit, k);
      EXIT WHEN d - s.lead_days > p_as_of OR (s.ends_on IS NOT NULL AND d > s.ends_on);
      IF d >= s.active_from AND NOT EXISTS (SELECT 1 FROM work_orders w WHERE w.schedule_id = s.id AND w.schedule_due_on = d) THEN
        schedule_id := s.id;
        due_on := d;
        RETURN NEXT;
      END IF;
      k := k + 1;
    END LOOP;
  END LOOP;
END;
$$;

-- Creates the work orders wo_due_occurrences lists. Safe to run any number of times, from the page or a
-- timer. p_expected: the count the caller previewed, or NULL to create whatever is due.
CREATE OR REPLACE FUNCTION wo_run_schedules(p_as_of DATE, p_expected INTEGER, p_actor TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  o RECORD;
  s work_order_schedules%ROWTYPE;
  v_id UUID;
  v_count INTEGER := 0;
BEGIN
  IF p_as_of IS NULL OR p_as_of > gl_today() THEN
    RAISE EXCEPTION 'gl: maintenance can be created up to today, not %', p_as_of USING ERRCODE = 'check_violation';
  END IF;
  -- Two runs at once: the second waits here, then finds nothing left to create.
  PERFORM 1 FROM work_order_schedules WHERE is_active ORDER BY id FOR UPDATE;
  FOR o IN SELECT * FROM wo_due_occurrences(p_as_of) LOOP
    SELECT * INTO s FROM work_order_schedules WHERE id = o.schedule_id;
    INSERT INTO work_orders (request_id, property_id, unit_id, opened_by_kind, opened_by, title, description, category, urgency, estimate_cents,
                             schedule_id, schedule_due_on, requested_urgency, complete_by, last_actor_kind, last_actor)
      -- A unit moved to another property takes its maintenance along.
      VALUES (gen_random_uuid(), COALESCE((SELECT u.property_id FROM units u WHERE u.id = s.unit_id), s.property_id), s.unit_id, 'system', 'Maintenance schedule (run by ' || p_actor || ')', s.title, s.description, s.category,
              s.urgency, s.estimate_cents, s.id, o.due_on, s.urgency, now(), 'system', 'Maintenance schedule')
      RETURNING id INTO v_id;
    IF s.vendor_id IS NOT NULL AND EXISTS (SELECT 1 FROM vendors WHERE id = s.vendor_id AND is_active) THEN
      UPDATE work_orders SET status = 'assigned', vendor_id = s.vendor_id, version = version + 1 WHERE id = v_id;
    END IF;
    v_count := v_count + 1;
  END LOOP;
  IF p_expected IS NOT NULL AND v_count <> p_expected THEN
    RAISE EXCEPTION 'gl: the maintenance due has changed; preview it again' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN v_count;
END;
$$;

-- ── Write path ─────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wo_add_photos(p_id UUID, p_photos JSONB, p_actor_kind TEXT, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_photos IS NULL THEN
    RETURN;
  END IF;
  IF jsonb_typeof(p_photos) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'gl: photos must be a list' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO work_order_photos (work_order_id, file_name, content_type, size_bytes, caption, added_by_kind, added_by)
    SELECT p_id, x.file_name, x.content_type, x.size_bytes, x.caption, p_actor_kind, p_actor
      FROM jsonb_to_recordset(p_photos) AS x(file_name TEXT, content_type TEXT, size_bytes BIGINT, caption TEXT);
  IF (SELECT count(*) FROM work_order_photos WHERE work_order_id = p_id) > 20 THEN
    RAISE EXCEPTION 'gl: a work order can list up to 20 photos' USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- Opens a request. For a tenant (p_tenant_id set) the lease must be that tenant's own and decides the
-- property; p_unit_id NULL means a shared area. The same p_request_id sent twice returns the first one.
CREATE OR REPLACE FUNCTION wo_create(
  p_request_id UUID, p_property_id UUID, p_unit_id UUID, p_lease_id UUID, p_title TEXT, p_description TEXT, p_access_notes TEXT,
  p_category TEXT, p_urgency TEXT, p_tenant_visible BOOLEAN, p_photos JSONB, p_actor TEXT, p_tenant_id UUID
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_kind TEXT := CASE WHEN p_tenant_id IS NULL THEN 'admin' ELSE 'tenant' END;
  v_property UUID := p_property_id;
  v_tenant UUID;
  v_old work_orders%ROWTYPE;
  v_id UUID;
BEGIN
  IF p_lease_id IS NOT NULL THEN
    SELECT l.tenant_id, u.property_id INTO v_tenant, v_property FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = p_lease_id;
    IF v_tenant IS NULL OR (p_tenant_id IS NOT NULL AND v_tenant <> p_tenant_id) THEN
      RAISE EXCEPTION 'gl: lease not found' USING ERRCODE = 'no_data_found';
    END IF;
    IF p_property_id IS NOT NULL AND p_property_id <> v_property THEN
      RAISE EXCEPTION 'gl: that lease is not in this property' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_tenant_id IS NOT NULL THEN
    RAISE EXCEPTION 'gl: lease not found' USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO work_orders (request_id, property_id, unit_id, lease_id, tenant_id, opened_by_kind, opened_by, title, description, access_notes, category,
                           urgency, requested_urgency, tenant_visible, complete_by, last_actor_kind, last_actor)
    VALUES (p_request_id, v_property, p_unit_id, p_lease_id, v_tenant, v_kind, p_actor, p_title, p_description, p_access_notes, p_category,
            p_urgency, p_urgency, p_tenant_id IS NOT NULL OR p_tenant_visible, now(), v_kind, p_actor)
    ON CONFLICT (request_id) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT * INTO v_old FROM work_orders WHERE request_id = p_request_id;
    IF v_old.opened_by_kind <> v_kind OR v_old.lease_id IS DISTINCT FROM p_lease_id OR v_old.property_id <> v_property
       OR v_old.unit_id IS DISTINCT FROM p_unit_id OR v_old.title <> p_title OR v_old.description <> p_description
       OR v_old.requested_urgency <> p_urgency OR v_old.access_notes IS DISTINCT FROM p_access_notes THEN
      RAISE EXCEPTION 'gl: this form was already sent; reload the page and start again' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN v_old.id;
  END IF;
  PERFORM wo_add_photos(v_id, p_photos, v_kind, p_actor);
  RETURN v_id;
END;
$$;

-- An administrator's change. p_patch holds only the columns to change; p_version is the version they saw.
CREATE OR REPLACE FUNCTION wo_update(p_id UUID, p_version INTEGER, p_patch JSONB, p_note TEXT, p_note_visible BOOLEAN, p_actor TEXT) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old work_orders%ROWTYPE;
  v_new work_orders%ROWTYPE;
  v_bad TEXT;
BEGIN
  SELECT * INTO v_old FROM work_orders WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: work order not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_old.version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'gl: this work order changed while you were looking at it; reload and try again' USING ERRCODE = 'unique_violation';
  END IF;
  SELECT k INTO v_bad FROM jsonb_object_keys(p_patch) AS k WHERE k <> ALL (ARRAY['status', 'urgency', 'category', 'vendor_id', 'assignee',
    'scheduled_start', 'scheduled_end', 'estimate_cents', 'approved_cents', 'payer', 'payer_reason', 'tenant_visible']::text[]) LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'gl: % cannot be changed', v_bad USING ERRCODE = 'check_violation';
  END IF;
  v_new := jsonb_populate_record(v_old, p_patch);
  IF v_new.status <> v_old.status AND (v_new.status = 'cancelled' OR v_old.status IN ('done', 'closed', 'cancelled') AND v_new.status <> 'closed')
     AND COALESCE(btrim(p_note), '') = '' THEN
    RAISE EXCEPTION 'gl: say why in a note' USING ERRCODE = 'check_violation';
  END IF;
  IF v_new.approved_cents IS NOT NULL AND v_new.approved_cents IS DISTINCT FROM v_old.approved_cents
     AND v_new.approved_cents < GREATEST(COALESCE(v_new.estimate_cents, 0), v_old.cost_cents) THEN
    RAISE EXCEPTION 'gl: the amount to approve is now %', wo_dollars(GREATEST(COALESCE(v_new.estimate_cents, 0), v_old.cost_cents)) USING ERRCODE = 'check_violation';
  END IF;
  UPDATE work_orders SET status = v_new.status, urgency = v_new.urgency, category = v_new.category, vendor_id = v_new.vendor_id, assignee = v_new.assignee,
         scheduled_start = v_new.scheduled_start, scheduled_end = v_new.scheduled_end, estimate_cents = v_new.estimate_cents, approved_cents = v_new.approved_cents,
         payer = v_new.payer, payer_reason = v_new.payer_reason, tenant_visible = v_new.tenant_visible,
         version = version + 1, last_actor_kind = 'admin', last_actor = p_actor
   WHERE id = p_id;
  IF COALESCE(btrim(p_note), '') <> '' THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, note, visible_to_tenant)
      VALUES (p_id, 'admin', p_actor, 'note', btrim(p_note), COALESCE(p_note_visible, FALSE) AND v_new.tenant_visible);
  END IF;
  RETURN p_version + 1;
END;
$$;

CREATE OR REPLACE FUNCTION wo_add_note(p_id UUID, p_note TEXT, p_visible BOOLEAN, p_photos JSONB, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shared BOOLEAN;
BEGIN
  SELECT tenant_visible INTO v_shared FROM work_orders WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: work order not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_visible AND NOT v_shared THEN
    RAISE EXCEPTION 'gl: this work order is not shared with the tenant, so the note cannot be' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, note, visible_to_tenant) VALUES (p_id, 'admin', p_actor, 'note', btrim(p_note), p_visible);
  PERFORM wo_add_photos(p_id, p_photos, 'admin', p_actor);
END;
$$;

-- W7. The tenant's own two actions. Another tenant's request, or one not shared, is simply not found.
CREATE OR REPLACE FUNCTION wo_tenant_action(p_id UUID, p_tenant_id UUID, p_action TEXT, p_note TEXT, p_photos JSONB, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status TEXT;
BEGIN
  SELECT status INTO v_status FROM work_orders WHERE id = p_id AND tenant_id = p_tenant_id AND tenant_visible FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: request not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_action = 'cancel' AND v_status = 'cancelled' THEN
    RETURN;
  ELSIF p_action = 'note' AND v_status IN ('closed', 'cancelled') THEN
    -- Nobody watches a closed request: say so instead of filing the note.
    RAISE EXCEPTION 'gl: this request is closed; please send a new request' USING ERRCODE = 'check_violation';
  ELSIF p_action = 'cancel' THEN
    UPDATE work_orders SET status = 'cancelled', version = version + 1, last_actor_kind = 'tenant', last_actor = p_actor WHERE id = p_id;
  ELSIF p_action IS DISTINCT FROM 'note' THEN
    RAISE EXCEPTION 'gl: unknown action' USING ERRCODE = 'check_violation';
  END IF;
  IF p_action = 'note' OR COALESCE(btrim(p_note), '') <> '' THEN
    INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, note, visible_to_tenant) VALUES (p_id, 'tenant', p_actor, 'note', btrim(p_note), TRUE);
  END IF;
  PERFORM wo_add_photos(p_id, p_photos, 'tenant', p_actor);
END;
$$;

CREATE OR REPLACE FUNCTION wo_add_cost(
  p_id UUID, p_request_id UUID, p_vendor_id UUID, p_cost_date DATE, p_amount_cents BIGINT, p_invoice_number TEXT, p_description TEXT, p_actor TEXT
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old work_order_costs%ROWTYPE;
  v_id UUID;
BEGIN
  PERFORM 1 FROM work_orders WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: work order not found' USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO work_order_costs (request_id, work_order_id, vendor_id, cost_date, amount_cents, invoice_number, description, created_by, last_actor)
    VALUES (p_request_id, p_id, p_vendor_id, p_cost_date, p_amount_cents, p_invoice_number, p_description, p_actor, p_actor)
    ON CONFLICT (request_id) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT * INTO v_old FROM work_order_costs WHERE request_id = p_request_id;
    IF v_old.work_order_id <> p_id OR v_old.amount_cents <> p_amount_cents OR v_old.cost_date <> p_cost_date OR v_old.description <> p_description
       OR v_old.invoice_number IS DISTINCT FROM p_invoice_number OR v_old.vendor_id IS DISTINCT FROM p_vendor_id OR v_old.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'gl: this form was already sent; reload the page and start again' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN v_old.id;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION wo_void_cost(p_id UUID, p_cost_id UUID, p_reason TEXT, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM work_orders WHERE id = p_id FOR UPDATE;
  UPDATE work_order_costs SET voided_at = now(), void_reason = btrim(p_reason), last_actor = p_actor WHERE id = p_cost_id AND work_order_id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: cost not found' USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

-- For the bills module: ties a cost to the bill that pays it (NULL unties it).
CREATE OR REPLACE FUNCTION wo_link_bill(p_cost_id UUID, p_bill_id UUID, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_wo UUID;
  v_bill UUID;
BEGIN
  SELECT work_order_id INTO v_wo FROM work_order_costs WHERE id = p_cost_id;
  PERFORM 1 FROM work_orders WHERE id = v_wo FOR UPDATE;
  SELECT bill_id INTO v_bill FROM work_order_costs WHERE id = p_cost_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: cost not found' USING ERRCODE = 'no_data_found';
  END IF;
  -- A voided bill no longer pays for anything, so its costs can move to the one that replaced it.
  IF p_bill_id IS NOT NULL AND v_bill IS NOT NULL AND v_bill <> p_bill_id AND EXISTS (SELECT 1 FROM bills WHERE id = v_bill AND status <> 'void') THEN
    RAISE EXCEPTION 'gl: this cost is already on another bill' USING ERRCODE = 'unique_violation';
  END IF;
  IF v_bill IS DISTINCT FROM p_bill_id THEN
    UPDATE work_order_costs SET bill_id = p_bill_id, last_actor = p_actor WHERE id = p_cost_id;
  END IF;
END;
$$;

-- Charges the tenant for the work: one 'other' charge, exactly once. p_attempt is 1, or one more than the
-- number of earlier (voided) charges, so a late retry of a voided request can never charge again.
CREATE OR REPLACE FUNCTION wo_charge_tenant(
  p_id UUID, p_attempt INTEGER, p_lease_id UUID, p_amount_cents BIGINT, p_due_date DATE, p_description TEXT, p_over_cost_reason TEXT, p_actor TEXT
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cost BIGINT;
  v_link work_order_charges%ROWTYPE;
  v_count INTEGER;
  v_key TEXT := 'work_order:' || p_id::text || ':' || p_attempt::text;
  v_charge UUID;
BEGIN
  SELECT cost_cents INTO v_cost FROM work_orders WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: work order not found' USING ERRCODE = 'no_data_found';
  END IF;
  SELECT * INTO v_link FROM work_order_charges WHERE work_order_id = p_id AND attempt = p_attempt;
  IF FOUND THEN
    IF v_link.lease_id = p_lease_id AND v_link.amount_cents = p_amount_cents
       AND EXISTS (SELECT 1 FROM charges WHERE id = v_link.charge_id AND voided_at IS NULL) THEN
      RETURN v_link.charge_id;
    END IF;
    RAISE EXCEPTION 'gl: the tenant was already charged for this work order; reload to see it' USING ERRCODE = 'unique_violation';
  END IF;
  SELECT count(*) INTO v_count FROM work_order_charges WHERE work_order_id = p_id;
  IF p_attempt IS DISTINCT FROM v_count + 1 THEN
    RAISE EXCEPTION 'gl: the charges on this work order changed; reload and try again' USING ERRCODE = 'unique_violation';
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents < 1 OR p_amount_cents > 1000000000 THEN
    RAISE EXCEPTION 'gl: enter the amount to charge' USING ERRCODE = 'check_violation';
  END IF;
  IF p_amount_cents > v_cost AND COALESCE(btrim(p_over_cost_reason), '') = '' THEN
    RAISE EXCEPTION 'gl: % is more than the recorded cost of %; say why', wo_dollars(p_amount_cents), wo_dollars(v_cost) USING ERRCODE = 'check_violation';
  END IF;
  IF p_due_date IS NULL OR p_due_date < gl_today() THEN
    RAISE EXCEPTION 'gl: the due date cannot be in the past' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM charges WHERE idempotency_key = v_key) THEN
    RAISE EXCEPTION 'gl: a charge entered by hand already uses this work order''s reference; nothing was charged' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO charges (lease_id, charge_date, due_date, period_start, period_end, type, amount, description, source, idempotency_key)
    VALUES (p_lease_id, gl_today(), p_due_date, gl_today(), gl_today(), 'other', round(p_amount_cents / 100.0, 2), btrim(p_description), 'manual', v_key)
    RETURNING id INTO v_charge;
  INSERT INTO work_order_charges (work_order_id, attempt, charge_id, lease_id, amount_cents, cost_cents, over_cost_reason, created_by)
    VALUES (p_id, p_attempt, v_charge, p_lease_id, p_amount_cents, v_cost, NULLIF(btrim(p_over_cost_reason), ''), p_actor);
  INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details) VALUES (p_id, 'admin', p_actor, 'charge',
    jsonb_build_object('action', 'charged', 'charge_id', v_charge, 'amount_cents', p_amount_cents, 'cost_cents', v_cost, 'reason', NULLIF(btrim(p_over_cost_reason), '')));
  UPDATE work_orders SET version = version + 1, last_actor_kind = 'admin', last_actor = p_actor WHERE id = p_id;
  RETURN v_charge;
END;
$$;

-- Voids the charge (0016's columns); the receivables posting then reverses it in the journal.
CREATE OR REPLACE FUNCTION wo_void_charge(p_id UUID, p_charge_id UUID, p_reason TEXT, p_actor TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_voided TIMESTAMPTZ;
BEGIN
  PERFORM 1 FROM work_orders WHERE id = p_id FOR UPDATE;
  SELECT c.voided_at INTO v_voided FROM work_order_charges w JOIN charges c ON c.id = w.charge_id
   WHERE w.work_order_id = p_id AND w.charge_id = p_charge_id FOR UPDATE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gl: charge not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_voided IS NOT NULL THEN
    RETURN;
  END IF;
  IF COALESCE(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'gl: say why the charge is voided' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE charges SET voided_at = now(), void_reason = btrim(p_reason) WHERE id = p_charge_id;
  INSERT INTO work_order_events (work_order_id, actor_kind, actor, kind, details)
    VALUES (p_id, 'admin', p_actor, 'charge', jsonb_build_object('action', 'voided', 'charge_id', p_charge_id, 'reason', btrim(p_reason)));
  UPDATE work_orders SET version = version + 1, last_actor_kind = 'admin', last_actor = p_actor WHERE id = p_id;
END;
$$;

-- ── Access (0023's pattern) ────────────────────────────────────────────────────────────────────
ALTER TABLE work_order_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_order_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_order_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_order_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_order_charges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON work_order_settings, work_order_schedules, work_orders, work_order_events, work_order_photos, work_order_costs, work_order_charges
  FROM PUBLIC, anon, authenticated;
REVOKE TRIGGER, TRUNCATE, REFERENCES ON work_order_settings, work_order_schedules, work_orders, work_order_events, work_order_photos, work_order_costs, work_order_charges
  FROM service_role;
REVOKE DELETE ON work_order_settings, work_order_schedules, work_orders, work_order_costs FROM service_role;
REVOKE UPDATE, DELETE ON work_order_events, work_order_photos, work_order_charges FROM service_role;
DO $$
DECLARE f TEXT;
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON work_order_settings, work_order_schedules, work_orders, work_order_events, work_order_photos, work_order_costs, work_order_charges FROM service_role';
  END IF;
  FOREACH f IN ARRAY ARRAY[
    'wo_dollars(bigint)', 'wo_can_move(text, text)', 'wo_occurrence(date, integer, text, integer)', 'wo_due_occurrences(date)',
    'wo_run_schedules(date, integer, text)', 'wo_add_photos(uuid, jsonb, text, text)',
    'wo_create(uuid, uuid, uuid, uuid, text, text, text, text, text, boolean, jsonb, text, uuid)',
    'wo_update(uuid, integer, jsonb, text, boolean, text)', 'wo_add_note(uuid, text, boolean, jsonb, text)',
    'wo_tenant_action(uuid, uuid, text, text, jsonb, text)',
    'wo_add_cost(uuid, uuid, uuid, date, bigint, text, text, text)', 'wo_void_cost(uuid, uuid, text, text)', 'wo_link_bill(uuid, uuid, text)',
    'wo_bill_conflict(uuid, uuid, bigint)', 'wo_bill_warnings(uuid)', 'wo_check_cost_bill(uuid, uuid, uuid, bigint, uuid)',
    'wo_charge_tenant(uuid, integer, uuid, bigint, date, text, text, text)', 'wo_void_charge(uuid, uuid, text, text)'] LOOP
    EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || f || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || f || ' TO service_role';
  END LOOP;
END $$;

COMMENT ON TABLE work_orders IS 'Repair and maintenance requests. Every change is logged to work_order_events by trigger. Posts nothing to the journal.';
COMMENT ON TABLE work_order_charges IS 'Tenant charges made from work orders. At most one live charge per work order; live means charges.voided_at IS NULL.';
COMMENT ON COLUMN work_order_costs.bill_id IS 'The bill that pays this cost; set through wo_link_bill.';
