import { describe, expect, it } from 'vitest'
import { compareRows, monthEnd, parseSignedCents, planCarryForward, planComparisonImport, addMonths } from '../../server/lib/compare'
import { centsText, monthsOfYear, pickMonth } from '../../src/pages/compare/compare-helpers'

const chart = ['a', 'b', 'c'].map((id, i) => ({ id, number: String(1000 * (i + 1)), qb_name: id.toUpperCase(), account_type: 'asset', is_active: true }))

describe('comparison helpers', () => {
  it('reads signed amounts exactly and refuses zero', () => {
    expect(['-20.00', '0.01', '1500'].map(parseSignedCents)).toEqual([-2000, 1, 150000])
    expect(['0', '-0.00', '1e3', '--5', '1.234', '1,000'].map(parseSignedCents)).toEqual([null, null, null, null, null, null])
  })
  it('knows month ends, leap years included', () => {
    expect([monthEnd('2024-02-01'), monthEnd('2025-02-01'), addMonths('2025-01-01', -1)]).toEqual(['2024-02-29', '2025-02-28', '2024-12-01'])
  })
  it('measures over-explained accounts too, and matches a direct sum on random rows', () => {
    expect(compareRows([{ account_id: 'a', ledger_cents: 5, qb_cents: 5, explained_cents: 3 }], chart).unexplained_cents).toBe(3)
    for (let k = 0; k < 200; k++) {
      const rows = chart.map((c, i) => ({ account_id: c.id, ledger_cents: (k * 7919 * (i + 1)) % 1001 - 500, qb_cents: String((k * 104729 * (i + 2)) % 997 - 400), explained_cents: (k * i * 31) % 50 }))
      expect(compareRows(rows, chart).unexplained_cents).toBe(rows.reduce((s, r) => s + Math.abs(Number(r.ledger_cents) - Number(r.qb_cents) - r.explained_cents), 0))
    }
  })
  it('refuses a row for an account outside the chart', () => {
    expect(() => compareRows([{ account_id: 'zz', ledger_cents: 1, qb_cents: 0, explained_cents: 0 }], chart)).toThrow(/not in this company's chart/)
  })
  it('does not carry an explanation whose difference changed or was never complete', () => {
    const row = (account_id: string, diff: number, explained: number) => ({ account_id, number: null, qb_name: '', account_type: 'asset', ledger_cents: diff, qb_cents: 0, difference_cents: diff, explained_cents: explained, unexplained_cents: diff - explained })
    const x = (account_id: string, amount_cents: number) => ({ id: account_id, account_id, amount_cents, document_name: 'doc', document_page: null, reason: 'a good reason' })
    const out = planCarryForward([row('a', 5, 5), row('b', 5, 4), row('c', 5, 5)], [x('a', 5), x('b', 4), x('c', 5)], [row('a', 5, 0), row('b', 5, 0), row('c', 6, 0)])
    expect(out.map((e) => e.account_id)).toEqual(['a'])
  })
  it('never mentions an opening balance in a monthly comparison', () => {
    const p = planComparisonImport('As of 12/31/2024\nAccount,Debit,Credit\nA,1.00,\nTOTAL,1.00,', chart, '2025-01-01', 'cash')
    expect(p.errors.length).toBeGreaterThan(0)
    expect([...p.errors, ...p.warnings].join(' ')).not.toMatch(/opening balance/)
  })
  it('opens on the month in the link, or the last month that ended', () => {
    expect(pickMonth('2026-03')).toBe('2026-03')
    expect(pickMonth('2026-13', new Date(2026, 0, 9))).toBe('2025-12')
    expect(monthsOfYear('2026', '2026-02')).toEqual(['2026-01', '2026-02'])
    expect([centsText(-5), centsText(123456)]).toEqual(['-0.05', '1234.56'])
  })
})
