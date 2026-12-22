import { describe, it, expect } from 'vitest'
import { findBillingGaps, gapPeriods, type GapCharge, type GapLease } from '../../server/lib/billing-gaps'
import type { LeaseSchedule } from '../../server/lib/rent-schedule'

const NOW = new Date('2026-12-21T15:00:00Z')
const lease = (id: string, over: Partial<GapLease> = {}): GapLease => ({
  id, status: 'active', unit_id: `u-${id}`, created_at: '2025-01-01T12:00:00Z', start_date: '2025-01-01', end_date: '2028-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 200,
  tenants: { name: `T ${id}` }, units: { suite: '1', properties: { name: 'P' } }, ...over,
})
const auto = (id: string, period: string, type = 'rent', over: Partial<GapCharge> = {}): GapCharge =>
  ({ lease_id: id, type, amount: type === 'rent' ? 1000 : 200, idempotency_key: `auto:${id}:${period}-01:${type}`, period_start: `${period}-01`, voided_at: null, ...over })
const MONTHS = ['2026-12', '2026-11', '2026-10', '2026-09']
const billed = (id: string, months = MONTHS) => months.flatMap((m) => [auto(id, m), auto(id, m, 'cam_estimate')])
const run = (leases: GapLease[], charges: GapCharge[], over: Partial<Parameters<typeof findBillingGaps>[0]> = {}) =>
  findBillingGaps({ now: NOW, leases, schedules: new Map<string, LeaseSchedule>(), charges, cutoffs: new Map(), ...over })

describe('gapPeriods', () => {
  it('leaves the current month out until its run window (days 1-3, Eastern) has closed', () => {
    expect(gapPeriods(new Date('2027-01-04T04:59:00Z')).map((p) => p.month).slice(0, 3)).toEqual([12, 11, 10]) // still Jan 3 in New York
    expect(gapPeriods(new Date('2027-01-04T05:01:00Z'))[0]).toEqual({ year: 2027, month: 1 })
  })
})

describe('findBillingGaps', () => {
  it('reports nothing when every month is posted', () => {
    expect(run([lease('a')], billed('a'))).toEqual({ periods_checked: MONTHS, periods_without_run: [], gaps: [] })
  })

  it('reports the prorated first month of a lease entered after that month was billed', () => {
    const r = run([lease('a'), lease('late', { start_date: '2026-11-16' })], [...billed('a'), ...billed('late', ['2026-12'])])
    expect(r.gaps).toHaveLength(1)
    expect(r.gaps[0]).toMatchObject({ lease_id: 'late', period: '2026-11', reason: 'not_billed', amount: 600 })
  })

  it('a billed month the lease now provides more for is one question, never dollars', () => {
    const ask = [{ period: '2026-12', reason: 'check_amount', amount: null }]
    const r = run([lease('a')], billed('a').filter((c) => !(c.type === 'cam_estimate' && c.period_start === '2026-12-01')))
    expect(r.gaps).toMatchObject(ask)
    const voided = billed('a').map((c) => (c.type === 'cam_estimate' && c.period_start === '2026-12-01' ? { ...c, voided_at: '2026-12-05' } : c))
    expect(run([lease('a')], voided).gaps).toEqual([])
    const all = run([lease('a', { base_rent_monthly: 5000 })], billed('a')).gaps
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ amount: null, detail: expect.stringContaining('2026-09 to 2026-12') })
    // Rent paid by hand in full, CAM added to the lease later.
    const byHand: GapCharge = { lease_id: 'a', type: 'rent', amount: 1000, idempotency_key: null, period_start: '2026-12-01', voided_at: null }
    expect(run([lease('a')], [...billed('b'), ...billed('a').filter((c) => c.period_start !== '2026-12-01'), byHand]).gaps).toMatchObject(ask)
    const rent = { effective_start: '2026-12-01', effective_end: '2028-12-31', base_rent_monthly: 1000, superseded_at: null }
    expect(run([lease('a')], billed('a'), { schedules: new Map([['a', { rent: [rent], recurring: [], concessions: [] }]]) }).gaps).toEqual([])
  })

  it('a manual charge of the same type clears the month; a voided or unrelated one does not', () => {
    const base = [...billed('b'), ...billed('a').filter((c) => c.period_start !== '2026-11-01')]
    const manual = (over: Partial<GapCharge>) => run([lease('a', { cam_estimate_monthly: 0 })], [...base, { lease_id: 'a', type: 'rent', amount: 1000, idempotency_key: null, period_start: '2026-11-16', voided_at: null, ...over }]).gaps.length
    expect(manual({})).toBe(0)
    expect(manual({ voided_at: '2026-12-01' })).toBe(1)
    expect(manual({ type: 'other' })).toBe(1)
  })

  it('a manual charge clears only the dollars it carries, and a shortfall is a question', () => {
    const base = [...billed('b'), ...billed('a').filter((c) => c.period_start !== '2026-12-01')]
    const manual = (...amounts: number[]) => run([lease('a', { cam_estimate_monthly: 0 })], [...base, ...amounts.map((amount) => ({ lease_id: 'a', type: 'rent', amount, idempotency_key: null, period_start: '2026-12-10', voided_at: null }))]).gaps
    expect(manual(1)).toMatchObject([{ period: '2026-12', reason: 'check_amount', amount: null }])
    expect(manual(1)[0].detail).toContain('1.00 of 1000.00 posted')
    expect(manual(400, 600)).toEqual([])
    expect(manual(-50)).toMatchObject([{ amount: 1000 }])
  })

  it("an 'other' line is cleared by a manual one of the same amount only", () => {
    const trash = { type: 'other' as const, description: 'Trash', charge_code: 'trash', amount_monthly: 75, effective_start: '2025-01-01', effective_end: '2028-12-31', superseded_at: null, id: 'r1' }
    const rent = { effective_start: '2025-01-01', effective_end: '2028-12-31', base_rent_monthly: 1000, superseded_at: null }
    const schedules = new Map([['a', { rent: [rent], recurring: [trash], concessions: [] }]]) as unknown as Map<string, LeaseSchedule>
    const rentByHand: GapCharge = { lease_id: 'a', type: 'rent', amount: 1000, idempotency_key: null, period_start: '2026-12-01', voided_at: null }
    const other = (amount: number): GapCharge => ({ lease_id: 'a', type: 'other', amount, idempotency_key: null, period_start: '2026-12-10', voided_at: null })
    const gaps = (amount: number) => run([lease('a', { cam_estimate_monthly: 0 })], [auto('b', '2026-12'), rentByHand, other(amount)], { schedules }).gaps
    expect(gaps(75)).toEqual([])
    expect(gaps(80)).toMatchObject([{ period: '2026-12', reason: 'check_amount', amount: null }])
  })

  it('a lease closed early with a future end date is one question, never dollars', () => {
    const r = run([lease('a'), lease('t', { status: 'terminated' })], [...billed('a'), ...billed('t', ['2026-09'])])
    expect(r.gaps).toMatchObject([{ lease_id: 't', reason: 'closed_future_end', amount: null }])
  })

  it('a closed lease never gets dollars, before or after its old end date', () => {
    const r = run([lease('a'), lease('t', { status: 'terminated', end_date: '2026-12-20' })], [...billed('a'), ...billed('t', ['2026-09'])])
    expect(r.gaps).toMatchObject([{ lease_id: 't', reason: 'closed_unbilled', period: '2026-12', amount: null }])
    expect(r.gaps[0].detail).toContain('2026-10 to 2026-12')
  })

  it('months from before the lease was entered are one question, not dollars', () => {
    const r = run([lease('a'), lease('n', { created_at: '2026-12-05T12:00:00Z' })], billed('a'))
    expect(r.gaps.map((g) => [g.reason, g.period, g.amount])).toEqual([['entered_later', '2026-12', null]])
    expect(r.gaps[0].detail).toContain('2026-09 to 2026-12')
    // A lease that starts in the month it was entered is this app's to bill.
    expect(run([lease('a'), lease('n', { created_at: '2026-12-05T12:00:00Z', start_date: '2026-12-01' })], billed('a')).gaps).toMatchObject([{ reason: 'not_billed', amount: 1200 }])
  })

  it('a pending lease billing refuses is given its reason, never dollars', () => {
    const p = (over: Partial<GapLease>) => lease('p', { status: 'pending', start_date: '2026-12-01', ...over })
    const overlap = run([lease('a'), p({ unit_id: 'u-a' })], billed('a')).gaps
    expect(overlap).toMatchObject([{ lease_id: 'p', period: '2026-12', reason: 'pending_blocked', amount: null }])
    expect(overlap[0].detail).toContain("overlaps T a's active lease")
    expect(run([lease('a'), p({ end_date: '2026-12-20' })], billed('a')).gaps).toMatchObject([{ reason: 'pending_blocked', amount: null }])
    // Billing charges the days these cover.
    expect(run([lease('a'), p({ start_date: '2026-12-10' })], billed('a')).gaps).toMatchObject([{ reason: 'not_billed' }])
    expect(run([lease('a'), p({ start_date: '2026-12-10', end_date: '2026-12-18' })], billed('a')).gaps).toMatchObject([{ reason: 'not_billed' }])
    expect(run([lease('a'), p({ start_date: '2026-12-25' })], billed('a')).gaps).toMatchObject([{ reason: 'not_billed' }])
  })

  it('looks back twelve months, but not before the first month this app billed', () => {
    const since = ['2026-06', '2026-07', '2026-08', ...MONTHS]
    const r = run([lease('a'), lease('late', { start_date: '2026-06-01' }), lease('old')], [...billed('a', since), ...billed('late', MONTHS), ...billed('old', since)])
    expect(r.periods_checked).toHaveLength(7)
    expect(r.gaps.map((g) => `${g.lease_id}:${g.period}`)).toEqual(['late:2026-08', 'late:2026-07', 'late:2026-06'])
  })

  it('a voided automatic charge is a decision, not a gap', () => {
    const c = billed('a'); c[0] = { ...c[0], voided_at: '2026-12-05' }
    expect(run([lease('a')], c).gaps).toEqual([])
  })

  it('says a whole month has no run once, instead of listing every lease', () => {
    const r = run([lease('a'), lease('b')], [...billed('a', MONTHS.slice(1)), ...billed('b', MONTHS.slice(1))])
    expect(r.periods_without_run).toEqual(['2026-12'])
    expect(r.gaps).toEqual([])
  })

  it('skips months QuickBooks owns', () => {
    const r = run([lease('a'), lease('b')], [...billed('a'), ...billed('b', ['2026-12'])], { cutoffs: new Map([['b', '2026-11-30']]) })
    expect(r.gaps).toEqual([])
  })

  it('reports a lease past its end date that is still active, and unusable dates', () => {
    const r = run([lease('a'), lease('h', { end_date: '2026-10-31' }), lease('x', { end_date: null })], [...billed('a'), ...billed('h', ['2026-10', '2026-09'])])
    expect(r.gaps.map((g) => [g.lease_id, g.reason])).toEqual(expect.arrayContaining([['h', 'past_end_date'], ['x', 'invalid_term_dates']]))
    expect(r.gaps).toHaveLength(2)
  })

  it('reports the unbilled last days of a lease closed out since', () => {
    const r = run([lease('a'), lease('gone', { status: 'expired', end_date: '2026-11-15' })], [...billed('a'), ...billed('gone', ['2026-10', '2026-09'])])
    expect(r.gaps).toMatchObject([{ lease_id: 'gone', period: '2026-11', reason: 'closed_unbilled', amount: null }])
  })

  it('reports a schedule that cannot bill, and does not flag an abated month', () => {
    const rent = (s: string, e: string) => ({ effective_start: s, effective_end: e, base_rent_monthly: 1000, superseded_at: null })
    const noCam = { cam_estimate_monthly: 0 }
    const gap = run([lease('a'), lease('s', noCam)], [...billed('a'), ...MONTHS.slice(1).map((m) => auto('s', m))],
      { schedules: new Map([['s', { rent: [rent('2025-01-01', '2026-11-30')], recurring: [], concessions: [] }]]) })
    expect(gap.gaps).toMatchObject([{ lease_id: 's', period: '2026-12', reason: 'schedule_exception', amount: null }])
    const free = { charge_type: 'rent' as const, period_start: '2026-12-01', period_end: '2026-12-31', kind: 'full_waiver' as const, value: null, reason: 'free', superseded_at: null }
    const abated = run([lease('a'), lease('s', noCam)], [...billed('a'), ...MONTHS.slice(1).map((m) => auto('s', m))],
      { schedules: new Map([['s', { rent: [rent('2025-01-01', '2028-12-31')], recurring: [], concessions: [free] }]]) })
    expect(abated.gaps).toEqual([])
  })
})
