import { describe, expect, it } from 'vitest'
import { buildMonthlyCharges } from '../../server/lib/billing'
import { planLeaseChange, type ChangeInput, type ChangeState, type PostedCharge } from '../../server/lib/lease-change'
import { OPEN_END } from '../../server/lib/open-end'

const TODAY = '2026-12-22'
const flat = (over: Partial<ChangeState['lease']> = {}, rest: Partial<ChangeState> = {}): ChangeState => ({
  lease: { id: 'L', version: 3, status: 'active', start_date: '2026-01-01', end_date: '2028-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 100, autopay_enabled: false, ...over },
  rent: [], recurring: [], concessions: [], cpiRules: [], posted: [], cutoff: null, ...rest,
})
const row = (id: string, effective_start: string, effective_end: string, base_rent_monthly: number) => ({ id, effective_start, effective_end, base_rent_monthly, superseded_at: null })
const rec = (id: string, type: 'cam_estimate' | 'other', effective_start: string, effective_end: string, amount_monthly: number) =>
  ({ id, type, charge_code: type === 'other' ? 'sign' : null, description: type === 'other' ? 'Sign rent' : 'CAM Estimate', amount_monthly, effective_start, effective_end, superseded_at: null })
const stepped = (rest: Partial<ChangeState> = {}) => flat({}, {
  rent: [row('r1', '2026-01-01', '2026-12-31', 1000), row('r2', '2027-01-01', '2027-12-31', 1100), row('r3', '2028-01-01', '2028-12-31', 1200)],
  recurring: [rec('c1', 'cam_estimate', '2026-01-01', '2028-12-31', 100), rec('o1', 'other', '2026-01-01', '2028-12-31', 25)], ...rest,
})
const posted = (month: string, type: string, amount: number, over: Partial<PostedCharge> = {}): PostedCharge =>
  ({ type, amount, idempotency_key: `auto:L:${month}-01:${type}`, period_start: `${month}-01`, voided_at: null, ...over })
const change = (over: Partial<ChangeInput>): ChangeInput => ({ version: 3, kind: 'amendment', ...over })
/** The form sends the concessions it showed; a test about a stale form passes its own. */
const seen = (s: ChangeState, i: ChangeInput): ChangeInput => ({ concession_ids: s.concessions.filter((c) => !c.superseded_at).map((c) => c.id), ...i })
const ok = (s: ChangeState, i: ChangeInput, today = TODAY) => {
  const r = planLeaseChange(s, seen(s, i), today)
  if ('problem' in r) throw new Error(r.problem)
  return r
}
const problem = (s: ChangeState, i: ChangeInput) => { const r = planLeaseChange(s, seen(s, i), TODAY); return 'problem' in r ? r.problem : null }
/** What billing would post for a month once the plan is saved. */
function bill(s: ChangeState, i: ChangeInput, month: string) {
  const r = ok(s, i)
  const out = buildMonthlyCharges({ leaseId: 'L', baseRentMonthly: r.plan.base_rent_today, camEstimateMonthly: r.plan.cam_today, leaseStartDate: s.lease.start_date,
    leaseEndDate: r.preview.end_date, periodYear: Number(month.slice(0, 4)), periodMonth: Number(month.slice(5)), schedule: r.after })
  if (out.exception) throw new Error(out.exception.detail)
  return Object.fromEntries(out.charges.map((c) => [c.type, c.amount]))
}

describe('changing rent', () => {
  it('writes down the present rent of a flat lease, and bills the new one from its date', () => {
    const i = change({ rent_steps: [{ effective_start: '2027-03-01', base_rent_monthly: 1500 }] })
    expect(ok(flat(), i).plan).toMatchObject({ effective_date: '2027-03-01', base_rent_today: 1000, cam_today: 100, insert_recurring: [], insert_rent: [
      { copy_of: null, effective_start: '2026-01-01', effective_end: '2027-02-28', base_rent_monthly: 1000 },
      { copy_of: null, effective_start: '2027-03-01', effective_end: '2028-12-31', base_rent_monthly: 1500 }] })
    expect([bill(flat(), i, '2027-02'), bill(flat(), i, '2027-03')]).toEqual([{ rent: 1000, cam_estimate: 100 }, { rent: 1500, cam_estimate: 100 }])
    expect(ok(flat(), i).preview.upcoming).toEqual([{ period: '2027-01', before: 1100, after: 1100 }, { period: '2027-03', before: 1100, after: 1600 }, { period: '2027-04', before: 1100, after: 1600 }])
  })
  it('keeps the later steps that were kept, retires only what changed, and names a step it removes', () => {
    const kept = ok(stepped(), change({ rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1150 }, { effective_start: '2028-01-01', base_rent_monthly: 1200 }] }))
    expect(kept.plan).toMatchObject({ supersede_rent: ['r2'], supersede_recurring: [], insert_rent: [{ copy_of: null, effective_start: '2027-01-01', effective_end: '2027-12-31', base_rent_monthly: 1150 }] })
    expect(kept.preview.warnings).toEqual([])
    const dropped = ok(stepped(), change({ rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1150 }] }))
    expect(dropped.plan.supersede_rent).toEqual(['r2', 'r3'])
    expect(dropped.preview.warnings).toEqual([expect.stringMatching(/\$1,200\.00 that was scheduled for Jan 1, 2028 is removed/)])
  })
  it('a mid-month change prorates both rents', () => {
    const i = change({ rent_steps: [{ effective_start: '2027-01-16', base_rent_monthly: 2000 }] })
    expect(bill(flat(), i, '2027-01').rent).toBe(Math.round((1000 * 15 / 31 + 2000 * 16 / 31) * 100) / 100)
  })
  it('can fix the rent of a lease that has not started, from its first day', () => {
    const s = flat({ status: 'pending', start_date: '2027-02-01' })
    const i = change({ kind: 'correction', rent_steps: [{ effective_start: '2027-02-01', base_rent_monthly: 900 }] })
    expect(ok(s, i).plan).toMatchObject({ base_rent_today: 900, insert_rent: [{ effective_start: '2027-02-01', effective_end: '2028-12-31', base_rent_monthly: 900 }] })
  })
  it('works on a month-to-month lease', () => {
    const i = change({ rent_steps: [{ effective_start: '2027-02-01', base_rent_monthly: 1050 }] })
    expect(bill(flat({ end_date: OPEN_END }), i, '2060-06')).toEqual({ rent: 1050, cam_estimate: 100 })
  })
})

describe('changing CAM', () => {
  it('starts, changes and stops it from a date, on a flat lease and on a scheduled one', () => {
    for (const s of [flat(), stepped()]) {
      const other = s.recurring.length > 0 ? { other: 25 } : {}
      const rent27 = s.rent.length > 0 ? 1100 : 1000
      const up = change({ cam: { effective_start: '2027-02-01', amount_monthly: 150 } })
      expect([bill(s, up, '2027-01'), bill(s, up, '2027-02')]).toEqual([{ rent: rent27, cam_estimate: 100, ...other }, { rent: rent27, cam_estimate: 150, ...other }])
      expect(bill(s, change({ cam: { effective_start: '2027-02-01', amount_monthly: 0 } }), '2027-02')).toEqual({ rent: rent27, ...other })
    }
    const none = flat({ cam_estimate_monthly: 0 })
    const start = change({ cam: { effective_start: '2027-02-01', amount_monthly: 80 } })
    expect([bill(none, start, '2027-01'), bill(none, start, '2027-02')]).toEqual([{ rent: 1000 }, { rent: 1000, cam_estimate: 80 }])
  })
  it('stops CAM from the first day of the lease', () => {
    const i = change({ cam: { effective_start: '2026-01-01', amount_monthly: 0 } })
    for (const s of [flat(), stepped()]) expect(bill(s, i, '2027-02').cam_estimate).toBeUndefined()
  })
})

describe('ending early', () => {
  it('bills up to the last day and not after, and trims the schedule', () => {
    const i = change({ new_end_date: '2027-06-15' })
    expect(bill(flat(), i, '2027-06')).toEqual({ rent: 500, cam_estimate: 50 })
    expect(bill(flat(), i, '2027-07')).toEqual({})
    const r = ok(stepped(), i)
    expect(r.plan).toMatchObject({ effective_date: '2027-06-15', supersede_rent: ['r2', 'r3'], insert_rent: [{ copy_of: 'r2', effective_end: '2027-06-15' }], supersede_recurring: ['c1', 'o1'] })
    expect(bill(stepped(), i, '2027-06')).toEqual({ rent: 550, cam_estimate: 50, other: 12.5 })
    expect(r.preview.upcoming).toEqual([{ period: '2027-01', before: 1225, after: 1225 }, { period: '2027-06', before: 1225, after: 612.5 }, { period: '2027-07', before: 1225, after: 0 }])
  })
  it('lists what was billed after a last day in the past', () => {
    const s = flat({}, { posted: ['2026-11', '2026-12'].flatMap((m) => [posted(m, 'rent', 1000), posted(m, 'cam_estimate', 100)]) })
    const r = ok(s, change({ new_end_date: '2026-11-15' }))
    expect(r.preview.billed).toEqual([{ period: '2026-11', billed: 1100, now: 550 }, { period: '2026-12', billed: 1100, now: 0 }])
    expect(r.preview.warnings.join()).toMatch(/ended already/)
  })
})

describe('months already billed', () => {
  const back = change({ rent_steps: [{ effective_start: '2026-10-01', base_rent_monthly: 1200 }] })
  const months = ['2026-10', '2026-11', '2026-12'].flatMap((m) => [posted(m, 'rent', 1000), posted(m, 'cam_estimate', 100)])
  it('lists the difference per month and never plans a charge', () => {
    expect(ok(flat({}, { posted: months }), back).preview).toMatchObject({ billed: ['2026-10', '2026-11', '2026-12'].map((period) => ({ period, billed: 1100, now: 1300 })), not_billed: [], open_month: null })
  })
  it('leaves out voided charges, unrelated ones entered by hand, and months inside a QuickBooks balance', () => {
    const extra = [posted('2026-12', 'other', 60, { idempotency_key: 'manual:x' }), posted('2026-12', 'late_fee', 50, { idempotency_key: 'late' })]
    const s = flat({}, { posted: [...months.map((c) => (c.period_start === '2026-11-01' && c.type === 'rent' ? { ...c, voided_at: '2026-11-20' } : c)), ...extra], cutoff: '2026-10-31' })
    expect(ok(s, back).preview.billed).toEqual([{ period: '2026-11', billed: 100, now: 1300 }, { period: '2026-12', billed: 1100, now: 1300 }])
  })
  it('separates months this app never billed', () => {
    expect(ok(flat({}, { posted: months.slice(2) }), back).preview.not_billed).toEqual(['2026-10'])
  })
  it('while the run is still open, says what can still post by itself', () => {
    const s = flat({}, { posted: months.slice(0, 4) })
    expect(ok(s, back, '2026-12-02').preview).toMatchObject({ open_month: { period: '2026-12', total: 1300 }, not_billed: [] })
    // Rent already posted, CAM not: only CAM can still post.
    const half = ok(flat({}, { posted: months.slice(0, 5) }), back, '2026-12-02').preview
    expect(half.open_month).toEqual({ period: '2026-12', total: 100 })
    expect(half.billed.at(-1)).toEqual({ period: '2026-12', billed: 1100, now: 1300 })
  })
  it('warns that autopay may hold', () => {
    expect(ok(flat({ autopay_enabled: true }, { posted: months }), back).preview.warnings.join()).toMatch(/autopay/)
  })
})

describe('found in review', () => {
  it('ending before CAM starts does not bring the flat CAM back', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], recurring: [rec('c', 'cam_estimate', '2027-03-01', '2028-12-31', 100)] })
    const i = change({ new_end_date: '2027-02-28' })
    expect(ok(s, i).plan.cam_today).toBe(0)
    expect(bill(s, i, '2027-02')).toEqual({ rent: 1000 })
  })
  it('lists every month where something starts or stops', () => {
    const i = change({ rent_steps: [{ effective_start: '2027-04-01', base_rent_monthly: 1100 }], cam: { effective_start: '2027-08-01', amount_monthly: 900 }, new_end_date: '2028-06-15' })
    expect(ok(flat(), i).preview.upcoming.map((m) => [m.period, m.after])).toEqual([['2027-01', 1100], ['2027-04', 1200], ['2027-05', 1200], ['2027-08', 2000], ['2028-06', 1000], ['2028-07', 0]])
  })
  it('a mid-month start shows the part month and the first full one', () => {
    const i = change({ rent_steps: [{ effective_start: '2027-04-01', base_rent_monthly: 1100 }], cam: { effective_start: '2027-08-16', amount_monthly: 900 } })
    expect(ok(flat(), i).preview.upcoming.slice(-2)).toEqual([{ period: '2027-08', before: 1100, after: 1612.9 }, { period: '2027-09', before: 1100, after: 2000 }])
  })
  it('says a month cannot bill instead of $0', () => {
    const s = flat({}, { rent: [row('a', '2026-01-01', '2026-12-31', 1000), row('b', '2027-03-01', '2028-12-31', 1000)] })
    expect(ok(s, change({ new_end_date: '2028-06-30' })).preview.upcoming[0]).toEqual({ period: '2027-01', before: null, after: null })
  })
  it('the amount already in force is no change', () => {
    const same = [change({ rent_steps: [{ effective_start: '2028-05-01', base_rent_monthly: 1200 }] }), change({ cam: { effective_start: '2027-05-01', amount_monthly: 100 } })]
    for (const i of same) expect(problem(stepped(), i)).toMatch(/Nothing would change/)
    const later = ok(stepped(), change({ rent_steps: [{ effective_start: '2028-05-01', base_rent_monthly: 1200 }, { effective_start: '2028-07-01', base_rent_monthly: 1300 }] }))
    expect(later.plan.insert_rent).toEqual([{ copy_of: 'r3', effective_start: '2028-01-01', effective_end: '2028-06-30', base_rent_monthly: 1200 }, { copy_of: null, effective_start: '2028-07-01', effective_end: '2028-12-31', base_rent_monthly: 1300 }])
  })
  it('a monthly charge entered by hand counts as billed', () => {
    const hand = (type: string, amount: number) => posted('2026-12', type, amount, { idempotency_key: `manual:${type}` })
    const s = stepped({ posted: [hand('rent', 1000), hand('cam_estimate', 100), hand('other', 25), hand('other', 60)] })
    expect(ok(s, change({ rent_steps: [{ effective_start: '2026-12-01', base_rent_monthly: 1050 }] })).preview.billed).toEqual([{ period: '2026-12', billed: 1125, now: 1175 }])
  })
  it('a separate charge that happens to match a line already billed does not count', () => {
    const s = stepped({ posted: [posted('2026-12', 'rent', 1000), posted('2026-12', 'cam_estimate', 100), posted('2026-12', 'other', 25, { idempotency_key: 'auto:L:2026-12-01:other:sign' }), posted('2026-12', 'other', 25, { idempotency_key: 'manual:x' })] })
    expect(ok(s, change({ new_end_date: '2026-12-31' })).preview.billed).toEqual([])
  })
  it('a pending lease that has ended will not bill by itself', () => {
    const s = flat({ status: 'pending', start_date: '2026-12-01' })
    expect(ok(s, change({ new_end_date: '2026-12-02' }), '2026-12-03').preview).toMatchObject({ open_month: null, not_billed: ['2026-12'] })
  })
  it('says to leave a lease active while its last month can still bill', () => {
    const warn = (today: string) => ok(flat(), change({ new_end_date: '2026-12-01' }), today).preview.warnings.join()
    expect(warn('2026-12-02')).toMatch(/active until the 4th/)
    expect(warn('2026-12-05')).toMatch(/nothing more bills/)
  })
})

const con = (id: string, period_start: string, period_end: string, over: Partial<ChangeState['concessions'][number]> = {}): ChangeState['concessions'][number] =>
  ({ id, charge_type: 'rent', period_start, period_end, kind: 'full_waiver', value: null, reason: 'Free rent', clause_ref: null, superseded_at: null, ...over })
const free = (add: [string, string][], remove: string[] = []) => ({ free_rent: { add: add.map(([period_start, period_end]) => ({ period_start, period_end })), remove } })

describe('free rent', () => {
  const october = change(free([['2027-10-01', '2027-10-31']]))
  it('waives the base rent for those days and still bills CAM and the rest, on a flat lease and a scheduled one', () => {
    for (const s of [flat(), stepped()]) {
      const other = s.recurring.length > 0 ? { other: 25 } : {}
      const rent = s.rent.length > 0 ? 1100 : 1000
      expect([bill(s, october, '2027-09'), bill(s, october, '2027-10'), bill(s, october, '2027-11')]).toEqual([{ rent, cam_estimate: 100, ...other }, { cam_estimate: 100, ...other }, { rent, cam_estimate: 100, ...other }])
    }
    const r = ok(flat(), october)
    expect(r.plan).toMatchObject({ effective_date: '2027-10-01', base_rent_today: 1000, cam_today: 100, supersede_rent: [], insert_recurring: [], supersede_concessions: [],
      insert_concessions: [{ period_start: '2027-10-01', period_end: '2027-10-31' }], insert_rent: [{ copy_of: null, effective_start: '2026-01-01', effective_end: '2028-12-31', base_rent_monthly: 1000 }], what_changed: 'Base rent free from Oct 1, 2027 to Oct 31, 2027' })
    expect(r.preview.upcoming).toEqual([{ period: '2027-01', before: 1100, after: 1100 }, { period: '2027-10', before: 1100, after: 100 }, { period: '2027-11', before: 1100, after: 1100 }])
    expect(r.preview).toMatchObject({ free_rent: [{ period_start: '2027-10-01', period_end: '2027-10-31' }], waived: 1000, warnings: [] })
    expect(ok(stepped(), october).plan.insert_rent).toEqual([])
  })
  it('takes several periods, in any order, with a new rent and a month-to-month end', () => {
    const i = change({ ...free([['2028-10-01', '2028-10-31'], ['2027-04-01', '2027-05-31']]), rent_steps: [{ effective_start: '2027-05-01', base_rent_monthly: 1500 }] })
    const s = flat({ end_date: OPEN_END })
    expect(['2027-03', '2027-04', '2027-05', '2027-06', '2028-10'].map((m) => bill(s, i, m).rent)).toEqual([1000, undefined, undefined, 1500, undefined])
    expect(ok(s, i).preview.upcoming.map((m) => m.period)).toEqual(['2027-01', '2027-04', '2027-05', '2027-06', '2028-10', '2028-11'])
    expect(ok(s, i).plan).toMatchObject({ effective_date: '2027-04-01', insert_concessions: [{ period_start: '2027-04-01' }, { period_start: '2028-10-01' }] })
  })
  it('part of a month is prorated, and said so', () => {
    const i = change(free([['2027-10-16', '2027-11-15']]))
    expect(bill(flat(), i, '2027-10').rent).toBe(Math.round(1000 * 15 / 31 * 100) / 100)
    expect(bill(flat(), i, '2027-11').rent).toBe(500)
    expect(ok(flat(), i).preview.warnings).toEqual([expect.stringMatching(/part of October 2027 and November 2027/)])
    // The lease's own first and last days are not a part month anyone chose.
    expect(ok(flat({ start_date: '2027-02-10' }), change(free([['2027-02-10', '2027-02-28']]))).preview.warnings).toEqual([])
  })
  it('can be removed, and replaced in the same change', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('f', '2027-10-01', '2027-10-31')] })
    const gone = ok(s, change(free([], ['f'])))
    expect(gone.plan).toMatchObject({ effective_date: '2027-10-01', supersede_concessions: ['f'], insert_concessions: [], insert_rent: [], what_changed: 'Free rent from Oct 1, 2027 to Oct 31, 2027 removed' })
    expect(gone.preview.free_rent).toEqual([])
    expect(bill(s, change(free([], ['f'])), '2027-10')).toEqual({ rent: 1000, cam_estimate: 100 })
    expect(bill(s, change(free([['2027-10-01', '2027-11-30']], ['f'])), '2027-11')).toEqual({ cam_estimate: 100 })
  })
  it('lists a month billed already, and never plans a credit', () => {
    const s = flat({}, { posted: [posted('2026-12', 'rent', 1000), posted('2026-12', 'cam_estimate', 100)] })
    expect(ok(s, change(free([['2026-12-01', '2026-12-31']]))).preview).toMatchObject({ billed: [{ period: '2026-12', billed: 1100, now: 100 }], not_billed: [] })
  })
  it('two halves of a month are not a part month', () => {
    expect(ok(flat(), change(free([['2027-10-01', '2027-10-15'], ['2027-10-16', '2027-10-31']]))).preview.warnings).toEqual([])
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('f', '2027-10-01', '2027-10-15')] })
    expect(ok(s, change(free([['2027-10-16', '2027-10-31']]))).preview).toMatchObject({ warnings: [], waived: 516.13 })
  })
  it('says part of a month still bills when what is on file and what is added leave a gap', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('f', '2027-10-05', '2027-10-15')] })
    expect(ok(s, change(free([['2027-10-16', '2027-10-31']]))).preview.warnings).toEqual([expect.stringMatching(/part of October 2027/)])
  })
  it('a cut-off in the middle of a month covers that month', () => {
    expect(ok(flat({}, { cutoff: '2026-12-15' }), change(free([['2026-12-16', '2026-12-31']]))).preview.warnings.join()).toMatch(/opening balance/)
  })
  it('mentions an earlier rent and CAM waiver', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('f', '2027-06-01', '2027-06-30', { charge_type: 'all' })] })
    expect(ok(s, change(free([['2027-07-01', '2027-07-31']]))).preview.warnings).toEqual([expect.stringMatching(/^Also on file: a concession from Jun 1, 2027 to Jun 30, 2027/)])
    const half = { ...s, concessions: [con('f', '2027-06-01', '2027-06-15', { charge_type: 'all' })] }
    expect(ok(half, change(free([['2027-06-16', '2027-06-30']]))).preview.warnings.join()).not.toMatch(/only part of/)
  })
  it('totals the rent waived at the new rents, so a wrong year stands out', () => {
    const i = change({ ...free([['2027-10-01', '2028-10-31']]), rent_steps: [{ effective_start: '2028-01-01', base_rent_monthly: 1200 }] })
    expect(ok(flat(), i).preview.waived).toBe(3 * 1000 + 10 * 1200)
  })
  it('refuses a form opened before other free rent was saved, and always lists what is on file', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('june', '2027-06-01', '2027-06-30')] })
    for (const concession_ids of [[], undefined, null, ['other']]) expect(problem(s, change({ ...free([['2027-07-01', '2027-07-31']]), concession_ids }))).toMatch(/free rent on this lease changed/)
    expect(problem(s, change({ cam: { effective_start: '2027-09-01', amount_monthly: 5 }, concession_ids: [] }))).toMatch(/free rent on this lease changed/)
    expect(ok(s, change(free([['2027-07-01', '2027-07-31']]))).preview.free_rent.map((p) => p.period_start)).toEqual(['2027-06-01', '2027-07-01'])
  })
  it('refuses a form opened before another rent step was saved', () => {
    const i = change({ rent_steps: [{ effective_start: '2027-06-01', base_rent_monthly: 1500 }] })
    for (const rent_ids of [[], ['r1', 'r2'], ['r1', 'r2', 'r3', 'x']]) expect(problem(stepped(), { ...i, rent_ids })).toMatch(/rent schedule changed since you opened it/)
    expect(problem(stepped(), { ...i, rent_ids: ['r3', 'r1', 'r2'] })).toBeNull()
    expect(problem(stepped(), i)).toBeNull() // a page loaded before this shipped sends none
  })
  it('says when autopay may hold, and when a month is inside the opening balance', () => {
    const s = flat({ autopay_enabled: true, cam_estimate_monthly: 0 }, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('f', '2026-12-01', '2026-12-31')] })
    expect(ok(s, change(free([], ['f']))).preview).toMatchObject({ not_billed: ['2026-12'], warnings: [expect.stringMatching(/autopay.*not billed/)] })
    expect(ok(flat({}, { cutoff: '2026-12-31' }), change(free([['2026-12-01', '2026-12-31']]))).preview.warnings).toEqual([expect.stringMatching(/Dec 31, 2026.*opening balance/)])
  })
  it('a partial reduction that stays is pointed out; full free rent is in the list', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('f', '2027-10-01', '2027-10-31')] })
    const w = ok(s, change({ ...free([['2028-10-01', '2028-10-31']]), cam: { effective_start: '2027-02-01', amount_monthly: 5 } })).preview
    expect(w.warnings).toEqual([])
    const half = { ...s, concessions: [con('f', '2027-10-01', '2027-10-31', { kind: 'pct', value: 0.5 })] }
    expect(ok(half, change({ cam: { effective_start: '2027-02-01', amount_monthly: 5 } })).preview.warnings).toEqual([expect.stringMatching(/still applies from Oct 1, 2027 to Oct 31, 2027/)])
    expect(w.free_rent).toHaveLength(2)
  })
  it('a removed period outside the lease term does not move the change outside it', () => {
    const s = flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [con('late', '2029-02-01', '2029-02-28'), con('early', '2025-12-01', '2026-01-31')] })
    expect(ok(s, change(free([], ['late']))).plan.effective_date).toBe('2028-12-31')
    expect(ok(s, change(free([], ['early']))).plan.effective_date).toBe('2026-01-01')
  })
  it('refuses what it cannot mean', () => {
    const has = (c: ChangeState['concessions'][number]) => flat({}, { rent: [row('r', '2026-01-01', '2028-12-31', 1000)], concessions: [c] })
    const cases: [ChangeState, ChangeInput, RegExp][] = [
      [flat(), change(free([['2027-02-01', '2027-02-30']])), /real calendar date/],
      [flat(), change(free([['2027-10-31', '2027-10-01']])), /cannot end before it starts/],
      [flat(), change(free([['2025-12-01', '2025-12-31']])), /Free rent must be between/],
      [flat(), change(free([['2028-12-01', '2029-01-31']])), /Free rent must be between/],
      [flat(), change({ ...free([['2027-10-01', '2027-10-31']]), new_end_date: '2027-10-15' }), /Free rent must be between/],
      [flat(), change(free([['2027-10-01', '2027-10-31'], ['2027-10-31', '2027-11-30']])), /overlap/],
      [has(con('f', '2027-10-01', '2027-10-31')), october, /already free or reduced from Oct 1, 2027/],
      [has(con('f', '2027-10-15', '2027-12-31', { charge_type: 'all', kind: 'pct', value: 0.5 })), october, /already free or reduced/],
      [has(con('f', '2027-10-01', '2027-10-31')), change(free([['2027-10-01', '2027-10-31']], ['f'])), /same dates/],
      [has(con('f', '2027-10-01', '2027-10-31', { kind: 'pct', value: 0.5 })), change(free([], ['f'])), /no longer on this lease/],
      [has(con('f', '2027-10-01', '2027-10-31', { superseded_at: '2026-01-01' })), change(free([], ['f'])), /no longer on this lease/],
      [flat(), change(free([])), /Nothing would change/],
    ]
    for (const [s, i, why] of cases) expect(problem(s, i)).toMatch(why)
    // CAM relief at the same time is a different thing, and bills alongside it.
    expect(bill(has(con('f', '2027-10-01', '2027-10-31', { charge_type: 'cam_estimate' })), october, '2027-10')).toEqual({})
  })
})

describe('refusals', () => {
  it.each([
    [change({ version: 2, new_end_date: '2027-06-30' }), /changed since you opened/],
    [change({}), /Nothing would change/], [change({ rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1000 }] }), /Nothing would change/],
    [change({ cam: { effective_start: '2027-01-01', amount_monthly: 100 } }), /Nothing would change/],
    [change({ new_end_date: '2029-01-01' }), /use Extend lease/], [change({ new_end_date: '2025-12-31' }), /before the lease starts/], [change({ new_end_date: '2027-02-30' }), /real calendar date/],
    [change({ rent_steps: [{ effective_start: '2025-12-31', base_rent_monthly: 1 }] }), /between Jan 1, 2026 and Dec 31, 2028/],
    [change({ rent_steps: [{ effective_start: '2027-07-01', base_rent_monthly: 1 }], new_end_date: '2027-06-30' }), /between/],
    [change({ rent_steps: [{ effective_start: '2027-07-01', base_rent_monthly: 1 }, { effective_start: '2027-07-01', base_rent_monthly: 2 }] }), /date order/],
    [change({ cam: { effective_start: '2029-01-01', amount_monthly: 5 } }), /CAM must start/],
  ])('%#', (i, why) => expect(problem(flat(), i)).toMatch(why))
  it('a closed lease, and a schedule that would not bill', () => {
    expect(problem(flat({ status: 'expired' }), change({ new_end_date: '2027-06-30' }))).toMatch(/active or pending/)
    const hole = flat({}, { rent: [row('a', '2026-01-01', '2026-12-31', 1000), row('b', '2027-03-01', '2028-12-31', 1000)] })
    expect(problem(hole, change({ cam: { effective_start: '2027-01-01', amount_monthly: 5 } }))).toMatch(/would not bill for 2027-01/)
    expect(problem(flat({}, { rent: [{ ...row('a', '2026-01-01', '2028-12-31', 1000), superseded_at: '2026-02-01' }] }), change({ new_end_date: '2027-06-30' }))).toMatch(/no active rent/)
  })
})
