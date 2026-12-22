import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ReactQuery from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
const results = vi.hoisted(() => ({ current: {} as Record<string, unknown>, keys: [] as string[] }))
vi.mock('@tanstack/react-query', async (orig) => ({
  ...(await orig<typeof ReactQuery>()),
  useQuery: (o: { queryKey: unknown[] }) => { const k = o.queryKey.join(':'); results.keys.push(k); return results.current[k] ?? { isLoading: false, isError: false, data: undefined, refetch: vi.fn() } },
}))
import { ComparePage } from '../../src/pages/compare/ComparePage'

const ok = (data: unknown) => ({ isLoading: false, isError: false, error: null, data: { data }, refetch: vi.fn() })
const render = (url: string) => { results.keys = []; return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, { initialEntries: [url] }, createElement(ComparePage)))) }
const row = { account_id: 'a1', number: '6100', qb_name: 'Repairs', account_type: 'expense', ledger_cents: 12000, qb_cents: 10000, difference_cents: 2000, explained_cents: 0, unexplained_cents: 2000 }
const month = (over = {}) => ({ entity: { id: 'e1', name: 'Plum Yard LLC', accounting_basis: 'cash' }, month: '2025-01-01', trial_balance: { id: 't', file_name: 'jan.csv', imported_by: 'x', imported_at: '' }, rows: [row], unexplained_cents: 2000, accounts_open: 1, tied: false, explanations: [], ...over })

describe('QuickBooks compare page', () => {
  results.current = { 'gl:entities': ok([{ id: 'e1', name: 'Plum Yard LLC' }]) }
  it('opens on the company and month in the link from the close', () => {
    results.current['compare:e1:2025-01'] = ok(month())
    const html = render('/books/compare?entity=e1&month=2025-01')
    expect(html).toContain('$20.00 left to explain on 1 account.')
    expect(html).toContain('Not tied')
    expect(html).toContain('Repairs')
    expect(html).toMatch(/value="2025-01"/)
  })
  it('asks for the file when the month was never imported', () => {
    results.current['compare:e1:2025-02'] = ok(month({ trial_balance: null }))
    const html = render('/books/compare?entity=e1&month=2025-02')
    expect(html).toContain('Import QuickBooks for February 2025')
    expect(html).not.toContain('Tied')
  })
  it('shows suggested entries as questions', () => {
    results.current['compare:findings:2025:2025-03'] = ok([{ id: 'f', detector: 'deposit_as_income', company: 'e1', month: '2025-02', entries: [{ id: 'x', entry_date: '2025-02-01', memo: 'Security deposit' }], subject: 'Rent', amount_cents: 5000, confidence: 0.95, explanation: 'A deposit is owed back.', needs: null, proposed: { company: 'e1', date: '2025-02-01', memo: '', lines: [{ account: 'Rent', debit_cents: 5000, credit_cents: 0 }, { account: 'Deposits', debit_cents: 0, credit_cents: 5000 }] } }])
    const html = render('/books/compare?view=errors&month=2025-03')
    expect(html).toContain('Security deposit in income')
    expect(html).toContain('Nothing is posted from this page')
    expect(html).not.toMatch(/<button[^>]*>[^<]*(Post|Apply)/)
  })
})
