import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
vi.mock('../../src/lib/supabase', () => ({
  supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } },
}))

import { buildExtensionBody, emptyExtensionForm, monthLabel } from '../../src/pages/leases/extend-lease-helpers'
import { ExtensionReview } from '../../src/pages/leases/ExtendLease'

const lease = { id: 'l', start_date: '2022-01-01', end_date: '2026-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 100 }

describe('Extend lease form', () => {
  it('starts the day after the current end, with no rent filled in', () => {
    expect(emptyExtensionForm(lease).steps).toEqual([{ start: '2027-01-01', rent: '' }])
    expect(emptyExtensionForm({ ...lease, end_date: '2028-02-28' }).steps[0].start).toBe('2028-02-29')
  })
  it('refuses a blank rent instead of sending zero', () => {
    expect(buildExtensionBody(lease, { ...emptyExtensionForm(lease), newEnd: '2028-12-31' })).toHaveProperty('error')
  })
  it('sends no CAM when it is blank, and zero when it is zero', () => {
    const f = { ...emptyExtensionForm(lease), newEnd: '2028-12-31', steps: [{ start: '2027-01-01', rent: '1100.50' }] }
    expect(buildExtensionBody(lease, f)).toEqual({ body: { expected_end_date: '2026-12-31', new_end_date: '2028-12-31', rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1100.5 }], cam_estimate_monthly: null, cam_start: null, option_notice_date: null, option_notice_description: null } })
    expect(buildExtensionBody(lease, { ...f, cam: '0' })).toMatchObject({ body: { cam_estimate_monthly: 0, cam_start: null } })
    expect(buildExtensionBody(lease, { ...f, cam: '9', camStart: '2027-01-01' })).toMatchObject({ body: { cam_start: '2027-01-01' } })
    expect(buildExtensionBody(lease, { ...f, cam: '', camStart: '2027-01-01' })).toMatchObject({ body: { cam_start: null } })
  })
  it('names months without a time-zone shift', () => { expect(monthLabel('2027-01')).toBe('January 2027') })
  it('says which months saving does not bill', () => {
    const html = renderToStaticMarkup(<ExtensionReview newEnd="2028-12-31" preview={{ rent: [{ effective_start: '2026-10-01', effective_end: '2028-12-31', base_rent_monthly: 1100 }], past_months: [{ period: '2026-10', total: 1200 }], open_month: { period: '2026-12', total: 1300 }, next_month: { period: '2027-01', total: 1200 }, cam_change: { effective_start: '2027-01-01', amount_monthly: 150 }, warnings: ['Look here'] }} />)
    expect(html).toContain('October 2026: $1,200')
    expect(html).toContain('January 2027 will bill')
    expect(html).toMatch(/December 2026 \(\$1,300(\.00)?\) may still bill automatically/)
    expect(html).toMatch(/CAM changes to \$150(\.00)?\/mo from Jan 1, 2027/)
    expect(html).toContain('Look here')
  })
})
