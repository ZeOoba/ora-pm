import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { BillLinks, type BillMatch } from '../../src/pages/work-orders/BillLinks'

vi.hoisted(() => { vi.stubEnv('VITE_SUPABASE_URL', 'http://localhost'); vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test') })
const match = (over: Partial<BillMatch> = {}): BillMatch => ({
  work_order_id: 'w', cost_id: 'c', bill_id: 'b', why: 'amount', state: 'open', reason: null, shared: true, charged_cents: 0, bill_number: '77', bill_date: '2026-03-01', total_cents: 5000, bill_status: 'approved',
  vendor_name: 'Sample Roofing', work_order_number: 4, work_order_title: 'Roof leak', cost_description: 'Patch', cost_date: '2026-03-02', amount_cents: 5000, invoice_number: null, ...over })
const html = (rows: BillMatch[], props: { workOrderId?: string; billId?: string } = { workOrderId: 'w' }) => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  client.setQueryData(['work-orders', 'bill-links', props.workOrderId ? '/work-orders/w/bills' : '/ap/bills/b/work-orders'], { data: rows })
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BillLinks, props)))
}
it('asks about a look-alike that tenants share, from either page', () => {
  expect(html([match()])).toContain('do not also charge one tenant')
  const bill = html([match({ charged_cents: 5000 })], { billId: 'b' })
  expect(bill).toContain('one tenant was already charged $50.00')
  expect(bill).toContain('Work order 4, Roof leak')
})
it('shows the answer once given, and offers other bills from the vendor without asking about them', () => {
  expect(html([match({ state: 'different', reason: 'Other roof' })])).toContain('Different work: Other roof')
  expect(html([match({ state: 'linked' })])).toContain('Take off this bill')
  const other = html([match({ why: 'vendor' })])
  expect(other).toContain('Another bill pays a cost here')
  expect(other).not.toContain('Is it the same work?')
  expect(html([])).toBe('')
})
