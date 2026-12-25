import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { AgedPayables } from '../../src/pages/bills/AgedPayables'
import { BillsPage } from '../../src/pages/bills/BillsPage'
import { BillDetail } from '../../src/pages/bills/BillDetail'
import { addDays, billStatus, exact, guessCategory, lineAccounts, monthEnd, payAccounts, today, typedCents, type Account, type BillDetailData } from '../../src/pages/bills/bill-helpers'
import { w9Missing } from '../../src/pages/vendors/vendor-helpers'

// The pages import the browser's Supabase client, which needs an address; nothing here calls it.
vi.hoisted(() => { vi.stubEnv('VITE_SUPABASE_URL', 'http://localhost'); vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test') })

const account = (id: string, account_type: string, qb: string | null, name = id, is_active = true): Account => ({ id, number: null, qb_name: name, account_type, qb_account_type: qb, is_active })
const ALL = [account('bank', 'asset', 'BANK'), account('plain', 'asset', null), account('ar', 'asset', 'AR'), account('building', 'asset', 'FIXASSET'), account('card', 'liability', 'CCARD'), account('ap', 'liability', 'AP'), account('repairs', 'expense', 'EXP'), account('old', 'expense', 'EXP', 'old', false)]

describe('bill form helpers', () => {
  it.each([['$1,250.5', 125050], ['1250', 125000], ['-12.34', -1234], ['-$5', -500], ['0.10', 10], ['1,234,567.89', 123456789]])('reads %s exactly', (s, c) => { expect(typedCents(s)).toBe(c); expect(typedCents(exact(c))).toBe(c) })
  it.each(['', '12,34', '1.234', 'abc', '5-', '1e3'])('refuses %j', (s) => expect(typedCents(s)).toBeNull())
  it('offers expense and asset accounts for lines, bank and card accounts for paying', () => {
    expect(lineAccounts(ALL).map((a) => a.id)).toEqual(['repairs', 'building', 'plain'])
    expect(payAccounts(ALL, 'check').map((a) => a.id)).toEqual(['bank', 'plain'])
    expect(payAccounts(ALL, 'credit_card').map((a) => a.id)).toEqual(['bank', 'card', 'plain'])
  })
  it('guesses the type of cost from the account name', () => {
    expect(['Property Taxes', 'Insurance:Building', 'Water & Sewer', 'Management Fees', 'Snow Removal', 'Legal'].map((n) => guessCategory(account('x', 'expense', 'EXP', n)))).toEqual(['taxes', 'insurance', 'utilities', 'management', 'maintenance', 'other'])
  })
  it('names a bill’s state', () => {
    const b = { status: 'approved' as const, open_cents: 5, total_cents: 10, due_date: '2026-03-01', kind: 'bill' as const }
    expect(billStatus(b, '2026-03-01').label).toBe('Part paid')
    expect(billStatus(b, '2026-03-02').label).toBe('Past due')
    expect(billStatus({ ...b, open_cents: 0 }, '2026-03-02').label).toBe('Paid')
    expect(billStatus({ ...b, status: 'draft' }, '2026-03-02').label).toBe('Needs approval')
  })
  it('adds days across a leap February and lists missing W-9 parts', () => {
    expect(addDays('2028-02-01', 30)).toBe('2028-03-02')
    expect(w9Missing({ w9_received_on: null, tin_last4: '1234', tax_classification: null })).toEqual(['W-9', 'classification'])
  })
})

const render = (el: React.ReactElement, data: [unknown[], unknown][], at = '/') => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  for (const [key, value] of data) client.setQueryData(key, value)
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [at] }, el)))
}
const bill = (over: Partial<BillDetailData> = {}): BillDetailData => ({
  id: 'b1', entity_id: 'e1', entity_name: 'Elm LLC', vendor_id: 'v1', vendor_name: 'Northside Paving', kind: 'bill', bill_number: '77', bill_date: '2026-03-01', due_date: '2026-03-31', total_cents: 5000,
  open_cents: 0, status: 'draft', version: 1, is_opening: false, memo: null, posting_date: null, created_by: 'x', edited_by: [], approval_block: null, approved_by: null, voided_by: null, void_date: null, void_reason: null, payments: [], warnings: [],
  lines: [{ id: 'l1', line_no: 1, account_id: 'a', account_name: 'Repairs', amount_cents: 5000, memo: null, property_id: 'p', property_name: 'Elm Court', category: 'maintenance', recoverable: true, tax_box: null }], ...over,
})
const detail = (b: BillDetailData) => render(createElement(BillDetail, { id: 'b1', onBack: () => {}, onEdit: () => {}, onPay: () => {} }), [[['ap', 'bill', 'b1'], { data: b }]])
const approveButton = (html: string) => /<button[^>]*>Approve<\/button>/.exec(html)?.[0]

describe('bill page', () => {
  it('a draft shows what tenants share and can be approved', () => {
    const html = detail(bill())
    expect(html).toContain('shared with tenants')
    expect(approveButton(html)).not.toContain('disabled=""')
  })
  it('says who entered it, and why this person cannot approve it', () => {
    const html = detail(bill({ created_by: 'pat@example.com', edited_by: ['pat@example.com', 'lee@example.com'], approval_block: 'Above $5,000, an owner has to approve.' }))
    expect(html).toContain('Above $5,000, an owner has to approve.')
    expect(html).toContain('>lee@example.com<')
    expect(approveButton(html)).toContain('disabled=""')
  })
  it('a possible duplicate must be confirmed before Approve is enabled', () => {
    const html = detail(bill({ warnings: [{ code: 'similar_bill', message: 'Same vendor and amount as number 76', needs_ack: true }] }))
    expect(html).toContain('Same vendor and amount as number 76')
    expect(approveButton(html)).toContain('disabled=""')
  })
  it('a paid bill offers no void until its payment is voided', () => {
    const paid = bill({ status: 'approved', payments: [{ payment_id: 'p1', payment_date: '2026-03-05', method: 'check', reference: '9', status: 'posted', applied_cents: 5000, void_date: null, payer_name: null }] })
    expect(detail(paid).match(/Void…/g)).toHaveLength(1)
    expect(detail({ ...paid, payments: [{ ...paid.payments[0], status: 'void', void_date: '2026-03-06' }] }).match(/Void…/g)).toHaveLength(1)
  })
})

it('aged payables says when a company does not match its ledger, and what is behind it', () => {
  const zero = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, over_90: 0 }
  const html = render(createElement(AgedPayables, { entityId: '' }), [[['ap', 'aging', '', today()], { data: [{
    entity_id: 'e1', entity_name: 'Elm LLC', basis: 'accrual', total_cents: 5000, ledger_cents: 5042, difference_cents: -42, tie: 'differs', buckets: { ...zero, current: 5000 },
    vendors: [{ vendor_id: 'v1', vendor_name: 'Northside Paving', buckets: { ...zero, current: 5000 }, total_cents: 5000 }], other_entries: [{ entry_id: 'j', entry_date: '2026-03-01', memo: 'by hand', source: 'manual', cents: 42 }],
  }] }]])
  expect(html).toContain('Does not match the ledger')
  expect(html).toContain('a difference of $0.42')
  expect(html).toContain('by hand')
})

it('opens from the month-end close on that company, showing what needs approval', () => {
  expect([monthEnd('2028-02'), monthEnd('2026-12'), monthEnd('2026-13'), monthEnd(null)]).toEqual(['2028-02-29', '2026-12-31', null, null])
  const companies = { data: [{ id: 'e1', name: 'Elm LLC', accounting_basis: 'cash', ledger_start_date: '2026-01-01' }] }
  const html = render(createElement(BillsPage), [[['gl', 'entities'], companies]], '/books/bills?entity=e1&month=2026-11')
  expect(html).toMatch(/<option value="e1" selected="">Elm LLC/)
  expect(html).toMatch(/aria-pressed="true"[^>]*>Needs approval/)
  expect(render(createElement(BillsPage), [[['gl', 'entities'], companies]])).toMatch(/aria-pressed="true"[^>]*>To pay/)
})
