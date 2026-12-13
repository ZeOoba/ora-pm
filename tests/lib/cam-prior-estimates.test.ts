// 0040: CAM estimates billed outside the app (audit 2026-12-10). The month arithmetic, what counts as an
// answer, and what the CAM page asks for.
import { describe, it, expect } from 'vitest'
import { CAMTermsError, resolvePriorEstimates, unbilledEstimateMonths } from '../../server/lib/cam'
import { parseDollars, priorEstimatesState } from '../../src/pages/cam/prior-estimates'

const est = (period_start: string, period_end: string) => ({ period_start, period_end })
const months = (s: string, e: string, est_: { period_start: string; period_end: string }[], y = 2026) => unbilledEstimateMonths(s, e, y, est_)

describe('unbilledEstimateMonths', () => {
  it('QuickBooks cutover on June 1: January to May are unbilled', () => {
    const app = [6, 7, 8, 9, 10, 11, 12].map((m) => est(`2026-${String(m).padStart(2, '0')}-01`, `2026-${String(m).padStart(2, '0')}-28`))
    expect(months('2020-01-01', '2030-12-31', app)).toEqual([1, 2, 3, 4, 5])
  })
  it('covers only months in the term, including a one-day first and last month', () => {
    expect(months('2026-03-31', '2026-06-01', [])).toEqual([3, 4, 5, 6])
    expect(months('2027-01-01', '2028-01-01', [])).toEqual([])
  })
  it('a prorated estimate covers its month; a quarterly one covers three', () => {
    expect(months('2026-03-15', '2026-04-30', [est('2026-03-15', '2026-03-31')])).toEqual([4])
    expect(months('2026-01-01', '2026-04-30', [est('2026-01-01', '2026-03-31')])).toEqual([4])
  })
  it('an estimate for days outside the term does not answer for the month', () => {
    expect(months('2026-03-15', '2026-03-31', [est('2026-03-01', '2026-03-14')])).toEqual([3])
  })
  it('leap February', () => {
    expect(months('2028-02-29', '2028-02-29', [], 2028)).toEqual([2])
  })
  it('refuses an estimate spanning two years, and a malformed date', () => {
    expect(() => months('2020-01-01', '2030-12-31', [est('2026-12-15', '2027-01-14')])).toThrow(CAMTermsError)
    expect(() => months('2020-01-01', '2030-12-31', [est('2026-1-1', '2026-12-31')])).toThrow(CAMTermsError)
  })
})

describe('resolvePriorEstimates', () => {
  it('an answer counts only for exactly the unbilled months, in any order', () => {
    expect(resolvePriorEstimates([1, 2, 10], { amount: 50, months: [10, 1, 2] })).toEqual({ amount: 50, blocker: null })
    for (const m of [[1, 2], [1, 2, 11], [], null]) {
      const r = resolvePriorEstimates([1, 2, 10], { amount: 50, months: m })
      expect(r.amount).toBe(0)
      expect(r.blocker).toMatch(/no longer match/)
    }
  })
  it('an answer left over once the app covers every month is not counted, and blocks', () => {
    expect(resolvePriorEstimates([], { amount: 50, months: [1] })).toMatchObject({ amount: 0, blocker: expect.any(String) as string })
  })
  it('nothing unbilled and no answer: nothing to ask', () => {
    expect(resolvePriorEstimates([], { amount: null, months: null })).toEqual({ amount: 0, blocker: null })
  })
  it('a malformed stored amount is refused', () => {
    for (const a of [NaN, -1, Infinity]) expect(() => resolvePriorEstimates([1], { amount: a, months: [1] })).toThrow(CAMTermsError)
  })
})

describe('what the CAM page asks for', () => {
  const row = { estimate_months_unbilled: [1, 2], prior_system_estimates: null, prior_system_estimate_months: null, recovery_basis: 'full_pro_rata' as const, estimated_cam_paid: 0 }
  it('matches the server gate', () => {
    expect(priorEstimatesState(row)).toBe('needed')
    expect(priorEstimatesState({ ...row, prior_system_estimates: 0, prior_system_estimate_months: [2, 1] })).toBe('answered')
    expect(priorEstimatesState({ ...row, prior_system_estimates: 9, prior_system_estimate_months: [1] })).toBe('needed')
    expect(priorEstimatesState({ ...row, estimate_months_unbilled: [], prior_system_estimates: 9, prior_system_estimate_months: [1] })).toBe('needed')
    expect(priorEstimatesState({ ...row, estimate_months_unbilled: [] })).toBe('not_needed')
    expect(priorEstimatesState({ ...row, recovery_basis: 'none_gross' })).toBe('not_needed')
    expect(priorEstimatesState({ ...row, recovery_basis: 'none_gross', estimated_cam_paid: 5 })).toBe('needed')
  })
  it('a blank or ambiguous amount is never read as 0', () => {
    for (const t of ['', ' ', '-5', '1.234', '1,23', '12,34.00', 'abc', '1e3', '(50)']) expect(parseDollars(t)).toBeNull()
    expect(['0', '$1,234.50', ' 1234.5 '].map(parseDollars)).toEqual([0, 1234.5, 1234.5])
  })
})
