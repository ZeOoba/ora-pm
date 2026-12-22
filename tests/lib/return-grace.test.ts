import { describe, expect, it } from 'vitest'
import { returnedInGrace, type GraceCharge, type GracePayment, type StatusChange } from '../../server/lib/return-grace'

const CUTOFF = '2026-06-01' // a return dated after this is inside the window
let n = 0
const pay = (payment_date: string, amount: number | string, over: Partial<GracePayment> = {}): GracePayment =>
  ({ id: `p${++n}`, lease_id: 'A', payment_date, amount, method: 'check', stripe_status: null, returned_on: null, ...over })
const bounced = (payment_date: string, returned_on: string, amount: number | string, over: Partial<GracePayment> = {}) =>
  pay(payment_date, amount, { stripe_status: 'returned', returned_on, ...over })
type WithHistory = GracePayment & { history?: StatusChange[] }
const rent = (due_date: string, amount: number | string, lease_id = 'A'): GraceCharge => ({ lease_id, due_date, amount })
/** Unless a test says what was charged, there is always more old rent than money, so every payment paid some of it. */
const PLENTY = [rent('2020-01-01', 1_000_000)]
const cents = (rows: WithHistory[], cutoff = CUTOFF, charges = PLENTY) => returnedInGrace(rows, charges, cutoff, rows.flatMap((r) => r.history ?? [])).get('A') ?? 0
/** An online payment whose history is the given statuses, each on a Central day; its current status is the last. */
const ach = (payment_date: string, amount: number, ...changes: [string, string][]): WithHistory => {
  const p = pay(payment_date, amount, { method: 'ach_stripe', stripe_status: changes[changes.length - 1][0] })
  return { ...p, history: changes.map(([stripe_status, on]) => ({ id: ++n, payment_id: p.id, stripe_status, changed_at: `${on}T18:00:00+00:00` })) }
}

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
    const since = (status: string) => cents([x, ach('2026-06-12', 1000, ['processing', '2026-06-12'], [status, '2026-06-12'])])
    expect([since('succeeded'), since('processing'), since('returned')]).toEqual([0, 100000, 100000])
  })
  describe('a replacement that is returned too: what it had paid keeps the first return date', () => {
    /** What is protected at each cutoff. */
    const at = (rows: WithHistory[], ...cutoffs: string[]) => cutoffs.map((c) => cents(rows, c) / 100)
    const first = bounced('2026-05-01', '2026-05-20', 1000)

    it('the same amount, once', () => {
      expect(at([first, bounced('2026-05-25', '2026-06-05', 1000)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
    })
    it('five bounces 29 days apart: protected for 30 days after the first, never again', () => {
      const plus = (d: number) => new Date(Date.UTC(2026, 0, 10 + d)).toISOString().slice(0, 10)
      const all = [0, 29, 58, 87, 116].map((d) => bounced(plus(d - 5), plus(d), 1000))
      for (let k = 1; k <= 5; k++) expect(at(all.slice(0, k), plus(-1), plus(0), plus(29 * k - 30))).toEqual([1000, 0, k === 1 ? 1000 : 0])
    })
    it('it covered two bounces with different dates: each part goes back to its own', () => {
      const rows = [first, bounced('2026-05-02', '2026-05-28', 700), bounced('2026-05-30', '2026-06-10', 1700)]
      expect(at(rows, '2026-05-19', '2026-05-20', '2026-05-27', '2026-05-28')).toEqual([1700, 700, 700, 0])
    })
    it('it covered part: that part and the rest keep the date', () => {
      expect(at([first, bounced('2026-05-25', '2026-06-05', 400)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
    })
    it('it was larger: only the part that had paid something else has its own window', () => {
      const rows = [first, bounced('2026-05-25', '2026-06-05', 1500)]
      expect(at(rows, '2026-05-19', '2026-05-20', '2026-06-04', '2026-06-05')).toEqual([1500, 500, 500, 0])
      // ... and that part keeps that date when the next replacement bounces.
      expect(at([...rows, bounced('2026-06-07', '2026-07-01', 1500)], '2026-05-19', '2026-05-20', '2026-06-04', '2026-06-05')).toEqual([1500, 500, 500, 0])
    })
    it('received on the day of the return, or received and returned on it', () => {
      expect(at([first, bounced('2026-05-20', '2026-06-05', 1000)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
      expect(at([first, bounced('2026-05-20', '2026-05-20', 1000)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
      expect(at([first, bounced('2026-05-25', '2026-05-25', 1000)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
    })
    it('check, then online, then check', () => {
      const online = ach('2026-05-22', 1000, ['processing', '2026-05-22'], ['succeeded', '2026-05-26'], ['disputed', '2026-06-01'], ['failed', '2026-06-09'])
      expect(at([first, online, bounced('2026-06-02', '2026-06-20', 1000)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
    })
    it('an online replacement whose dispute was won still pays it', () => {
      expect(at([first, ach('2026-05-22', 1000, ['succeeded', '2026-05-26'], ['disputed', '2026-06-01'], ['succeeded', '2026-06-09'])], '2026-05-19')).toEqual([0])
    })
    it('paid again for good, then next month\'s check bounces: its own window', () => {
      expect(at([first, pay('2026-05-25', 1000), bounced('2026-06-01', '2026-06-05', 1000)], '2026-06-04', '2026-06-05')).toEqual([1000, 0])
    })
    it('next month\'s check while this month\'s is still open pays the old debt first, so it keeps the old date', () => {
      expect(at([first, bounced('2026-06-01', '2026-06-05', 1000)], '2026-05-19', '2026-05-20')).toEqual([1000, 0])
    })
    it('a later good payment pays the earliest date first, also after dates were put back', () => {
      const rows = [first, bounced('2026-05-02', '2026-05-28', 700), bounced('2026-05-29', '2026-06-10', 1000), pay('2026-06-11', 1000)]
      expect(at(rows, '2026-05-19', '2026-05-27', '2026-05-28')).toEqual([700, 700, 0])
    })
  })
  describe('one window for each cent of rent, whatever is handed in for it', () => {
    const plus = (d: number) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10)
    const owed = [rent(plus(0), 1000)]
    /** Protected on each day from 0 to 400, as the job would have seen it that day. */
    const days = (rows: GracePayment[], charges = owed) => Array.from({ length: 400 }, (_, today) => cents(rows.filter((p) => p.payment_date <= plus(today))
      .map((p) => (p.returned_on && p.returned_on > plus(today) ? { ...p, stripe_status: null, returned_on: null } : p)), plus(today - 30), charges.filter((c) => c.due_date <= plus(today))) / 100)
    const from = (list: number[]) => list.flatMap((v, i) => (v ? [i] : []))
    const window = Array.from({ length: 30 }, (_, i) => 40 + i)

    it('ever larger checks', () => {
      expect(from(days([0, 1, 2, 3, 4, 5].map((k) => bounced(plus(35 + 29 * k), plus(40 + 29 * k), 1000 * (k + 1)))))).toEqual(window.filter((d) => ![64, 65, 66, 67, 68].includes(d)))
    })
    it('two spare checks always on their way', () => {
      const rows = Array.from({ length: 12 }, (_, k) => [bounced(plus(35 + 25 * k), plus(40 + 25 * k), 1000), bounced(plus(36 + 25 * k), plus(60 + 25 * k), 1000), bounced(plus(37 + 25 * k), plus(61 + 25 * k), 1000)]).flat()
      expect(from(days(rows)).filter((d) => d < 40 || d >= 70)).toEqual([])
    })
    it('a replacement handed in before the return date', () => {
      const rows = [bounced(plus(35), plus(40), 1000), bounced(plus(39), plus(60), 1000)]
      expect(from(days(rows))).toEqual(window.filter((d) => d >= 60)) // from day 40 to 59 the second check had paid it
    })
    it('a returned overpayment uses up no window of rent billed later', () => {
      const charges = [...owed, rent(plus(50), 500)]
      const rows = [bounced(plus(35), plus(40), 1500), pay(plus(41), 1000), bounced(plus(52), plus(100), 500)]
      expect(from(days(rows, charges))).toEqual([40, ...Array.from({ length: 30 }, (_, i) => 100 + i)])
    })
    it('rent paid early: a return before its due date uses up nothing, one after it does', () => {
      const may = [rent(plus(30), 1000)]
      expect(from(days([bounced(plus(27), plus(29), 1000), bounced(plus(32), plus(70), 1000)], may))).toEqual(Array.from({ length: 30 }, (_, i) => 70 + i))
      expect(from(days([bounced(plus(27), plus(45), 1000), bounced(plus(46), plus(90), 1000)], may))).toEqual([])
    })
  })
  it('two checks received and returned the same day do not pay for each other', () => {
    expect(cents([bounced('2026-06-10', '2026-06-10', 100), bounced('2026-06-10', '2026-06-10', 200)])).toBe(30000)
    expect(cents([bounced('2026-06-10', '2026-06-10', 100), pay('2026-06-10', 100)])).toBe(0)
  })
  it('a payment since an older, expired return pays that one first', () => {
    expect(cents([bounced('2026-04-01', '2026-04-10', 500), bounced('2026-04-05', '2026-06-10', 700), pay('2026-06-12', 500)])).toBe(70000)
  })
  it('keeps leases apart', () => {
    const m = returnedInGrace([bounced('2026-05-01', '2026-06-10', 10), pay('2026-06-12', 10, { lease_id: 'B' })], [...PLENTY, rent('2020-01-01', 10, 'B')], CUTOFF)
    expect([...m]).toEqual([['A', 1000]])
  })
  it('an online payment: from the first change after it last cleared, and only if it cleared', () => {
    const a = (...c: [string, string][]) => cents([ach('2026-05-01', 10, ['processing', '2026-05-01'], ...c)])
    const ok: [string, string] = ['succeeded', '2026-05-05']
    expect(a(ok, ['returned', '2026-06-02'])).toBe(1000)
    expect(a(ok, ['returned', '2026-06-01'])).toBe(0)
    expect(a(['returned', '2026-06-10'])).toBe(0)
    expect(a(ok, ['disputed', '2026-05-30'], ['failed', '2026-06-10'])).toBe(0)
    expect(a(ok, ['disputed', '2026-06-05'], ['failed', '2026-06-10'])).toBe(1000)
    expect(a(ok, ['disputed', '2026-06-05'], ['succeeded', '2026-06-10'])).toBe(0)
    expect(a(ok, ['disputed', '2026-05-10'], ['succeeded', '2026-05-20'], ['returned', '2026-06-10'])).toBe(1000)
  })
  it('an online payment: history in any order of rows; money already back when the history was read; no history at all', () => {
    const p = ach('2026-05-01', 10, ['succeeded', '2026-05-05'], ['disputed', '2026-06-05'])
    expect(cents([{ ...p, history: [...p.history!].reverse() }])).toBe(1000)
    const won = ach('2026-06-12', 10, ['succeeded', '2026-06-12'], ['disputed', '2026-06-13'], ['succeeded', '2026-06-14'])
    expect(cents([bounced('2026-05-01', '2026-06-10', 10), { ...won, stripe_status: 'disputed' }])).toBe(0)
    expect(() => cents([{ ...p, history: [] }])).toThrow(/no status history/)
    expect(() => cents([{ ...p, history: p.history!.map((h) => ({ ...h, changed_at: '-infinity' })) }])).toThrow()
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
        const from = date(Math.min(a, b)), to = date(Math.max(a, b))
        // The same payment by check or online, and online ones that never counted.
        const what = rnd(6)
        if (what === 0) return { row: ach(from, amount, ['processing', from], ['failed', to]), got: null, back: null }
        const won: [string, string][] = rnd(2) ? [['disputed', from], ['succeeded', from]] : []
        if (what === 1) return { row: ach(from, amount, ['succeeded', from], ...won), got: from, back: null }
        if (what === 2) return { row: ach(from, amount, ['succeeded', from], ...won, ['returned', to]), got: from, back: to }
        if (what === 3) return { row: ach(from, amount, ['succeeded', from], ...won, ['disputed', to], ['failed', date(50)]), got: from, back: to }
        return what === 4 ? { row: bounced(from, to, amount), got: from, back: to } : { row: pay(from, amount), got: from, back: null }
      })
      const cutoff = date(rnd(40))
      // One entry per bounced dollar still open: the day it first came back. A payment holds the ones it paid.
      let dollars: string[] = []
      const held = new Map<object, string[]>()
      for (let d = 0; d < 40; d++) {
        for (const r of rows) {
          const amount = Number(r.row.amount)
          if (r.back === date(d)) dollars = [...dollars, ...Array.from({ length: amount }, (_, i) => held.get(r)![i] ?? date(d))].sort()
          if (r.got === date(d)) { held.set(r, dollars.slice(0, amount)); dollars = dollars.slice(amount) }
        }
      }
      const got = cents(rows.map((r) => r.row), cutoff)
      expect(got).toBe(100 * dollars.filter((d) => d > cutoff).length)
      // One more payment lowers the protected amount by at most itself, and the balance by exactly itself, so it
      // can never be what makes the lease overdue.
      const more = 1 + rnd(6)
      const after = cents([...rows.map((r) => r.row), pay(date(41), more)], cutoff)
      expect(got - after).toBeGreaterThanOrEqual(0)
      expect(got - after).toBeLessThanOrEqual(more * 100)
    }
  })
  it('random histories: never a fee that aging each dollar of rent on its own would not charge', () => {
    // Independent model, by dollar of rent instead of by payment: each payment covers the dollars that bounced earliest,
    // then the oldest others; a return frees the dollars its payment covered, and a dollar keeps the date of the FIRST
    // return that freed it.
    let seed = 11
    const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k
    const date = (d: number) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10)
    const TODAY = 40, cutoff = TODAY - 10
    let fees = 0
    for (let t = 0; t < 10000; t++) {
      const rent = Array.from({ length: 1 + rnd(5) }, () => Array<number>(1 + rnd(4)).fill(rnd(TODAY + 3))).flat().sort((a, b) => a - b)
      const checks = Array.from({ length: 1 + rnd(5) }, () => { const on = rnd(TODAY); return { on, amount: 1 + rnd(5), back: rnd(2) ? on + rnd(TODAY + 1 - on) : null, online: rnd(2) === 1, won: null as [number, number] | null } })
      // Some online payments were first disputed for a while and won. That changes nothing, so only the code sees it.
      for (const c of checks) {
        const end = c.back ?? TODAY
        if (c.online && end - c.on > 3 && rnd(2)) { const out = c.on + 1 + rnd(end - c.on - 2); c.won = [out, out + 1 + rnd(end - out - 1)] }
      }
      // Who pays each dollar of rent (null: nobody), and the first day a payment for it came back (-1: never).
      type Check = (typeof checks)[number]
      const payer = rent.map((): Check | null => null), opened = rent.map(() => -1)
      const spare = new Map<Check, number>() // money no rent was left for: a credit, which covers what opens later
      let now = 0
      const settle = () => {
        for (const [c, n] of spare) for (let k = n; k > 0; k--) {
          const unpaid = rent.flatMap((due, i) => (payer[i] || due > now ? [] : [i]))
          if (!unpaid.length) return
          const bounced = unpaid.filter((i) => opened[i] >= 0).sort((a, b) => opened[a] - opened[b])
          payer[bounced[0] ?? unpaid[0]] = c
          spare.set(c, k - 1)
        }
      }
      const receive = (c: Check) => { spare.set(c, c.amount); settle() }
      const giveBack = (c: Check, d: number) => {
        spare.delete(c)
        payer.forEach((p, i) => { if (p === c) { payer[i] = null; if (opened[i] < 0) opened[i] = d } })
        settle()
      }
      for (let d = 0; d <= TODAY; d++) {
        now = d
        settle()
        for (const c of checks) if (c.back === d && c.on < d) giveBack(c, d)
        for (const c of checks) if (c.back === d && c.on === d) receive(c)
        for (const c of checks) if (c.back === d && c.on === d) giveBack(c, d)
        for (const c of checks) if (c.back !== d && c.on === d) receive(c)
      }
      const paid = checks.reduce((sum, c) => sum + (c.back === null ? c.amount : 0), 0)
      const due = rent.filter((d, i) => !payer[i] && d <= cutoff && opened[i] <= cutoff).length
      const inWindow = rent.filter((d, i) => !payer[i] && d <= cutoff && opened[i] > cutoff).length
      const kept = cents(checks.map((c) => {
        if (!c.online) return c.back === null ? pay(date(c.on), c.amount) : bounced(date(c.on), date(c.back), c.amount)
        return ach(date(c.on), c.amount, ['succeeded', date(c.on)], ...(c.won ? [['disputed', date(c.won[0])], ['succeeded', date(c.won[1])]] as [string, string][] : []),
          ...(c.back === null ? [] : [['returned', date(c.back)]] as [string, string][]))
      }), date(cutoff), rent.map((d) => ({ lease_id: 'A', due_date: date(d), amount: 1 }))) / 100
      expect(kept).toBe(inWindow)
      const overdue = rent.length - paid - rent.filter((d) => d > cutoff).length - kept // the job's own sum
      if (overdue > 0) { fees++; expect(due).toBeGreaterThan(0) }
    }
    expect(fees).toBeGreaterThan(1000)
  })
  // The next two know nothing of who paid what. They hold for any way to apply the money.
  it('random histories: over all days, no cent of rent is protected for more than 30 days', () => {
    let seed = 5
    const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k
    const date = (d: number) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10)
    const GRACE = 6, LAST = 60
    let used = 0
    for (let t = 0; t < 400; t++) {
      const charges = Array.from({ length: 1 + rnd(3) }, () => ({ d: rnd(30), a: 1 + rnd(4) }))
      const checks = Array.from({ length: 4 + rnd(8) }, () => { const on = rnd(50); return { id: `c${++n}`, on, a: 1 + rnd(6), back: rnd(5) ? on + rnd(12) : 99 } })
      let sum = 0
      for (let today = 0; today <= LAST; today++) {
        sum += cents(checks.filter((c) => c.on <= today).map((c) => pay(date(c.on), c.a, { id: c.id, ...(c.back <= today ? { stripe_status: 'returned', returned_on: date(c.back) } : {}) })),
          date(today - GRACE), charges.filter((c) => c.d <= today).map((c) => rent(date(c.d), c.a))) / 100
      }
      expect(sum).toBeLessThanOrEqual(GRACE * charges.reduce((s, c) => s + c.a, 0))
      if (sum) used++
    }
    expect(used).toBeGreaterThan(200)
  })
  it('random histories with one return: no fee unless rent would be overdue had that payment stood', () => {
    let seed = 3
    const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k
    const date = (d: number) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10)
    let fees = 0
    for (let t = 0; t < 5000; t++) {
      const charges = Array.from({ length: 1 + rnd(4) }, () => ({ d: rnd(40), a: 1 + rnd(5) }))
      const good = Array.from({ length: rnd(4) }, () => ({ on: rnd(40), a: 1 + rnd(5) }))
      const on = rnd(40), back = Math.max(31, on + rnd(40 - on)), a = 1 + rnd(8) // today is 40, the window 10 days
      const kept = cents([bounced(date(on), date(back), a), ...good.map((g) => pay(date(g.on), g.a))], date(30), charges.map((c) => rent(date(c.d), c.a))) / 100
      const total = (list: { a: number }[]) => list.reduce((s, x) => s + x.a, 0)
      const old = total(charges.filter((c) => c.d <= 30))
      if (old - total(good) - kept <= 0) continue // the job's own sum
      fees++
      // Had it stood: all money to the oldest rent, except what came after the return, which pays the returned part first.
      const before = total(good.filter((g) => g.on < back)), after = total(good.filter((g) => g.on >= back))
      const putBack = Math.min(a, Math.max(0, total(charges.filter((c) => c.d <= back)) - before))
      expect(old - before - putBack - Math.max(0, after - putBack)).toBeGreaterThan(0)
    }
    expect(fees).toBeGreaterThan(500)
  })
})
