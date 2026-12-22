import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ReactQuery from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
const results = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({ ...(await orig<typeof ReactQuery>()), useQuery: (o: { queryKey: unknown[] }) => results.current[o.queryKey.slice(0, 2).join(':')] ?? { isPending: true, isLoading: true, data: undefined, error: null, refetch: vi.fn() } }))

import { BankingPage } from '../../src/pages/banking/BankingPage'
import { ReconcilePanel } from '../../src/pages/banking/ReconcilePanel'
import { centsText, fileProblem, monthEnd, ruleText, startMonth, toRuleLines, toSettle, typedCents, type SplitRow, type WorkLine } from '../../src/pages/banking/banking-helpers'

const ok = (data: unknown) => ({ isPending: false, isLoading: false, isError: false, error: null, data: { data }, refetch: vi.fn() })
const wrap = (el: ReturnType<typeof createElement>, at = '/books/banking') => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, { initialEntries: [at] }, el)))
const entity = { id: 'e1', name: 'Kestrel Flex LLC', ledger_start_date: '2027-01-01' }
const account = { id: 'b1', entity_id: 'e1', account_id: 'a1', name: 'Operating', last4: '4321', opening_date: '2026-12-31', opening_balance_cents: 0, is_active: true }

describe('Bank matching page', () => {
  it('asks for a company, then offers to add its first bank account', () => {
    results.current = { 'gl:entities': ok([entity]) }
    expect(wrap(createElement(BankingPage))).not.toContain('Add a bank account')
    results.current = { 'gl:entities': ok([entity]), 'gl:accounts': ok([{ id: 'a1', qb_name: 'Checking', number: '1000', account_type: 'asset', is_active: true }]), 'banking:accounts': ok([]) }
    const html = wrap(createElement(BankingPage), '/books/banking?entity=e1&month=2027-01')
    expect(html).toContain('Add a bank account')
    expect(html).toContain('value="2026-12-31"') // the day before the ledger starts
  })
  it('shows a likely match, a saved split and a hint, with the ledger names', () => {
    results.current = {
      'gl:entities': ok([entity]), 'banking:accounts': ok([account]), 'gl:accounts': ok([{ id: 'a2', qb_name: 'Interest Expense', number: null, account_type: 'expense', is_active: true }]),
      'banking:work': ok({ certain_count: 1, months: ['2027-01'], open_items: [{ id: 'i1', source: 'undeposited', date: '2027-01-04', amount_cents: 250000, description: 'Payment (check)', party: 'Harbor Tile', method: 'check', check_number: '88', can_split: false }], lines: [
        { id: 'l0', posted_date: '2027-01-05', amount_cents: 1, description: 'SURE', check_number: null, suggestion: { certain: true, transaction_ids: ['l0'], item_ids: [], kind: 'match', confidence: 99, reason: '', rivals: 0 }, hint: null, rule: null },
        { id: 'l1', posted_date: '2027-01-05', amount_cents: 250000, description: 'DEPOSIT', check_number: null, suggestion: { certain: false, transaction_ids: ['l1'], item_ids: ['i1'], kind: 'deposit', confidence: 80, reason: 'Same amount', rivals: 0 }, hint: null, rule: null },
        { id: 'l2', posted_date: '2027-01-15', amount_cents: -5000, description: 'LOAN', check_number: null, suggestion: null, hint: null, rule: { rule_id: 'r', name: 'Mortgage', memo: 'm', lines: [{ account_id: 'a2', net_cents: 5000, memo: null }] } },
        { id: 'l3', posted_date: '2027-01-16', amount_cents: -100, description: 'CHECK 7', check_number: '7', suggestion: null, hint: 'The digits look swapped.', rule: null }] }),
    }
    const html = wrap(createElement(BankingPage), '/books/banking?entity=e1')
    for (const t of ['1 certain match', '3 lines for you to settle', 'Harbor Tile, check 88', 'Likely, 80%', 'Yes, post this deposit', 'Interest Expense $50.00', 'Review and post', 'The digits look swapped.']) expect(html).toContain(t)
    expect(html).not.toContain('SURE')
  })
  it('says the statement is missing before it says everything is matched', () => {
    const show = (work: object) => {
      results.current = { 'gl:entities': ok([entity]), 'gl:accounts': ok([]), 'banking:accounts': ok([account]), 'banking:work': ok({ certain_count: 0, open_items: [], lines: [], ...work }) }
      return wrap(createElement(BankingPage), '/books/banking?entity=e1&month=2027-02')
    }
    const before = show({ months: ['2027-01'] })
    expect(before).toContain('The February 2027 statement is not imported yet')
    expect(before).not.toContain('Every bank line is matched')
    const after = show({ months: ['2027-01', '2027-02'] })
    expect(after).toContain('Every bank line is matched')
    expect(after).not.toContain('not imported yet')
    const older = show({ months: ['2027-01'], lines: [{ id: 'l9', posted_date: '2027-01-16', amount_cents: -100, description: 'OLD', check_number: null, suggestion: null, hint: null, rule: null }] })
    expect(older).toContain('These lines are from other months')
  })
  it('keeps the second of two equal lines where the person is working once it becomes certain', () => {
    const line = (id: string, certain: boolean | null): WorkLine => ({ id, posted_date: '2027-01-05', amount_cents: 498500, description: 'WIRE IN', check_number: null, hint: null, rule: null,
      suggestion: certain === null ? null : { certain, transaction_ids: [id], item_ids: ['i'], kind: 'deposit', confidence: certain ? 99 : 60, reason: 'r' } as WorkLine['suggestion'] })
    const ids = (r: { waiting: WorkLine[]; together: boolean }) => [r.waiting.map((l) => l.id), r.together]
    expect(ids(toSettle([line('w1', false), line('w2', false), line('sure', true)], new Set()))).toEqual([['w1', 'w2'], true])
    expect(ids(toSettle([line('w2', true)], new Set(['w1', 'w2'])))).toEqual([['w2'], false]) // w1 was just matched
    expect(ids(toSettle([line('w2', true), line('sure', true)], new Set(['w1', 'w2'])))).toEqual([['w2'], true])
  })
  it('names who an uncleared check went to', () => {
    results.current = { 'banking:rec': ok({ saved: null, summary: { previous_date: '2026-12-31' }, file_balance_cents: null, log: [], items: [
      { kind: 'outstanding_check', ref_id: 'j1', item_date: '2027-01-20', description: 'check 2020', amount_cents: -5000, payee: 'Sample Roofing' },
      { kind: 'outstanding_check', ref_id: 'j2', item_date: '2027-01-21', description: 'Paid Sample Water ach', amount_cents: -100, payee: 'Sample Water' }] }) }
    const html = wrap(createElement(ReconcilePanel, { accountId: 'b1', date: '2027-01-31', onDate: () => {}, onChanged: () => {} }))
    expect(html).toContain('Sample Roofing, check 2020')
    expect(html).not.toContain('Sample Water, Paid')
  })
  it('reconcile: finishing is blocked until every figure agrees', () => {
    const summary = { previous_date: '2026-12-31', opening_balance_cents: 100, money_in_cents: 50, money_out_cents: 0, computed_closing_cents: 150, unmatched_count: 0, book_balance_cents: 140, outstanding_checks_cents: -10, deposits_in_transit_cents: 0, recorded_later_cents: 0, starting_difference_cents: 0 }
    const show = (s: object, closing = 150, status = 'open') => {
      results.current = { 'banking:rec': ok({ saved: { id: 'r1', closing_balance_cents: closing, status, frozen_by: 'x', frozen_at: '2027-02-01' }, summary: { ...summary, ...s }, items: [], file_balance_cents: null, log: [] }) }
      return wrap(createElement(ReconcilePanel, { accountId: 'b1', date: '2027-01-31', onDate: () => {}, onChanged: () => {} }))
    }
    const blocked = (html: string) => /<button[^>]*disabled=""[^>]*>Finish reconciliation/.test(html)
    expect(show({})).toContain('Everything agrees to the cent')
    expect(blocked(show({}))).toBe(false)
    expect(blocked(show({}, 151))).toBe(true)
    expect(blocked(show({ unmatched_count: 1 }))).toBe(true)
    expect(blocked(show({ book_balance_cents: 139 }))).toBe(true)
    expect(show({}, 150, 'frozen')).toContain('Reopen…')
  })
})

describe('helpers', () => {
  it('amounts round-trip exactly', () => {
    for (const c of [0, 1, 99, 100, 123456, -5, -250000]) expect(typedCents(centsText(c))).toBe(c)
    expect([typedCents('$1,234.5'), typedCents('1,23'), typedCents('1.005'), typedCents(''), typedCents('.5')]).toEqual([123450, null, null, null, 50])
  })
  it('month from the link, else last month', () => {
    expect([startMonth('2027-01', new Date(2027, 5, 3)), startMonth('nope', new Date(2027, 0, 3)), startMonth(null, new Date(2027, 2, 31))]).toEqual(['2027-01', '2026-12', '2027-02'])
    expect([monthEnd('2027-02'), monthEnd('2028-02'), monthEnd('2027-12')]).toEqual(['2027-02-28', '2028-02-29', '2027-12-31'])
  })
  it('a split to remember', () => {
    const r = (o: Partial<SplitRow>): SplitRow => ({ account_id: 'a', amount: '10.00', method: 'fixed', rate: '', day_count: '30/360', ...o })
    expect(toRuleLines([r({ method: 'interest', rate: '6.25' }), r({}), r({ account_id: 'loan', method: 'remainder' })], 'loan')).toEqual([
      { method: 'interest', account_id: 'a', annual_rate_ppm: 62500, day_count: '30/360', loan_account_id: 'loan' }, { method: 'fixed', account_id: 'a', cents: 1000 }, { method: 'remainder', account_id: 'loan' }])
    expect(toRuleLines([r({})], null)).toMatch(/whatever is left/)
    expect(toRuleLines([r({ method: 'interest', rate: 'x' }), r({ method: 'remainder' })], 'loan')).toMatch(/interest rate/)
    expect(ruleText('MIDLAND TRUST LOAN PMT 01/15 REF9')).toBe('MIDLAND TRUST LOAN PMT')
    expect([fileProblem({ name: 'x.QFX', size: 1 }), fileProblem({ name: 'x.pdf', size: 1 })]).toEqual([null, expect.any(String)])
  })
})
