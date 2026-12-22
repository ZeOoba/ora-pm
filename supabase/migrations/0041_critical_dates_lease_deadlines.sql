-- 0041: option, notice, rent-step and CPI dates in the critical_dates view (audit 2026-12-21,
-- abstracted-critical-dates-never-alert + cpi-adjustment-not-calendared)
--
-- Lease approval (0033) stores option-notice, termination-notice, rent-step and concession dates in
-- lease_critical_dates, and CPI rules in lease_escalation_rules. The Critical Dates page, Today and the alert
-- digest all read the critical_dates VIEW, which only listed lease expirations and COI expiries, so none of
-- those dates ever reached anyone. This adds them. Read-only: no table, row or charge changes.
--
-- What is listed (active and pending leases only):
--   option_notice, termination_notice   from 180 days out until 30 days past (a missed window must be seen).
--   notice_deadline                     an 'other' date that came from a lease provision (relocation, assignment ...):
--                                       same window as the two notices above.
--   insurance_cert, cam_reconciliation, other   from 90 days out until 30 days past.
--   rent_step, concession_end           from 90 days out until the day itself (billing applies them alone).
--   expiration                          never: lease_expiration already covers it.
--   cpi_adjustment                      each date of an active CPI rule, from 90 days out. CPI rent is never
--                                       posted automatically, so a passed date stays 'overdue' until a rent
--                                       schedule row starting around it exists, or the next adjustment is due.
--                                       Dates before the rule was entered are left out: the lease was uploaded
--                                       with the rent then in force.
--
-- New trailing columns: description and lease_id (NULL for a COI). reference_id stays unique per row (the alert
-- job pages on it): a stored date uses its own id; a CPI date uses an id derived from the rule and the date.
--
-- security_invoker is restated because CREATE OR REPLACE VIEW without it would drop 0012's setting.
-- PRE-FLIGHT (read-only): SELECT date_type, count(*) FROM critical_dates GROUP BY 1;  -- the two existing types must be unchanged after
-- DEPLOY ORDER: the app first, then this. The new app works with the old view; the old Today page labels every
--   kind it does not know "COI expires", and the old digest drops notices more than 90 days out.
-- RE-RUNNABLE. Rollback: DROP VIEW critical_dates, then re-run its 0004 definition and 0012's ALTER VIEW.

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
