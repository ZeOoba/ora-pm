import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/api', () => ({ api: { get: vi.fn() } }))
import { CostChangesNotice } from '../../src/pages/cam/CostChangesNotice'
import { groupCostChanges, type CostChange } from '../../src/pages/cam/cost-changes'

const KEY = ['cam', 'changed-since-billed']
const row = (over: Partial<CostChange> = {}): CostChange => ({ id: '1', year: 2025, property_id: 'p', property_name: 'Birch Court', suite: '1', tenant_name: 'Tenant One', billed_total: 1000, current_total: 0, ...over })
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } })
const html = (qc: QueryClient) => renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(CostChangesNotice)))

describe('costs that changed after tenants were billed', () => {
  it('groups tenants billed on the same total', () => {
    expect(groupCostChanges([row(), row({ id: '2', tenant_name: null, suite: '2' }), row({ id: '3', billed_total: 500 })]).map((g) => g.tenants)).toEqual([['Tenant One', '2'], ['Tenant One']])
  })
  it('says what was billed and what it is now, and nothing when nothing changed', () => {
    const qc = client()
    qc.setQueryData(KEY, [row()])
    expect(html(qc)).toContain('Birch Court, 2025: billed on $1,000.00, now $0.00 (Tenant One)')
    qc.setQueryData(KEY, [])
    expect(html(qc)).toBe('')
  })
  it('a failed check is shown, never taken for no change', async () => {
    const qc = client()
    await qc.prefetchQuery({ queryKey: KEY, queryFn: () => Promise.reject(new Error('x')) })
    expect(html(qc)).toContain('Could not check')
  })
})
