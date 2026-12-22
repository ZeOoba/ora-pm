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
import { entriesLink, offText, statusText } from '../../src/pages/compare/compare-helpers'
import { parseFilters } from '../../src/pages/financials/financials-helpers'

const ok = (data: unknown) => ({ isLoading: false, isError: false, error: null, data: { data }, refetch: vi.fn() })
const render = (url: string) => { results.keys = []; return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, { initialEntries: [url] }, createElement(ComparePage)))) }
const row = { account_id: 'a1', number: '6100', qb_name: 'Repairs', account_type: 'expense', ledger_cents: 12000, qb_cents: 10000, difference_cents: 2000, explained_cents: 0, unexplained_cents: 2000 }
const month = (over = {}) => ({ entity: { id: 'e1', name: 'Plum Yard LLC', accounting_basis: 'cash' }, month: '2025-01-01', trial_balance: { id: 't', file_name: 'jan.csv', imported_by: 'x', imported_at: '' }, rows: [row], unexplained_cents: 2000, accounts_open: 1, tied: false, explanations: [], ...over })

describe('QuickBooks compare page', () => {
  results.current = { 'gl:entities': ok([{ id: 'e1', name: 'Plum Yard LLC' }]) }
  it('opens on the company and month in the link from the close', () => {
    results.current['compare:e1:2025-01'] = ok(month())
    const html = render('/books/compare?entity=e1&month=2025-01')
    expect(html).toContain('1 account is off: Repairs by $20.00.')
    expect(html).toContain('href="/books/financials?report=account&amp;companies=e1&amp;account=a1&amp;range=custom&amp;from=2025-01-01&amp;to=2025-01-31"') // its entries
    expect(html).toContain('Not tied')
    expect(html).toContain('Repairs')
    expect(html).toMatch(/value="2025-01"/)
  })
  it('says how much each account is off, never a total that counts one mistake twice', () => {
    const rows = [{ ...row, qb_name: 'Accounts Payable', unexplained_cents: -43306 }, { ...row, account_id: 'a2', qb_name: 'Utilities', unexplained_cents: 43306 }]
    results.current['compare:e1:2025-04'] = ok(month({ rows, unexplained_cents: 86612, accounts_open: 2 }))
    const html = render('/books/compare?entity=e1&month=2025-04')
    expect(html).toContain('2 accounts are off: Accounts Payable by -$433.06, Utilities by $433.06.')
    expect(html).not.toContain('866.12')
    expect([statusText(null), statusText(0), statusText(86612)]).toEqual(['Not imported', 'Tied', 'Not tied'])
    expect(offText([1, 2, 3, 4, 5].map((n) => ({ qb_name: `A${n}`, unexplained_cents: n * 100 })))).toBe('5 accounts are off: A5 by $5.00, A4 by $4.00, A3 by $3.00, and 2 more below.')
    // Financials reads the link: one company, one account, that month.
    const f = parseFilters(new URLSearchParams(entriesLink('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '2024-02').split('?')[1]))
    expect(f).toMatchObject({ report: 'account', companies: ['11111111-1111-4111-8111-111111111111'], account: '22222222-2222-4222-8222-222222222222', from: '2024-02-01', to: '2024-02-29' })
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
