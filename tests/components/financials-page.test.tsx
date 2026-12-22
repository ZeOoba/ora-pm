import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router'
import type * as ReactQuery from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
const results = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({
  ...(await orig<typeof ReactQuery>()),
  useQuery: (o: { queryKey: unknown[] }) => results.current[o.queryKey.slice(0, 2).join(':')] ?? { isPending: true, isError: false, error: null, data: undefined, refetch: vi.fn() },
}))
import { FinancialsPage } from '../../src/pages/financials/FinancialsPage'
import { amount, compareDate, drillParams, parseFilters, reportPath, type Column, type Statement, type StatementRow } from '../../src/pages/financials/financials-helpers'
import { balanceSheet, type Book } from '../../server/lib/gl-statements'

const ok = (data: unknown) => ({ isPending: false, isError: false, error: null, data, refetch: vi.fn() })
const company = (id: string, has_ledger = true) => ({ id, name: `${id} LLC`, accounting_basis: 'accrual', ledger_start_date: null, opening_balance_date: null, has_ledger })
const render = (url = '/books/financials') => renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, createElement(FinancialsPage)))
const NOW = new Date(2026, 7, 14)
const f = (q: string) => parseFilters(new URLSearchParams(q), NOW)

const book = (credit: number): Book => ({
  entity: { id: 'A', name: 'A LLC', accounting_basis: 'accrual', ledger_start_date: null }, roles: {}, openingDate: null,
  accounts: [{ id: 'cash', entity_id: 'A', number: null, qb_name: 'Checking', account_type: 'asset', qb_account_type: 'BANK' }, { id: 'eq', entity_id: 'A', number: null, qb_name: 'Contributions', account_type: 'equity', qb_account_type: 'EQUITY' }],
  buckets: [{ account_id: 'cash', start: '2026-07-01', end: '2026-07-31', debit_cents: 123_456, credit_cents: 0 }, { account_id: 'eq', start: '2026-07-01', end: '2026-07-31', debit_cents: 0, credit_cents: credit }],
})

describe('filters and API paths', () => {
  it('opens on the balance sheet of every company with a ledger, at last month end', () => {
    expect(reportPath(f(''), ['A', 'B'])).toBe('/gl-reports/balance-sheet?entity_ids=A%2CB&as_of=2026-07-31')
    expect(reportPath(f(''), [])).toBeNull()
  })
  it('comparison replaces side by side; choices left over from another report are ignored', () => {
    expect(reportPath(f('report=income-statement&compare=prior_year&view=total&companies=A,B'), [])).toBe('/gl-reports/income-statement?entity_ids=A%2CB&from=2026-07-01&to=2026-07-31&compare=prior_year')
    expect(reportPath(f('report=cash-flow&compare=prior_year&view=total&companies=A,B'), [])).toBe('/gl-reports/cash-flow?entity_ids=A%2CB&from=2026-07-01&to=2026-07-31&view=total')
    expect(reportPath(f('report=by-month&companies=A'), [])).toBe('/gl-reports/income-statement-months?entity_ids=A&through=2026-07-31')
    expect(reportPath(f('report=account&companies=A,B&account=x'), [])).toBeNull()
  })
  it('comparison dates keep month ends', () => {
    expect(compareDate('2026-03-31', 'month')).toBe('2026-02-28')
    expect(compareDate('2026-01-15', 'month')).toBe('2025-12-31')
    expect(compareDate('2026-07-31', 'year_end')).toBe('2025-12-31')
    expect(compareDate('2029-02-28', 'year')).toBe('2028-02-29')
  })
  it('drills only where one amount is one account', () => {
    const col: Column = { key: 'p:0', label: 'x', sub: null, kind: 'money', status: 'ok', note: null, from: null, to: '2026-07-31', entity_id: 'A' }
    const row: StatementRow = { id: 'r', kind: 'account', label: 'Checking', depth: 0, values: [1], accounts: [{ entity_id: 'A', account_id: 'cash' }, { entity_id: 'B', account_id: 'c2' }] }
    expect(String(drillParams(col, row))).toBe('report=account&companies=A&account=cash&range=custom&from=2026-01-01&to=2026-07-31')
    expect(drillParams({ ...col, entity_id: null }, row)).toBeNull()
    expect(drillParams(col, { ...row, kind: 'subtotal' })).toBeNull()
  })
  it('amounts', () => {
    expect([amount(123456), amount(-5), amount(0), amount(null)]).toEqual(['1,234.56', '(0.05)', '0.00', ''])
  })
})

describe('Financials page', () => {
  it('points to opening balances when no company has a ledger', () => {
    results.current = { 'gl-reports:entities': ok({ data: [company('A', false)] }) }
    expect(render()).toContain('No company has a ledger yet')
  })
  it('shows a proven statement with links to the entries behind it', () => {
    const s = balanceSheet([book(123_456)], { asOf: '2026-07-31' }) as Statement
    results.current = { 'gl-reports:entities': ok({ data: [company('A')] }), 'gl-reports:report': ok({ data: s }) }
    const html = render()
    expect(html).toContain('agree with the ledger to the cent')
    expect(html).toContain('1,234.56')
    expect(html).toContain('report=account&amp;companies=A&amp;account=cash')
  })
  it('a statement that does not balance shows the failure and no table', () => {
    const s = balanceSheet([book(123_455)], { asOf: '2026-07-31' }) as Statement
    results.current = { 'gl-reports:entities': ok({ data: [company('A')] }), 'gl-reports:report': ok({ data: s }) }
    const html = render()
    expect(html).toContain('does not add up, so no figures are shown')
    expect(html).toContain('a difference of $0.01')
    expect(html).not.toContain('Total assets')
  })
})
