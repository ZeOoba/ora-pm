import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router'
import type * as ReactQuery from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({
  supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } },
}))

const results = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({
  ...(await orig<typeof ReactQuery>()),
  useQuery: (opts: { queryKey: unknown[] }) => results.current[String(opts.queryKey[0])],
}))

import { TodayPage } from '../../src/pages/today/TodayPage'

const ok = (data: unknown) => ({ isPending: false, isLoading: false, isError: false, error: null, data, refetch: vi.fn() })
const failed = (msg: string) => ({ isPending: false, isLoading: false, isError: true, error: new Error(msg), data: undefined, refetch: vi.fn() })
const totals = { current: 0, d1_30: 0, d31_60: 6340.18, d61_90: 0, d90_plus: 0, unallocated: 0, balance: 6340.18 }
const arRows = [{
  lease_id: 'L3', tenant_id: 'T3', tenant_name: 'KC Brewing Supply', property_id: 'P', property_name: 'Raytown Flex', suite: '3',
  balance: 6340.18, buckets: { current: 0, d1_30: 0, d31_60: 6340.18, d61_90: 0, d90_plus: 0, unallocated: 0 },
}]
const fin = {
  income_statement: { period: { total_income: 1000, excluded: { security_deposits: 0 } } },
  cash_flow: { period: { total_cash_in: 874 } },
}
function healthy(): Record<string, unknown> {
  return { 'rent-roll': ok([]), 'ar-aging': ok({ data: arRows, totals }), 'critical-dates': ok([]), financials: ok(fin), collections: ok([]), 'billing-gaps': ok({ periods_checked: ['2026-12'], periods_without_run: [], gaps: [] }) }
}
const render = () => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TodayPage)))

describe('TodayPage', () => {
  it('leads with the count and past-due dollars, then the ranked queue', () => {
    results.current = healthy()
    const html = render()
    expect(html).toContain('1 thing needs you.')
    expect(html).toContain('$6,340')
    expect(html).toContain('KC Brewing Supply: 31–60 days past due')
    expect(html).toContain('href="/tenants/T3"')
    expect(html).toContain('87.4%')
  })

  it('shows the error banner (not empty vitals) when a first read fails', () => {
    results.current = { ...healthy(), 'ar-aging': failed('Failed to load AR aging report') }
    const html = render()
    expect(html).toContain('role="alert"')
    expect(html).toContain('Failed to load AR aging report')
    expect(html).not.toContain('AR over 30 days')
  })

  it('gives no all-clear until the billing check has succeeded', () => {
    const clear = { ...healthy(), 'ar-aging': ok({ data: [], totals: { ...totals, d31_60: 0, balance: 0 } }) }
    results.current = clear
    expect(render()).toContain('0 things need you.')
    results.current = { ...clear, 'billing-gaps': failed('down') }
    expect(render()).toContain('Billing check unavailable.')
    results.current = { ...clear, 'billing-gaps': { ...ok(undefined), isPending: true, isLoading: true } }
    expect(render()).toContain('Checking what needs you…')
  })

  it('has queue filter tabs with counts', () => {
    results.current = healthy()
    const html = render()
    for (const t of ['All', 'Bill', 'Collect', 'Renew', 'Notice', 'Comply']) expect(html).toContain(`>${t} <`)
    expect(html).toContain('role="tablist"')
  })

  it('queues an unbilled lease month, and says so when the billing check fails', () => {
    const gap = { lease_id: 'L9', tenant_name: 'New Tenant', property_name: 'Raytown Flex', suite: '9', period: '2026-11', reason: 'not_billed', amount: 600, detail: 'Base Rent' }
    results.current = { ...healthy(), 'billing-gaps': ok({ periods_checked: ['2026-11'], periods_without_run: [], gaps: [gap] }) }
    const html = render()
    expect(html).toContain('New Tenant: not billed for November 2026')
    expect(html).toContain('href="/leases/L9"')
    results.current = { ...healthy(), 'billing-gaps': failed('Failed to check for unbilled leases') }
    const down = render()
    expect(down).toContain('Failed to check for unbilled leases')
    expect(down).not.toContain('Nothing left in this queue')
    expect(down).toContain('role="tablist"') // the rest of the page still shows
  })
})
