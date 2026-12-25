// GET /api/data-health: incomplete or contradictory records, and where to fix each. Read-only; the rules are in
// server/lib/data-health.ts. Every read is keyset-paged and any failed read is a 500: a partial read would report
// records as missing that exist, or call the data clean when it was not looked at. Admin only (not in ADMIN_EXEMPT).
import { Hono } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import {
  buildDataHealth, type HealthCertificate, type HealthFacts, type HealthLease, type HealthLoan, type HealthPolicy,
  type HealthLink, type HealthProperty, type HealthRecurring, type HealthTenant, type HealthUnit, type HealthVendor,
} from '../lib/data-health'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const dataHealthRouter = new Hono<{ Bindings: Env }>()

dataHealthRouter.get('/', async (c) => {
  const db = getDb(c.env)
  const all = <T>(table: string, columns: string, key = 'id', current = false) =>
    fetchAllPages<T>((after) => {
      let q = db.from(table).select(columns)
      if (current) q = q.is('superseded_at', null)
      if (after !== null) q = q.gt(key, after)
      return q.order(key).limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: T[] | null; error: { message: string } | null }>
    }, (r) => (r as Record<string, string>)[key])

  const [properties, facts, units, tenants, leases, recurring, certificates, policies, links, loans, vendors] = await Promise.all([
    all<HealthProperty>('properties', 'id, name, zip, total_sf, cam_denominator_rsf, gl_entity_id'),
    all<HealthFacts>('property_facts', 'property_id, parcel, holding', 'property_id'),
    all<HealthUnit>('units', 'id, property_id, suite, sf, status'),
    all<HealthTenant>('tenants', 'id, name, legal_name, contact_email, contact_phone, notice_address'),
    all<HealthLease>('leases', 'id, tenant_id, unit_id, status, start_date, end_date, rent_type, base_rent_monthly, cam_estimate_monthly, expense_stop_amount, base_year, base_year_expense_amount, proportionate_share_pct, recoverable_categories, base_year_categories, cam_annual_cap, cam_cap_through, cam_reconciled'),
    all<HealthRecurring>('lease_recurring_charges', 'id, lease_id, type, effective_start, effective_end', 'id', true),
    all<HealthCertificate>('insurance_certificates', 'id, tenant_id, policy_type, effective_date, expiration_date'),
    all<HealthPolicy>('property_insurance_policies', 'id, property_id, entity_id, covers_several, starts_on, ends_on'),
    all<HealthLink>('property_record_links', 'id, property_id, policy_id, loan_id'),
    all<HealthLoan>('property_loans', 'id, property_id, entity_id, covers_several, lender, rate_pct, maturity_date, balance_cents, balance_on, paid_off_on'),
    all<HealthVendor>('vendors', 'id, name, is_active, w9_received_on, tin_last4, tax_classification, coi_expires_on'),
  ])
  const failed = [properties, facts, units, tenants, leases, recurring, certificates, policies, links, loans, vendors].find((r) => r.error)
  if (failed?.error) return dbError(c, failed.error, 'Failed to check the records')

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
  return c.json(buildDataHealth({
    today, properties: properties.data, facts: facts.data, units: units.data, tenants: tenants.data, leases: leases.data, recurring: recurring.data,
    certificates: certificates.data, policies: policies.data, links: links.data, loans: loans.data, vendors: vendors.data,
  }))
})
