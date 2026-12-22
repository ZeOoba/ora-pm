import { describe, expect, it } from 'vitest'
import { accountChoices, centsOf, cleanAmount, linkTarget, tieMessage, toAmount, whatLabel } from '../../src/pages/deposits/deposit-helpers'
import { percentText, percentTotal, whoOwes } from '../../src/pages/owner-funds/owner-helpers'

describe('deposit helpers', () => {
  it.each([['1,250.00', '1250.00'], ['$ 40', '40'], ['12,345,678.9', '12345678.9'], ['.50', null], ['0', null], ['0.00', null], ['12,50', null], ['-5', null], ['1.001', null], ['1e3', null], ['', null]])('cleanAmount %s', (i, o) => expect(cleanAmount(i)).toBe(o))
  it('cents and back are exact', () => {
    for (const c of [1, 10, 99, 100, 123456789]) expect(centsOf(toAmount(c))).toBe(c)
    expect(centsOf('0.29')).toBe(29)
  })
  it('names every movement, voids included', () => {
    expect(whatLabel('void_refunded')).toBe('Void: refunded')
    expect(whatLabel('billed_cash_payment')).toBe('Paid by the tenant')
  })
  it('says what to do about a difference', () => {
    const t = { ledger_cents: 500, register_cents: 0, difference_cents: 500 }
    expect(tieMessage(t, { ledger_cents: 500, listed: false })).toMatch(/Enter which leases/)
    expect(tieMessage(t, { ledger_cents: 0, listed: false })).toMatch(/hand-made/)
    expect(tieMessage({ ...t, difference_cents: 0 }, { ledger_cents: 500, listed: true })).toMatch(/equal/)
  })
  it('offers active accounts of the right type, in the order asked', () => {
    const a = (id: string, account_type: string, is_active = true) => ({ id, number: null, qb_name: id, account_type, qb_account_type: null, is_active })
    expect(accountChoices([a('liab', 'liability'), a('old', 'asset', false), a('bank', 'asset'), a('rent', 'income')], ['asset', 'liability']).map((x) => x.id)).toEqual(['bank', 'liab'])
  })
})

describe('linkTarget (month-end close links)', () => {
  const E = '4e000000-0000-4000-8000-000000000001'
  const t = (q: string) => linkTarget(new URLSearchParams(q), '2026-12-22')
  it('opens the company at that month end, never past today', () => {
    expect(t(`entity=${E}&month=2026-11`)).toEqual({ entityId: E, asOf: '2026-11-30' })
    expect(t(`entity=${E}&month=2024-02`).asOf).toBe('2024-02-29')
    expect(t(`entity=${E}&month=2026-12`).asOf).toBe('2026-12-22')
  })
  it('ignores anything malformed', () => {
    expect(t('entity=x&month=2026-13')).toEqual({ entityId: '', asOf: '2026-12-22' })
    expect(t('')).toEqual({ entityId: '', asOf: '2026-12-22' })
  })
})

describe('owner helpers', () => {
  it('totals percentages exactly', () => {
    expect(percentTotal(['33.333333', '33.333333', '33.333334'])).toBe(100_000_000)
    expect(percentTotal(['50', 'x'])).toBeNull()
    expect(percentText(33_333_334)).toBe('33.333334')
    expect(percentText(100_000_000)).toBe('100')
  })
  it('says who owes whom', () => {
    expect(whoOwes(5, 'A', 'B')).toBe('B owes A')
    expect(whoOwes(-5, 'A', 'B')).toBe('A owes B')
  })
})
