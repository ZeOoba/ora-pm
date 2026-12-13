// 0040: CAM estimates billed outside the app (audit 2026-12-10). The month arithmetic, what counts as an
// answer, and what the CAM page asks for.
import { describe, it, expect, vi } from 'vitest'
import { CAMTermsError, resolvePriorEstimates, unbilledEstimateMonths } from '../../server/lib/cam'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({
  supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } },
}))

vi.mock('../../src/components/ui/dialog', async () => {
  const { createElement: h } = await import('react')
  const pass = ({ children }: { children?: unknown }) => h('div', null, children as never)
  return { Dialog: pass, DialogContent: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass }
})

import { CAMList } from '../../src/pages/cam/CAMList'
import { PriorEstimatesDialog } from '../../src/pages/cam/PriorEstimatesDialog'
import type { CAMReconciliation } from '../../src/types'
import { parseDollars, priorEstimatesState } from '../../src/pages/cam/prior-estimates'

const est = (period_start: string, period_end: string, amount: number | string = 600) => ({ amount, period_start, period_end })
const months = (s: string, e: string, est_: ReturnType<typeof est>[], y = 2026) => unbilledEstimateMonths(s, e, y, est_)

describe('unbilledEstimateMonths', () => {
  it('QuickBooks cutover on June 1: January to May are unbilled', () => {
    const app = [6, 7, 8, 9, 10, 11, 12].map((m) => est(`2026-${String(m).padStart(2, '0')}-01`, `2026-${String(m).padStart(2, '0')}-28`))
    expect(months('2020-01-01', '2030-12-31', app)).toEqual([1, 2, 3, 4, 5])
  })
  it('covers only months in the term, including a one-day first and last month', () => {
    expect(months('2026-03-31', '2026-06-01', [])).toEqual([3, 4, 5, 6])
    expect(months('2027-01-01', '2028-01-01', [])).toEqual([])
  })
  it('a lease starting mid-month is covered by its own prorated estimate', () => {
    // March 15-31 is 17 of 31 days: $329.03 of $600.
    expect(months('2026-03-15', '2026-04-30', [est('2026-03-15', '2026-03-31', 329.03), est('2026-04-01', '2026-04-30')])).toEqual([])
    expect(months('2026-03-15', '2026-04-30', [est('2026-03-15', '2026-03-31', 300), est('2026-04-01', '2026-04-30')])).toEqual([3])
  })
  it('the cutover month billed in part is asked about', () => {
    const rest = [7, 8, 9, 10, 11, 12].map((m) => est(`2026-${String(m).padStart(2, '0')}-01`, `2026-${String(m).padStart(2, '0')}-28`))
    expect(months('2020-01-01', '2030-12-31', [est('2026-06-01', '2026-06-30', 320), ...rest])).toEqual([1, 2, 3, 4, 5, 6])
    expect(months('2020-01-01', '2030-12-31', [est('2026-06-01', '2026-06-30', '320.00'), est('2026-06-01', '2026-06-30', '280.00'), ...rest])).toEqual([1, 2, 3, 4, 5])
  })
  it('cutover in the last month in effect has nothing to compare with, so it is asked about', () => {
    expect(months('2020-01-01', '2026-12-31', [est('2026-12-01', '2026-12-31', 300)])).toContain(12)
    expect(months('2020-01-01', '2026-01-31', [est('2026-01-01', '2026-01-31', 300)])).toEqual([1])
    expect(months('2026-12-01', '2030-12-31', [est('2026-12-01', '2026-12-31')])).toEqual([])
  })
  it('the last month of a fully billed year is not asked about; a step-up asks for the month before it', () => {
    const all = (f: (m: number) => number) => [...Array(12).keys()].map((i) => est(`2026-${String(i + 1).padStart(2, '0')}-01`, `2026-${String(i + 1).padStart(2, '0')}-28`, f(i + 1)))
    expect(months('2020-01-01', '2030-12-31', all(() => 600))).toEqual([])
    expect(months('2020-01-01', '2030-12-31', all((m) => (m < 7 ? 600 : 650)))).toEqual([6])
    expect(months('2020-01-01', '2026-12-10', all((m) => (m < 12 ? 600 : 193.55)))).toEqual([])
  })
  it('a lump, a quarter or a $0 charge does not answer for its months', () => {
    expect(months('2026-01-01', '2026-03-31', [est('2026-01-01', '2026-03-31')])).toEqual([1, 2, 3])
    expect(months('2026-01-01', '2026-02-28', [est('2026-01-01', '2026-01-31', 0), est('2026-02-01', '2026-02-28', 0)])).toEqual([1, 2])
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
    expect(resolvePriorEstimates([1, 2, 10], 35, { amount: 50, months: [10, 1, 2], billedInApp: 35 })).toEqual({ amount: 50, blocker: null })
    for (const m of [[1, 2], [1, 2, 11], [], null]) {
      const r = resolvePriorEstimates([1, 2, 10], 35, { amount: 50, months: m, billedInApp: 35 })
      expect(r.amount).toBe(0)
      expect(r.blocker).toMatch(/changed after the amount/)
    }
    for (const b of [0, 35.01, null]) expect(resolvePriorEstimates([1], 35, { amount: 50, months: [1], billedInApp: b })).toMatchObject({ amount: 0, blocker: expect.any(String) as string })
  })
  it('an answer left over once the app covers every month is not counted, and blocks', () => {
    expect(resolvePriorEstimates([], 0, { amount: 50, months: [1], billedInApp: 0 })).toMatchObject({ amount: 0, blocker: expect.any(String) as string })
  })
  it('nothing unbilled and no answer: nothing to ask', () => {
    expect(resolvePriorEstimates([], 0, { amount: null, months: null, billedInApp: null })).toEqual({ amount: 0, blocker: null })
  })
  it('a malformed stored amount is refused', () => {
    for (const a of [NaN, -1, Infinity]) expect(() => resolvePriorEstimates([1], 0, { amount: a, months: [1], billedInApp: 0 })).toThrow(CAMTermsError)
  })
})

describe('what the CAM page asks for', () => {
  const row = { share_basis: 'lease_stated_pct' as const, prior_estimates_needed: true, prior_system_estimates: null }
  it('follows the decision the server saved', () => {
    expect(priorEstimatesState(row)).toBe('needed')
    expect(priorEstimatesState({ ...row, prior_system_estimates: 9 })).toBe('needed') // stale
    expect(priorEstimatesState({ ...row, prior_estimates_needed: false, prior_system_estimates: 0 })).toBe('answered')
    expect(priorEstimatesState({ ...row, prior_estimates_needed: false })).toBe('not_needed')
    expect(priorEstimatesState({ ...row, prior_estimates_needed: null })).toBe('recalculate')
    expect(priorEstimatesState({ ...row, prior_estimates_needed: false, share_basis: null })).toBe('recalculate')
  })
  it('Approve & Bill is enabled only when nothing is outstanding, and the entry link shows when it is', () => {
    const page = (over: object) => {
      const qc = new QueryClient()
      qc.setQueryData(['cam'], [{
        id: 'r', lease_id: 'l', reconciliation_year: new Date().getFullYear() - 1, status: 'draft', estimated_cam_paid: 0, actual_cam_owed: 5,
        true_up_amount: 5, tenant_pro_rata_share_pct: 0.1, recovery_basis: 'full_pro_rata', basis_warnings: null, leases: null, ...row, ...over,
      }])
      const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(CAMList)))
      const button = /<button[^>]*>(?:(?!<button).)*Approve &amp; Bill/.exec(html)?.[0] ?? 'missing'
      return { disabled: / disabled=""/.test(button), link: html.includes('Enter estimates and escrows billed in QuickBooks') }
    }
    expect(page({})).toEqual({ disabled: true, link: true })
    expect(page({ prior_estimates_needed: null })).toEqual({ disabled: true, link: false })
    expect(page({ prior_estimates_needed: false })).toEqual({ disabled: false, link: false })
  })
  it('the dialog prefills a current answer, never a stale one', () => {
    const inputs = (needed: boolean) => {
      const r = { ...row, id: 'r', reconciliation_year: 2025, prior_estimates_needed: needed, prior_system_estimates: 600, prior_system_estimates_note: 'ledger',
        prior_system_estimate_months: [1, 2], estimate_months_unbilled: [1], estimates_billed_in_app: 40 } as unknown as CAMReconciliation
      const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(PriorEstimatesDialog, { row: r, onClose: () => {} })))
      return { values: [...html.matchAll(/<input[^>]* value="([^"]*)"/g)].map((m) => m[1]), warned: html.includes('no longer counted') }
    }
    expect(inputs(false)).toEqual({ values: ['600', 'ledger'], warned: false })
    expect(inputs(true)).toEqual({ values: ['', ''], warned: true })
  })
  it('the dialog asks for escrows as well as estimates, toward the costs this lease recovers', () => {
    const text = (over: object) => {
      const r = { ...row, id: 'r', reconciliation_year: 2025, estimate_months_unbilled: [1, 2], estimates_billed_in_app: 0, ...over } as unknown as CAMReconciliation
      return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(PriorEstimatesDialog, { row: r, onClose: () => {} })))
    }
    const all = text({ recoverable_categories: null })
    for (const part of [
      'Estimates and escrows billed in QuickBooks',
      'billed the tenant for 2025 toward the costs this lease recovers (taxes, insurance, maintenance, utilities, management, capital and other recoverable expenses)',
      // Review of 1c67eda: an annual lump, or an escrow for next year's bill, has no other true-up to be credited in.
      'Include CAM estimates and any separate tax, insurance or other escrow toward those costs for 2025, even if it was one annual amount or was for a bill due later',
      'Include anything billed toward those costs for another year, such as an escrow or reimbursement, if it was for a bill dated in 2025',
      'Leave out rent, parking and anything another true-up already credited',
      'Check that the 2025 bills these amounts were for are entered in this app as recoverable expenses',
    ]) expect(all).toContain(part)
    expect(all).not.toContain('those months')
    expect(text({ recoverable_categories: ['taxes'] })).toContain('recovers (taxes)')
    expect(text({ recoverable_categories: ['insurance', 'taxes'] })).toContain('recovers (taxes and insurance)')
    // Nothing left to enter: only the instruction to clear.
    expect(text({ estimate_months_unbilled: [], prior_system_estimates: 5 })).not.toContain('Include CAM estimates')
  })
  it('the draft says escrows count too', () => {
    expect(resolvePriorEstimates([1], 0, { amount: null, months: null, billedInApp: null }).blocker).toContain('CAM estimates plus any tax, insurance or other escrows')
  })
  it('a blank or ambiguous amount is never read as 0', () => {
    for (const t of ['', ' ', '-5', '1.234', '1,23', '12,34.00', 'abc', '1e3', '(50)']) expect(parseDollars(t)).toBeNull()
    expect(['0', '$1,234.50', ' 1234.5 '].map(parseDollars)).toEqual([0, 1234.5, 1234.5])
  })
})
