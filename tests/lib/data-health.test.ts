import { describe, expect, it } from 'vitest'
import { buildDataHealth, type HealthInput, type HealthLease } from '../../server/lib/data-health'
import { completeness } from '../../src/pages/data-health/data-health-view'

const lease = (over: Partial<HealthLease> = {}): HealthLease => ({
  id: 'l1', tenant_id: 't1', unit_id: 'u1', status: 'active', start_date: '2024-01-01', end_date: '2028-12-31', rent_type: 'nnn', base_rent_monthly: 5000, cam_estimate_monthly: 900,
  expense_stop_amount: null, base_year: null, base_year_expense_amount: null, proportionate_share_pct: 0.5, recoverable_categories: null, base_year_categories: null,
  cam_annual_cap: null, cam_cap_through: null, cam_reconciled: true, ...over,
})
/** One complete property, unit, tenant, lease, loan and vendor: every check passes. */
const clean = (): HealthInput => ({
  today: '2026-12-24',
  properties: [{ id: 'p1', name: 'Sample Park', zip: '43004', total_sf: 20000, cam_denominator_rsf: 20000, gl_entity_id: 'e1' }],
  facts: [{ property_id: 'p1', parcel: '010-1', holding: 'owned' }],
  units: [{ id: 'u1', property_id: 'p1', suite: 'A', sf: 10000, status: 'occupied' }],
  tenants: [{ id: 't1', name: 'Acme Sample', legal_name: 'Acme Sample LLC', contact_email: 'a@example.com', contact_phone: '555-0100', notice_address: '1 Main St' }],
  leases: [lease()], recurring: [],
  certificates: [{ id: 'c1', tenant_id: 't1', policy_type: 'general_liability', effective_date: '2026-06-01', expiration_date: '2027-06-01' }],
  policies: [{ id: 'o1', property_id: 'p1', entity_id: null, covers_several: false, starts_on: '2026-01-01', ends_on: '2027-01-01' }], links: [],
  loans: [{ id: 'n1', property_id: 'p1', entity_id: null, covers_several: false, lender: 'Example Bank', rate_pct: '6.1', maturity_date: '2030-01-01', balance_cents: 100, balance_on: '2026-10-01', paid_off_on: null }],
  vendors: [{ id: 'v1', name: 'Example Roofing', is_active: true, w9_received_on: '2026-01-02', tin_last4: '1234', tax_classification: 'c_corp', coi_expires_on: '2027-01-01' }],
})
const found = (input: HealthInput) => buildDataHealth(input).findings.map((x) => x.check)
const with1 = (change: (i: HealthInput) => void) => { const i = clean(); change(i); return found(i) }

describe('buildDataHealth', () => {
  it('finds nothing in complete records, and says how many it looked at', () => {
    const r = buildDataHealth(clean())
    expect(r.findings).toEqual([])
    expect(r.checks.filter((c) => c.examined === 0).map((c) => c.key).sort()).toEqual(['lease_rent_outlier', 'unit_occupied_no_lease'])
    expect(completeness(r.checks)).toBe(100)
  })

  // Each change breaks exactly one check, so a check that fires on its neighbour's problem fails here.
  it.each<[string, (i: HealthInput) => void]>([
    ['property_company', (i) => { i.properties[0].gl_entity_id = null }],
    ['property_sf', (i) => { i.properties[0].total_sf = null }],
    ['property_units_exceed', (i) => { i.properties[0].total_sf = '9900' }],
    ['property_zip', (i) => { i.properties[0].zip = ' ' }],
    ['property_parcel', (i) => { i.facts[0].parcel = null }],
    ['property_policy', (i) => { i.policies[0].ends_on = '2026-12-23' }],
    ['unit_leased_not_occupied', (i) => { i.units[0].status = 'vacant' }],
    ['unit_occupied_no_lease', (i) => { i.units.push({ id: 'u2', property_id: 'p1', suite: 'B', sf: 100, status: 'occupied' }) }],
    ['tenant_email', (i) => { i.tenants[0].contact_email = null }],
    ['tenant_insurance', (i) => { i.certificates[0].expiration_date = '2026-12-23' }],
    ['tenant_legal_name', (i) => { i.tenants[0].legal_name = null }],
    ['tenant_notice_address', (i) => { i.tenants[0].notice_address = '' }],
    ['tenant_phone', (i) => { i.tenants[0].contact_phone = null }],
    ['lease_no_rent', (i) => { i.leases[0].base_rent_monthly = '0' }],
    ['lease_nnn_no_estimate', (i) => { i.leases[0].cam_estimate_monthly = 0 }],
    ['loan_terms', (i) => { i.loans[0].balance_on = '2025-01-01' }],
    ['vendor_w9', (i) => { i.vendors[0].tin_last4 = null }],
    ['vendor_insurance', (i) => { i.vendors[0].coi_expires_on = null }],
  ])('%s', (key, change) => expect(with1(change)).toEqual([key]))

  it.each<[string, Partial<HealthLease>, boolean]>([
    ['modified gross without a stop', { rent_type: 'modified_gross' }, true],
    ['modified gross with a $0 stop', { rent_type: 'modified_gross', expense_stop_amount: 0 }, false],
    ['a base year without its amount', { rent_type: 'gross', base_year: 2024 }, true],
    ['an amount without its base year', { rent_type: 'gross', base_year_expense_amount: 100 }, true],
    ['a complete base year', { rent_type: 'modified_gross', base_year: 2024, base_year_expense_amount: 100 }, false],
    ['a base year and a stop', { rent_type: 'gross', base_year: 2024, base_year_expense_amount: 100, expense_stop_amount: 5 }, true],
    ['full-service gross', { rent_type: 'gross' }, false],
    ['a lease left out of the true-up', { rent_type: 'modified_gross', cam_reconciled: false }, false],
  ])('recovery terms: %s', (_n, over, wrong) => {
    expect(with1((i) => { i.leases[0] = lease(over) }).includes('lease_cam_terms')).toBe(wrong)
  })

  it('needs a share it can work out: stated, or a unit size over the property’s CAM square footage', () => {
    const share = (sf: number, rsf: number | null, over: Partial<HealthLease> = {}) =>
      with1((i) => { i.units[0].sf = sf; i.properties[0].cam_denominator_rsf = rsf; i.leases[0] = lease({ proportionate_share_pct: null, ...over }) })
    expect(share(10000, 20000)).toEqual([])
    expect(share(0, 20000)).toEqual(['lease_cam_terms'])
    expect(share(0, 20000, { proportionate_share_pct: 0.5 })).toEqual([])
    expect(share(0, 20000, { rent_type: 'gross' })).toEqual([])
    expect(share(10000, null)).toEqual(['lease_cam_terms'])
    expect(share(10000, null, { rent_type: 'gross' })).toEqual(['lease_cam_terms'])
  })
  it('refuses a base-year amount entered for other categories, and a cap end date with no cap', () => {
    const base = { rent_type: 'gross', base_year: 2024, base_year_expense_amount: 100, recoverable_categories: ['taxes'] }
    expect(with1((i) => { i.leases[0] = lease(base) })).toEqual(['lease_cam_terms'])
    expect(with1((i) => { i.leases[0] = lease({ ...base, base_year_categories: ['taxes'] }) })).toEqual([])
    expect(with1((i) => { i.leases[0] = lease({ cam_cap_through: '2027-12-31' }) })).toEqual(['lease_cam_terms'])
  })

  it('reports what stops the whole building’s true-up, by tenant and suite and never by id', () => {
    const detail = (change: (i: HealthInput) => void) => { const i = clean(); change(i); return buildDataHealth(i).findings.map((f) => [f.check, f.detail]) }
    const [overlap] = detail((i) => { i.leases.push(lease({ id: 'old-lease', status: 'terminated', start_date: '2020-01-01', end_date: '2026-03-31' })) })
    expect(overlap[0]).toBe('property_cam_pool')
    expect(overlap[1]).toContain('Unit A has overlapping leases Acme Sample’s lease and Acme Sample’s lease during 2025')
    expect(overlap[1]).not.toContain('old-lease')
    // On 1 February it is last year that is being reconciled.
    const feb = (i: HealthInput) => { i.today = '2027-02-01'; i.leases.push(lease({ id: 'old-lease', tenant_id: 't2', status: 'terminated', start_date: '2020-01-01', end_date: '2026-03-31' })); i.tenants.push({ ...i.tenants[0], id: 't2', name: 'Cash $& Go' }); i.certificates[0].expiration_date = i.policies[0].ends_on = i.vendors[0].coi_expires_on = '2028-01-01' }
    const i = clean(); feb(i)
    expect(buildDataHealth(i).findings).toMatchObject([{ check: 'property_cam_pool', href: '/leases/old-lease', detail: expect.stringMatching(/^2026: .*Cash \$& Go’s lease/) }])
    expect(detail((i) => { i.properties[0].cam_denominator_rsf = 9000 }).map((x) => x[0])).toContain('property_cam_pool')
    const [stale] = detail((i) => { i.units.push({ id: 'u2', property_id: 'p1', suite: 'B', sf: 100, status: 'vacant' }); i.leases.push(lease({ id: 'gone', unit_id: 'u2', status: 'terminated' })) })
    expect(stale[0]).toBe('property_cam_pool')
    // An ended lease with its real end date blocks nothing.
    expect(detail((i) => { i.leases[0].start_date = '2026-04-01'; i.leases.push(lease({ id: 'old', status: 'expired', start_date: '2020-01-01', end_date: '2026-03-31' })) })).toEqual([])
  })

  it('an NNN lease whose taxes or insurance are billed as another monthly line has an estimate', () => {
    const line = { id: 'r1', lease_id: 'l1', type: 'other', effective_start: '2026-01-01', effective_end: '2028-12-31' }
    const billed = (over: Partial<typeof line>) => with1((i) => { i.leases[0].cam_estimate_monthly = 0; i.recurring = [{ ...line, ...over }] })
    expect(billed({})).toEqual([])
    expect(billed({ effective_end: '2026-12-23' })).toEqual(['lease_nnn_no_estimate'])
    expect(billed({ type: 'utility_water' })).toEqual(['lease_nnn_no_estimate'])
    expect(billed({ lease_id: 'l2' })).toEqual(['lease_nnn_no_estimate'])
  })

  it('a current certificate of one kind does not hide a lapsed one of another', () => {
    const i = clean()
    i.certificates[0].expiration_date = '2026-10-01'
    i.certificates.push({ ...i.certificates[0], id: 'c2', policy_type: 'workers_comp', expiration_date: '2027-06-01' })
    expect(buildDataHealth(i).findings).toMatchObject([{ check: 'tenant_insurance', detail: 'Not in force: general liability expired Oct 1, 2026.' }])
  })
  it('cover that has not started yet is not cover', () => {
    expect(with1((i) => { i.certificates[0].effective_date = '2027-01-01' })).toEqual(['tenant_insurance'])
    expect(with1((i) => { i.policies[0].starts_on = '2026-12-25' })).toEqual(['property_policy'])
    expect(with1((i) => { i.policies[0].starts_on = null })).toEqual([])
  })

  it('names a loan by every property it covers, and links to the first', () => {
    const i = clean()
    i.properties.push({ ...i.properties[0], id: 'p2', name: 'Second Park' })
    i.facts.push({ ...i.facts[0], property_id: 'p2' })
    i.loans[0] = { ...i.loans[0], property_id: null, covers_several: true, balance_cents: null }
    i.links = [{ id: 'k', property_id: 'p2', policy_id: null, loan_id: 'n1' }]
    expect(buildDataHealth(i).findings.find((f) => f.check === 'loan_terms')).toMatchObject({ property: 'Second Park', href: '/properties/p2?tab=records' })
  })
  it('checks the recovery terms of a lease that ended in a year still to be reconciled, and no earlier', () => {
    const ended = (end: string) => with1((i) => { i.leases[0].start_date = '2026-07-01'; i.leases.push(lease({ id: 'old', status: 'expired', start_date: '2020-01-01', end_date: end, rent_type: 'modified_gross' })) })
    expect(ended('2025-06-30')).toEqual(['lease_cam_terms'])
    expect(ended('2024-12-31')).toEqual([])
  })
  it('an active lease past its end is one finding, and never says to mark the unit occupied', () => {
    expect(with1((i) => { i.leases[0].end_date = '2026-12-23'; i.units[0].status = 'vacant' })).toEqual(['lease_past_end'])
    expect(with1((i) => { i.leases[0].end_date = '2026-12-23' })).toEqual(['lease_past_end']) // still there: occupied is right
    expect(with1((i) => { i.leases[0].end_date = i.today })).toEqual([])
  })
  it('an active lease that starts later does not make its unit occupied today', () => {
    expect(with1((i) => { i.leases[0].start_date = '2027-02-01'; i.units[0].status = 'vacant' })).toEqual([])
  })
  it('lets an old kind of cover lapse beside one in force, but never liability', () => {
    const old = (policy_type: string, current: string) => with1((i) => {
      i.certificates[0].policy_type = current
      i.certificates.push({ ...i.certificates[0], id: 'c2', policy_type, effective_date: '2022-01-01', expiration_date: '2023-01-01' })
    })
    expect(old('umbrella', 'general_liability')).toEqual([])
    expect(old('general_liability', 'workers_comp')).toEqual(['tenant_insurance'])
  })
  it('links each unit to the tab where its status is changed', () => {
    const i = clean()
    i.units[0].status = 'vacant'
    expect(buildDataHealth(i).findings[0].href).toBe('/properties/p1?tab=units')
  })

  it('leaves sold properties, ended leases, former tenants, inactive vendors and paid loans alone', () => {
    const i = clean()
    i.properties.push({ id: 'p2', name: 'Sold Park', zip: null, total_sf: null, cam_denominator_rsf: null, gl_entity_id: null })
    i.facts.push({ property_id: 'p2', parcel: null, holding: 'sold' })
    i.units.push({ id: 'u9', property_id: 'p2', suite: 'Z', sf: 0, status: 'occupied' })
    i.tenants.push({ id: 't9', name: 'Former Sample', legal_name: null, contact_email: null, contact_phone: null, notice_address: null })
    i.leases.push(lease({ id: 'l9', tenant_id: 't9', status: 'expired', start_date: '2020-01-01', end_date: '2023-12-31', base_rent_monthly: 0 }), lease({ id: 'l8', tenant_id: 't9', unit_id: 'u9', base_rent_monthly: 0 }))
    i.loans.push({ ...i.loans[0], id: 'n9', balance_cents: null, paid_off_on: '2026-01-01' }, { ...i.loans[0], id: 'n8', property_id: 'p2', balance_cents: null })
    i.vendors.push({ ...i.vendors[0], id: 'v9', is_active: false, coi_expires_on: null })
    expect(found(i)).toEqual([])
  })

  it('a month-to-month lease has a usable end', () => expect(with1((i) => { i.leases[0].end_date = '2099-12-31' })).toEqual([]))
  it('cover on its last day still counts', () => expect(with1((i) => { i.certificates[0].expiration_date = i.today; i.policies[0].ends_on = i.today; i.vendors[0].coi_expires_on = i.today })).toEqual([]))
  it('a rounding overrun in unit sizes is not a finding', () => expect(with1((i) => { i.properties[0].total_sf = 9960 })).toEqual([]))

  it('counts a company-wide or linked policy, as the property page does', () => {
    const p = { id: 'o2', property_id: null, entity_id: 'e1', covers_several: false, starts_on: null, ends_on: '2027-01-01' }
    expect(with1((i) => { i.policies = [p] })).toEqual([])
    expect(with1((i) => { i.policies = [{ ...p, entity_id: 'other' }] })).toEqual(['property_policy'])
    expect(with1((i) => { i.policies = [{ ...p, covers_several: true }] })).toEqual(['property_policy'])
    expect(with1((i) => { i.policies = [{ ...p, covers_several: true }]; i.links = [{ id: 'k', property_id: 'p1', policy_id: 'o2', loan_id: null }] })).toEqual([])
  })

  it('catches a yearly rent typed as monthly, and needs enough neighbours to say so', () => {
    const build = (n: number) => with1((i) => {
      i.properties[0].total_sf = 100000
      i.properties[0].cam_denominator_rsf = 100000
      for (let k = 2; k <= n; k++) {
        i.units.push({ id: `u${k}`, property_id: 'p1', suite: String(k), sf: 10000, status: 'occupied' })
        i.leases.push(lease({ id: `l${k}`, unit_id: `u${k}`, base_rent_monthly: k === 2 ? 60000 : 5200 }))
      }
    })
    expect(build(4)).toEqual(['lease_rent_outlier'])
    expect(build(3)).toEqual([])
  })

  it('pairs tenants entered twice, and only those', () => {
    const i = clean()
    i.tenants.push({ ...i.tenants[0], id: 't2', name: 'ACME  Sample, L.L.C.' }, { ...i.tenants[0], id: 't3', name: 'Acme Sampler' })
    expect(buildDataHealth(i).findings.map((x) => x.id).sort()).toEqual(['tenant_duplicate:t1', 'tenant_duplicate:t2'])
  })
  it.each<[string, string, number]>([
    ['Smith & Sons, Inc.', 'Smith and Sons', 2], ["O'Neil Co", 'ONeil', 2],
    // Two registered companies, not one spelled twice.
    ['Acme LLC', 'Acme Inc', 0], ['株式会社サンプル', '有限会社テスト', 0],
  ])('%s and %s', (a, b, pairs) => {
    const i = clean()
    i.tenants = [{ ...i.tenants[0], name: a }, { ...i.tenants[0], id: 't2', name: b }]
    expect(buildDataHealth(i).findings.filter((x) => x.check === 'tenant_duplicate')).toHaveLength(pairs)
  })
})

describe('completeness', () => {
  it('has no figure when nothing was checked, and never shows 100 with something wrong', () => {
    expect(completeness([])).toBeNull()
    expect(completeness([{ examined: 100000, found: 1 }])).toBe(99.9)
  })
})
