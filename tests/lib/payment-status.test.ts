// Every TypeScript rule that asks whether a payment counts, against a returned check (0051).
import { describe, expect, it } from 'vitest'
import { matchBank } from '../../server/lib/bank-match'
import { buildCashActivity, buildCashFlow } from '../../server/lib/financial-report'
import { planCashArRun } from '../../server/lib/gl-ar-cash-posting'
import { planArRun, type ArPayment } from '../../server/lib/gl-ar-posting'
import { paymentCounts, paymentCountsOn, returnDate } from '../../server/lib/payment-status'
import { buildStatement, classifyPayment, lineEffectCents } from '../../server/lib/statement'
import { renderStatementEmail } from '../../server/lib/statement-render'

const roles = { ar: 'x', undeposited_funds: 'x', prepaid_rent: 'x', rent: 'x', security_deposit: 'x' }
const check = (over: Partial<ArPayment> = {}): ArPayment => ({ id: 'p1', lease_id: 'l1', payment_date: '2026-06-10', amount: '100.00', method: 'check', stripe_status: 'returned', status_changed_at: '2026-09-01T12:00:00Z', returned_on: '2026-06-20', ...over })
const base = { startDate: '2026-05-01', through: '2026-08-31', charges: [], tieoutItems: [], roles }
const brief = (items: { kind: string; date: string }[]) => items.map((i) => `${i.kind} ${i.date}`)

describe('the rule', () => {
  it('a manual payment counts until its return; an online one only while succeeded', () => {
    for (const method of ['check', 'wire', 'other']) {
      expect(paymentCounts({ method, stripe_status: null })).toBe(true)
      expect(paymentCounts({ method, stripe_status: 'returned' })).toBe(false)
      expect(['2026-06-19', '2026-06-20'].map((d) => paymentCountsOn({ method, stripe_status: 'returned', returned_on: '2026-06-20' }, d))).toEqual([true, false])
    }
    for (const s of ['pending', 'failed', 'returned', 'disputed', null]) expect(paymentCountsOn({ method: 'ach_stripe', stripe_status: s, returned_on: null }, '2020-01-01')).toBe(false)
    expect(paymentCounts({ method: 'ach_stripe', stripe_status: 'succeeded' })).toBe(true)
    expect(paymentCounts({ method: 'cash', stripe_status: null })).toBe(false)
  })
  it('a returned check without its date fails closed', () => {
    expect(() => returnDate({ id: 'p', method: 'check', stripe_status: 'returned', returned_on: null })).toThrow('returned_on')
    expect(returnDate({ id: 'p', method: 'ach_stripe', stripe_status: 'returned' })).toBeNull()
  })
})

describe('both posting planners', () => {
  const accrual = (p: ArPayment, over: object = {}) => planArRun({ ...base, payments: [p], postings: [], ...over })
  const cash = (p: ArPayment, over: object = {}) => planCashArRun({ ...base, payments: [p], events: [], ...over })
  it('post the payment and its return, each on its own day, when neither has posted', () => {
    expect(brief(accrual(check()).items)).toEqual(['payment 2026-06-10', 'payment_return 2026-06-20'])
    expect(brief(cash(check()).items)).toEqual(['payment 2026-06-10', 'payment_return 2026-06-20'])
    expect(accrual(check()).by_role).toEqual({ undeposited_funds: 0, ar: 0 })
    expect(brief(accrual(check({ returned_on: '2026-06-10' })).items)).toEqual(['payment 2026-06-10', 'payment_return 2026-06-10'])
  })
  it('post only the return when the payment is already in the books, and nothing twice', () => {
    const posted = [{ kind: 'payment' as const, source_id: 'p1' }]
    expect(brief(accrual(check(), { postings: posted }).items)).toEqual(['payment_return 2026-06-20'])
    expect(accrual(check(), { postings: [...posted, { kind: 'payment_return' as const, source_id: 'p1' }] }).items).toEqual([])
    const ev = { kind: 'payment' as const, source_id: 'p1', lease_id: 'l1', event_date: '2026-06-10', alloc_date: '2026-06-10' }
    expect(brief(cash(check(), { events: [ev] }).items)).toEqual(['payment_return 2026-06-20'])
    expect(cash(check(), { events: [ev, { ...ev, kind: 'payment_return' as const, event_date: '2026-06-20', alloc_date: '2026-06-20' }] }).items).toEqual([])
  })
  it('move to the next open month when theirs is locked, and wait when the return is after the run', () => {
    const lockedMonths = ['2026-06-01']
    expect(brief(accrual(check(), { lockedMonths }).items)).toEqual(['payment 2026-07-01', 'payment_return 2026-07-01'])
    expect(brief(cash(check(), { lockedMonths }).items)).toEqual(['payment 2026-07-01', 'payment_return 2026-07-01'])
    expect(brief(accrual(check({ returned_on: '2026-07-02' }), { through: '2026-06-30' }).items)).toEqual(['payment 2026-06-10'])
    expect(brief(cash(check({ returned_on: '2026-07-02' }), { through: '2026-06-30' }).items)).toEqual(['payment 2026-06-10'])
  })
  it('before the ledger start: one return when the tie-out counted it, nothing when it was already back', () => {
    const pre = check({ payment_date: '2026-04-20', returned_on: '2026-05-04' })
    const item = (counted: boolean) => ({ tieoutItems: [{ kind: 'payment' as const, source_id: 'p1', counted }] })
    expect(brief(accrual(pre, item(true)).items)).toEqual(['payment_return_pre 2026-05-04'])
    expect(brief(cash(pre, item(true)).items)).toEqual(['payment_return 2026-05-04'])
    expect(accrual(pre, item(false))).toMatchObject({ items: [], attention: [] })
    expect(cash(pre, item(false))).toMatchObject({ items: [], attention: [] })
  })
  it('an online payment behaves as before: a failed one that never posted posts nothing', () => {
    const ach = check({ method: 'ach_stripe', returned_on: null })
    expect(accrual(ach).items).toEqual([])
    expect(cash(ach).items).toEqual([])
    expect(brief(accrual(ach, { postings: [{ kind: 'payment', source_id: 'p1' }], through: '2026-09-30' }).items)).toEqual(['payment_return 2026-09-01'])
  })
})

describe('statement', () => {
  const p = { id: 'p1', payment_date: '2026-06-10', method: 'check', stripe_status: 'returned', returned_on: '2026-07-02', check_number: '12', amountCents: 10000 }
  const c = { id: 'c1', charge_date: '2026-06-01', due_date: '2026-06-01', type: 'rent', description: null, amountCents: 10000 }
  const st = (start: string, end: string) => buildStatement({ charges: [c], payments: [p], start, end })
  it('June keeps the payment, July shows the return, August only the balance', () => {
    expect(classifyPayment(p)).toBe('returned')
    expect(classifyPayment({ method: 'ach_stripe', stripe_status: 'returned' })).toBe('excluded')
    expect(st('2026-06-01', '2026-06-30')).toMatchObject({ paymentsCents: 10000, returnsCents: 0, closingCents: 0 })
    const july = st('2026-07-01', '2026-07-31')
    expect(july).toMatchObject({ openingCents: 0, returnsCents: 10000, closingCents: 10000, lines: [{ kind: 'payment_return', date: '2026-07-02', label: 'Returned by the bank — check #12' }] })
    expect(lineEffectCents(july.lines[0])).toBe(10000)
    expect(july.aging.d31_60 + july.aging.d1_30 + july.aging.current).toBe(10000)
    expect(st('2026-08-01', '2026-08-31')).toMatchObject({ openingCents: 10000, returnsCents: 0, closingCents: 10000, lines: [] })
    const mail = (s: ReturnType<typeof st>) => renderStatementEmail(s, { leaseId: 'l', tenantName: 'T', contactName: null, propertyName: 'P', propertyAddress: 'A', suite: '1', entityLlc: 'Sample LLC' }).html
    expect(mail(july)).toContain('Payments returned by the bank')
    expect(mail(st('2026-06-01', '2026-06-30'))).not.toContain('returned by the bank')
  })
})

describe('cash reports', () => {
  const p = { id: 'p1', lease_id: 'l1', payment_date: '2026-06-10', method: 'check', stripe_status: 'returned', returned_on: '2026-07-02', amount: '100.00', check_number: null, notes: null }
  const meta = new Map([['l1', { tenant_name: 'T', property_id: 'x', property_name: 'P', suite: '1' }]])
  it('money in on its day, out on the return day, nothing over both', () => {
    const flow = (from: string, to: string) => buildCashFlow([p], [], { from, to }).total_cash_in
    expect([flow('2026-06-01', '2026-06-30'), flow('2026-07-01', '2026-07-31'), flow('2026-06-01', '2026-07-31'), flow('2026-08-01', '2026-08-31')]).toEqual([100, -100, 0, 0])
    const both = buildCashActivity([p], [], meta, { from: '2026-06-01', to: '2026-07-31' })
    expect(both.rows.map((r) => [r.id, r.date, r.amount, r.running_net])).toEqual([['p1:returned', '2026-07-02', -100, 0], ['p1', '2026-06-10', 100, 100]])
    expect(both.totals).toMatchObject({ cash_in: 0, net: 0 })
    expect(() => buildCashFlow([{ ...p, returned_on: null }], [], { from: '2026-06-01', to: '2026-06-30' })).toThrow('returned_on')
  })
})

it('the bank hint names the action, not the old workaround', () => {
  const { hints } = matchBank([{ id: 'b', posted_date: '2026-07-02', amount_cents: -10000, description: 'RETURNED ITEM', check_number: null }], [])
  expect(hints.b).toContain('"A tenant payment came back"')
  expect(hints.b).not.toContain('"other" charge')
})
