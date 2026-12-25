import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }))
import { OPEN_END } from '../../server/lib/open-end'
import { leaseTermStatusForPeriod } from '../../server/lib/billing'
import { scheduledLeaseEditProblem } from '../../server/lib/lease-edit-guard'
import { expiryLadderExcluded } from '../../src/components/charts/derive'
import { formatDate } from '../../src/lib/format'
import { summarizeProperties as summaries, rentAtRiskByQuarter, stackingPlan, walt } from '../../src/pages/portfolio/portfolio-derive'
import { EndMonthToMonth } from '../../src/pages/leases/EndMonthToMonth'
import { LeaseTermTimeline } from '../../src/pages/leases/LeaseTermTimeline'
import type { RentRollRow } from '../../src/types'

const row = (over: Partial<RentRollRow> = {}) => ({
  property_id: 'p', property_name: 'P', unit_id: 'u', suite: '1', sf: 1000, unit_status: 'occupied', tenant_id: 't', tenant_name: 'T', lease_id: 'l', start_date: '2020-01-01', end_date: OPEN_END, lease_status: 'active', rent_type: 'nnn',
  base_rent_monthly: 1000, cam_estimate_monthly: 0, total_monthly: 1000, rent_psf_annual: 12, ...over,
}) as RentRollRow
const TODAY = '2026-12-22'

describe('a month-to-month lease', () => {
  it('is in term every month, and reads as what it is', () => {
    for (const y of [2026, 2030, 2060]) expect(leaseTermStatusForPeriod('2020-01-01', OPEN_END, y, 6)).toBe('in_term')
    expect(formatDate(OPEN_END)).toBe('Month to month')
    expect(formatDate('2027-01-31')).toBe('Jan 31, 2027')
  })
  it('counts as no remaining term, not seventy years of it', () => {
    expect(walt([row()], TODAY)).toBe(0)
    expect(walt([row(), row({ unit_id: 'v', end_date: '2028-12-22' })], TODAY)).toBeCloseTo(1, 1)
    expect(rentAtRiskByQuarter([row()], TODAY)[0]).toMatchObject({ abr: 12000, leases: 1 })
    expect(expiryLadderExcluded([row()], 2027)).toMatchObject({ noEndDate: 1, beyondWindow: 0 })
    expect(stackingPlan([row()], [], TODAY)[0]).toMatchObject({ state: 'leased', detail: expect.stringContaining('month to month') })
    expect(summaries([row()], [], TODAY)[0]).toMatchObject({ nextRoll: null, walt: 0 })
  })
  it('shows no countdown', () => {
    const html = renderToStaticMarkup(createElement(LeaseTermTimeline, { start: '2020-01-01', end: OPEN_END, options: null, today: TODAY }))
    expect(html).toContain('Month to month since')
    expect(html).not.toMatch(/remaining|2099/)
  })
  it('ends when someone gives it an end date', () => {
    expect(scheduledLeaseEditProblem({ end_date: OPEN_END }, { end_date: '2027-03-31' }, { rent: [{ effective_start: '2027-01-01', effective_end: OPEN_END, superseded_at: null }], hasActiveCam: false })).toBeNull()
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(EndMonthToMonth, { leaseId: 'l', version: 1 })))
    expect(html).toContain('Set an end date')
  })
})
