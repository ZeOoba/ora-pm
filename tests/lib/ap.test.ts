import { describe, expect, it } from 'vitest'
import { AGING_BUCKETS, apConstraintMessage, BillSaveSchema, bucketOf, buildAging, parseSignedCents, PaymentSchema, VendorSchema, type AgingItem, type AgingRaw } from '../../server/lib/ap'

const U = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const line = (over: object = {}) => ({ account_id: U(1), amount: '100.00', ...over })
const bill = (over: object = {}) => ({ entity_id: U(2), vendor_id: U(3), bill_number: 'A-1', bill_date: '2026-03-01', lines: [line()], ...over })
const pay = (over: object = {}) => ({ entity_id: U(2), vendor_id: U(3), payment_date: '2026-03-01', method: 'ach', account_id: U(4), amount: '10.00', applications: [{ bill_id: U(5), amount: '10' }], ...over })

describe('amounts', () => {
  it.each([['1250.5', 125050], ['-3.07', -307], ['0', 0], ['-0', 0], ['999999999.99', 99_999_999_999]])('%s', (s, c) => expect(parseSignedCents(s)).toBe(c))
  it.each(['1,000', '1.005', '1e3', '--1', '', '1000000000.00', '$5'])('refuses %j', (s) => expect(parseSignedCents(s)).toBeNull())
})

describe('bill schema', () => {
  it('turns exact dollars into cents', () => {
    expect(BillSaveSchema.parse(bill({ lines: [line({ amount: '19.99' }), line({ amount: '-0.99' })] })).lines.map((l) => l.amount)).toEqual([1999, -99])
  })
  it.each([
    ['no lines', { lines: [] }], ['zero line', { lines: [line({ amount: '0' })] }], ['number amount', { lines: [line({ amount: 5 })] }],
    ['due before bill', { due_date: '2026-02-01' }], ['impossible date', { bill_date: '2026-02-30' }], ['no number', { bill_number: ' - ' }],
    ['property without type', { lines: [line({ property_id: U(9) })] }], ['shared without property', { lines: [line({ recoverable: true })] }],
    ['edit without version', { id: U(8) }], ['extra field', { status: 'approved' }],
  ])('refuses %s', (_n, over) => expect(BillSaveSchema.safeParse(bill(over)).success).toBe(false))
})

describe('payment schema', () => {
  it('accepts a payment, a refund and a credit applied', () => {
    expect(PaymentSchema.parse(pay()).amount).toBe(1000)
    expect(PaymentSchema.parse(pay({ amount: '-10.00' })).amount).toBe(-1000)
    expect(PaymentSchema.safeParse(pay({ amount: '0', method: 'credit', account_id: null })).success).toBe(true)
  })
  it.each([
    ['check without number', { method: 'check' }], ['no account', { account_id: null }], ['credit with money', { method: 'credit' }],
    ['same bill twice', { applications: [{ bill_id: U(5), amount: '5' }, { bill_id: U(5), amount: '5' }] }], ['negative application', { applications: [{ bill_id: U(5), amount: '-5' }] }],
  ])('refuses %s', (_n, over) => expect(PaymentSchema.safeParse(pay(over)).success).toBe(false))
})

describe('vendor schema', () => {
  it.each(['12-3456789', 'SSN 123-45-6789', '123456789'])('refuses a full taxpayer id in notes: %s', (notes) => expect(VendorSchema.safeParse({ name: 'Acme', notes }).success).toBe(false))
  it('accepts last four digits, phones and long account numbers', () => {
    expect(VendorSchema.safeParse({ name: 'Acme', tin_last4: '6789', notes: 'Customer 1234567890123', phone: '555-010-1234' }).success).toBe(true)
    expect(VendorSchema.safeParse({ name: 'Acme', tin_last4: '123456789' }).success).toBe(false)
  })
})

it('names known constraints and stays silent on others', () => {
  expect(apConstraintMessage({ message: 'duplicate key value violates unique constraint "bills_number_once"' })).toMatch(/already has a bill/)
  expect(apConstraintMessage({ message: 'violates check constraint "secret_table_check"' })).toBeNull()
})

describe('aged payables', () => {
  it.each([['2026-03-31', 'current'], ['2026-03-30', 'd1_30'], ['2026-03-01', 'd1_30'], ['2026-02-28', 'd31_60'], ['2026-01-30', 'd31_60'], ['2026-01-29', 'd61_90'], ['2025-12-31', 'd61_90'], ['2025-12-30', 'over_90']])(
    'due %s as of 2026-03-31 is %s', (due, b) => expect(bucketOf(due, '2026-03-31')).toBe(b))

  const raw = (items: AgingItem[], over: Partial<AgingRaw> = {}): AgingRaw => ({
    entity_id: U(2), entity_name: 'Elm LLC', basis: 'accrual', as_of: '2026-06-30', payable_account_id: U(1), items, other_entries: [],
    total_cents: items.reduce((s, i) => s + i.open_cents, 0), ledger_cents: items.reduce((s, i) => s + i.open_cents, 0), ...over,
  })
  it('randomized: buckets and vendors add up like a plain day count', () => {
    let seed = 7
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let t = 0; t < 40; t++) {
      const items: AgingItem[] = Array.from({ length: 1 + Math.floor(rnd() * 40) }, (_, i) => ({
        bill_id: U(i), vendor_id: U(Math.floor(rnd() * 5)), vendor_name: 'V', kind: 'bill', bill_number: `${i}`, bill_date: '2026-01-01',
        due_date: new Date(Date.UTC(2026, 5, 30) - Math.floor(rnd() * 200 - 40) * 86_400_000).toISOString().slice(0, 10), open_cents: Math.floor(rnd() * 1e6) - 2e5,
      }))
      const a = buildAging(raw(items))
      const limits = [0, 30, 60, 90, Infinity]
      AGING_BUCKETS.forEach((b, k) => {
        const want = items.filter((i) => {
          const late = (Date.UTC(2026, 5, 30) - Date.parse(i.due_date)) / 86_400_000
          return late <= limits[k] && (k === 0 || late > limits[k - 1])
        }).reduce((s, i) => s + i.open_cents, 0)
        expect(a.buckets[b]).toBe(want)
      })
      expect(a.vendors.reduce((s, v) => s + v.total_cents, 0)).toBe(a.total_cents)
      expect(a.tie).toBe('ties')
    }
  })
  it('says when it does not tie, and when there is nothing to tie', () => {
    const i: AgingItem = { bill_id: U(1), vendor_id: U(1), vendor_name: 'V', kind: 'bill', bill_number: '1', bill_date: '2026-01-01', due_date: '2026-01-01', open_cents: 500 }
    expect(buildAging(raw([i], { ledger_cents: 499 }))).toMatchObject({ tie: 'differs', difference_cents: 1 })
    expect(buildAging(raw([i], { basis: 'cash', ledger_cents: 0 }))).toMatchObject({ tie: 'cash', difference_cents: null })
    expect(buildAging(raw([i], { ledger_cents: null }))).toMatchObject({ tie: 'no_account' })
    expect(() => buildAging(raw([i], { total_cents: 501 }))).toThrow(/add up/)
  })
})
