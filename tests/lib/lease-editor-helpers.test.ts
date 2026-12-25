import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ChangeReview } from '../../src/pages/leases/ChangeTerms'
import { buildChangeBody, emptyChangeForm, firstChangeDate, monthSpans } from '../../src/pages/leases/change-terms-helpers'
import { canClose, detailsBody } from '../../src/pages/leases/lease-details-helpers'
import { sizeEffect } from '../../src/pages/units/unit-size'

vi.mock('../../src/lib/supabase', () => ({ supabase: {} }))

const lease = { id: 'L', version: 4, start_date: '2026-01-01', end_date: '2028-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 100, lease_rent_schedule: [
  { effective_start: '2028-01-01', base_rent_monthly: 1200, superseded_at: null }, { effective_start: '2027-01-01', base_rent_monthly: 1100, superseded_at: null }, { effective_start: '2027-06-01', base_rent_monthly: 9, superseded_at: '2026-02-01' }] }

describe('change terms form', () => {
  it('starts next month with a blank rent, and lists the changes already scheduled after it', () => {
    expect(emptyChangeForm(lease, '2026-10-05').steps).toEqual([{ start: '2026-11-01', rent: '' }, { start: '2027-01-01', rent: '1100' }, { start: '2028-01-01', rent: '1200' }])
    expect([firstChangeDate(lease, '2026-12-22'), firstChangeDate({ start_date: '2027-05-01' }, '2026-12-22')]).toEqual(['2027-01-01', '2027-05-01'])
  })
  it('sends only what was ticked, and asks for what is missing', () => {
    const f = { ...emptyChangeForm(lease, '2026-10-05'), kind: 'amendment' as const }
    expect(buildChangeBody(4, { ...f, cam: true, camAmount: '0' })).toEqual({ body: { version: 4, kind: 'amendment', rent_steps: null, cam: { effective_start: '2026-11-01', amount_monthly: 0 }, new_end_date: null } })
    for (const [bad, why] of [[f, /what is changing/], [{ ...f, kind: '' as const, end: true }, /why/], [{ ...f, rent: true }, /amount for every rent/], [{ ...f, cam: true }, /amount for CAM/], [{ ...f, end: true }, /end date/]] as const) {
      expect(buildChangeBody(4, bad)).toEqual({ error: expect.stringMatching(why) })
    }
  })
  it('groups months, and shows both amounts and the difference', () => {
    expect(monthSpans(['2026-11', '2026-12', '2027-01', '2027-03'])).toEqual([{ from: '2026-11', to: '2027-01' }, { from: '2027-03', to: '2027-03' }])
    const html = renderToStaticMarkup(createElement(ChangeReview, { preview: { end_date: '2099-12-31', rent: [], upcoming: [{ period: '2027-01', before: 1100, after: 1600 }], billed: [{ period: '2026-12', billed: 1100, now: 1000 }], open_month: null, not_billed: ['2026-01', '2026-02'], warnings: [] } }))
    for (const t of ['January 2027', '$1,600.00', '(-$100.00)', 'month to month', 'January 2026 to February 2026']) expect(html).toContain(t)
  })
})

describe('lease details and unit size', () => {
  const was = { deposit: '500', ti: '', notes: 'a', status: 'active' }
  it('sends only what changed', () => {
    expect(detailsBody(was, { ...was, deposit: '500.00', notes: 'a ' })).toEqual({ fields: {} })
    expect(detailsBody(was, { deposit: '600', ti: '20', notes: '', status: 'expired' })).toEqual({ fields: { security_deposit: 600, ti_allowance: 20, notes: null, status: 'expired' } })
    expect(detailsBody({ ...was, ti: '20' }, was)).toEqual({ fields: { ti_allowance: null } })
    for (const bad of [{ ...was, deposit: '' }, { ...was, deposit: '-1' }, { ...was, ti: '-1' }]) expect(detailsBody(was, bad)).toHaveProperty('error')
  })
  it('closes a lease only when it has ended and its last month can no longer bill', () => {
    const l = (end_date: string, status: 'active' | 'pending' | 'expired' = 'active') => ({ status, end_date })
    expect([canClose(l('2027-03-02'), '2027-03-03'), canClose(l('2027-03-02'), '2027-03-04'), canClose(l('2027-02-28'), '2027-03-01'), canClose(l('2027-03-04'), '2027-03-04'), canClose(l('2027-02-28', 'pending'), '2027-03-01'), canClose(l('2027-02-28', 'expired'), '2027-03-01')])
      .toEqual([false, true, true, false, true, false])
  })
  it('says what a new size does to the CAM share', () => {
    expect(sizeEffect(1000, 1000, 10000)).toBeNull()
    expect(sizeEffect(1000, 1200, 10000)).toMatch(/from 10\.00% to 12\.00%/)
    expect(sizeEffect(1000, 12000, 10000)).toMatch(/larger than/)
    expect(sizeEffect(1000, 1200, null)).toMatch(/no CAM denominator/)
  })
})
