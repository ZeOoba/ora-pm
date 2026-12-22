import { describe, it, expect } from 'vitest'
import { planLeaseExtension, type ExtensionInput, type ExtensionState } from '../../server/lib/lease-extension'
import { computeScheduledLines } from '../../server/lib/rent-schedule'

const TODAY = '2026-12-22'
const flat = (over: Partial<ExtensionState['lease']> = {}): ExtensionState => ({
  lease: { id: 'L', status: 'active', start_date: '2022-01-01', end_date: '2026-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 100, ...over },
  rent: [], recurring: [], concessions: [], others: [], openNotices: [], cpiRules: [],
})
const cpi = (over: Partial<ExtensionState['cpiRules'][number]> = {}) => ({ first_adjustment_date: '2025-07-01', cadence_months: 12, applies_until: null, entered: '2022-01-01', ...over })
const input = (over: Partial<ExtensionInput> = {}): ExtensionInput => ({
  expected_end_date: '2026-12-31', new_end_date: '2028-12-31',
  rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1100 }, { effective_start: '2028-01-01', base_rent_monthly: 1200 }], ...over,
})
const ok = (s: ExtensionState, i: ExtensionInput) => {
  const r = planLeaseExtension(s, i, TODAY)
  if ('problem' in r) throw new Error(r.problem)
  return r
}
const problem = (s: ExtensionState, i: ExtensionInput) => {
  const r = planLeaseExtension(s, i, TODAY)
  return 'problem' in r ? r.problem : null
}
/** What billing would post for a month once the plan is applied. */
function bill(s: ExtensionState, i: ExtensionInput, year: number, month: number) {
  const r = ok(s, i)
  const out = computeScheduledLines({ schedule: r.after, leaseStartDate: s.lease.start_date, leaseEndDate: i.new_end_date,
    legacyCamMonthly: r.legacyCam, periodYear: year, periodMonth: month })
  if ('exception' in out) throw new Error(out.exception.detail)
  return Object.fromEntries(out.lines.map((l) => [l.keySuffix ?? l.type, l.amount]))
}

describe('planLeaseExtension: a lease with flat rent', () => {
  it('keeps the old rent before the extension and bills each new step after it', () => {
    const s = flat()
    expect(ok(s, input()).plan.insert_rent).toEqual([
      { copy_of: null, effective_start: '2022-01-01', effective_end: '2026-12-31', base_rent_monthly: 1000 },
      { copy_of: null, effective_start: '2027-01-01', effective_end: '2027-12-31', base_rent_monthly: 1100 },
      { copy_of: null, effective_start: '2028-01-01', effective_end: '2028-12-31', base_rent_monthly: 1200 },
    ])
    expect(bill(s, input(), 2026, 12)).toEqual({ rent: 1000, cam_estimate: 100 })
    expect(bill(s, input(), 2027, 1)).toEqual({ rent: 1100, cam_estimate: 100 })
    expect(bill(s, input(), 2028, 12)).toEqual({ rent: 1200, cam_estimate: 100 })
  })
  it('changes CAM only from the first new rent date', () => {
    const i = input({ cam_estimate_monthly: 150 })
    expect(bill(flat(), i, 2026, 12).cam_estimate).toBe(100)
    expect(bill(flat(), i, 2027, 1).cam_estimate).toBe(150)
  })
  it('stops CAM when it is set to zero, and starts it when there was none', () => {
    expect(bill(flat(), input({ cam_estimate_monthly: 0 }), 2027, 1)).toEqual({ rent: 1100 })
    expect(bill(flat({ cam_estimate_monthly: 0 }), input({ cam_estimate_monthly: 75 }), 2026, 12)).toEqual({ rent: 1000 })
    expect(bill(flat({ cam_estimate_monthly: 0 }), input({ cam_estimate_monthly: 75 }), 2027, 1).cam_estimate).toBe(75)
  })
  it('accepts a mid-month start and prorates it', () => {
    const s = flat({ end_date: '2027-01-15' })
    const i = input({ expected_end_date: '2027-01-15', rent_steps: [{ effective_start: '2027-01-16', base_rent_monthly: 1310 }] })
    expect(bill(s, i, 2027, 1).rent).toBe(Math.round((1000 * 15 / 31 + 1310 * 16 / 31) * 100) / 100)
  })
  it('shows the rent in force today, not a future step', () => {
    expect(ok(flat(), input()).plan.base_rent_today).toBe(1000)
    const past = flat({ end_date: '2026-08-31' })
    const i = input({ expected_end_date: '2026-08-31', rent_steps: [{ effective_start: '2026-09-01', base_rent_monthly: 1100 }] })
    expect(ok(past, i).plan.base_rent_today).toBe(1100)
  })
  it('lists the months already past that nobody billed, and next month', () => {
    const past = flat({ end_date: '2026-09-30' })
    const i = input({ expected_end_date: '2026-09-30', rent_steps: [{ effective_start: '2026-10-01', base_rent_monthly: 1100 }] })
    const r = ok(past, i)
    expect(r.preview.past_months).toEqual([{ period: '2026-10', total: 1200 }, { period: '2026-11', total: 1200 }, { period: '2026-12', total: 1200 }])
    expect(r.preview.next_month).toEqual({ period: '2027-01', total: 1200 })
    expect(ok(flat(), input()).preview.past_months).toEqual([])
  })
})

describe('planLeaseExtension: old term ended mid-month', () => {
  it('warns about the split month instead of listing it as wholly unbilled', () => {
    const s = flat({ end_date: '2026-11-15' })
    const r = ok(s, input({ expected_end_date: '2026-11-15', rent_steps: [{ effective_start: '2026-11-16', base_rent_monthly: 1100 }] }))
    expect(r.preview.past_months).toEqual([{ period: '2026-12', total: 1200 }])
    expect(r.preview.warnings.join(' ')).toMatch(/Nov 15, 2026.*remaining days/)
  })
})

describe('planLeaseExtension: a lease with a schedule', () => {
  const sched = (): ExtensionState => ({
    ...flat(),
    rent: [
      { id: 'r1', effective_start: '2022-01-01', effective_end: '2025-12-31', base_rent_monthly: 900, superseded_at: null },
      { id: 'r2', effective_start: '2026-01-01', effective_end: '2026-12-31', base_rent_monthly: 1000, superseded_at: null },
    ],
    recurring: [
      { id: 'c1', type: 'cam_estimate', charge_code: null, description: 'CAM Estimate', amount_monthly: 100, effective_start: '2022-01-01', effective_end: '2026-12-31', superseded_at: null },
      { id: 'o1', type: 'other', charge_code: 'tax-escrow', description: 'Tax escrow', amount_monthly: 50, effective_start: '2022-01-01', effective_end: '2026-12-31', superseded_at: null },
      { id: 'o2', type: 'other', charge_code: 'sign', description: 'Sign', amount_monthly: 20, effective_start: '2022-01-01', effective_end: '2025-12-31', superseded_at: null },
    ],
  })
  it('leaves earlier rows alone and carries CAM and escrows into the new term', () => {
    const r = ok(sched(), input())
    expect(r.plan.supersede_rent).toEqual([])
    expect(r.plan.supersede_recurring).toEqual(['c1', 'o1'])
    expect(r.plan.insert_recurring).toEqual([
      { copy_of: 'c1', effective_start: '2022-01-01', effective_end: '2028-12-31', amount_monthly: 100 },
      { copy_of: 'o1', effective_start: '2022-01-01', effective_end: '2028-12-31', amount_monthly: 50 },
    ])
    expect(bill(sched(), input(), 2027, 1)).toEqual({ rent: 1100, cam_estimate: 100, 'other:tax-escrow': 50 })
    expect(bill(sched(), input(), 2026, 12)).toEqual({ rent: 1000, cam_estimate: 100, 'other:tax-escrow': 50 })
  })
  it('replaces rent inside the old term: trims the row it cuts and retires later ones', () => {
    const i = input({ rent_steps: [{ effective_start: '2026-07-01', base_rent_monthly: 1500 }] })
    const r = ok(sched(), i)
    expect(r.plan.supersede_rent).toEqual(['r2'])
    expect(r.plan.insert_rent).toEqual([
      { copy_of: 'r2', effective_start: '2026-01-01', effective_end: '2026-06-30', base_rent_monthly: 1000 },
      { copy_of: null, effective_start: '2026-07-01', effective_end: '2028-12-31', base_rent_monthly: 1500 },
    ])
    expect(r.preview.warnings.join(' ')).toMatch(/already billed/)
  })
  it('changes CAM from the new date and keeps it before', () => {
    const i = input({ cam_estimate_monthly: 130 })
    expect(bill(sched(), i, 2026, 12).cam_estimate).toBe(100)
    expect(bill(sched(), i, 2027, 1).cam_estimate).toBe(130)
  })
  it('does not fall back to the flat CAM when every CAM row is retired', () => {
    const s = sched()
    s.recurring[0].effective_start = '2027-01-01'; s.recurring[0].effective_end = '2027-12-31'
    expect(bill(s, input({ cam_estimate_monthly: 0 }), 2027, 1).cam_estimate).toBeUndefined()
  })
  it('refuses when the old schedule has a hole right before the new rent', () => {
    const s = sched()
    s.rent[1].effective_end = '2026-06-30'
    expect(problem(s, input())).toMatch(/rent schedule/i)
  })
  it('refuses when every rent row was retired', () => {
    const s = sched()
    s.rent.forEach((r) => { r.superseded_at = '2026-01-01T00:00:00Z' })
    expect(problem(s, input())).toMatch(/no active rent/i)
  })
  it('warns about a concession, a CPI rule and notice dates from the old term', () => {
    const s = sched()
    s.concessions = [{ charge_type: 'rent', period_start: '2026-12-01', period_end: '2027-01-31', kind: 'full_waiver', value: null, reason: 'Free month', superseded_at: null }]
    s.cpiRules = [cpi({ applies_until: '2026-12-31' })]
    s.openNotices = ['2027-03-01']
    const w = ok(s, input()).preview.warnings.join('\n')
    expect(w).toMatch(/Free month/)
    expect(w).toMatch(/CPI/)
    expect(w).toMatch(/Mar 1, 2027/)
  })
})

describe('planLeaseExtension: review findings', () => {
  it('lists this month apart while its billing run can still post it (days 1-3), and as missed after', () => {
    const at = (today: string) => {
      const r = planLeaseExtension(flat(), input(), today)
      if ('problem' in r) throw new Error(r.problem)
      return [r.preview.open_month, r.preview.past_months]
    }
    const jan = { period: '2027-01', total: 1200 }
    expect(at('2027-01-01')).toEqual([jan, []])
    expect(at('2027-01-03')).toEqual([jan, []])
    expect(at('2027-01-04')).toEqual([null, [jan]])
    expect(at('2027-02-02')).toEqual([{ period: '2027-02', total: 1200 }, [jan]])
  })
  it('names every CPI reminder the new rents switch off, however far ahead, unless a rent starts that day', () => {
    const off = (st: ExtensionState, i: ExtensionInput) => ok(st, i).preview.warnings.find((w) => w.includes('switches off')) ?? ''
    // Never entered and already due; the 2027 and 2028 dates fall in the new term.
    expect(off({ ...flat(), cpiRules: [cpi({ applies_until: '2026-12-31' })] }, input())).toMatch(/reminder for Jul 1, 2026,/)
    // More than 90 days ahead, inside the current term.
    const s: ExtensionState = { ...flat({ end_date: '2027-12-31' }), cpiRules: [cpi({ first_adjustment_date: '2027-06-01', applies_until: '2027-12-31' })] }
    const i = input({ expected_end_date: '2027-12-31', new_end_date: '2029-12-31', rent_steps: [{ effective_start: '2028-01-01', base_rent_monthly: 1100 }] })
    expect(off(s, i)).toMatch(/Jun 1, 2027/)
    expect(off(s, { ...i, rent_steps: [{ effective_start: '2027-06-01', base_rent_monthly: 1050 }, ...i.rent_steps] })).toBe('')
    // Entered before the rule existed, or whose turn has passed: the view never lists it.
    expect(off({ ...s, cpiRules: [cpi({ first_adjustment_date: '2027-06-01', applies_until: '2027-12-31', entered: '2027-06-02' })] }, i)).toBe('')
    // Already covered by a rent row: nothing is lost.
    expect(off({ ...s, rent: [
      { id: 'a', effective_start: '2022-01-01', effective_end: '2027-05-31', base_rent_monthly: 1000, superseded_at: null },
      { id: 'b', effective_start: '2027-06-01', effective_end: '2027-12-31', base_rent_monthly: 1050, superseded_at: null }] }, i)).toBe('')
  })
  it('starts new CAM on its own date when one is given, and says when', () => {
    const s = flat({ end_date: '2027-06-30' })
    const i = input({ expected_end_date: '2027-06-30', rent_steps: [{ effective_start: '2027-03-01', base_rent_monthly: 1100 }], cam_estimate_monthly: 200, cam_start: '2027-07-01' })
    expect(bill(s, i, 2027, 6)).toEqual({ rent: 1100, cam_estimate: 100 })
    expect(bill(s, i, 2027, 7)).toEqual({ rent: 1100, cam_estimate: 200 })
    expect(ok(s, i).preview.cam_change).toEqual({ effective_start: '2027-07-01', amount_monthly: 200 })
    expect(ok(s, { ...i, cam_start: null }).preview.cam_change?.effective_start).toBe('2027-03-01')
    expect(problem(s, { ...i, cam_start: '2027-02-01' })).toMatch(/CAM must start/)
    expect(problem(s, { ...i, cam_start: '2027-08-01' })).toMatch(/CAM must start/)
    expect(problem(s, { ...i, cam_estimate_monthly: null })).toMatch(/CAM amount/)
  })
  it('words a mid-month end for the day it is read, and warns against posting by hand on days 1-3', () => {
    const s = flat({ end_date: '2027-01-15' })
    const i = input({ expected_end_date: '2027-01-15', rent_steps: [{ effective_start: '2027-01-16', base_rent_monthly: 1100 }] })
    const w = (today: string) => { const r = planLeaseExtension(s, i, today); if ('problem' in r) throw new Error(r.problem); return r.preview.warnings.join(' ') }
    expect(w('2027-01-02')).toMatch(/term ends Jan 15, 2027.*before the 4th/)
    expect(w('2027-01-05')).toMatch(/term ends Jan 15, 2027/)
    expect(w('2027-01-05')).not.toMatch(/before the 4th/)
    expect(w('2027-01-20')).toMatch(/term ended Jan 15, 2027/)
    expect(w('2027-02-02')).not.toMatch(/before the 4th/)
  })
  it('cuts a rent row that ends on the day the new rent starts', () => {
    const s: ExtensionState = { ...flat(), rent: [{ id: 'r', effective_start: '2022-01-01', effective_end: '2026-12-31', base_rent_monthly: 1000, superseded_at: null }] }
    const i = input({ rent_steps: [{ effective_start: '2026-12-31', base_rent_monthly: 1100 }] })
    expect(ok(s, i).plan.supersede_rent).toEqual(['r'])
    expect(ok(s, i).plan.insert_rent[0]).toMatchObject({ copy_of: 'r', effective_end: '2026-12-30' })
  })
  it('ignores a lease on the suite that ended before this one began', () => {
    expect(problem({ ...flat(), others: [{ tenant: 'Old Co', status: 'active', start_date: '2019-01-01', end_date: '2021-12-31' }] }, input())).toBeNull()
  })
  it('does not say an open-ended CPI rule stops', () => {
    const w = ok({ ...flat(), cpiRules: [cpi()] }, input()).preview.warnings.join(' ')
    expect(w).toMatch(/continues/)
    expect(w).not.toMatch(/stops/)
  })
  it.each([['same code', 'tax', 'Tax 2027'], ['same description', 'tax-2', ' tax ']])('extends only the last row of a charge that already has a later one (%s)', (_n, code, description) => {
    const row = (id: string, charge_code: string, d: string, amount_monthly: number, effective_start: string, effective_end: string) =>
      ({ id, type: 'other' as const, charge_code, description: d, amount_monthly, effective_start, effective_end, superseded_at: null })
    const s: ExtensionState = { ...flat(),
      rent: [{ id: 'r', effective_start: '2022-01-01', effective_end: '2026-12-31', base_rent_monthly: 1000, superseded_at: null }],
      recurring: [row('a', 'tax', 'Tax', 50, '2022-01-01', '2026-12-31'), row('b', code, description, 60, '2027-01-01', '2027-12-31')] }
    expect(ok(s, input()).plan.supersede_recurring).toEqual(['b'])
    expect(bill(s, input(), 2026, 12)['other:tax']).toBe(50)
    expect(bill(s, input(), 2027, 1)[`other:${code}`]).toBe(60)
    expect(bill(s, input(), 2028, 12)[`other:${code}`]).toBe(60)
    s.recurring[1].effective_start = '2027-03-01'
    expect(ok(s, input()).preview.warnings.join(' ')).toMatch(/Tax has no amount from Jan 1, 2027 to Feb 28, 2027/)
  })
})

describe('planLeaseExtension: refusals', () => {
  it.each<[string, ExtensionState, ExtensionInput, RegExp]>([
    ['not active', flat({ status: 'expired' }), input(), /active/],
    ['changed since loaded', flat({ end_date: '2027-06-30' }), input(), /changed/],
    ['new end not later', flat(), input({ new_end_date: '2026-12-31' }), /after/],
    ['far too long', flat(), input({ new_end_date: '2126-12-31' }), /30 years/],
    ['not a real date', flat(), input({ new_end_date: '2027-02-30' }), /date/],
    ['no rent', flat(), input({ rent_steps: [] }), /rent/],
    ['gap before the first step', flat(), input({ rent_steps: [{ effective_start: '2027-02-01', base_rent_monthly: 1 }] }), /2027-01-01/],
    ['first step at the lease start', flat(), input({ rent_steps: [{ effective_start: '2022-01-01', base_rent_monthly: 1 }] }), /start/],
    ['steps out of order', flat(), input({ rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1 }, { effective_start: '2027-01-01', base_rent_monthly: 2 }] }), /order/],
    ['step after the new end', flat(), input({ rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1 }, { effective_start: '2029-01-01', base_rent_monthly: 2 }] }), /new end/],
    ['notice after the new end', flat(), input({ option_notice_date: '2029-01-01' }), /notice/i],
  ])('%s', (_n, s, i, re) => { expect(problem(s, i)).toMatch(re) })
  it('refuses when another lease holds the suite in the new term, but not one that starts after it', () => {
    const other = (start_date: string) => ({ ...flat(), others: [{ tenant: 'Next Co', status: 'pending', start_date, end_date: '2035-12-31' }] })
    expect(problem(other('2028-06-01'), input())).toMatch(/Next Co/)
    expect(problem(other('2029-01-01'), input())).toBeNull()
  })
})
