import { describe, expect, it } from 'vitest'
import { returnedInGrace, type GracePayment } from '../../server/lib/return-grace'

const CUTOFF = '2026-06-01' // a return dated after this is inside the window
let n = 0
const pay = (payment_date: string, amount: number | string, over: Partial<GracePayment> = {}): GracePayment =>
  ({ id: `p${++n}`, lease_id: 'A', payment_date, amount, method: 'check', stripe_status: null, returned_on: null, ...over })
const bounced = (payment_date: string, returned_on: string, amount: number | string, over: Partial<GracePayment> = {}) =>
  pay(payment_date, amount, { stripe_status: 'returned', returned_on, ...over })
const cents = (rows: GracePayment[], cutoff = CUTOFF) => returnedInGrace(rows, cutoff).get('A') ?? 0

describe('returnedInGrace', () => {
  it('counts a return dated after the cutoff, not one on it', () => {
    expect(cents([bounced('2026-05-01', '2026-06-02', '1000.10')])).toBe(100010)
    expect(cents([bounced('2026-05-01', '2026-06-01', 1000)])).toBe(0)
  })
  it('money received before the return does not reduce it; money received that day or later does', () => {
    const x = bounced('2026-05-01', '2026-06-10', 1000)
    expect(cents([x, pay('2026-06-09', 1000)])).toBe(100000)
    expect(cents([x, pay('2026-06-10', 400)])).toBe(60000)
    expect(cents([x, pay('2026-06-20', 1035)])).toBe(0)
  })
  it('counts an online payment received since only when it succeeded', () => {
    const x = bounced('2026-05-01', '2026-06-10', 1000)
    const ach = (stripe_status: string) => cents([x, pay('2026-06-12', 1000, { method: 'ach_stripe', stripe_status })])
    expect([ach('succeeded'), ach('processing'), ach('returned')]).toEqual([0, 100000, 100000])
  })
  it('a replacement that is returned too leaves the amount open once, from its own return date', () => {
    const rows = [bounced('2026-05-01', '2026-05-20', 1000), bounced('2026-05-25', '2026-06-05', 1000)]
    expect(cents(rows)).toBe(100000)
    expect(cents(rows, '2026-05-01')).toBe(100000)
  })
  it('two checks received and returned the same day do not pay for each other', () => {
    expect(cents([bounced('2026-06-10', '2026-06-10', 100), bounced('2026-06-10', '2026-06-10', 200)])).toBe(30000)
    expect(cents([bounced('2026-06-10', '2026-06-10', 100), pay('2026-06-10', 100)])).toBe(0)
  })
  it('a payment since an older, expired return pays that one first', () => {
    expect(cents([bounced('2026-04-01', '2026-04-10', 500), bounced('2026-04-05', '2026-06-10', 700), pay('2026-06-12', 500)])).toBe(70000)
  })
  it('keeps leases apart', () => {
    const m = returnedInGrace([bounced('2026-05-01', '2026-06-10', 10), pay('2026-06-12', 10, { lease_id: 'B' })], CUTOFF)
    expect([...m]).toEqual([['A', 1000]])
  })
  it('refuses an amount or a return date it cannot read', () => {
    expect(() => cents([bounced('2026-05-01', '2026-06-10', '10.001')])).toThrow(/malformed amount/)
    expect(() => cents([pay('2026-05-01', 'x')])).toThrow(/malformed amount/)
    expect(() => cents([pay('2026-05-01', 10, { stripe_status: 'returned' })])).toThrow(/returned_on/)
  })

  it('random histories: matches a day-by-day count of single dollars, and never makes a tenant worse off', () => {
    let seed = 7
    const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k
    const date = (d: number) => new Date(Date.UTC(2026, 4, 1 + d)).toISOString().slice(0, 10)
    for (let t = 0; t < 1500; t++) {
      // Distinct dates, so that the order needs no tie rule here.
      const days = Array.from({ length: 40 }, (_, i) => i).sort(() => rnd(3) - 1)
      const rows = Array.from({ length: 1 + rnd(6) }, () => {
        const a = days.pop()!, b = days.pop()!, amount = 1 + rnd(6)
        return rnd(2) ? bounced(date(Math.min(a, b)), date(Math.max(a, b)), amount) : pay(date(a), amount)
      })
      const cutoff = date(rnd(40))
      let dollars: string[] = [] // one entry per bounced dollar still open: its return date
      for (let d = 0; d < 40; d++) {
        for (const r of rows) {
          if (r.returned_on === date(d)) dollars = [...dollars, ...Array<string>(Number(r.amount)).fill(date(d))]
          if (r.payment_date === date(d)) dollars = dollars.slice(Number(r.amount))
        }
      }
      const got = cents(rows, cutoff)
      expect(got).toBe(100 * dollars.filter((d) => d > cutoff).length)
      // One more payment lowers the protected amount by at most itself, and the balance by exactly itself, so it
      // can never be what makes the lease overdue.
      const more = 1 + rnd(6)
      const after = cents([...rows, pay(date(41), more)], cutoff)
      expect(got - after).toBeGreaterThanOrEqual(0)
      expect(got - after).toBeLessThanOrEqual(more * 100)
    }
  })
  it('random histories: never a fee that aging each dollar of rent on its own would not charge', () => {
    // Independent model: rent dollars in due order, payments cover the oldest, and a dollar a return uncovers is dated by it.
    let seed = 11
    const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k
    const date = (d: number) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10)
    const TODAY = 40, cutoff = TODAY - 10
    let fees = 0
    for (let t = 0; t < 5000; t++) {
      const rent = Array.from({ length: 1 + rnd(5) }, () => Array<number>(1 + rnd(4)).fill(rnd(TODAY + 3))).flat().sort((a, b) => a - b)
      const checks = Array.from({ length: 1 + rnd(5) }, () => { const on = rnd(TODAY); return { on, amount: 1 + rnd(5), back: rnd(2) ? on + rnd(TODAY + 1 - on) : null } })
      const uncovered = rent.map(() => -1)
      let paid = 0
      const giveBack = (c: { amount: number }, d: number) => { uncovered.fill(d, Math.max(0, paid - c.amount), Math.max(0, paid)); paid -= c.amount }
      for (let d = 0; d <= TODAY; d++) {
        for (const c of checks) if (c.back === d && c.on < d) giveBack(c, d)
        for (const c of checks) if (c.back === d && c.on === d) paid += c.amount
        for (const c of checks) if (c.back === d && c.on === d) giveBack(c, d)
        for (const c of checks) if (c.back !== d && c.on === d) paid += c.amount
      }
      const due = rent.filter((d, i) => i >= paid && d <= cutoff && uncovered[i] <= cutoff).length
      const kept = cents(checks.map((c) => (c.back === null ? pay(date(c.on), c.amount) : bounced(date(c.on), date(c.back), c.amount))), date(cutoff)) / 100
      const overdue = rent.length - paid - rent.filter((d) => d > cutoff).length - kept // the job's own sum
      if (overdue > 0) { fees++; expect(due).toBeGreaterThan(0) }
    }
    expect(fees).toBeGreaterThan(1000)
  })
})
