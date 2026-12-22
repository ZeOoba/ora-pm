/// <reference types="node" />
// Two companies, one accrual and one cash, through two whole months using only the API: opening balances,
// tenant billing and payments, bills, deposits, transfers, a distribution, a loan payment, a bank statement,
// recurring depreciation, a QuickBooks comparison, then close and lock. Every balance is worked out here, by
// hand, in a plain account -> cents map (`book`), and compared with the app to the cent at each month end.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import type { ClosePackage, CloseRow } from '../../server/lib/close'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await sb.request(`/api${path}`, { body, method })
  const j = (await res.json()) as { data: T }
  if (res.status >= 300) throw new Error(`${method ?? (body === undefined ? 'GET' : 'POST')} ${path} -> ${res.status}: ${JSON.stringify(j).slice(0, 900)}`)
  return j.data
}
/** Preview, then apply exactly what was previewed. */
async function apply<T = any>(path: string, body: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const plan = await api<{ plan_hash: string }>(path, body)
  return api<T>(path, { ...body, apply: true, expected_plan_hash: plan.plan_hash })
}

const CHART = [
  ['Checking', 'BANK'], ['Accounts Receivable', 'AR'], ['Undeposited Funds', 'OCASSET'], ['Due from Affiliates', 'OCASSET'], ['Building', 'FIXASSET'], ['Accumulated Depreciation', 'FIXASSET'],
  ['Accounts Payable', 'AP'], ['Security Deposits', 'OCLIAB'], ['Prepaid Rent', 'OCLIAB'], ['Due to Affiliates', 'OCLIAB'], ['Mortgage', 'LTLIAB'],
  ['Retained Earnings', 'EQUITY'], ['Contributions', 'EQUITY'], ['Distributions', 'EQUITY'],
  ['Rent', 'INC'], ['CAM Income', 'INC'], ['Late Fees', 'INC'], ['Damage Recovery', 'INC'], ['Repairs', 'EXP'], ['Utilities', 'EXP'], ['Interest Expense', 'EXP'], ['Bank Fees', 'EXP'], ['Depreciation', 'EXP'],
] as const
type Name = (typeof CHART)[number][0]
const KIND = Object.fromEntries(CHART.map(([n, t]) => [n, ['BANK', 'AR', 'OCASSET', 'FIXASSET'].includes(t) ? 'asset' : ['AP', 'OCLIAB', 'LTLIAB'].includes(t) ? 'liability' : t === 'EQUITY' ? 'equity' : t === 'INC' ? 'income' : 'expense'])) as Record<Name, string>

/** Debit-positive cents by account: the expected books, written by hand. */
type Books = Partial<Record<Name, number>>
const post = (b: Books, lines: Books) => {
  expect(Object.values(lines).reduce((s, x) => s + x, 0), JSON.stringify(lines)).toBe(0)
  for (const [k, v] of Object.entries(lines) as [Name, number][]) b[k] = (b[k] ?? 0) + v
}
const total = (b: Books, ...kinds: string[]) => (Object.entries(b) as [Name, number][]).filter(([k]) => kinds.includes(KIND[k])).reduce((s, [, v]) => s + v, 0)
const nonzero = (b: Books) => Object.fromEntries(Object.entries(b).filter(([, v]) => v).sort(([a], [c]) => (a < c ? -1 : 1)))
const usd = (c: number) => (c / 100).toFixed(2)
/** A trial balance as QuickBooks exports it. */
const tbCsv = (b: Books, asOf: string, basis: string) => {
  const rows = Object.entries(b).filter(([, v]) => v)
  const side = usd(rows.reduce((s, [, v]) => s + Math.max(v, 0), 0))
  return ['Sample LLC,,', 'Trial Balance,,', `"As of ${asOf}",,`, `${basis} Basis,,`, 'Account,Debit,Credit', ...rows.map(([a, v]) => `${a},${v > 0 ? usd(v) : ''},${v < 0 ? usd(-v) : ''}`), `TOTAL,${side},${side}`].join('\n')
}

type Company = { id: string; name: string; basis: 'accrual' | 'cash'; acct: Record<Name, string>; leases: string[]; bank: string; book: Books; cleared: number }

async function company(name: string, basis: 'accrual' | 'cash', opening: Books, statement: number, tenants: string[], before?: (c: Company) => Promise<void>): Promise<Company> {
  const { id } = await api<{ id: string }>('/gl/entities', { name, accounting_basis: basis })
  await api(`/gl/entities/${id}/accounts/qb-iif`, { apply: true, iif: ['!ACCNT\tNAME\tACCNTTYPE\tACCNUM', ...CHART.map(([n, t]) => `ACCNT\t${n}\t${t}\t`)].join('\n') })
  const acct = Object.fromEntries((await api<{ id: string; qb_name: string }[]>(`/gl/entities/${id}/accounts`)).map((a) => [a.qb_name, a.id])) as Record<Name, string>
  const c: Company = { id, name, basis, acct, leases: [], bank: '', book: {}, cleared: statement }
  post(c.book, { ...opening, 'Retained Earnings': -Object.values(opening).reduce((s, x) => s + x, 0) })
  await apply(`/gl/entities/${id}/opening-balance`, { csv: tbCsv(c.book, 'September 30, 2026', basis === 'cash' ? 'Cash' : 'Accrual'), start_date: '2026-10-01' })
  await api(`/gl/entities/${id}/ar/accounts`, { roles: { ar: acct['Accounts Receivable'], undeposited_funds: acct['Undeposited Funds'], prepaid_rent: acct['Prepaid Rent'], security_deposit: acct['Security Deposits'], rent: acct.Rent, cam_estimate: acct['CAM Income'], late_fee: acct['Late Fees'] } }, 'PUT')
  const property = (await api<{ id: string }>('/properties', { name: `${name} Park`, address: '1 Sample Way', city: 'Sampleton', state: 'OH', property_type: 'industrial' })).id
  await api(`/gl/entities/${id}/ar/properties`, { property_id: property, assigned: true }, 'PUT')
  for (const [i, t] of tenants.entries()) {
    const unit = (await api<{ id: string }>('/units', { property_id: property, suite: String(100 + i), sf: 2500 })).id
    const tenant = (await api<{ id: string }>('/tenants', { name: t })).id
    c.leases.push((await api<{ id: string }>('/leases', { tenant_id: tenant, unit_id: unit, start_date: '2025-01-01', end_date: '2030-12-31', base_rent_monthly: 1000 })).id)
  }
  await api('/deposits/account', { entity_id: id, account_id: acct['Security Deposits'] }, 'PUT')
  await before?.(c)
  await api(`/gl/entities/${id}/ar/tieout`, {})
  await api('/owner-funds/accounts', { entity_id: id, roles: { due_from_affiliates: acct['Due from Affiliates'], due_to_affiliates: acct['Due to Affiliates'], member_contributions: acct.Contributions, member_distributions: acct.Distributions } }, 'PUT')
  c.bank = (await api<{ id: string }>('/banking/accounts', { entity_id: id, account_id: acct.Checking, name: 'Operating', last4: '4321', opening_date: '2026-09-30', opening_balance: usd(statement) })).id
  return c
}
const charge = (c: Company, n: number, date: string, type: string, cents: number) =>
  api('/charges', { lease_id: c.leases[n], charge_date: date, due_date: date, period_start: date, period_end: date, type, amount: cents / 100 })
const paid = (c: Company, n: number, date: string, cents: number, method = 'check') => api('/payments', { lease_id: c.leases[n], payment_date: date, amount: cents / 100, method, check_number: method === 'check' ? String(500 + n) : null })
async function bill(c: Company, vendor: string, number: string, date: string, account: Name, cents: number, opening = false): Promise<string> {
  const b = await api<{ id: string; version: number }>('/ap/bills', { entity_id: c.id, vendor_id: vendor, bill_number: number, bill_date: date, is_opening: opening, lines: [{ account_id: c.acct[account], amount: usd(cents) }] })
  const d = 'bill' in b ? (b as unknown as { bill: { id: string; version: number } }).bill : b
  await api(`/ap/bills/${d.id}/approve`, { version: d.version, acknowledge_warnings: true })
  return d.id
}
const payBills = (c: Company, vendor: string, date: string, reference: string, bills: [string, number][]) => api('/ap/payments', {
  entity_id: c.id, vendor_id: vendor, payment_date: date, method: 'check', reference, account_id: c.acct.Checking, amount: usd(bills.reduce((s, [, x]) => s + x, 0)), applications: bills.map(([bill_id, x]) => ({ bill_id, amount: usd(x) })),
})
const uid = () => crypto.randomUUID()

/** Import the month's statement, match every line, post the lines the books lack, and finish the reconciliation. */
async function reconcile(c: Company, monthEnd: string, lines: [string, string, number][], posts: Record<string, { memo: string; lines: [Name, number][] }>, stillOut: number) {
  let bal = c.cleared
  const csv = ['Date,Description,Amount,Balance', ...lines.map(([d, t, x]) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)},${t},${usd(x)},${usd(bal += x)}`)].join('\n')
  await apply(`/banking/accounts/${c.bank}/import`, { text: csv, file_name: `${monthEnd}.csv` })
  const auto = await api<{ plan_hash: string; matches: unknown[] }>(`/banking/accounts/${c.bank}/matches/auto`, {})
  if (auto.matches.length) await api(`/banking/accounts/${c.bank}/matches/auto`, { apply: true, expected_plan_hash: auto.plan_hash })
  for (const l of (await api<{ lines: { id: string; description: string; suggestion: { item_ids: string[] } | null }[] }>(`/banking/accounts/${c.bank}/suggestions`)).lines) {
    const p = posts[l.description]
    if (p) await api(`/banking/accounts/${c.bank}/post`, { transaction_id: l.id, memo: p.memo, lines: p.lines.map(([a, x]) => ({ account_id: c.acct[a], amount: usd(x) })) })
    else {
      expect(l.suggestion, `${c.name}: no suggestion for ${l.description}`).not.toBeNull()
      await api(`/banking/accounts/${c.bank}/matches`, { transaction_ids: [l.id], item_ids: l.suggestion!.item_ids })
    }
  }
  const { id } = await api<{ id: string }>(`/banking/accounts/${c.bank}/reconciliation`, { statement_date: monthEnd, closing_balance: usd(bal) })
  const r = await api<{ summary: { unmatched_count: number; unexplained_cents: number }; items: { amount_cents: number }[] }>(`/banking/accounts/${c.bank}/reconciliation?statement_date=${monthEnd}`)
  expect(r.summary).toMatchObject({ unmatched_count: 0, unexplained_cents: 0 })
  expect(r.items.reduce((s, i) => s + i.amount_cents, 0)).toBe(stillOut)
  await api(`/banking/reconciliations/${id}/freeze`, { closing_balance_cents: bal })
  expect(c.book.Checking).toBe(bal + stillOut) // our own books, our own statement
  c.cleared = bal
}

const board = async (month: string) => (await api<{ companies: CloseRow[] }>(`/close?month=${month}`)).companies
const checks = (r: Pick<CloseRow, 'checks'>) => Object.fromEntries(r.checks.map((k) => [k.key, k.status]))
const pkg = (c: Company, month: string) => api<ClosePackage>(`/close/${c.id}/${month}`)

/** The app's trial balance, statements and close package against our own books. */
async function compare(c: Company, month: string, monthEnd: string, incomeBefore: number) {
  const tb = await api<{ rows: { qb_name: string; net_cents: number }[] }>(`/gl/trial-balance?entity_id=${c.id}&as_of=${monthEnd}`)
  expect(nonzero(Object.fromEntries(tb.rows.map((r) => [r.qb_name, r.net_cents])))).toEqual(nonzero(c.book))
  const p = await pkg(c, month)
  expect(nonzero(Object.fromEntries(p.trial_balance!.rows.map((r) => [r.qb_name, r.net_cents])))).toEqual(nonzero(c.book))
  type St = { problems: string[]; rows: { label: string; values: (number | null)[] }[] }
  const row = (s: St, label: string) => s.rows.find((r) => r.label === label && r.values.some((v) => v !== null))?.values[0] ?? 0
  const bs = await api<St>(`/gl-reports/balance-sheet?entity_ids=${c.id}&as_of=${monthEnd}`)
  expect(bs.problems).toEqual([])
  const assets = total(c.book, 'asset')
  const income = -total(c.book, 'income', 'expense')
  expect({ assets: row(bs, 'Total assets'), le: row(bs, 'Total liabilities and equity'), liabilities: row(bs, 'Total liabilities'), income: row(bs, 'Net income') })
    .toEqual({ assets, le: assets, liabilities: -total(c.book, 'liability'), income })
  const is = await api<St>(`/gl-reports/income-statement?entity_ids=${c.id}&from=${month}-01&to=${monthEnd}`)
  expect(row(is, 'Net income')).toBe(income - incomeBefore)
  return income
}

describe('two companies, two months, API only', () => {
  it('every balance equals the hand-kept books, and both months close and lock', async () => {
    const roofer = (await api<{ id: string }>('/vendors', { name: 'Thistle Roofing' })).id
    const power = (await api<{ id: string }>('/vendors', { name: 'Fernhill Power' })).id
    const members = [(await api<{ id: string }>('/owner-funds/members', { name: 'Member One' })).id, (await api<{ id: string }>('/owner-funds/members', { name: 'Member Two' })).id]

    // A: accrual. A tenant owes $1,250.00 from September, an old bill of $500.00 is open, check 2001 is outstanding.
    const A = await company('Larkspur Flex LLC', 'accrual', {
      Checking: 25_000_00, 'Accounts Receivable': 1_250_00, Building: 400_000_00, 'Accumulated Depreciation': -40_000_00, 'Accounts Payable': -500_00, 'Security Deposits': -3_000_00,
      Mortgage: -300_000_00, Rent: -45_000_00, Repairs: 6_100_10, 'Interest Expense': 14_000_00,
    }, 25_310_25, ['Harbor Tile', 'Elm Coffee', 'Maple Audio'], async (c) => { await charge(c, 0, '2026-09-01', 'rent', 1_250_00) })
    await api(`/banking/accounts/${A.bank}/opening-items`, { item_date: '2026-09-28', description: 'Check 2001', check_number: '2001', amount: '-310.25' })
    await apply('/deposits/opening', { entity_id: A.id, rows: [{ lease_id: A.leases[0], amount: '2000.00' }, { lease_id: A.leases[1], amount: '1000.00' }] })
    await api(`/ap/payable-accounts/${A.id}`, { account_id: A.acct['Accounts Payable'] }, 'PUT')
    const old = await bill(A, roofer, 'OLD-1', '2026-09-15', 'Repairs', 500_00, true)

    // C: cash. It never chooses a payables account. Its tie-out counts deposits, so their list comes first.
    const C = await company('Marigold Yard LLC', 'cash', { Checking: 8_000_00, Building: 200_000_00, 'Accumulated Depreciation': -10_000_00, 'Security Deposits': -1_500_00, Rent: -20_000_00 }, 8_000_00, ['Cobalt Cycles', 'Juniper Pet Supply'], async (c) => { await apply('/deposits/opening', { entity_id: c.id, rows: [{ lease_id: c.leases[1], amount: '1500.00' }] }) })

    await api('/owner-funds/ownership', { entity_id: A.id, effective_from: '2020-01-01', shares: [{ member_id: members[0], percent: '50' }, { member_id: members[1], percent: '50' }] })
    await api('/owner-funds/ownership', { entity_id: C.id, effective_from: '2020-01-01', shares: [{ member_id: members[0], percent: '100' }] })
    for (const [c, monthly, cap] of [[A, '833.33', '10000.00'], [C, '250.00', '3000.00']] as const) {
      await api('/close/recurring', { entity_id: c.id, name: 'Depreciation', debit_account_id: c.acct.Depreciation, credit_account_id: c.acct['Accumulated Depreciation'], monthly, total_cap: cap, start_month: '2026-10', end_month: '2027-09' })
    }
    const before = { A: -total(A.book, 'income', 'expense'), C: -total(C.book, 'income', 'expense') }

    // ── October ───────────────────────────────────────────────────────────────────────────────
    await charge(A, 0, '2026-10-01', 'rent', 3_000_00); await charge(A, 0, '2026-10-01', 'cam_estimate', 450_75); await charge(A, 1, '2026-10-01', 'rent', 2_200_00); await charge(A, 1, '2026-10-06', 'late_fee', 75_00)
    post(A.book, { 'Accounts Receivable': 5_725_75, Rent: -5_200_00, 'CAM Income': -450_75, 'Late Fees': -75_00 })
    await paid(A, 0, '2026-10-05', 4_700_75); await paid(A, 1, '2026-10-06', 2_200_00, 'wire')
    post(A.book, { Checking: 6_900_75, 'Accounts Receivable': -6_900_75 })
    const roof = await bill(A, roofer, 'R-77', '2026-10-10', 'Repairs', 1_234_56)
    const electric = await bill(A, power, 'E-10', '2026-10-28', 'Utilities', 380_10)
    post(A.book, { Repairs: 1_234_56, Utilities: 380_10, 'Accounts Payable': -1_614_66 })
    await payBills(A, roofer, '2026-10-20', '2002', [[old, 500_00], [roof, 1_234_56]])
    post(A.book, { 'Accounts Payable': 1_734_56, Checking: -1_734_56 })
    await api('/deposits/events', { kind: 'received', id: uid(), lease_id: A.leases[2], event_date: '2026-10-08', amount: '1800.00', account_id: A.acct.Checking })
    post(A.book, { Checking: 1_800_00, 'Security Deposits': -1_800_00 })
    const side = (c: Company) => ({ entity_id: c.id, account_id: c.acct.Checking })
    await api('/owner-funds/transfers', { kind: 'intercompany', treatment: 'loan', id: uid(), from: side(A), to: side(C), transfer_date: '2026-10-15', amount: '5000.00' })
    post(A.book, { 'Due from Affiliates': 5_000_00, Checking: -5_000_00 }); post(C.book, { Checking: 5_000_00, 'Due to Affiliates': -5_000_00 })
    await api('/owner-funds/transfers', { kind: 'distribution', id: uid(), from: side(A), transfer_date: '2026-10-16', amount: '1000.01' })
    post(A.book, { Distributions: 1_000_01, Checking: -1_000_01 })

    await charge(C, 0, '2026-10-01', 'rent', 1_500_00); await charge(C, 1, '2026-10-01', 'rent', 900_00) // billed: nothing on the cash basis
    await paid(C, 0, '2026-10-03', 2_000_00)
    post(C.book, { Checking: 2_000_00, Rent: -1_500_00, 'Prepaid Rent': -500_00 })
    const roof2 = await bill(C, roofer, 'R-78', '2026-10-09', 'Repairs', 640_00)
    await payBills(C, roofer, '2026-10-25', '301', [[roof2, 400_00]])
    post(C.book, { Repairs: 400_00, Checking: -400_00 })

    await expect(api(`/close/${A.id}/2026-10/sign`, { state_hash: (await pkg(A, '2026-10')).state_hash })).rejects.toThrow('this month cannot be closed yet')
    expect(checks((await board('2026-10')).find((r) => r.entity.id === A.id)!)).toMatchObject({ tenant_activity: 'failed', bank: 'failed', recurring_entries: 'failed', bills: 'passed', affiliates: 'passed' })

    for (const c of [A, C]) await apply(`/gl/entities/${c.id}/ar/run`, { through: '2026-10-31' })
    await apply('/close/recurring/run', { month: '2026-10' })
    post(A.book, { Depreciation: 833_33, 'Accumulated Depreciation': -833_33 }); post(C.book, { Depreciation: 250_00, 'Accumulated Depreciation': -250_00 })
    post(A.book, { 'Interest Expense': 1_437_50, Mortgage: 712_50, Checking: -2_150_00 }); post(A.book, { 'Bank Fees': 12_50, Checking: -12_50 })
    await reconcile(A, '2026-10-31', [
      ['2026-10-02', 'CHECK 2001', -310_25], ['2026-10-06', 'INCOMING WIRE ELM COFFEE', 2_200_00], ['2026-10-07', 'REMOTE DEPOSIT', 4_700_75], ['2026-10-08', 'DEPOSIT MAPLE AUDIO', 1_800_00], ['2026-10-15', 'ONLINE TRANSFER', -5_000_00],
      ['2026-10-15', 'MIDLAND TRUST LOAN', -2_150_00], ['2026-10-16', 'OWNER DISTRIBUTION', -1_000_01], ['2026-10-22', 'CHECK 2002', -1_734_56], ['2026-10-31', 'SERVICE CHARGE', -12_50],
    ], { 'MIDLAND TRUST LOAN': { memo: 'October mortgage', lines: [['Interest Expense', 1_437_50], ['Mortgage', 712_50]] }, 'SERVICE CHARGE': { memo: 'Bank fee', lines: [['Bank Fees', 12_50]] } }, 0)
    await reconcile(C, '2026-10-31', [['2026-10-05', 'REMOTE DEPOSIT', 2_000_00], ['2026-10-15', 'ONLINE TRANSFER', 5_000_00]], {}, -400_00) // check 301 is outstanding

    // QuickBooks put the electric bill in Repairs: a real difference, explained.
    const qb = { ...A.book, Utilities: 0, Repairs: A.book.Repairs! + 380_10 }
    await apply(`/compare/${A.id}/trial-balance`, { month: '2026-10-01', csv: tbCsv(qb, 'October 31, 2026', 'Accrual'), file_name: 'oct.csv' })
    expect(checks(await pkg(A, '2026-10')).quickbooks).toBe('failed')
    await api(`/compare/${A.id}/explanations`, { month: '2026-10-01', document_name: 'Invoice E-10.pdf', reason: 'QuickBooks coded the electric bill to repairs', lines: [{ account_id: A.acct.Utilities, amount: '380.10' }, { account_id: A.acct.Repairs, amount: '-380.10' }] })

    const oct = { A: await compare(A, '2026-10', '2026-10-31', before.A), C: await compare(C, '2026-10', '2026-10-31', before.C) }
    for (const r of await board('2026-10')) expect([r.entity.name, r.status, r.checks.filter((k) => k.status === 'failed' || k.status === 'needs_reason').map((k) => `${k.key}: ${k.detail}`)]).toEqual([r.entity.name, 'ready', []])
    expect(checks(await pkg(A, '2026-10'))).toMatchObject({ bills: 'passed', bank: 'passed', deposits: 'passed', affiliates: 'passed', quickbooks: 'passed', recurring_entries: 'passed' })
    expect(checks(await pkg(C, '2026-10'))).toMatchObject({ bills: 'not_applicable', bank: 'passed', deposits: 'passed', affiliates: 'passed', quickbooks: 'not_applicable', recurring_entries: 'passed' })
    const signed = await pkg(A, '2026-10')
    for (const c of [A, C]) await api(`/close/${c.id}/2026-10/sign`, { state_hash: (await pkg(c, '2026-10')).state_hash })

    // ── November ──────────────────────────────────────────────────────────────────────────────
    // A late October fee, entered after the lock, belongs to the first open day.
    await charge(A, 2, '2026-10-20', 'late_fee', 25_00)
    post(A.book, { 'Accounts Receivable': 25_00, 'Late Fees': -25_00 })
    await charge(A, 0, '2026-11-01', 'rent', 3_000_00); await charge(A, 0, '2026-11-01', 'cam_estimate', 450_75); await charge(A, 1, '2026-11-01', 'rent', 2_200_00); await charge(A, 2, '2026-11-01', 'rent', 1_800_00)
    post(A.book, { 'Accounts Receivable': 7_450_75, Rent: -7_000_00, 'CAM Income': -450_75 })
    await paid(A, 0, '2026-11-03', 3_450_75); await paid(A, 1, '2026-11-09', 1_700_00)
    post(A.book, { Checking: 5_150_75, 'Accounts Receivable': -5_150_75 })
    await api('/deposits/events', { kind: 'applied_rent', id: uid(), lease_id: A.leases[1], event_date: '2026-11-10', amount: '500.00' })
    post(A.book, { 'Security Deposits': 500_00, 'Accounts Receivable': -500_00 })
    await paid(A, 2, '2026-11-28', 1_800_00) // still in the drawer at month end
    post(A.book, { 'Undeposited Funds': 1_800_00, 'Accounts Receivable': -1_800_00 })
    await payBills(A, power, '2026-11-12', '2003', [[electric, 380_10]])
    post(A.book, { 'Accounts Payable': 380_10, Checking: -380_10 })
    await bill(A, roofer, 'R-90', '2026-11-20', 'Repairs', 99_99)
    post(A.book, { Repairs: 99_99, 'Accounts Payable': -99_99 })
    await api('/owner-funds/transfers', { kind: 'intercompany', treatment: 'repayment', id: uid(), from: side(C), to: side(A), transfer_date: '2026-11-15', amount: '2000.00' })
    post(A.book, { Checking: 2_000_00, 'Due from Affiliates': -2_000_00 }); post(C.book, { Checking: -2_000_00, 'Due to Affiliates': 2_000_00 })

    await charge(C, 0, '2026-11-01', 'rent', 1_500_00); await charge(C, 1, '2026-11-01', 'rent', 900_00)
    await paid(C, 0, '2026-11-02', 1_000_00); await paid(C, 1, '2026-11-05', 1_800_00)
    post(C.book, { Checking: 2_800_00, 'Prepaid Rent': 500_00, Rent: -3_300_00 })
    await payBills(C, roofer, '2026-11-14', '302', [[roof2, 240_00]])
    post(C.book, { Repairs: 240_00, Checking: -240_00 })
    await api('/deposits/events', { kind: 'applied_damages', id: uid(), lease_id: C.leases[1], event_date: '2026-11-18', amount: '200.00', account_id: C.acct['Damage Recovery'] })
    await api('/deposits/events', { kind: 'refunded', id: uid(), lease_id: C.leases[1], event_date: '2026-11-18', amount: '1300.00', account_id: C.acct.Checking })
    post(C.book, { 'Security Deposits': 1_500_00, 'Damage Recovery': -200_00, Checking: -1_300_00 })

    for (const c of [A, C]) await apply(`/gl/entities/${c.id}/ar/run`, { through: '2026-11-30' })
    await apply('/close/recurring/run', { month: '2026-11' })
    post(A.book, { Depreciation: 833_33, 'Accumulated Depreciation': -833_33 }); post(C.book, { Depreciation: 250_00, 'Accumulated Depreciation': -250_00 })
    post(A.book, { 'Interest Expense': 1_434_09, Mortgage: 715_91, Checking: -2_150_00 }); post(A.book, { 'Bank Fees': 12_50, Checking: -12_50 })
    await reconcile(A, '2026-11-30', [
      ['2026-11-04', 'REMOTE DEPOSIT', 3_450_75], ['2026-11-10', 'REMOTE DEPOSIT', 1_700_00], ['2026-11-15', 'ONLINE TRANSFER', 2_000_00], ['2026-11-16', 'MIDLAND TRUST LOAN', -2_150_00], ['2026-11-18', 'CHECK 2003', -380_10], ['2026-11-30', 'SERVICE CHARGE', -12_50],
    ], { 'MIDLAND TRUST LOAN': { memo: 'November mortgage', lines: [['Interest Expense', 1_434_09], ['Mortgage', 715_91]] }, 'SERVICE CHARGE': { memo: 'Bank fee', lines: [['Bank Fees', 12_50]] } }, 0)
    await reconcile(C, '2026-11-30', [
      ['2026-11-02', 'CHECK 301', -400_00], ['2026-11-04', 'REMOTE DEPOSIT', 1_000_00], ['2026-11-06', 'REMOTE DEPOSIT', 1_800_00], ['2026-11-15', 'ONLINE TRANSFER', -2_000_00], ['2026-11-20', 'CHECK 302', -240_00], ['2026-11-21', 'JUNIPER PET REFUND', -1_300_00],
    ], {}, 0)
    await apply(`/compare/${A.id}/trial-balance`, { month: '2026-11-01', csv: tbCsv(A.book, 'November 30, 2026', 'Accrual'), file_name: 'nov.csv' })

    await compare(A, '2026-11', '2026-11-30', oct.A); await compare(C, '2026-11', '2026-11-30', oct.C)
    for (const r of await board('2026-11')) expect([r.entity.name, r.status, r.checks.filter((k) => k.status === 'failed' || k.status === 'needs_reason').map((k) => `${k.key}: ${k.detail}`)]).toEqual([r.entity.name, 'ready', []])
    for (const c of [A, C]) await api(`/close/${c.id}/2026-11/sign`, { state_hash: (await pkg(c, '2026-11')).state_hash })

    // Closed is closed: October still reads as signed, and nothing can be dated in either month.
    expect(await pkg(A, '2026-10')).toMatchObject({ status: 'closed', trial_balance: signed.trial_balance, checks: signed.checks })
    for (const date of ['2026-09-30', '2026-10-31', '2026-11-30']) {
      await expect(api('/gl/journal', { entity_id: A.id, entry_date: date, memo: 'late', lines: [{ account_id: A.acct.Repairs, debit: '1.00' }, { account_id: A.acct.Checking, credit: '1.00' }] })).rejects.toThrow(/locked|start/)
    }
    await expect(api('/owner-funds/transfers', { kind: 'intercompany', treatment: 'repayment', id: uid(), from: side(C), to: side(A), transfer_date: '2026-11-15', amount: '1.00' })).rejects.toThrow('locked')
    expect((await board('2026-11')).map((r) => r.status)).toEqual(['closed', 'closed'])
  }, 120_000)
})
