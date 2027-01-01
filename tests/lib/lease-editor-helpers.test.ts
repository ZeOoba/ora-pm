import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ChangeReview } from '../../src/pages/leases/ChangeTerms'
import { buildChangeBody, concessionText, emptyChangeForm, firstChangeDate, freeRentOnFile, monthSpans } from '../../src/pages/leases/change-terms-helpers'
import { canClose, detailsBody } from '../../src/pages/leases/lease-details-helpers'
import { sizeEffect } from '../../src/pages/units/unit-size'

vi.mock('../../src/lib/supabase', () => ({ supabase: {} }))

const lease = { id: 'L', version: 4, start_date: '2026-01-01', end_date: '2028-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 100, lease_rent_schedule: [
  { id: 'r3', effective_start: '2028-01-01', base_rent_monthly: 1200, superseded_at: null }, { id: 'r2', effective_start: '2027-01-01', base_rent_monthly: 1100, superseded_at: null }, { id: 'r0', effective_start: '2027-06-01', base_rent_monthly: 9, superseded_at: '2026-02-01' }] }
const OPENED = { version: 4, concession_ids: ['a'], rent_ids: ['b'] }

describe('change terms form', () => {
  it('starts next month with a blank rent, and lists the changes already scheduled after it', () => {
    expect(emptyChangeForm(lease, '2026-10-05').steps).toEqual([{ start: '2026-11-01', rent: '' }, { start: '2027-01-01', rent: '1100' }, { start: '2028-01-01', rent: '1200' }])
    expect([firstChangeDate(lease, '2026-12-22'), firstChangeDate({ start_date: '2027-05-01' }, '2026-12-22')]).toEqual(['2027-01-01', '2027-05-01'])
  })
  it('sends only what was ticked, and asks for what is missing', () => {
    const f = { ...emptyChangeForm(lease, '2026-10-05'), kind: 'amendment' as const }
    expect(buildChangeBody(OPENED, { ...f, cam: true, camAmount: '0' })).toEqual({ body: { version: 4, kind: 'amendment', rent_steps: null, cam: { effective_start: '2026-11-01', amount_monthly: 0 }, free_rent: null, concession_ids: ['a'], rent_ids: ['b'], new_end_date: null } })
    for (const [bad, why] of [[f, /what is changing/], [{ ...f, kind: '' as const, end: true }, /why/], [{ ...f, rent: true }, /amount for every rent/], [{ ...f, cam: true }, /amount for CAM/], [{ ...f, end: true }, /end date/], [{ ...f, free: true }, /first and last free day/]] as const) {
      expect(buildChangeBody(OPENED, bad)).toEqual({ error: expect.stringMatching(why) })
    }
  })
  it('lists the free rent on file so it can be removed, and sends new periods', () => {
    const c = (id: string, over: object = {}) => ({ id, charge_type: 'rent', kind: 'full_waiver', value: null, period_start: '2027-10-01', period_end: '2027-10-31', superseded_at: null, ...over })
    const concessions = [c('later', { period_start: '2028-10-01', period_end: '2028-10-31' }), c('f'), c('old', { superseded_at: '2026-02-01' }), c('half', { kind: 'pct', value: 0.5 }), c('cam', { charge_type: 'cam_estimate' })]
    expect(freeRentOnFile({ lease_concessions: concessions }).map((r) => r.id)).toEqual(['f', 'later'])
    expect(freeRentOnFile({})).toEqual([])
    const f = { ...emptyChangeForm(lease, '2026-10-05'), kind: 'amendment' as const, free: true }
    const sent = (over: object) => { const r = buildChangeBody(OPENED, { ...f, ...over }); return 'body' in r ? r.body.free_rent : r.error }
    expect(sent({ freePeriods: [{ from: '2027-04-01', to: '2027-04-30' }, { from: '', to: '' }] })).toEqual({ add: [{ period_start: '2027-04-01', period_end: '2027-04-30' }], remove: [] })
    expect(sent({ freeRemove: ['f'] })).toEqual({ add: [], remove: ['f'] })
    expect(sent({ freePeriods: [{ from: '2027-04-01', to: '' }], freeRemove: ['f'] })).toMatch(/first and last free day/)
  })
  it('says what each concession takes off', () => {
    const say = (charge_type: string, kind: string, value: number | null) => concessionText({ charge_type, kind, value })
    expect([say('rent', 'full_waiver', null), say('all', 'pct', 0.5), say('cam_estimate', 'fixed_amount', 75)]).toEqual(['Base rent free', 'Base rent and CAM 50% off', 'CAM $75.00/mo off'])
  })
  it('groups months, and shows both amounts and the difference', () => {
    expect(monthSpans(['2026-11', '2026-12', '2027-01', '2027-03'])).toEqual([{ from: '2026-11', to: '2027-01' }, { from: '2027-03', to: '2027-03' }])
    const html = renderToStaticMarkup(createElement(ChangeReview, { preview: { end_date: '2099-12-31', rent: [], upcoming: [{ period: '2027-01', before: 1100, after: 1600 }], billed: [{ period: '2026-12', billed: 1100, now: 1000 }], open_month: null, free_rent: [{ period_start: '2027-10-01', period_end: '2027-10-31' }], waived: 1000, not_billed: ['2026-01', '2026-02'], warnings: [] } }))
    for (const t of ['January 2027', '$1,600.00', '(-$100.00)', 'month to month', 'January 2026 to February 2026', 'Free base rent', '$1,000.00</strong> of rent in total', 'Oct 31, 2027']) expect(html).toContain(t)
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
