import { describe, expect, it } from 'vitest'
import { parseCsv } from '../../server/lib/gl-opening-balance'
import { boxLabel, build1099, cashByBox, csv1099, thresholds, type TaxBox, type TaxEntity, type TaxPaymentRow, type TaxVendor } from '../../server/lib/tax-1099'

const vendor = (id: string, over: Partial<TaxVendor> = {}): TaxVendor => ({ id, name: `Vendor ${id}`, legal_name: null, address: null, tax_classification: 'individual', is_attorney: false, tin_last4: '1234', w9_received_on: '2026-01-05', ...over })
const E: TaxEntity[] = [{ id: 'e1', name: 'Elm LLC', ledger_start_date: '2026-01-01' }, { id: 'e2', name: 'Oak LLC', ledger_start_date: '2026-01-01' }]
let n = 0
const paid = (vendor_id: string, cents: number, box: TaxBox = 'nec', over: Partial<TaxPaymentRow> = {}): TaxPaymentRow =>
  ({ payment_id: `p${++n}`, entity_id: 'e1', vendor_id, payment_date: '2026-06-01', method: 'check', amount_cents: cents, box, cents, ...over })
const statusOf = (rows: TaxPaymentRow[], v: TaxVendor, year = 2026) => build1099(year, rows, [v], E).rows.map((r) => r.status)

describe('limits by year (IRS)', () => {
  it('services and rents: $600 to 2025, $2,000 for 2026, $2,100 for 2027; attorney proceeds stay $600', () => {
    expect([2024, 2025, 2026, 2027].map((y) => thresholds(y).nec)).toEqual([60000, 60000, 200000, 210000])
    expect([2025, 2026, 2027, 2030].map((y) => thresholds(y).attorney_gross)).toEqual([60000, 60000, 60000, 60000])
    expect(thresholds(2026).rent).toBe(200000)
  })
  it('a later year uses the last published figure and says so', () => {
    expect(thresholds(2028)).toMatchObject({ nec: 210000, confirmed: false })
    expect(build1099(2028, [], [], []).warnings[0]).toMatch(/not published/)
  })
  it('exactly at the limit is reported; one cent under is not', () => {
    expect(statusOf([paid('a', 200000)], vendor('a'))).toEqual(['report'])
    expect(statusOf([paid('a', 150000), paid('a', 49999)], vendor('a'))).toEqual(['below'])
    expect(statusOf([paid('a', 60000, 'attorney_gross')], vendor('a', { is_attorney: true }))).toEqual(['report'])
    expect(statusOf([paid('a', 60000, 'nec', { payment_date: '2025-12-31' })], vendor('a'), 2025)).toEqual(['report'])
  })
  it('the box name follows the form revision', () => {
    expect(boxLabel('nec', 2025).box).toBe('1')
    expect(boxLabel('nec', 2026).box).toBe('1a')
  })
})

describe('who is reported', () => {
  it.each(['c_corp', 's_corp', 'llc_corp', 'exempt'])('%s is exempt, unless paid for legal services', (tax_classification) => {
    expect(statusOf([paid('a', 900000)], vendor('a', { tax_classification }))).toEqual(['exempt'])
    expect(statusOf([paid('a', 900000)], vendor('a', { tax_classification, is_attorney: true }))).toEqual(['report'])
    expect(statusOf([paid('a', 900000, 'rent')], vendor('a', { tax_classification, is_attorney: true }))).toEqual(['exempt'])
  })
  it('an unknown classification is not assumed exempt', () => {
    const t = build1099(2026, [paid('a', 900000)], [vendor('a', { tax_classification: null, w9_received_on: null, tin_last4: null })], E)
    expect(t.rows[0]).toMatchObject({ status: 'report', missing: ['W-9', 'taxpayer id digits', 'tax classification'] })
    expect(t.missing_w9).toEqual([{ vendor_id: 'a', vendor_name: 'Vendor a', missing: ['W-9', 'taxpayer id digits', 'tax classification'], paid_cents: 900000, report: true }])
  })
  it('card and payment-network payments are left out and shown apart', () => {
    const t = build1099(2026, [paid('a', 150000), paid('a', 100000, 'nec', { method: 'credit_card' }), paid('a', 7, 'nec', { method: 'payment_network' })], [vendor('a')], E)
    expect(t.rows).toMatchObject([{ amount_cents: 150000, status: 'below' }])
    expect(t.card).toMatchObject([{ amount_cents: 100007 }])
  })
  it('companies are separate payers, with a note when together they pass the limit', () => {
    const t = build1099(2026, [paid('a', 150000), paid('a', 150000, 'nec', { entity_id: 'e2' })], [vendor('a')], E)
    expect(t.rows.map((r) => r.status)).toEqual(['below', 'below'])
    expect(t.rows[0].notes[0]).toMatch(/all companies/)
  })
  it('lines with no box ask for one; "not reported" lines do not', () => {
    const t = build1099(2026, [paid('a', 5000, 'undecided'), paid('b', 5000, 'none')], [vendor('a'), vendor('b', { w9_received_on: null })], E)
    expect(t.rows.map((r) => r.status)).toEqual(['choose_box', 'not_reported'])
    expect(t.missing_w9).toEqual([])
  })
  it('refuses rows from another year, or that do not add up', () => {
    expect(() => build1099(2026, [paid('a', 5, 'nec', { payment_date: '2027-01-01' })], [vendor('a')], E)).toThrow(/not in 2026/)
    expect(() => build1099(2026, [paid('a', 5, 'nec', { cents: 4 })], [vendor('a')], E)).toThrow(/add up/)
  })
})

describe('credits', () => {
  it('a credit in another box never makes a payment report more than was paid', () => {
    expect([...cashByBox([{ box: 'nec', cents: 1000 }, { box: 'none', cents: -200 }])]).toEqual([['nec', 800]])
    expect([...cashByBox([{ box: 'nec', cents: 500 }, { box: 'none', cents: -500 }])]).toEqual([])
    expect([...cashByBox([{ box: 'nec', cents: -300 }])]).toEqual([['nec', -300]])
  })
  it('randomized: boxes add up to the cash, with no box over the cash or of the other sign', () => {
    let seed = 11
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const boxes: TaxBox[] = ['nec', 'rent', 'attorney_gross', 'none', 'undecided']
    for (let i = 0; i < 500; i++) {
      const rows = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => ({ box: boxes[Math.floor(rnd() * 5)], cents: Math.floor(rnd() * 2000) - 700 }))
      const cash = rows.reduce((s, r) => s + r.cents, 0)
      const out = [...cashByBox(rows).values()]
      expect(out.reduce((s, c) => s + c, 0)).toBe(cash)
      for (const c of out) expect(c * Math.sign(cash)).toBeGreaterThan(0)
    }
  })
})

it('CSV: quotes fields, neutralises formulas, keeps cents, lists card payments', () => {
  const t = build1099(2026, [paid('a', 200001), paid('a', 99, 'nec', { method: 'credit_card' })], [vendor('a', { name: '=SUM(A1), "Paving"', address: '1 Sample Way\nSampleton', tin_last4: '0043' })], E)
  const rows = parseCsv(csv1099(t))
  expect(rows[1].slice(1, 11)).toEqual(['Elm LLC', '\'=SUM(A1), "Paving"', '', '1 Sample Way\nSampleton', '1099-NEC', '1a', 'Services', '2000.01', '2000.00', 'At or over the limit'])
  expect(rows[1][13]).toBe('0043')
  expect(rows[2][8]).toBe('0.99')
  expect(new Set(rows.filter((r) => r.length > 1).map((r) => r.length))).toEqual(new Set([17]))
})

describe('a bill one company paid for another (26 CFR 1.6041-1(e))', () => {
  const rows = [paid('a', 150000), paid('a', 90000, 'nec', { entity_id: 'e2', payer_entity_id: 'e1' })]
  it('counts under the company that paid, or the one that owed, and says so', () => {
    expect(build1099(2026, rows, [vendor('a')], E, { affiliateBasis: 'paid' }).rows).toMatchObject([{ entity_id: 'e1', amount_cents: 240000, status: 'report', notes: ['Includes $900.00 paid for Oak LLC'] }])
    // the default until a person chooses
    expect(build1099(2026, rows, [vendor('a')], E)).toEqual(build1099(2026, rows, [vendor('a')], E, { affiliateBasis: 'owed' }))
    expect(build1099(2026, rows, [vendor('a')], E, { affiliateBasis: 'owed' }).rows).toMatchObject([
      { entity_id: 'e1', amount_cents: 150000, status: 'below' }, { entity_id: 'e2', amount_cents: 90000, status: 'below' }])
  })
  it('limits to one company on the same basis', () => {
    expect(build1099(2026, rows, [vendor('a')], E, { entityId: 'e2', affiliateBasis: 'paid' }).rows).toEqual([])
    expect(build1099(2026, rows, [vendor('a')], E, { entityId: 'e2', affiliateBasis: 'owed' }).rows).toHaveLength(1)
  })
  it('one company alone says what is counted under the other, so neither page looks complete without it', () => {
    const paidView = build1099(2026, rows, [vendor('a')], E, { entityId: 'e2', affiliateBasis: 'paid' })
    expect(paidView.warnings.join()).toContain('$900.00 of bills Oak LLC owed was paid by Elm LLC and is counted there, not here')
    expect(paidView.affiliates).toEqual({ basis: 'paid', any: true })
    expect(build1099(2026, rows, [vendor('a')], E, { entityId: 'e1', affiliateBasis: 'owed' }).warnings.join()).toContain('$900.00 Elm LLC paid was for bills of Oak LLC and is counted there, not here')
    expect(build1099(2026, [paid('a', 5)], [vendor('a')], E, { affiliateBasis: 'owed' }).affiliates).toEqual({ basis: 'owed', any: false })
  })
  it('counts every payment exactly once on either basis, whole or company by company', () => {
    let seed = 11; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    const many = Array.from({ length: 200 }, () => {
      const owes = rnd(2) ? 'e1' : 'e2'
      return paid('a', 1 + rnd(99_999), 'nec', { entity_id: owes, payer_entity_id: rnd(3) === 0 ? (owes === 'e1' ? 'e2' : 'e1') : null, method: rnd(4) === 0 ? 'credit_card' : 'ach' })
    })
    const all = many.reduce((s, r) => s + r.cents, 0)
    const total = (t: ReturnType<typeof build1099>) => t.rows.reduce((s, r) => s + r.amount_cents, 0) + t.card.reduce((s, r) => s + r.amount_cents, 0)
    for (const affiliateBasis of ['paid', 'owed'] as const) {
      expect(total(build1099(2026, many, [vendor('a')], E, { affiliateBasis }))).toBe(all)
      expect(['e1', 'e2'].reduce((s, entityId) => s + total(build1099(2026, many, [vendor('a')], E, { affiliateBasis, entityId })), 0)).toBe(all)
    }
  })
})
