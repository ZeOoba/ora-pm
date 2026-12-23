/// <reference types="node" />
// Every statement through the real app, supabase-js and the real migrations (PGlite). Amounts are
// posted with the ledger's own functions and compared with sums taken straight from the journal.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
const A = 'e1000000-0000-4000-8000-000000000001'
const B = 'e1000000-0000-4000-8000-000000000002'
const id: Record<string, string> = {}
const CHART: [string, string, string][] = [
  ['Checking', 'asset', 'BANK'], ['Accounts Receivable', 'asset', 'AR'], ['Building', 'asset', 'FIXASSET'], ['Accumulated Depreciation', 'asset', 'FIXASSET'], ['Due from Affiliates', 'asset', 'OCASSET'],
  ['Mortgage Payable', 'liability', 'LTLIAB'], ['Due to Affiliates', 'liability', 'OCLIAB'], ['Retained Earnings', 'equity', 'EQUITY'], ['Contributions', 'equity', 'EQUITY'],
  ['Rental Income', 'income', 'INC'], ['Repairs', 'expense', 'EXP'], ['Repairs:Roof', 'expense', 'EXP'], ['Mortgage Interest', 'expense', 'EXP'], ['Depreciation Expense', 'expense', 'EXP'],
]
const lines = (e: string, ls: [string, number][]) => ls.map(([n, c]) => ({ account_id: id[`${e}/${n}`], debit_cents: Math.max(c, 0), credit_cents: Math.max(-c, 0) }))
async function rpc(fn: string, args: Record<string, unknown>): Promise<string> {
  const { data, error } = await sb.client.rpc(fn, args)
  if (error) throw new Error(`${fn}: ${error.message}`)
  return data as string
}
const post = (e: string, date: string, memo: string, ls: [string, number][]) =>
  rpc('gl_post_entry', { p_entity_id: e, p_entry_date: date, p_memo: memo, p_source: 'manual', p_posted_by: 'tester', p_lines: lines(e, ls) })
/** Net debit cents of accounts matching a SQL condition, from the raw journal. */
async function raw(e: string, where: string, from: string, to: string): Promise<number> {
  const r = await sb.pg.query<{ n: string }>(`SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0)::text AS n FROM gl_journal_lines l JOIN gl_journal_entries j ON j.id = l.entry_id
    JOIN gl_accounts a ON a.id = l.account_id WHERE j.entity_id = '${e}' AND j.entry_date BETWEEN '${from}' AND '${to}' AND ${where}`)
  return Number(r.rows[0].n) + 0
}
type St = { ok: boolean; problems: string[]; warnings: string[]; columns: { label: string; status: string }[]; rows: { label: string; values: (number | null)[] }[] }
async function report(path: string): Promise<St> {
  const res = await sb.request(`/api/gl-reports${path}`)
  const body = await res.json() as { data: St }
  expect(res.status, JSON.stringify(body)).toBe(200)
  expect(body.data.problems).toEqual([])
  expect(body.data.ok).toBe(true)
  return body.data
}
const val = (s: St, label: string) => s.rows.find((r) => r.label === label && r.values.some((v) => v !== null))?.values

beforeAll(async () => {
  sb = await startPgliteSupabase()
  for (const [e, name] of [[A, 'Alder Flex LLC'], [B, 'Birch Flex LLC']]) {
    expect((await sb.client.from('gl_entities').insert({ id: e, name, accounting_basis: 'accrual' })).error).toBeNull()
    const { data, error } = await sb.client.from('gl_accounts').insert(CHART.map(([qb_name, account_type, qb_account_type]) => ({ entity_id: e, qb_name, account_type, qb_account_type }))).select('id, qb_name')
    expect(error).toBeNull()
    for (const a of data!) id[`${e}/${a.qb_name}`] = a.id
    expect((await sb.client.from('gl_account_roles').insert(Object.entries({ retained_earnings: 'Retained Earnings', due_from_affiliates: 'Due from Affiliates', due_to_affiliates: 'Due to Affiliates' })
      .map(([role, n]) => ({ entity_id: e, role, account_id: id[`${e}/${n}`], updated_by: 'tester' })))).error).toBeNull()
    const open = (cash: number) => rpc('gl_post_opening_balance', { p_entity_id: e, p_start_date: '2025-07-01', p_posted_by: 'tester',
      p_lines: lines(e, [['Checking', cash], ['Building', 50_000_00], ['Mortgage Payable', -30_000_00], ['Contributions', -(cash + 50_000_00 - 30_000_00 - 4_000_00)], ['Rental Income', -6_000_00], ['Repairs', 2_000_00]]) })
    const wrong = await open(9_999_99)
    await rpc('gl_reverse_entry', { p_entry_id: wrong, p_entry_date: '2025-06-30', p_memo: 'wrong file', p_posted_by: 'tester' })
    await open(10_000_00)
    await post(e, '2025-07-01', 'July rent', [['Accounts Receivable', 1_000_00], ['Rental Income', -1_000_00]])
    await post(e, '2025-07-18', 'Rent received', [['Checking', 1_000_00], ['Accounts Receivable', -1_000_00]])
    await post(e, '2025-08-14', 'Loan payment', [['Mortgage Payable', 200_00], ['Mortgage Interest', 150_33], ['Checking', -350_33]])
    await post(e, '2025-08-15', 'Roof patch', [['Repairs:Roof', 75_10], ['Checking', -75_10]])
    await post(e, '2025-12-31', 'Depreciation', [['Depreciation Expense', 640_00], ['Accumulated Depreciation', -640_00]])
    await post(e, '2026-01-05', 'January rent', [['Checking', 1_100_00], ['Rental Income', -1_100_00]])
  }
  await post(A, '2025-08-20', 'Advance to Birch', [['Due from Affiliates', 500_00], ['Checking', -500_00]])
  await post(B, '2025-08-20', 'Advance from Alder', [['Checking', 480_00], ['Due to Affiliates', -480_00]])
}, 120_000)
afterAll(() => sb.stop())

const BS = "a.account_type = 'asset'"
const PL = "a.account_type IN ('income', 'expense')"
const CASH = "a.qb_account_type = 'BANK'"

describe('statements over the real schema', () => {
  it('balance sheet: year rollover, eliminations and the unmatched affiliate amount', async () => {
    const s = await report(`/balance-sheet?entity_ids=${A},${B}&as_of=2026-01-31`)
    const [a, b] = [await raw(A, BS, '2000-01-01', '2026-01-31'), await raw(B, BS, '2000-01-01', '2026-01-31')]
    expect(s.columns.map((c) => c.label)).toEqual(['Alder Flex LLC', 'Birch Flex LLC', 'Eliminations', 'Consolidated'])
    expect(val(s, 'Total assets')).toEqual([a, b, -480_00, a + b - 480_00])
    expect(val(s, 'Total liabilities and equity')).toEqual(val(s, 'Total assets'))
    expect(val(s, 'Retained Earnings')!.slice(0, 2)).toEqual([-(await raw(A, PL, '2000-01-01', '2025-12-31')), -(await raw(B, PL, '2000-01-01', '2025-12-31'))])
    expect(val(s, 'Net income')!.slice(0, 2)).toEqual([1_100_00, 1_100_00])
    expect(s.warnings.join()).toMatch(/differ by \$20\.00/)
  })
  it('income statement: mid-month range with comparisons', async () => {
    const s = await report(`/income-statement?entity_ids=${A}&from=2025-08-15&to=2025-09-13&compare=prior_period,prior_year`)
    expect(val(s, 'Net income')).toEqual([-(await raw(A, PL, '2025-08-15', '2025-09-13')), -(await raw(A, PL, '2025-07-16', '2025-08-14')), 75_23, 5004, null, null, null])
    expect(val(s, 'Net operating income')!.slice(0, 2)).toEqual([-75_10, 0])
  })
  it('income statement by month', async () => {
    const s = await report(`/income-statement-months?entity_ids=${A},${B}&through=2025-12-31`)
    const months = val(s, 'Net income')!
    expect(months.slice(0, 5)).toEqual([null, null, null, null, null])
    expect(months[5]).toBe(8_000_00)
    expect(months[12]).toBe(-(await raw(A, PL, '2000-01-01', '2025-12-31')) - (await raw(B, PL, '2000-01-01', '2025-12-31')))
  })
  it('cash flow: ends on the bank balance', async () => {
    const s = await report(`/cash-flow?entity_ids=${A},${B}&from=2025-07-15&to=2025-12-31`)
    const at = async (d: string) => [await raw(A, CASH, '2000-01-01', d), await raw(B, CASH, '2000-01-01', d)]
    const [start, end] = [await at('2025-07-14'), await at('2025-12-31')]
    expect(val(s, 'Cash at start')).toEqual([...start, 0, start[0] + start[1]])
    expect(val(s, 'Total cash at end')).toEqual([...end, 0, end[0] + end[1]])
    expect(val(s, 'Change in cash')).toEqual([end[0] - start[0], end[1] - start[1], 0, end[0] + end[1] - start[0] - start[1]])
    expect(val(s, 'Affiliate advances that do not match')).toEqual([0, 0, -20_00, -20_00])
  })
  it('trial balance', async () => {
    const total = val(await report(`/trial-balance?entity_ids=${A}&as_of=2025-12-31`), 'Total')!
    const r = await sb.pg.query<{ n: string }>(`SELECT sum(greatest(n, 0))::text AS n FROM (SELECT sum(l.debit_cents - l.credit_cents) AS n FROM gl_journal_lines l JOIN gl_journal_entries j ON j.id = l.entry_id
      WHERE l.entity_id = '${A}' AND j.entry_date <= '2025-12-31' GROUP BY l.account_id) x`)
    expect(total).toEqual([Number(r.rows[0].n), Number(r.rows[0].n)])
  })
  it('account detail through the embedded entry, then the entry itself', async () => {
    const res = await sb.request(`/api/gl-reports/account-ledger?entity_id=${A}&account_id=${id[`${A}/Checking`]}&from=2025-08-15&to=2026-01-31`)
    expect(res.status).toBe(200)
    const { data } = await res.json() as { data: { ok: boolean; opening_cents: number; ending_cents: number; rows: { entry_id: string; memo: string; balance_cents: number }[] } }
    expect(data.ok).toBe(true)
    expect([data.opening_cents, data.ending_cents]).toEqual([await raw(A, CASH, '2000-01-01', '2025-08-14'), await raw(A, CASH, '2000-01-01', '2026-01-31')])
    expect(data.rows.map((r) => r.memo)).toEqual(['Roof patch', 'Advance to Birch', 'January rent'])
    const e = await (await sb.request(`/api/gl-reports/entries/${data.rows[0].entry_id}`)).json() as { data: { document: unknown; lines: { account: string; debit_cents: number; credit_cents: number }[] } }
    expect(e.data.lines.map((l) => [l.account, l.debit_cents, l.credit_cents])).toEqual([['Repairs:Roof', 75_10, 0], ['Checking', 0, 75_10]])
    expect(e.data.document).toBeNull()
  })
  it('companies list, exports, and no access without an admin', async () => {
    const list = await (await sb.request('/api/gl-reports/entities')).json() as { data: { name: string; opening_balance_date: string; has_ledger: boolean }[] }
    expect(list.data.map((c) => [c.name, c.opening_balance_date, c.has_ledger])).toEqual([['Alder Flex LLC', '2025-06-30', true], ['Birch Flex LLC', '2025-06-30', true]])
    for (const format of ['csv', 'xlsx']) expect((await sb.request(`/api/gl-reports/balance-sheet?entity_ids=${A}&as_of=2025-12-31&format=${format}`)).status).toBe(200)
    expect((await sb.request('/api/gl-reports/entities', { admin: null })).status).toBe(401)
  })
})
