import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { OtherChargesReview } from '../../src/pages/cam/OtherChargesReview'
import { otherChargesToReview } from '../../src/pages/cam/other-charges'
import { ApiError } from '../../src/lib/api-error'

const charge = { id: 'a', type: 'other', charge_date: '2025-03-01', period_start: '2025-03-01', period_end: '2025-03-31', amount: 812.5, description: 'Tax escrow' }
const refusal = { error: 'x', code: 'other_charges_unreviewed', other_charges: [charge], pool_expenses: 'taxes or insurance' }

describe('review of the charges a CAM true-up does not subtract', () => {
  it('opens only for the refusal that lists them', () => {
    expect(otherChargesToReview(new ApiError('x', 409, refusal))).toEqual({ charges: [charge], poolExpenses: 'taxes or insurance' })
    for (const err of [
      new Error('x'), new ApiError('x', 500, refusal), new ApiError('x', 409, null), new ApiError('x', 409, { error: 'stale' }),
      new ApiError('x', 409, { ...refusal, other_charges: [] }), new ApiError('x', 409, { ...refusal, other_charges: undefined }),
      new ApiError('x', 409, { ...refusal, pool_expenses: undefined }),
    ]) expect(otherChargesToReview(err)).toBeNull()
  })

  it('shows every charge with its period, what the lease recovers, and what a yes means', () => {
    const html = renderToStaticMarkup(createElement(OtherChargesReview, {
      row: { true_up_amount: 200, reconciliation_year: 2025, leases: { tenants: { name: 'Acme Test LLC' } } },
      list: { charges: [charge, { ...charge, id: 'b', amount: 40, description: ' ' }], poolExpenses: 'taxes or insurance' },
    }))
    for (const s of ['Acme Test LLC', '$200.00', 'It covers taxes or insurance expenses dated in 2025, including bills for an earlier year that were paid in 2025', 'Billed 2025-03-01 for 2025-03-01 to 2025-03-31', 'Tax escrow', '$812.50', 'No description', '$40.00', 'billed to the tenant twice', 'whatever period it names', 'do not bill', 'one CAM estimate for January 1 to December 31, 2025, not month by month', 'for something else goes back as', 'enter any QuickBooks amount again']) expect(html).toContain(s)
    expect(html).not.toMatch(/<(div|p|ul|table)\b/) // rendered inside the dialog's <p>
    expect(html).not.toMatch(/meter|separately/) // the utility advice is for lists that have a utility charge
  })

  // Review of the utility change: voiding a charge the lease bills separately from CAM under-bills a base-year
  // or capped lease, so those fixes keep the charge and come before the void instruction.
  it("names a utility charge's type, and puts the fixes that keep it before the one that voids", () => {
    const html = renderToStaticMarkup(createElement(OtherChargesReview, {
      row: { true_up_amount: 200, reconciliation_year: 2025 },
      list: {
        charges: [charge, { ...charge, id: 'b', type: 'utility_water', description: null }, { ...charge, id: 'c', type: 'utility_other', description: 'March' }],
        poolExpenses: 'maintenance or utilities',
      },
    }))
    const inOrder = ['utility water<', 'utility other: March', 'do not bill', 'bills all its utilities separately from CAM: keep the charge', 'recoverable categories', 'its base-year total',
      'own metered use: keep the charge', 'out of the recoverable expenses', 'base-year total of every lease at the property', 'Any other charge billed toward these expenses', 'void those charges']
    let at = 0
    for (const s of inOrder) {
      const next = html.indexOf(s, at)
      expect(next, s).toBeGreaterThanOrEqual(at)
      at = next + s.length
    }
    expect(html).not.toContain('No description')
    expect(html).not.toMatch(/<(div|p|ul|table)\b/)
  })
})

describe('CAMList wiring', () => {
  const src = readFileSync(new URL('../../src/pages/cam/CAMList.tsx', import.meta.url), 'utf8')
  it('asks about the expenses in this true-up, and sends ids only from the review dialog', () => {
    expect(src).toContain('Was any of these billed toward the expenses in this true-up?')
    expect(src).toContain('None toward these expenses: approve & bill')
    expect(src.match(/handleApprove\(/g)).toHaveLength(3) // definition, first confirm, review dialog
    expect(src).toContain('void handleApprove(confirmRow)')
    expect(src).toContain('void handleApprove(review.row, review.list)')
  })
  it('a second list closes the dialog: it never replaces the first under the button', () => {
    const second = /if \(list && reviewed\) \{([\s\S]*?)\} else if \(list\) \{([\s\S]*?)\}/.exec(src)
    expect(second?.[1]).toContain('toast.error(')
    expect(second?.[1]).not.toMatch(/setReview|toReview/)
    expect(second?.[2]).toContain('toReview = list')
    expect(src).toContain('setReviewOpen(toReview !== null)')
  })
})
