// Everything the company data loader reads before it plans. Read only. Every table is read whole (keyset paged) and
// any failed read stops the plan: a missing record would look new and be added twice.
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../postgrest-paging'

type Num = number | string | null
export type Company = { id: string; name: string; accounting_basis: 'accrual' | 'cash' }
export type CompanyDetail = { entity_id: string; state: string | null; company_type: string | null; members_note: string | null; is_active: boolean | null }
export type Property = { id: string; name: string; address: string; city: string; state: string; zip: string | null; total_sf: Num; property_type: string; entity_llc: string | null; gl_entity_id: string | null }
export type PropertyFact = { property_id: string; year_built: number | null; parcel: string | null; manager: string | null; bought_on: string | null; sold_on: string | null; holding: string | null }
export type Unit = { id: string; property_id: string; suite: string; sf: Num; status: string }
export type Tenant = { id: string; name: string; legal_name: string | null; dba: string | null; contact_name: string | null; contact_email: string | null; contact_phone: string | null; billing_address: string | null; guarantor_name: string | null; notes: string | null; auth_user_id: string | null }
export type Lease = {
  id: string; tenant_id: string; unit_id: string; status: string; start_date: string; end_date: string; rent_type: string; base_rent_monthly: Num; cam_estimate_monthly: Num
  security_deposit: Num; proportionate_share_pct: Num; notes: string | null; autopay_enabled: boolean | null
}
export type RentRow = { id: string; lease_id: string; effective_start: string; effective_end: string; base_rent_monthly: Num; rent_psf_annual: Num; source: string; abstract_id: string | null; note: string | null; superseded_at: string | null }
export type RecurringRow = { id: string; lease_id: string; type: string; charge_code: string | null; description: string; amount_monthly: Num; effective_start: string; effective_end: string; source: string; abstract_id: string | null; clause_ref: string | null; superseded_at: string | null }
export type ConcessionRow = { id: string; lease_id: string; charge_type: string; period_start: string; period_end: string; kind: string; value: Num; reason: string; clause_ref: string | null; superseded_at: string | null }
export type Provision = { id: string; lease_id: string; category: string; summary: string; notice_deadline: string | null }
export type Amendment = { id: string; lease_id: string; effective_date: string; description: string; changes: Record<string, unknown> | null }
export type CriticalDate = { id: string; lease_id: string; provision_id: string | null; critical_date: string; kind: string; description: string; source: string }
export type Renewal = { id: string; lease_id: string; expiration_date: string }
export type Vendor = { id: string; name: string; trade: string | null; email: string | null; phone: string | null; address: string | null; notes: string | null }
export type Loan = { id: string; property_id: string | null; entity_id: string | null; lender: string; kind: string | null; original_cents: Num; rate_pct: Num; start_date: string | null; maturity_date: string | null; payment_cents: Num; prepayment: string | null; balance_cents: Num; balance_on: string | null }
export type Policy = { id: string; property_id: string | null; entity_id: string | null; carrier: string; policy_last4: string | null; kind: string | null; starts_on: string | null; ends_on: string | null; premium_cents: Num; limits_note: string | null; deductible_note: string | null }
export type TaxBill = { id: string; property_id: string | null; parcel: string | null; tax_year: number; assessed_cents: Num; tax_cents: Num; due_on: string | null }
/** One paper over several properties: a policy, a loan or a tax bill, on each of them. */
export type Link = { id: string; property_id: string; policy_id: string | null; loan_id: string | null; tax_bill_id: string | null }
export type Question = { id: string; record_table: string; record_id: string; conflict_key: string; confirmed_at: string | null }

export type AppState = {
  fingerprint: string
  companies: Company[]; companyDetails: CompanyDetail[]; properties: Property[]; propertyFacts: PropertyFact[]; units: Unit[]; tenants: Tenant[]; leases: Lease[]
  rent: RentRow[]; recurring: RecurringRow[]; concessions: ConcessionRow[]; provisions: Provision[]; amendments: Amendment[]; criticalDates: CriticalDate[]; renewals: Renewal[]
  vendors: Vendor[]; loans: Loan[]; policies: Policy[]; taxBills: TaxBill[]; questions: Question[]; links: Link[]
  /** lease id -> QuickBooks cut-off: charges dated on or before it are never posted here (0030). */
  cutoffs: Map<string, string>
}

export async function readState(db: SupabaseClient): Promise<{ state: AppState } | { error: { message: string; code?: string } }> {
  // Taken before the reads and checked again inside the load's own transaction: anything that changes from here on stops it.
  const mark = await db.rpc('company_load_state')
  if (mark.error) return { error: mark.error }
  const all = <T>(table: string, cols: string, key = 'id') => fetchAllPages<T>((after) => {
    let q = db.from(table).select(cols)
    if (after !== null) q = q.gt(key, after)
    return q.order(key).limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: T[] | null; error: { message: string } | null }>
  }, (r) => (r as Record<string, string>)[key])
  const r = await Promise.all([
    all<Company>('gl_entities', 'id, name, accounting_basis'),
    all<CompanyDetail>('company_details', 'entity_id, state, company_type, members_note, is_active', 'entity_id'),
    all<Property>('properties', 'id, name, address, city, state, zip, total_sf, property_type, entity_llc, gl_entity_id'),
    all<PropertyFact>('property_facts', 'property_id, year_built, parcel, manager, bought_on, sold_on, holding', 'property_id'),
    all<Unit>('units', 'id, property_id, suite, sf, status'),
    all<Tenant>('tenants', 'id, name, legal_name, dba, contact_name, contact_email, contact_phone, billing_address, guarantor_name, notes, auth_user_id'),
    all<Lease>('leases', 'id, tenant_id, unit_id, status, start_date, end_date, rent_type, base_rent_monthly, cam_estimate_monthly, security_deposit, proportionate_share_pct, notes, autopay_enabled'),
    all<RentRow>('lease_rent_schedule', 'id, lease_id, effective_start, effective_end, base_rent_monthly, rent_psf_annual, source, abstract_id, note, superseded_at'),
    all<RecurringRow>('lease_recurring_charges', 'id, lease_id, type, charge_code, description, amount_monthly, effective_start, effective_end, source, abstract_id, clause_ref, superseded_at'),
    all<ConcessionRow>('lease_concessions', 'id, lease_id, charge_type, period_start, period_end, kind, value, reason, clause_ref, superseded_at'),
    all<Provision>('lease_provisions', 'id, lease_id, category, summary, notice_deadline'),
    all<Amendment>('lease_amendments', 'id, lease_id, effective_date, description, changes'),
    all<CriticalDate>('lease_critical_dates', 'id, lease_id, provision_id, critical_date, kind, description, source'),
    all<Renewal>('renewals', 'id, lease_id, expiration_date'),
    all<Vendor>('vendors', 'id, name, trade, email, phone, address, notes'),
    all<Loan>('property_loans', 'id, property_id, entity_id, lender, kind, original_cents, rate_pct, start_date, maturity_date, payment_cents, prepayment, balance_cents, balance_on'),
    all<Policy>('property_insurance_policies', 'id, property_id, entity_id, carrier, policy_last4, kind, starts_on, ends_on, premium_cents, limits_note, deductible_note'),
    all<TaxBill>('property_tax_bills', 'id, property_id, parcel, tax_year, assessed_cents, tax_cents, due_on'),
    all<Link>('property_record_links', 'id, property_id, policy_id, loan_id, tax_bill_id'),
    all<Question>('record_questions', 'id, record_table, record_id, conflict_key, confirmed_at'),
    fetchAllPages<{ id: string; lease_id: string; as_of: string }>((after) => {
      let q = db.from('balance_forwards').select('id, lease_id, as_of').is('voided_at', null)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (x) => x.id),
  ])
  const failed = r.find((x) => x.error)
  if (failed?.error) return { error: failed.error }
  return {
    state: {
      fingerprint: String(mark.data), companies: r[0].data, companyDetails: r[1].data, properties: r[2].data, propertyFacts: r[3].data, units: r[4].data, tenants: r[5].data, leases: r[6].data,
      rent: r[7].data, recurring: r[8].data, concessions: r[9].data, provisions: r[10].data, amendments: r[11].data, criticalDates: r[12].data, renewals: r[13].data,
      vendors: r[14].data, loans: r[15].data, policies: r[16].data, taxBills: r[17].data, links: r[18].data, questions: r[19].data, cutoffs: new Map(r[20].data.map((b) => [b.lease_id, b.as_of])),
    },
  }
}
