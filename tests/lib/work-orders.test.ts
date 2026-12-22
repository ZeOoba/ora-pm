import { describe, expect, it } from 'vitest'
import {
  PortalRequestSchema, WoCostSchema, WoUpdateSchema, approvalNeeded, draftTenantMessage, draftVendorMessage, nextOccurrence, occurrence, schedulePlanHash,
  suggestPayer, timingFlags, updatePatch, vendorWarnings, type Cadence, type DraftInput, type Provision,
} from '../../server/lib/work-orders'

const id = '11111111-1111-4111-8111-111111111111'

describe('amounts and bodies', () => {
  const cost = { request_id: id, cost_date: '2026-12-01', description: 'Parts' }
  it.each([['450', 45000], ['450.5', 45050], ['0.01', 1]])('reads %s as %i cents', (amount, cents) => {
    expect(WoCostSchema.parse({ ...cost, amount }).amount).toBe(cents)
  })
  it.each(['0', '-5', '1.005', '1e3', '1,000', '', '10000000.01'])('refuses the amount "%s"', (amount) => {
    expect(WoCostSchema.safeParse({ ...cost, amount }).success).toBe(false)
  })
  it('refuses fields a tenant must not set', () => {
    const ok = { request_id: id, lease_id: id, where: 'my_unit', title: 'Leak', description: 'Sink', category: 'plumbing', urgency: 'urgent' }
    expect(PortalRequestSchema.safeParse(ok).success).toBe(true)
    for (const extra of [{ tenant_id: id }, { property_id: id }, { status: 'done' }, { vendor_id: id }, { estimate: '1' }]) {
      expect(PortalRequestSchema.safeParse({ ...ok, ...extra }).success, JSON.stringify(extra)).toBe(false)
    }
  })
  it('sends only the columns that change, and keeps an explicit null', () => {
    expect(updatePatch(WoUpdateSchema.parse({ version: 1, estimate: null, share_with_tenant: true }))).toEqual({ estimate_cents: null, tenant_visible: true })
  })
})

describe('overdue flags', () => {
  const base = { status: 'new' as const, respond_by: '2026-06-01T12:00:00Z', complete_by: '2026-06-03T12:00:00Z', responded_at: null, completed_at: null }
  const at = (s: string) => new Date(s)
  it('turns on only after the target has passed', () => {
    expect(timingFlags(base, at('2026-06-01T12:00:00Z')).response_overdue).toBe(false)
    expect(timingFlags(base, at('2026-06-01T12:00:01Z'))).toMatchObject({ response_overdue: true, completion_overdue: false })
    expect(timingFlags(base, at('2026-06-04T00:00:00Z')).completion_overdue).toBe(true)
  })
  it('finished late is late, not overdue; cancelled is neither', () => {
    const done = { ...base, status: 'done' as const, responded_at: '2026-06-01T10:00:00Z', completed_at: '2026-06-05T00:00:00Z' }
    expect(timingFlags(done, at('2027-01-01T00:00:00Z'))).toEqual({ response_overdue: false, completion_overdue: false, responded_late: false, completed_late: true })
    expect(timingFlags({ ...base, status: 'cancelled' }, at('2027-01-01T00:00:00Z'))).toEqual({ response_overdue: false, completion_overdue: false, responded_late: false, completed_late: false })
  })
})

describe('approval', () => {
  it.each([
    [{ estimate_cents: 50000, cost_cents: 0, approved_cents: null }, 50000, null],
    [{ estimate_cents: 50001, cost_cents: 0, approved_cents: null }, 50000, 50001],
    [{ estimate_cents: 50001, cost_cents: 0, approved_cents: 50001 }, 50000, null],
    [{ estimate_cents: 50001, cost_cents: 60000, approved_cents: 50001 }, 50000, 60000],
    [{ estimate_cents: 1, cost_cents: 0, approved_cents: null }, null, 1],
    [{ estimate_cents: null, cost_cents: 0, approved_cents: null }, null, null],
  ])('%j with limit %s needs %s', (m, limit, need) => { expect(approvalNeeded(m, limit)).toBe(need) })
})

describe('vendor paperwork', () => {
  const v = { name: 'Sample Plumbing', coi_expires_on: '2026-12-31', w9_received_on: '2025-01-01' }
  it('is quiet when both are in order, through the last day of cover', () => { expect(vendorWarnings(v, '2026-12-31')).toEqual([]) })
  it('names what is missing or expired', () => {
    expect(vendorWarnings(v, '2027-01-01')[0]).toMatch(/expired on 2026-12-31/)
    expect(vendorWarnings(v, '2026-12-01', '2027-01-05')[0]).toMatch(/before the visit/)
    expect(vendorWarnings({ ...v, coi_expires_on: null, w9_received_on: null }, '2026-12-01')).toEqual(['No insurance certificate is on file for Sample Plumbing.', 'No W-9 is on file for Sample Plumbing.'])
  })
})

describe('who pays', () => {
  const p = (summary: string, category = 'maintenance_split'): Provision => ({ category, summary, clause_ref: null, page_ref: null })
  it.each<[string, Parameters<typeof suggestPayer>[0], Provision[], string]>([
    ['a plain tenant duty', 'hvac', [p('Tenant maintains and repairs the HVAC units.', 'hvac')], 'tenant'],
    ['a plain landlord duty', 'roof', [p('Landlord repairs the roof and structure.')], 'landlord'],
    ['a dollar cap', 'hvac', [p('Tenant pays HVAC repairs up to $1,000 per event.', 'hvac')], 'ask'],
    ['a negation', 'plumbing', [p('Tenant is not responsible for plumbing repairs.')], 'ask'],
    ['both parties named', 'plumbing', [p('Tenant maintains the interior; Landlord repairs plumbing mains.')], 'ask'],
    ['a clause about other work', 'roof', [p('Tenant maintains the interior of the premises.')], 'ask'],
    ['two clauses that disagree', 'hvac', [p('Tenant repairs the HVAC units.', 'hvac'), p('Landlord replaces HVAC units.', 'hvac')], 'ask'],
    ['no clause', 'pest', [], 'ask'],
    ['an uncategorized job', 'other', [p('Tenant maintains the premises.')], 'ask'],
  ])('%s', (_n, category, clauses, want) => { expect(suggestPayer(category, clauses).suggestion).toBe(want) })
})

describe('schedule dates', () => {
  it('matches a day-by-day walk of the calendar (randomized)', () => {
    let seed = 46
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let i = 0; i < 200; i++) {
      const c: Cadence = { first_due_on: new Date(Date.UTC(2020 + rnd(6), rnd(12), 1 + rnd(31))).toISOString().slice(0, 10), every_n: 1 + rnd(18), every_unit: (['week', 'month', 'year'] as const)[rnd(3)] }
      const k = rnd(12)
      // Independent: count days for weeks; for months, step month by month and take the last valid day at or below the anchor's.
      const [y, m, d] = c.first_due_on.split('-').map(Number)
      let want: string
      if (c.every_unit === 'week') {
        const x = new Date(`${c.first_due_on}T00:00:00Z`)
        for (let j = 0; j < 7 * c.every_n * k; j++) x.setUTCDate(x.getUTCDate() + 1)
        want = x.toISOString().slice(0, 10)
      } else {
        let yy = y; let mm = m
        for (let j = 0; j < c.every_n * k * (c.every_unit === 'year' ? 12 : 1); j++) { mm++; if (mm > 12) { mm = 1; yy++ } }
        let dd = d
        const text = () => `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`
        while (Number.isNaN(Date.parse(`${text()}T00:00:00Z`)) || new Date(`${text()}T00:00:00Z`).toISOString().slice(0, 10) !== text()) dd--
        want = text()
      }
      expect(occurrence(c, k), JSON.stringify({ c, k })).toBe(want)
    }
  })
  it('finds the next date and stops at the end', () => {
    const c = { first_due_on: '2026-01-31', every_n: 1, every_unit: 'month' as const, ends_on: '2026-04-15' }
    expect(nextOccurrence(c, '2026-02-01')).toBe('2026-02-28')
    expect(nextOccurrence(c, '2026-04-01')).toBeNull()
  })
  it('hashes the same plan the same way in any order, and a different plan differently', async () => {
    const a = { schedule_id: id, due_on: '2026-01-01' }; const b = { schedule_id: id, due_on: '2026-02-01' }
    expect(await schedulePlanHash([a, b])).toBe(await schedulePlanHash([b, a]))
    expect(await schedulePlanHash([a])).not.toBe(await schedulePlanHash([b]))
  })
})

describe('message drafts', () => {
  const w: DraftInput = {
    number: 12, title: 'Leaking sink', description: 'Water under the sink', access_notes: 'After 9', urgency: 'urgent', status: 'scheduled', scheduled_start: '2026-12-28T15:00:00Z', scheduled_end: null,
    complete_by: '2026-12-30T00:00:00Z', property: { name: 'Sample Park', address: '1 Sample Way', city: 'Sampleton', state: 'OH' }, suite: '100', tenant: 'Tenant One', vendor: 'Sample Plumbing',
  }
  it('gives the vendor the job, place and time', () => {
    const t = draftVendorMessage(w)
    for (const s of ['Work order 12', 'Water under the sink', '1 Sample Way', 'Suite 100', 'After 9', 'December 28, 2026']) expect(t).toContain(s)
  })
  it('gives the tenant the status and visit, not the vendor', () => {
    const t = draftTenantMessage(w)
    expect(t).toContain('December 28, 2026')
    expect(t).not.toContain('Sample Plumbing')
    expect(draftTenantMessage({ ...w, status: 'assigned' })).not.toContain('December 28')
  })
})
