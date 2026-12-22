import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ReactQuery from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
const results = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({
  ...(await orig<typeof ReactQuery>()),
  useQuery: (opts: { queryKey: unknown[] }) => results.current[opts.queryKey.slice(0, 2).join(':')] ?? { data: undefined, isPending: false, isError: false, refetch: vi.fn() },
}))

import { ClosePage } from '../../src/pages/close/ClosePage'
import { fixLink, historyMonths, itemLines, nextReady, lastMonth, waitsFor, type CloseCheck, type CloseRow } from '../../src/pages/close/close-helpers'

const ok = (data: unknown) => ({ isPending: false, isLoading: false, isError: false, error: null, data, refetch: vi.fn() })
const check = (key: string, status: CloseCheck['status'], over: Partial<CloseCheck> = {}): CloseCheck => ({
  key, label: `Label ${key}`, severity: status === 'needs_reason' ? 'warning' : 'blocking', ok: status === 'passed' ? true : status === 'not_applicable' ? null : false,
  difference_cents: null, detail: `Detail ${key}.`, items: null, fingerprint: 'f'.repeat(32), acknowledged: null, status, ...over,
})
const row = (over: Partial<CloseRow> = {}): CloseRow => ({
  entity: { id: 'e1', name: 'Test Flex LLC', accounting_basis: 'accrual', ledger_start_date: '2026-05-01' }, month: '2026-11-01', month_end: '2026-11-30', status: 'blocked',
  adopted_from: '2026-05-01', undeposited_days: 7, signed_by: null, signed_at: null, days_to_close: null, notes: [], state_hash: 'a'.repeat(32),
  checks: [check('bank', 'failed'), check('usual_accounts', 'needs_reason', { items: [{ account: '6200 Repairs', last_cents: 900 }] }), check('bills', 'passed'), check('quickbooks', 'not_applicable')], ...over,
})
const render = (url: string) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, { initialEntries: [url] }, createElement(ClosePage))))

describe('Month-end close page', () => {
  it('lists companies by check, links a failed cell straight to its page, and counts what is done on time', () => {
    results.current = { 'close:board': ok({ data: { month: '2026-11-01', can_sign: true, companies: [row(), row({ entity: { id: 'e2', name: 'Done LLC', accounting_basis: 'cash', ledger_start_date: '2026-05-01' }, status: 'closed', signed_at: '2026-12-02T15:00:00Z', days_to_close: 2 }), row({ entity: { id: 'e3', name: 'Loose LLC', accounting_basis: 'cash', ledger_start_date: '2026-05-01' }, adopted_from: null })] } }) }
    const html = render('/books/close?month=2026-11')
    expect(html).toContain('<strong>1 of 3</strong>')
    expect(html).toContain('1 by day 2')
    expect(html).toContain('href="/books/banking?entity=e1&amp;month=2026-11"')
    expect(html).toContain('href="/books/close?month=2026-11&amp;company=e1"')
    expect(html).not.toContain('entity=e2') // a closed month has nothing to fix
    expect(html).toContain('1 company can still be locked without these checks.')
  })
  it('a company shows open checks first, offers last month\'s reason, and no sign button while something is open', () => {
    const pkg = { ...row(), trial_balance: { as_of: '2026-11-30', debit_cents: 1, credit_cents: 1, rows: [] }, previous_reasons: { usual_accounts: 'Seasonal' }, can_sign: true }
    results.current = { 'close:package': ok({ data: pkg }) }
    let html = render('/books/close?month=2026-11&company=e1')
    expect(html.indexOf('Label bank')).toBeLessThan(html.indexOf('Label bills'))
    expect(html).toContain('2 items left before this can be signed.')
    expect(html).toContain('6200 Repairs · last $9.00')
    expect(html).not.toContain('Sign and lock')
    // The bank check comes first: matching the statement often clears this warning, so no reason is asked yet.
    expect(html).toContain('Finish &quot;Label bank&quot; first.')
    expect(html).not.toContain('If this is right, say why')
    results.current = { 'close:package': ok({ data: { ...pkg, checks: pkg.checks.map((k) => (k.key === 'bank' ? check('bank', 'passed') : k)) } }) }
    html = render('/books/close?month=2026-11&company=e1')
    expect(html).toContain('If this is right, say why')
    expect(html).toContain('Use last month&#x27;s reason')
    expect(html).not.toContain('first. This may clear')
    results.current = { 'close:package': ok({ data: { ...pkg, status: 'ready', checks: [check('bills', 'passed')] } }) }
    html = render('/books/close?month=2026-11&company=e1')
    expect(html).toContain('Sign and lock November 2026')
    results.current = { 'close:package': ok({ data: { ...pkg, status: 'ready', checks: [check('bills', 'passed')], can_sign: false } }) }
    expect(render('/books/close?month=2026-11&company=e1')).toContain('The approver can sign it now.')
  })
  it('asks for a reason at once when nothing unfinished could clear the warning', () => {
    const bank = check('bank', 'failed'), usual = check('usual_accounts', 'needs_reason')
    expect(waitsFor(usual, [bank, usual])).toBe(bank)
    expect(waitsFor(check('undeposited_funds', 'needs_reason'), [bank])).toBe(bank)
    expect(waitsFor(check('account_signs', 'needs_reason'), [bank])).toBeNull()
    expect(waitsFor(usual, [check('bank', 'passed'), check('quickbooks', 'failed')])).toBeNull()
    expect(waitsFor(check('usual_accounts', 'acknowledged'), [bank])).toBeNull()
    results.current = { 'close:board': ok({ data: { month: '2026-11-01', can_sign: true, companies: [row()], unassigned: [] } }) }
    expect(render('/books/close?month=2026-11')).toContain('wait for &quot;Label bank&quot; first.')
  })
  it('does not offer to sign while the current results are still on their way', () => {
    const pkg = { ...row({ status: 'ready', checks: [check('bills', 'passed')] }), trial_balance: null, previous_reasons: {}, can_sign: true }
    results.current = { 'close:package': { ...ok({ data: pkg }), isFetching: true } }
    const html = render('/books/close?month=2026-11&company=e1')
    expect(html).toContain('Checking again')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Sign and lock/)
  })
  it('names a property no company owns, and offers to lock months from before the first close', () => {
    results.current = { 'close:board': ok({ data: { month: '2026-11-01', can_sign: true, companies: [row()], unassigned: [{ id: 'p1', name: 'Orphan Yard' }] } }) }
    expect(render('/books/close?month=2026-11')).toContain('Orphan Yard has tenant activity this month but belongs to no company')
    const late = { ...row({ adopted_from: '2026-11-01', checks: [check('previous_locked', 'failed', { items: { months: ['2026-10-01', '2026-09-01'] } })] }), trial_balance: null, previous_reasons: {}, can_sign: true }
    expect(historyMonths(late)).toEqual(['2026-09-01', '2026-10-01'])
    results.current = { 'close:package': ok({ data: late }) }
    expect(render('/books/close?month=2026-11&company=e1')).toContain('Lock the months before November 2026 without checks')
    results.current = { 'close:package': ok({ data: { ...late, adopted_from: '2026-09-01' } }) }
    expect(render('/books/close?month=2026-11&company=e1')).not.toContain('without checks')
  })
  it('goes from one ready company to the next without the board', () => {
    const at = (id: string, status: CloseRow['status']) => row({ status, entity: { id, name: id, accounting_basis: 'cash', ledger_start_date: null } })
    const rows = [at('a', 'ready'), at('b', 'closed'), at('c', 'blocked'), at('d', 'ready')]
    expect([nextReady(rows, 'a'), nextReady(rows, 'b'), nextReady(rows, 'd'), nextReady([rows[3]], 'd'), nextReady(rows, 'gone')].map((r) => r?.entity.id)).toEqual(['d', 'd', 'a', undefined, 'a'])
  })
  it('every check of the catalog has a page to fix it', () => {
    for (const key of ['trial_balance', 'tenant_activity', 'tenant_balances', 'bills', 'bank', 'deposits', 'affiliates', 'quickbooks', 'undeposited_funds', 'usual_accounts', 'account_signs', 'tenant_exceptions']) {
      expect(fixLink({ key, items: null }, 'e1', '2026-11-01').to, key).toMatch(/^\/books\/(?!close)[a-z-]+\?entity=e1&month=2026-11$/)
    }
    expect(fixLink({ key: 'previous_locked', items: { months: ['2026-09-01', '2026-10-01'] } }, 'e1', '2026-11-01').to).toBe('/books/close?month=2026-09&company=e1')
    expect(fixLink({ key: 'recurring_entries', items: null }, 'e1', '2026-11-01').to).toBe('/books/close?month=2026-11&view=recurring')
  })
  it('defaults to last month on US Central time', () => {
    expect(lastMonth(new Date('2027-01-01T05:00:00Z'))).toBe('2026-11') // still December 31 in Chicago
    expect(lastMonth(new Date('2027-01-01T07:00:00Z'))).toBe('2026-12')
    expect(itemLines(null)).toEqual([])
  })
})
