// The return dialog and its two doors: the Payments list and an unmatched bank line.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ReactQuery from '@tanstack/react-query'
import type * as DialogKit from '../../src/components/ui/dialog'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
const result = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({ ...(await orig<typeof ReactQuery>()), useQuery: (o: { queryKey: unknown[] }) => result.current[o.queryKey.slice(0, 2).join(':')] ?? { isPending: true, isLoading: true, data: undefined, error: null, refetch: vi.fn() } }))
// Dialogs render in a portal, which static rendering leaves out.
vi.mock('../../src/components/ui/dialog', async (orig) => {
  const pass = ({ children }: { children?: React.ReactNode }) => createElement('div', null, children)
  return { ...(await orig<typeof DialogKit>()), Dialog: pass, DialogContent: pass, DialogHeader: pass, DialogTitle: pass, DialogDescription: pass, DialogFooter: pass }
})

import { PickMatch } from '../../src/pages/banking/PickMatch'
import { ReturnedLine } from '../../src/pages/banking/ReturnedLine'
import { ReturnPayment } from '../../src/pages/payments/ReturnPayment'
import { booksNote, type ReturnPreview } from '../../src/pages/payments/return-helpers'

const ok = (data: unknown) => ({ isPending: false, isLoading: false, isError: false, error: null, data, refetch: vi.fn() })
const wrap = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, el)))
const preview = (over: Partial<ReturnPreview> = {}): ReturnPreview => ({
  payment_id: 'p1', lease: 'Harbor Tile, suite 2', payment_date: '2026-11-02', amount_cents: 150000, method: 'check', status: null, returned_on: null, entity_id: 'e1', company: 'Kestrel Flex LLC',
  accounting_basis: 'accrual', earliest: '2026-11-02', earliest_why: null, today: '2026-12-20', problem: null, locked_through: null,
  deposit_paid_out_cents: 0, deposit_short_cents: 0, deposit_used_cents: 0, owed_back_recorded: false, owed_back_account_id: null, accounts: [], ...over })
const show = (over: Partial<ReturnPreview>, props: object = {}) => {
  result.current = { 'payments:return': ok(preview(over)) }
  return wrap(createElement(ReturnPayment, { paymentId: 'p1', onClose: () => {}, ...props }))
}
const submitOff = (html: string) => /<button[^>]*disabled=""[^>]*>(Record as returned|The tenant owes it back)/.test(html)

describe('ReturnPayment', () => {
  it('asks for a date and a reason, offers the fee, and says it is final', () => {
    const html = show({}, { defaultDate: '2026-11-06' })
    for (const t of ['Harbor Tile, suite 2: check payment of $1,500.00', 'value="2026-11-06"', 'min="2026-11-02"', 'Fee to charge the tenant', 'This is final.', 'Record as returned']) expect(html).toContain(t)
    expect(submitOff(html)).toBe(false)
    expect(html).not.toContain('Account for what the tenant owes back')
    expect(show({}, { defaultDate: '2026-10-01' })).toContain('value="2026-12-20"') // a line dated before the payment is no default
  })
  it('cannot be saved until the refunded deposit has an account', () => {
    const over = { accounting_basis: 'cash' as const, deposit_paid_out_cents: 100000, deposit_short_cents: 100000, accounts: [{ id: 'a9', number: '1290', qb_name: 'Due from tenants' }] }
    const html = show(over)
    expect(html).toContain('$1,000.00 of this tenant&#x27;s deposit was already refunded')
    expect(submitOff(html)).toBe(true)
    expect(submitOff(show({ ...over, owed_back_account_id: 'a9' }))).toBe(false)
    expect(show({ ...over, accounts: [] })).toContain('no spare asset account')
    expect(show({ ...over, deposit_used_cents: 30000 })).toContain('void that record')
  })
  it('says why when it cannot be recorded, and only asks about the deposit for one already back', () => {
    const no = show({ status: 'returned', returned_on: '2026-11-05', problem: 'Already recorded' })
    expect(no).toContain('There is nothing to do')
    expect(no).not.toContain('Record as returned')
    expect(show({ problem: 'This is a security deposit used for rent' })).not.toContain('ret-date')
    const ach = show({ method: 'ach_stripe', status: 'failed', problem: 'x', deposit_paid_out_cents: 5, accounts: [{ id: 'a9', number: null, qb_name: 'Due' }] })
    expect(ach).toContain('The tenant owes it back')
    expect(ach).not.toContain('ret-date')
  })
  it('names the check, and says what to do when the wrong one was picked', () => {
    const html = show({ check_number: '1042' })
    expect(html).toContain('Harbor Tile, suite 2: check 1042 for $1,500.00')
    expect(html).toContain('record the same payment again, dated the day of the return')
  })
  it('explains a closed month', () => {
    expect(booksNote({ entity_id: 'e', locked_through: '2026-11-01' }, '2026-11-30')).toContain('next open month')
    expect(booksNote({ entity_id: 'e', locked_through: '2026-11-01' }, '2026-12-01')).toContain('on this day')
    expect(booksNote({ entity_id: null, locked_through: null }, '2026-12-01')).toBe('')
  })
})

it('a deposit can take a return and the same payment recorded again: they cancel out', () => {
  const line = { id: 'l1', posted_date: '2026-12-03', amount_cents: 5500, description: 'DEPOSIT', check_number: null }
  const item = (id: string, amount_cents: number, source: 'undeposited' | 'ledger' = 'undeposited') => ({ id, source, date: '2026-12-01', amount_cents, description: id, party: null, method: 'check', check_number: null, can_split: false })
  const html = wrap(createElement(PickMatch, { bankAccountId: 'b1', line, otherLines: [], accounts: [], start: [], onDone: () => {}, onCancel: () => {},
    items: [item('returned in error', -7000), item('recorded again', 7000), item('todays check', 5500), item('a bill payment', -900, 'ledger')] } as never))
  for (const t of ['returned in error', 'recorded again', 'todays check']) expect(html).toContain(t)
  expect(html).not.toContain('a bill payment')
  expect(html.indexOf('todays check')).toBeLessThan(html.indexOf('returned in error')) // the usual ones first
})

it('a bank line lists the payments it could be, or says where to look', () => {
  const line = { id: 'l1', posted_date: '2026-11-06', amount_cents: -20000, description: 'RETURNED ITEM', check_number: null }
  const el = () => wrap(createElement(ReturnedLine, { line, onDone: () => {}, onCancel: () => {} }))
  result.current = { 'payments:returnable': ok([{ id: 'p1', payment_date: '2026-11-03', amount_cents: 20000, method: 'check', check_number: '88', tenant: 'Harbor Tile', property: 'Kestrel Court', suite: '2' }]) }
  for (const t of ['Harbor Tile', 'Kestrel Court, suite 2', 'Check 88', 'This one']) expect(el()).toContain(t)
  result.current = { 'payments:returnable': ok([]) }
  expect(el()).toContain('look under Payments')
})
