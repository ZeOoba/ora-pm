/// <reference types="node" />
// An expense that came from a bill (0044) cannot be changed under Expenses. The person must be told that, not "Failed".
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

const send = async <T>(path: string, body?: unknown): Promise<T> => {
  const res = await sb.request(path, { method: 'POST', body: body ?? {} })
  expect(res.status, await res.clone().text()).toBeLessThan(300)
  return (await res.json() as { data: T }).data
}

it('says to correct the bill when an expense from a bill is edited or deleted', async () => {
  const entity = await send<{ id: string }>('/api/gl/entities', { name: 'Expense Test LLC', accounting_basis: 'accrual' })
  const accounts = await send<{ id: string; number: string }[]>(`/api/gl/entities/${entity.id}/accounts`, { accounts: [
    { number: '1000', qb_name: 'Checking', account_type: 'asset' }, { number: '2000', qb_name: 'Accounts Payable', account_type: 'liability' },
    { number: '3000', qb_name: 'Equity', account_type: 'equity' }, { number: '5000', qb_name: 'Repairs', account_type: 'expense' }] })
  const id = (n: string) => accounts.find((a) => a.number === n)!.id
  const property = await send<{ id: string }>('/api/properties', { name: 'Test Park', address: '1 Test Way', city: 'Testville', state: 'OH', property_type: 'industrial' })
  await sb.pg.exec(`UPDATE properties SET gl_entity_id = '${entity.id}' WHERE id = '${property.id}'; UPDATE gl_entities SET ledger_start_date = '2026-01-01' WHERE id = '${entity.id}'`)
  expect((await sb.request(`/api/ap/payable-accounts/${entity.id}`, { method: 'PUT', body: { account_id: id('2000') } })).status).toBe(200)
  const vendor = await send<{ id: string }>('/api/vendors', { name: 'Expense Test Vendor' })
  const saved = await send<{ bill?: { id: string; version: number }; id: string; version: number }>('/api/ap/bills', { entity_id: entity.id, vendor_id: vendor.id, bill_number: 'E1', bill_date: '2026-02-01',
    lines: [{ account_id: id('5000'), amount: '100.00', property_id: property.id, category: 'maintenance' }] })
  const bill = saved.bill ?? saved
  await send(`/api/ap/bills/${bill.id}/approve`, { version: bill.version, acknowledge_warnings: true })
  const { data } = await (await sb.request('/api/expenses')).json() as { data: { id: string }[] }

  for (const [method, status, body] of [['DELETE', 422, undefined], ['PUT', 422, { amount: 5 }]] as const) {
    const res = await sb.request(`/api/expenses/${data[0].id}`, { method, body })
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: 'this expense comes from a bill; void or correct the bill instead' })
  }
})
