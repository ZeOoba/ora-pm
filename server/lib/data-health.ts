// Data health: which records are incomplete, contradict each other, or would stop a later step. PURE: no I/O.
//
// Read-only and advisory. Nothing here changes a record, a charge or a balance, and no other code reads its answer.
// Each finding links to the page that fixes it, or to the record when the fix is elsewhere, and then its text says where.
// Unbilled months are not repeated here: server/lib/billing-gaps.ts owns those, on Today.
//
// A check counts the records it applies to (`examined`), so "0 found" over 0 records reads differently from 0 of 140.
import {
  assertBaseYearCategoriesMatch, assertDenominatorCoversPool, assertNoStaleClosedLeases, assertValidCategories,
  calculateCAMTrueUp, CAMTermsError, computeCamPool, resolveTenantShare, type CAMRentType,
} from './cam'
import { nameKey, sameName } from './company-data/match'

export type HealthSeverity = 'high' | 'medium' | 'low'
export type HealthArea = 'Properties' | 'Units' | 'Tenants' | 'Leases' | 'Loans' | 'Vendors'

type Num = number | string | null
export type HealthProperty = { id: string; name: string; zip: string | null; total_sf: Num; cam_denominator_rsf: Num; gl_entity_id: string | null }
export type HealthFacts = { property_id: string; parcel: string | null; holding: string | null }
export type HealthUnit = { id: string; property_id: string; suite: string; sf: Num; status: string }
export type HealthTenant = {
  id: string; name: string; legal_name: string | null; contact_email: string | null; contact_phone: string | null; notice_address: string | null
}
export type HealthLease = {
  id: string; tenant_id: string; unit_id: string; status: string; start_date: string; end_date: string; rent_type: string
  base_rent_monthly: Num; cam_estimate_monthly: Num; expense_stop_amount: Num
  base_year: number | null; base_year_expense_amount: Num; proportionate_share_pct: Num; recoverable_categories: string[] | null; base_year_categories: string[] | null
  cam_annual_cap: Num; cam_cap_through: string | null; cam_reconciled: boolean | null
}
/** lease_recurring_charges that are not superseded: a tax or insurance escrow is one of these, not a CAM estimate. */
export type HealthRecurring = { id: string; lease_id: string; type: string; effective_start: string; effective_end: string }
export type HealthCertificate = { id: string; tenant_id: string; policy_type: string; effective_date: string; expiration_date: string }
export type HealthPolicy = { id: string; property_id: string | null; entity_id: string | null; covers_several: boolean; starts_on: string | null; ends_on: string | null }
export type HealthLink = { id: string; property_id: string; policy_id: string | null; loan_id: string | null }
export type HealthLoan = {
  id: string; property_id: string | null; entity_id: string | null; covers_several: boolean; lender: string; rate_pct: Num; maturity_date: string | null
  balance_cents: Num; balance_on: string | null; paid_off_on: string | null
}
export type HealthVendor = {
  id: string; name: string; is_active: boolean; w9_received_on: string | null; tin_last4: string | null; tax_classification: string | null; coi_expires_on: string | null
}

export type HealthInput = {
  /** YYYY-MM-DD, US Eastern: the day the app bills by. */
  today: string
  properties: HealthProperty[]; facts: HealthFacts[]; units: HealthUnit[]; tenants: HealthTenant[]; leases: HealthLease[]; recurring: HealthRecurring[]
  certificates: HealthCertificate[]; policies: HealthPolicy[]; links: HealthLink[]; loans: HealthLoan[]; vendors: HealthVendor[]
}

export type HealthFinding = {
  /** Stable across runs: one check can report one record once. */
  id: string
  check: string; area: HealthArea; severity: HealthSeverity
  record: string; property: string; detail: string
  /** The page that fixes it, or the record when `detail` says the fix is elsewhere. */
  href: string
}
export type HealthCheck = {
  key: string; area: HealthArea; severity: HealthSeverity; label: string
  /** What goes wrong when it is left. */
  why: string
  examined: number; found: number
}
export type HealthReport = { as_of: string; checks: HealthCheck[]; findings: HealthFinding[] }

/** Units may overrun the building by rounding; more than this share is a wrong figure. */
export const SF_TOLERANCE = 0.005
/** A $/SF this many times above or below its building's median is checked: a yearly figure typed as monthly is 12x. */
export const RENT_OUTLIER_FACTOR = 3
/** Below this many priced leases in a building, a median says nothing. */
export const RENT_OUTLIER_MIN_LEASES = 4
/** A loan balance older than this many days is out of date. */
export const LOAN_BALANCE_MAX_AGE_DAYS = 400

const blank = (s: string | null | undefined) => !s || s.trim() === ''
const num = (v: Num | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const sf = (n: number) => `${Math.round(n).toLocaleString('en-US')} SF`
const psf = (n: number) => `$${n.toFixed(2)}`
const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' })
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** The app's own recovery rules, run rather than restated: what they refuse is the problem. */
function refusal(run: () => void): string | null {
  try { run(); return null } catch (err) {
    if (!(err instanceof CAMTermsError)) throw err
    return err.message
  }
}
/** Names in place of ids. The replacement is a function because a name may hold `$&`, which a string would expand. */
const plain = (text: string, names: [id: string, name: string][]) =>
  names.reduce((t, [id, name]) => t.replaceAll(`Lease ${id}`, () => name).replaceAll(id, () => name), text)

export function buildDataHealth(input: HealthInput): HealthReport {
  const { today } = input
  const checks: HealthCheck[] = []
  const findings: HealthFinding[] = []

  function check<T extends { id: string }>(
    def: Omit<HealthCheck, 'examined' | 'found'>,
    rows: T[],
    /** What is wrong with this record, or null. */
    problem: (row: T) => string | null,
    describe: (row: T) => { record: string; property?: string; href: string },
  ) {
    let found = 0
    for (const row of rows) {
      const detail = problem(row)
      if (detail === null) continue
      found++
      const d = describe(row)
      findings.push({ id: `${def.key}:${row.id}`, check: def.key, area: def.area, severity: def.severity, record: d.record, property: d.property ?? '', detail, href: d.href })
    }
    checks.push({ ...def, examined: rows.length, found })
  }

  const facts = new Map(input.facts.map((f) => [f.property_id, f]))
  const propertyById = new Map(input.properties.map((p) => [p.id, p]))
  const unitById = new Map(input.units.map((u) => [u.id, u]))
  const tenantById = new Map(input.tenants.map((t) => [t.id, t]))
  // A sold property is history: nothing about it needs completing, nor do its units and leases.
  const live = (propertyId: string | null | undefined) => !!propertyId && facts.get(propertyId)?.holding !== 'sold'

  const properties = input.properties.filter((p) => live(p.id))
  const units = input.units.filter((u) => live(u.property_id))
  const leases = input.leases.filter((l) => (l.status === 'active' || l.status === 'pending') && live(unitById.get(l.unit_id)?.property_id))
  // An active lease past its end is its own finding (lease_past_end), not proof that the unit is occupied.
  const activeByUnit = new Map(leases.filter((l) => l.status === 'active' && l.start_date <= today && l.end_date >= today).map((l) => [l.unit_id, l]))
  const pastEndUnits = new Set(leases.filter((l) => l.status === 'active' && l.end_date < today).map((l) => l.unit_id))
  const year = Number(today.slice(0, 4))
  const poolYears = [year - 1, year]
  const inYear = (l: HealthLease, y: number) => l.start_date <= `${y}-12-31` && l.end_date >= `${y}-01-01`
  const inPoolYears = (l: HealthLease) => poolYears.some((y) => inYear(l, y))
  const currentTenantIds = new Set(leases.map((l) => l.tenant_id))
  const currentTenants = input.tenants.filter((t) => currentTenantIds.has(t.id))
  const unitsOf = new Map<string, HealthUnit[]>()
  for (const u of units) unitsOf.set(u.property_id, [...(unitsOf.get(u.property_id) ?? []), u])

  const propertyName = (id: string | null | undefined) => (id ? propertyById.get(id)?.name ?? '' : '')
  const aProperty = (p: HealthProperty) => ({ record: p.name, property: p.name, href: `/properties/${p.id}/edit` })
  const aUnit = (u: HealthUnit) => ({ record: `Suite ${u.suite}`, property: propertyName(u.property_id), href: `/properties/${u.property_id}?tab=units` })
  const records = (p: HealthProperty) => ({ ...aProperty(p), href: `/properties/${p.id}?tab=records` })
  const propertiesOfTenant = new Map<string, Set<string>>()
  for (const l of leases) {
    const name = propertyName(unitById.get(l.unit_id)?.property_id)
    propertiesOfTenant.set(l.tenant_id, (propertiesOfTenant.get(l.tenant_id) ?? new Set()).add(name))
  }
  const aTenant = (t: HealthTenant) => ({ record: t.name, property: [...(propertiesOfTenant.get(t.id) ?? [])].sort().join(', '), href: `/tenants/${t.id}/edit` })
  const aLease = (l: HealthLease) => {
    const u = unitById.get(l.unit_id)
    return { record: `${tenantById.get(l.tenant_id)?.name ?? 'Unknown tenant'}${u ? `, suite ${u.suite}` : ''}`, property: propertyName(u?.property_id), href: `/leases/${l.id}` }
  }

  // ── Properties ─────────────────────────────────────────────────────────────────────────────
  check({ key: 'property_company', area: 'Properties', severity: 'high', label: 'Property not linked to a company', why: 'Its rent, bills and deposits cannot post to any set of books.' },
    properties, (p) => (p.gl_entity_id ? null : 'Pick its company on the AR posting page.'), (p) => ({ ...aProperty(p), href: '/books/ar-posting' }))
  check({ key: 'property_sf', area: 'Properties', severity: 'medium', label: 'No building square footage', why: 'Occupancy and cost per square foot cannot be checked against the building.' },
    properties, (p) => ((num(p.total_sf) ?? 0) > 0 ? null : 'Enter the total square footage.'), aProperty)
  check({ key: 'property_units_exceed', area: 'Properties', severity: 'medium', label: 'Units add up to more than the building', why: 'A unit or the building has a wrong size, which skews occupancy and shares of expenses.' },
    properties.filter((p) => (num(p.total_sf) ?? 0) > 0 && unitsOf.has(p.id)),
    (p) => {
      const total = num(p.total_sf)!
      const sum = unitsOf.get(p.id)!.reduce((s, u) => s + (num(u.sf) ?? 0), 0)
      return sum > total * (1 + SF_TOLERANCE) ? `Units total ${sf(sum)}; the building is ${sf(total)}. Correct the building here, or a unit’s size through Load company data.` : null
    }, aProperty)
  check({ key: 'property_no_units', area: 'Properties', severity: 'medium', label: 'Property with no units', why: 'It is missing from the rent roll and occupancy.' },
    properties, (p) => (unitsOf.has(p.id) ? null : 'Add its units.'), (p) => ({ ...aProperty(p), href: `/properties/${p.id}?tab=units` }))
  const linked = new Map<string, Set<string>>()
  for (const l of input.links) for (const id of [l.policy_id, l.loan_id]) if (id) linked.set(l.property_id, (linked.get(l.property_id) ?? new Set()).add(id))
  // The same coverage rule as the property page (server/routes/property-records.ts).
  const covers = (o: HealthPolicy | HealthLoan, p: HealthProperty) => o.property_id === p.id || !!linked.get(p.id)?.has(o.id)
    || (o.property_id === null && !o.covers_several && o.entity_id !== null && o.entity_id === p.gl_entity_id)
  check({ key: 'property_policy', area: 'Properties', severity: 'medium', label: 'No current building insurance on record', why: 'A lapse in the owner’s policy would raise no reminder.' },
    properties, (p) => {
      const held = input.policies.filter((o) => covers(o, p))
      // Any policy counts: its kind is free text, so this cannot tell a flood policy from a property one.
      if (held.some((o) => o.ends_on !== null && o.ends_on >= today && (o.starts_on === null || o.starts_on <= today))) return null
      if (held.some((o) => o.ends_on === null)) return 'A policy is on file with no end date.'
      const ended = held.map((o) => o.ends_on!).filter((d) => d < today).sort().at(-1)
      if (held.length === 0) return 'No policy is on file.'
      return ended ? `The latest policy to end did so on ${day(ended)}.` : `The only policy on file starts ${day(held.map((o) => o.starts_on!).sort()[0])}.`
    }, records)
  check({ key: 'property_zip', area: 'Properties', severity: 'low', label: 'No ZIP code', why: 'Letters and statements carry an incomplete address.' },
    properties, (p) => (blank(p.zip) ? 'Enter the ZIP code.' : null), aProperty)
  check({ key: 'property_parcel', area: 'Properties', severity: 'low', label: 'No parcel number', why: 'Tax bills and assessments cannot be matched to the property.' },
    properties, (p) => (blank(facts.get(p.id)?.parcel) ? 'Enter the parcel number.' : null), records)

  // ── Units ──────────────────────────────────────────────────────────────────────────────────
  check({ key: 'unit_leased_not_occupied', area: 'Units', severity: 'medium', label: 'Leased unit marked vacant or unavailable', why: 'Occupancy is understated and the unit can be offered while it is leased.' },
    units.filter((u) => activeByUnit.has(u.id)),
    (u) => (u.status === 'vacant' || u.status === 'unavailable' ? `Marked ${u.status}, with an active lease to ${tenantById.get(activeByUnit.get(u.id)!.tenant_id)?.name ?? 'a tenant'}.` : null), aUnit)
  check({ key: 'unit_occupied_no_lease', area: 'Units', severity: 'medium', label: 'Unit marked occupied with no active lease', why: 'Either nobody is being billed for the space, or it is vacant and not counted.' },
    units.filter((u) => !activeByUnit.has(u.id) && !pastEndUnits.has(u.id)),
    (u) => (u.status === 'occupied' || u.status === 'notice' ? `Marked ${u.status}, but no active lease covers today.` : null), aUnit)

  // The building-wide refusals, in the order server/routes/cam.ts makes them: one wrong lease stops every true-up here.
  // Last year is the one usually being reconciled; this year is the next.
  const poolLeasesOf = new Map<string, HealthLease[]>()
  for (const l of input.leases) {
    const propertyId = unitById.get(l.unit_id)?.property_id
    if (l.status !== 'pending' && propertyId) poolLeasesOf.set(propertyId, [...(poolLeasesOf.get(propertyId) ?? []), l])
  }
  const poolProblem = (p: HealthProperty): { text: string; href: string } | null => {
    for (const y of poolYears) {
      const pool = poolLeasesOf.get(p.id)!.filter((l) => inYear(l, y))
      const suite = (l: HealthLease) => unitById.get(l.unit_id)!.suite
      const raw = refusal(() => {
        const computed = computeCamPool(pool.map((l) => ({ id: l.id, unit_id: l.unit_id, unit_label: suite(l), sf: num(unitById.get(l.unit_id)!.sf) ?? 0, start_date: l.start_date, end_date: l.end_date })), y)
        assertNoStaleClosedLeases(pool.map((l) => ({ id: l.id, unit_id: suite(l), status: l.status, end_date: l.end_date })), today)
        assertDenominatorCoversPool(computed, num(p.cam_denominator_rsf))
      })
      if (raw === null) continue
      const named = pool.filter((l) => raw.includes(l.id))
      const text = `${y}: ${plain(raw, pool.map((l) => [l.id, `${tenantById.get(l.tenant_id)?.name ?? 'Unknown tenant'}’s lease`]))}`
      const ended = named.find((l) => l.status !== 'active') ?? named[0]
      return ended ? { text: `${text} The app has no screen yet to change an ended lease’s dates.`, href: `/leases/${ended.id}` } : { text, href: `/properties/${p.id}/edit` }
    }
    return null
  }
  check({ key: 'property_cam_pool', area: 'Properties', severity: 'high', label: 'Building’s expense true-up is blocked', why: 'No lease in the building can be reconciled until it is corrected.' },
    properties.filter((p) => poolLeasesOf.get(p.id)?.some((l) => inPoolYears(l) && l.cam_reconciled !== false)), (p) => poolProblem(p)?.text ?? null,
    (p) => ({ ...aProperty(p), href: poolProblem(p)!.href }))

  // ── Tenants (those with an active or pending lease) ────────────────────────────────────────
  check({ key: 'tenant_email', area: 'Tenants', severity: 'high', label: 'No tenant email', why: 'Statements cannot be sent and the tenant cannot be invited to the portal.' },
    currentTenants, (t) => (blank(t.contact_email) ? 'Enter a contact email.' : null), aTenant)
  const inForce = (c: HealthCertificate) => c.effective_date <= today && c.expiration_date >= today
  const certificatesOf = new Map<string, HealthCertificate[]>()
  for (const c of input.certificates) certificatesOf.set(c.tenant_id, [...(certificatesOf.get(c.tenant_id) ?? []), c])
  check({ key: 'tenant_insurance', area: 'Tenants', severity: 'high', label: 'Insurance certificate missing or expired', why: 'A loss in the unit may not be covered by the tenant.' },
    currentTenants, (t) => {
      const held = certificatesOf.get(t.id) ?? []
      if (held.length === 0) return 'No certificate is on file.'
      // By kind of cover: a current workers' comp certificate does not stand in for a lapsed liability one.
      const lapsed = [...new Set(held.map((c) => c.policy_type))].sort().flatMap((type) => {
        const same = held.filter((c) => c.policy_type === type)
        if (same.some(inForce)) return []
        const last = same.map((c) => c.expiration_date).filter((d) => d < today).sort().at(-1)
        // A kind that lapsed long ago beside one in force was probably dropped on purpose. Liability never is.
        if (last && type !== 'general_liability' && daysBetween(last, today) > 365 && held.some(inForce)) return []
        return [`${type.replaceAll('_', ' ')} ${last ? `expired ${day(last)}` : `starts ${day(same.map((c) => c.effective_date).sort()[0])}`}`]
      })
      return lapsed.length ? `Not in force: ${lapsed.join('; ')}.` : null
    }, (t) => ({ ...aTenant(t), href: '/insurance' }))
  check({ key: 'tenant_legal_name', area: 'Tenants', severity: 'medium', label: 'No legal name', why: 'Notices, estoppels and amendments need the exact party that signed.' },
    currentTenants, (t) => (blank(t.legal_name) ? 'Enter the legal name from the lease.' : null), aTenant)
  check({ key: 'tenant_notice_address', area: 'Tenants', severity: 'medium', label: 'No notice address', why: 'A default or renewal notice sent to the wrong address may not count.' },
    currentTenants, (t) => (blank(t.notice_address) ? 'Enter the notice address from the lease.' : null), aTenant)
  check({ key: 'tenant_phone', area: 'Tenants', severity: 'low', label: 'No tenant phone', why: 'Nobody can be reached quickly about the unit.' },
    currentTenants, (t) => (blank(t.contact_phone) ? 'Enter a contact phone.' : null), aTenant)
  const byCore = new Map<string, HealthTenant[]>()
  for (const t of input.tenants) byCore.set(nameKey(t.name).core, [...(byCore.get(nameKey(t.name).core) ?? []), t])
  check({ key: 'tenant_duplicate', area: 'Tenants', severity: 'medium', label: 'Tenant possibly entered twice', why: 'Balances, certificates and correspondence are split between two records.' },
    input.tenants, (t) => {
      const others = byCore.get(nameKey(t.name).core)!.filter((o) => o.id !== t.id && sameName(nameKey(o.name), nameKey(t.name)))
      return others.length ? `Looks like the same company as ${others.map((o) => o.name).join(', ')}. The app cannot merge tenants: use one from now on, and note it on the other.` : null
    }, (t) => ({ ...aTenant(t), href: `/tenants/${t.id}` }))

  // ── Leases (active or pending, and for recovery those that ended in a year still to be reconciled) ─────────────────────────────────────────────────────────────
  // What GET /cam/pool and /cam/calculate would refuse for the lease's own terms (server/routes/cam.ts), run here with no
  // expenses. Not covered: the guards that need the year's expenses, and the estimates still to be entered.
  check({ key: 'lease_cam_terms', area: 'Leases', severity: 'high', label: 'Expense recovery cannot be calculated', why: 'The year-end true-up will refuse this lease.' },
    [...leases, ...input.leases.filter((l) => l.status !== 'active' && l.status !== 'pending' && inPoolYears(l) && live(unitById.get(l.unit_id)?.property_id))]
      .filter((l) => l.cam_reconciled !== false), (l) => { const raw = refusal(() => {
      const size = num(unitById.get(l.unit_id)?.sf) ?? 0
      const statedPct = num(l.proportionate_share_pct)
      const denominatorRSF = num(propertyById.get(unitById.get(l.unit_id)!.property_id)?.cam_denominator_rsf)
      const stop = num(l.expense_stop_amount)
      // shareForPoolLease: a size nobody has entered is not a share of nothing.
      if (size === 0 && statedPct === null && denominatorRSF !== null && (l.rent_type !== 'gross' || l.base_year !== null || stop !== null)) {
        throw new CAMTermsError('The unit is 0 SF, so its share cannot be worked out. Enter the share the lease states here, or the unit’s size through Load company data.')
      }
      const days = 365
      const { effectivePct } = resolveTenantShare({ leaseId: l.id, statedPct, premisesSF: size, denominatorRSF, overlapDays: days, daysInYear: days })
      assertValidCategories(l.recoverable_categories)
      assertBaseYearCategoriesMatch(l.base_year, l.recoverable_categories, l.base_year_categories)
      calculateCAMTrueUp({
        totalRecoverableExpenses: 0, tenantSF: size, tenantSharePct: effectivePct, estimatedCamPaid: 0, rentType: l.rent_type as CAMRentType, expenseStopPerSF: stop,
        baseYear: l.base_year, baseYearExpenseAmount: num(l.base_year_expense_amount), reconciliationYear: Math.max(year, l.base_year ?? 0),
        annualCap: num(l.cam_annual_cap), capThrough: l.cam_cap_through, daysInEffect: days, daysInYear: days,
      })
    }); return raw === null ? null : plain(raw, [[l.id, 'This lease']]) }, aLease)
  check({ key: 'lease_past_end', area: 'Leases', severity: 'high', label: 'Active lease past its end date', why: 'Rent stops billing at the end date, whether or not the tenant has left.' },
    leases.filter((l) => l.status === 'active'), (l) => (l.end_date < today ? `Its term ended ${day(l.end_date)}. Extend it on its page, or record the end through Load company data if the tenant has left.` : null), aLease)
  check({ key: 'lease_no_rent', area: 'Leases', severity: 'medium', label: 'Lease with no rent', why: 'It bills $0 a month unless that is what was agreed.' },
    leases, (l) => ((num(l.base_rent_monthly) ?? 0) > 0 ? null : 'Base rent is $0. Ignore this if rent is free today; otherwise correct it through Load company data.'), aLease)
  const recurringOf = new Map<string, HealthRecurring[]>()
  for (const r of input.recurring) recurringOf.set(r.lease_id, [...(recurringOf.get(r.lease_id) ?? []), r])
  // 'other' may be parking rather than an escrow; a wrong guess here only leaves a finding out.
  const escrowed = (l: HealthLease) => {
    const on = l.start_date > today ? l.start_date : today
    return !!recurringOf.get(l.id)?.some((r) => (r.type === 'cam_estimate' || r.type === 'other') && r.effective_start <= on && r.effective_end >= on)
  }
  check({ key: 'lease_nnn_no_estimate', area: 'Leases', severity: 'medium', label: 'NNN lease with no monthly estimate', why: 'The tenant owes the whole year at once at the true-up.' },
    leases.filter((l) => l.rent_type === 'nnn' && l.cam_reconciled !== false),
    (l) => ((num(l.cam_estimate_monthly) ?? 0) > 0 || escrowed(l) ? null : 'No CAM, tax or insurance estimate is billed. Add one through Load company data.'), aLease)
  const priced = leases.flatMap((l) => {
    const u = unitById.get(l.unit_id)
    const area = num(u?.sf)
    const rent = num(l.base_rent_monthly)
    return u && area && area > 0 && rent && rent > 0 ? [{ id: l.id, lease: l, propertyId: u.property_id, rate: (rent * 12) / area }] : []
  })
  const ratesOf = new Map<string, number[]>()
  for (const r of priced) ratesOf.set(r.propertyId, [...(ratesOf.get(r.propertyId) ?? []), r.rate])
  check({ key: 'lease_rent_outlier', area: 'Leases', severity: 'medium', label: 'Rent far from the rest of the building', why: 'Often a yearly figure typed as monthly, or a wrong unit size.' },
    priced.filter((r) => ratesOf.get(r.propertyId)!.length >= RENT_OUTLIER_MIN_LEASES),
    (r) => {
      const mid = median(ratesOf.get(r.propertyId)!)
      return r.rate > mid * RENT_OUTLIER_FACTOR || r.rate * RENT_OUTLIER_FACTOR < mid ? `${psf(r.rate)}/SF a year; the building’s middle rent is ${psf(mid)}. Correct a wrong rent or size through Load company data.` : null
    }, (r) => aLease(r.lease))

  // ── Loans and vendors ──────────────────────────────────────────────────────────────────────
  const loanOn = (l: HealthLoan) => input.properties.filter((p) => covers(l, p))
  check({ key: 'loan_terms', area: 'Loans', severity: 'medium', label: 'Loan record incomplete or out of date', why: 'Maturity reminders and debt figures depend on it.' },
    input.loans.filter((l) => l.paid_off_on === null && (loanOn(l).length === 0 || loanOn(l).some((p) => live(p.id)))), (l) => {
      const missing = [l.maturity_date ? '' : 'maturity date', num(l.rate_pct) === null ? 'rate' : '', num(l.balance_cents) === null ? 'balance' : ''].filter(Boolean)
      if (missing.length) return `Missing: ${missing.join(', ')}.`
      if (l.balance_on === null) return 'The balance has no date.'
      return daysBetween(l.balance_on, today) > LOAN_BALANCE_MAX_AGE_DAYS ? `The balance is from ${day(l.balance_on)}.` : null
    }, (l) => {
      const on = loanOn(l).filter((p) => live(p.id))
      return { record: l.lender, property: on.map((p) => p.name).join(', '), href: on.length ? `/properties/${on[0].id}?tab=records` : '/properties' }
    })
  const vendors = input.vendors.filter((v) => v.is_active)
  const aVendor = (v: HealthVendor) => ({ record: v.name, href: '/vendors' })
  check({ key: 'vendor_w9', area: 'Vendors', severity: 'medium', label: 'Vendor W-9 incomplete', why: 'Year-end 1099 data cannot be finished.' },
    vendors, (v) => {
      const missing = [v.w9_received_on ? '' : 'W-9', v.tin_last4 ? '' : 'id digits', v.tax_classification ? '' : 'classification'].filter(Boolean)
      return missing.length ? `Missing: ${missing.join(', ')}.` : null
    }, aVendor)
  check({ key: 'vendor_insurance', area: 'Vendors', severity: 'medium', label: 'Vendor insurance missing or expired', why: 'An uninsured contractor on site is the owner’s risk.' },
    vendors, (v) => (v.coi_expires_on === null ? 'No certificate date is on file.' : v.coi_expires_on < today ? `Expired ${day(v.coi_expires_on)}.` : null), aVendor)

  const rank: Record<HealthSeverity, number> = { high: 0, medium: 1, low: 2 }
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.check.localeCompare(b.check) || a.property.localeCompare(b.property) || a.record.localeCompare(b.record) || a.id.localeCompare(b.id))
  return { as_of: today, checks, findings }
}
