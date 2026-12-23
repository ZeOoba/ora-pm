// The void dialog, the two lists it opens from, and what it says in each case.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ReactQuery from '@tanstack/react-query'
import type * as DialogKit from '../../src/components/ui/dialog'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) } } }))
const result = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({ ...(await orig<typeof ReactQuery>()), useQuery: (o: { queryKey: unknown[] }) => result.current[String(o.queryKey[0])] ?? { isPending: true, isLoading: true, data: undefined, error: null, refetch: vi.fn() } }))
vi.mock('../../src/components/ui/dialog', async (orig) => {
  const pass = ({ children }: { children?: React.ReactNode }) => createElement('div', null, children)
  return { ...(await orig<typeof DialogKit>()), Dialog: pass, DialogContent: pass, DialogHeader: pass, DialogTitle: pass, DialogDescription: pass, DialogFooter: pass }
})

import { LeaseCharges } from '../../src/pages/leases/LeaseCharges'
import { Done, VoidCharges } from '../../src/pages/billing/VoidCharges'
import { booksWords, centralDay, chargedAfter, chargeWords, paidWords, type VoidPreview, type VoidPreviewCharge } from '../../src/pages/billing/void-helpers'
import type { Charge } from '../../src/types'

const ok = (data: unknown) => ({ isPending: false, isLoading: false, isError: false, isFetching: false, error: null, data, refetch: vi.fn() })
const wrap = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, el))).replace(/&#x27;/g, "'")
const ch = (over: Partial<VoidPreviewCharge> = {}): VoidPreviewCharge => ({ id: 'c1', type: 'rent', charge_date: '2026-11-01', due_date: '2026-11-05', period_start: '2026-11-01', period_end: '2026-11-30', description: 'Rent – November 2026', source: 'auto', amount_cents: 100000, paid_cents: 0, late_fee_offered: false, books: 'posted', posted_on: '2026-11-01', comes_off: '2026-12-22', problem: null, ...over })
const pv = (over: Partial<VoidPreview> = {}): VoidPreview => ({ lease_id: 'l1', lease: 'Harbor Tile, suite A', property: 'Sample Park', lease_status: 'expired', today: '2026-12-22', entity_id: 'e1', company: 'Sample LLC', accounting_basis: 'accrual', charges: [ch()], late_fees: [], problems: [], notes: [], balance_before_cents: 100000, balance_after_cents: 0, voided_cents: 100000, paid_cents: 0, can_void: true, token: 't', ...over })
const show = (over: Partial<VoidPreview>) => { result.current = { 'void-preview': ok(pv(over)) }; return wrap(createElement(VoidCharges, { chargeIds: ['c1'], onClose: () => {} })) }

describe('the dialog', () => {
  it('shows the balance before and after, the books, that it is final, and waits for a reason', () => {
    const out = show({})
    for (const t of ['owes $1,000.00', 'owes nothing', 'already in the books', 'Dec 22, 2026', 'This is final and dated today', 'will not charge the same month again', 'bill the right amount as a new charge']) expect(out).toContain(t)
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>Void charge/)
    expect(out).toContain('Rent – November 2026')
    expect(out).not.toContain('Rent, Rent')
  })
  it('offers the late fee without ticking it', () => {
    const out = show({ late_fees: [{ id: 'f1', charge_date: '2026-12-02', amount_cents: 5000, ticked: false }] })
    expect(out).toMatch(/Also void the late fee of Dec 2, 2026/)
    expect(out).not.toMatch(/type="checkbox"[^>]*checked=""/)
  })
  it('names the page that has to undo it, and offers no void', () => {
    const out = show({ can_void: false, charges: [ch({ problem: { message: 'This repair was charged from a work order.', page: '/work-orders' } })] })
    expect(out).toMatch(/charged from a work order\. <a[^>]*href="\/work-orders"[^>]*>Open Work orders/)
    expect(out).not.toContain('Void charge<')
    expect(show({ can_void: false, problems: [{ message: 'Still on its way.', page: '/payments' }] })).toContain('Still on its way.')
  })
})

describe('after the void', () => {
  const done = (charges: VoidPreviewCharge[]) => wrap(createElement(Done, { p: pv({ charges }), onClose: () => {} }))
  const offers = (out: string) => (out.match(/Bill a corrected amount/g) ?? []).length
  it('offers a corrected amount for each charge the person chose, also when a late fee went with it', () => {
    const fee = ch({ id: 'f1', type: 'late_fee', description: 'Late fee', late_fee_offered: true })
    expect(offers(done([ch()]))).toBe(1)
    expect(offers(done([ch(), fee]))).toBe(1)
    const two = done([ch(), ch({ id: 'c2', charge_date: '2026-12-01', description: 'Rent – December 2026' }), fee])
    expect(offers(two)).toBe(2)
    expect(two).toContain('Rent – December 2026')
    expect(two).not.toContain('one at a time') // they are void already, and that is final
  })
})

describe('the words', () => {
  it('says where money that had paid it goes', () => {
    expect(paidWords(pv())).toBe('No payment had gone to it.')
    expect(paidWords(pv({ paid_cents: 100000, balance_before_cents: 0, balance_after_cents: -100000 }))).toContain('becomes a credit on their account')
    expect(paidWords(pv({ paid_cents: 100000, balance_before_cents: 30000, balance_after_cents: -70000 }))).toContain('$300.00 now pays what else they owe and $700.00 becomes a credit')
    expect(paidWords(pv({ paid_cents: 100000, balance_before_cents: 200000, balance_after_cents: 100000 }))).toContain('now pays what else they owe.')
  })
  it('says how it leaves the books', () => {
    expect(booksWords(pv({ charges: [ch({ comes_off: '2027-01-01' })] }))[0]).toContain('Jan 1, 2027, the first day that is not in a closed month')
    expect(booksWords(pv({ accounting_basis: 'cash', charges: [ch({ paid_cents: 100 })] }))[0]).toContain('prepaid rent')
    expect(booksWords(pv({ accounting_basis: 'cash' }))[0]).toContain('nothing of it was paid')
    expect(booksWords(pv({ accounting_basis: 'cash' }))[0]).not.toContain('What the tenant paid')
    expect(booksWords(pv({ charges: [ch({ books: 'not_posted', comes_off: null })] }))[0]).toContain('not in the books yet')
    expect(booksWords(pv({ charges: [ch(), ch({ id: 'c2', books: 'no_company', comes_off: null })] }))).toEqual([expect.stringContaining('One of them is already'), expect.stringContaining('One of them is not in the books')])
  })
  it('dates a void by US Central, and does not repeat the type', () => {
    expect(centralDay('2026-12-23T03:10:00+00:00')).toBe('2026-12-22')
    expect([chargeWords('Other', 'Key'), chargeWords('Rent', null), chargeWords('Rent', 'Rent – May')]).toEqual(['Other, Key', 'Rent', 'Rent – May'])
  })
})

describe('the lease page', () => {
  const row = (id: string, on: string, over: Partial<Charge> = {}) => ({ id, lease_id: 'l1', charge_date: on, due_date: on, period_start: on, period_end: on, type: 'rent', amount: 10, description: null, source: 'auto', idempotency_key: id, created_at: '', voided_at: null, void_reason: null, ...over }) as Charge
  const rows = [row('a', '2026-10-31'), row('b', '2026-11-01'), row('c', '2026-12-01', { voided_at: '2026-12-22T20:00:00Z', void_reason: 'Moved out', charge_voids: { voided_by: 'admin@example.com' } })]
  it('picks what was billed after the tenant left, not what is already void', () => {
    expect(chargedAfter(rows, '2026-10-31').map((r) => r.id)).toEqual(['b'])
    expect(chargedAfter(rows, '')).toEqual([])
  })
  it('strikes a voided charge through with who, when and why', () => {
    result.current = { charges: ok(rows) }
    const out = wrap(createElement(LeaseCharges, { leaseId: 'l1', after: '2026-10-31' }))
    expect(out).toContain('Void the charge dated after that day')
    expect(out).toMatch(/line-through/)
    expect(out.replace(/<[^>]+>/g, '')).toContain('Dec 22, 2026 by admin@example.com: Moved out')
    expect(out.match(/aria-label="Void Rent/g)).toHaveLength(2)
  })
})
