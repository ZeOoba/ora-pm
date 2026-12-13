import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { OtherChargesReview } from '../../src/pages/cam/OtherChargesReview'
import { otherChargesToReview } from '../../src/pages/cam/other-charges'
import { ApiError } from '../../src/lib/api-error'

const charge = { id: 'a', charge_date: '2025-03-01', period_start: '2025-03-01', period_end: '2025-03-31', amount: 812.5, description: 'Tax escrow' }
const refusal = { error: 'x', code: 'other_charges_unreviewed', other_charges: [charge] }

describe('review of the charges a CAM true-up does not subtract', () => {
  it('opens only for the refusal that lists them', () => {
    expect(otherChargesToReview(new ApiError('x', 409, refusal))).toEqual([charge])
    for (const err of [
      new Error('x'), new ApiError('x', 500, refusal), new ApiError('x', 409, null), new ApiError('x', 409, { error: 'stale' }),
      new ApiError('x', 409, { ...refusal, other_charges: [] }), new ApiError('x', 409, { ...refusal, other_charges: undefined }),
    ]) expect(otherChargesToReview(err)).toBeNull()
  })

  it('shows every charge with its date, description and amount, and what a yes means', () => {
    const html = renderToStaticMarkup(createElement(OtherChargesReview, {
      year: 2025, tenant: 'Acme Test LLC', charges: [charge, { ...charge, id: 'b', amount: 40, description: ' ' }],
    }))
    for (const s of ['Acme Test LLC', '2025-03-01', 'Tax escrow', '$812.50', 'No description', '$40.00', 'bill the tenant for it twice', 'do not bill']) expect(html).toContain(s)
    expect(html).not.toMatch(/<(div|p|ul|table)\b/) // rendered inside the dialog's <p>
  })
})
