// Possible errors in the app's own books: vendors, bills and leases decide, not the words of a memo.
import { describe, expect, it } from 'vitest'
import { appFindings, type AppBill, type AppRecords } from '../../server/lib/compare-findings'

const MONTHS = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`)
let n = 0
const bill = (vendor_id: string, bill_number: string, bill_date: string, total_cents: number, over: Partial<AppBill> & { text?: string; place?: string } = {}): AppBill => {
  const { text = 'Service', place = 'bldg', ...rest } = over
  return { id: `b${String(++n).padStart(4, '0')}`, entity_id: 'a', vendor_id, kind: 'bill', bill_number, bill_date, memo: text, total_cents, lines: [{ account_id: 'util', amount_cents: total_cents, memo: null, property_id: place }], entry_id: null, paid: false, ...rest }
}
/** A power bill every month, never the same twice. */
const power = (skip: string[] = []) => MONTHS.filter((m) => !skip.includes(m)).map((m, i) => bill('city', `UTL-${m.replace('-', '')}`, `${m}-14`, 40_000 + i * 317))
type E = { id?: string; date: string; memo: string; dr: string; cr: string; cents: number }
function records(over: Partial<AppRecords> = {}, entries: E[] = []): AppRecords {
  const es = entries.map((e) => ({ ...e, id: e.id ?? `e${++n}` }))
  return {
    from: '2025-01-01', to: '2025-12-31', entities: [{ id: 'a', name: 'Sample Copper LLC', accounting_basis: 'accrual' }],
    accounts: ([['bank', 'Checking', 'asset'], ['ar', 'Accounts Receivable', 'asset'], ['ap', 'Accounts Payable', 'liability'], ['rent', 'Rent', 'income'], ['cam', 'CAM Recoveries', 'income'], ['util', 'Utilities', 'expense'], ['fee', 'Bank Fees', 'expense']] as const).map(([id, qb_name, account_type]) => ({ id, entity_id: 'a', qb_name, account_type })),
    entries: es.map((e) => ({ id: e.id, entity_id: 'a', entry_date: e.date, memo: e.memo, source: 'manual', reverses_entry_id: null })),
    lines: es.flatMap((e) => [{ id: `${e.id}d`, entry_id: e.id, account_id: e.dr, debit_cents: e.cents, credit_cents: 0, memo: null }, { id: `${e.id}c`, entry_id: e.id, account_id: e.cr, debit_cents: 0, credit_cents: e.cents, memo: null }]),
    vendors: [{ id: 'city', name: 'Sample City Utilities' }, { id: 'pm', name: 'Demo Property Managers' }, { id: 'pipes', name: 'Placeholder Plumbing' }, { id: 'city2', name: 'Sample City Utilities Dept' }],
    bills: [], documents: [], payees: new Map(), undone: [], tenant: new Map(), leases: [], affiliates: new Map(), banked: new Set(MONTHS.map((m) => `a|${m}`)), waiting: [], ...over,
  }
}
const found = (r: AppRecords) => appFindings(r).map((f) => `${f.detector} ${f.month} ${f.amount_cents}`)
const twice = (...bills: AppBill[]) => found(records({ bills })).filter((x) => x.startsWith('duplicate'))

describe('a bill entered twice', () => {
  it('finds the same utility bill under a second number, on either basis, and suggests a void rather than an entry', () => {
    const bills = [...power(), bill('city', 'Statement 11/14', '2025-11-14', 40_000 + 10 * 317)]
    expect(twice(...bills)).toEqual(['duplicate_bill 2025-11 43170'])
    const cash = records({ bills, entities: [{ id: 'a', name: 'Sample Copper LLC', accounting_basis: 'cash' }] })
    expect(found(cash)).toEqual(['duplicate_bill 2025-11 43170']) // unpaid bills are not in a cash ledger at all
    const [f] = appFindings(cash)
    expect(f.explanation).toMatch(/UTL-202511 .*Statement 11\/14/)
    expect([f.proposed, f.needs]).toEqual([null, expect.stringContaining('void the second on the Bills page')])
  })
  it('finds one bill saved under two spellings of a vendor', () => {
    expect(twice(bill('city', 'A-7', '2025-03-02', 9_900), bill('city2', 'a7', '2025-03-05', 9_900))).toEqual(['duplicate_bill 2025-03 9900'])
    expect(twice(bill('city', 'A-7', '2025-03-02', 9_900), bill('pipes', 'A-7', '2025-03-05', 9_900))).toEqual([])
  })
  it('leaves look-alikes alone', () => {
    const fee = (m: string, d: string) => bill('pm', `MGT-${m.replace('-', '')}`, d, 68_000)
    expect(twice(...MONTHS.map((m) => fee(m, `${m}-05`)))).toEqual([]) // a fixed fee every month
    expect(twice(...MONTHS.slice(0, 11).map((m) => fee(m, `${m}-05`)), fee('2025-12', '2025-11-30'))).toEqual([]) // next month's fee, billed early
    expect(twice(bill('pipes', 'INV-88', '2025-04-03', 15_000), bill('pipes', 'INV-89', '2025-04-03', 15_000))).toEqual([]) // two calls, one price
    expect(twice(...power(), bill('city', 'Meter B', '2025-11-14', 43_170, { place: 'other' }))).toEqual([]) // another building
    expect(twice(bill('pipes', 'INV-88', '2025-04-03', 15_000, { text: 'Suite 101' }), bill('pipes', 'Ticket 4', '2025-04-03', 15_000, { text: 'Suite 102' }))).toEqual([])
    const weekly = MONTHS.flatMap((m) => ['03', '10', '17', '24'].map((d) => bill('pipes', `W-${m}-${d}`, `${m}-${d}`, 9_000)))
    expect(twice(...weekly)).toEqual([])
    const second = bill('city', 'Statement 11/14', '2025-11-14', 43_170)
    expect(twice(...power(), second, bill('city', 'CR-1', '2025-11-20', 43_170, { kind: 'credit' }))).toEqual([]) // the vendor took it back
  })
})

describe('a monthly item missing', () => {
  it('does not take tenants whose payments share a memo for one payer', () => {
    // Three tenants pay 450.00 by wire at different times; together they skip February and March.
    const paid = MONTHS.filter((m) => !['2025-02', '2025-03'].includes(m)).map((m, i) => ({ id: `p${i}`, date: `${m}-07`, memo: 'Payment (wire)', dr: 'bank', cr: 'cam', cents: 45_000 }))
    expect(found(records({ tenant: new Map(paid.map((p) => [p.id, null])) }, paid))).toEqual([])
    expect(found(records({}, paid)).length).toBeGreaterThan(0) // what the memo alone would have said
  })
  it('asks for a vendor bill that did not come, but not for one paid late', () => {
    expect(found(records({ bills: power(['2025-06']) }))).toEqual([expect.stringMatching(/^missing_recurring 2025-06/)])
    const bills = power()
    const late = bills.map((b, i) => ({ id: `pay${i}`, date: i === 5 ? '2025-08-02' : `${MONTHS[i]}-28`, memo: 'Paid Sample City Utilities', dr: 'util', cr: 'bank', cents: b.total_cents }))
    const cash = { entities: [{ id: 'a', name: 'Sample Copper LLC', accounting_basis: 'cash' }], documents: late.map((p, i) => ({ entry_id: p.id, doc_type: 'bill_payment', doc_id: `bp${i}` })), payees: new Map(late.map((_, i) => [`bp${i}`, 'city'])) }
    expect(found(records({ ...cash, bills }, late))).toEqual([])
  })
  it('follows each lease: a charge skipped inside the term is asked about, a lease that ended is not', () => {
    const charges = (who: string, skip: string[]) => MONTHS.filter((m) => !skip.includes(m)).map((m) => ({ id: `${who}${m}`, date: `${m}-01`, memo: `Charge rent: Rent ${m}`, dr: 'ar', cr: 'rent', cents: 200_000 }))
    const run = (skip: string[], end: string) => {
      const [x, y] = [charges('x', skip), charges('y', [])]
      return found(records({ leases: [{ id: 'x', start_date: '2024-01-01', end_date: end }, { id: 'y', start_date: '2024-01-01', end_date: '2027-01-31' }], tenant: new Map([...x.map((e) => ({ e, lease_id: 'x' })), ...y.map((e) => ({ e, lease_id: 'y' }))].map(({ e, lease_id }) => [e.id, { lease_id, name: 'Acme' }])) }, [...x, ...y]))
    }
    expect(run(['2025-05'], '2027-01-31')).toEqual(['missing_recurring 2025-05 200000']) // the other tenant of the same name hides nothing
    expect(run(['2025-12'], '2025-11-30')).toEqual([])
  })
  it('waits for the bank statement before asking about an item that comes from it', () => {
    const fees = MONTHS.slice(0, 11).map((m, i) => ({ id: `f${i}`, date: `${m}-28`, memo: 'Bank service charge', dr: 'fee', cr: 'bank', cents: 1_800 }))
    const documents = fees.map((f) => ({ entry_id: f.id, doc_type: 'bank_item', doc_id: f.id }))
    expect(found(records({ documents }, fees))).toEqual(['missing_recurring 2025-12 1800'])
    expect(found(records({ documents, banked: new Set(MONTHS.slice(0, 11).map((m) => `a|${m}`)) }, fees))).toEqual([])
    expect(found(records({ documents, waiting: [{ entity_id: 'a', date: '2025-12-31', cents: -1_800, text: 'SERVICE CHARGE' }] }, fees))).toEqual([])
  })
  it('ignores entries that were voided', () => {
    const e = [{ id: 'bad', date: '2025-03-01', memo: 'Owner distribution', dr: 'util', cr: 'bank', cents: 500_000 }]
    expect(found(records({}, e))).toEqual(['distribution_as_expense 2025-03 500000'])
    expect(found(records({ undone: ['bad'] }, e))).toEqual([])
  })
})
