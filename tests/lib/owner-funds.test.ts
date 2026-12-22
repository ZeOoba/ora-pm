import { describe, expect, it } from 'vitest'
import { affiliatePairs, capitalChecks, formatPercent, FULL_SHARE, OwnershipSchema, parsePercent, splitCents, TransferSchema } from '../../server/lib/owner-funds'

const id = (n: number) => `22220000-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('percentages', () => {
  it.each([['100', 100_000_000], ['33.333333', 33_333_333], ['0.000001', 1], ['50.5', 50_500_000]])('%s', (s, u) => {
    expect(parsePercent(s)).toBe(u)
    expect(formatPercent(u)).toBe(s)
  })
  it.each(['0', '-1', '100.000001', '33.3333333', '1e2', '', ' '])('refuses "%s"', (s) => expect(parsePercent(s)).toBeNull())
  it('must total exactly 100', () => {
    const o = (a: string, b: string) => OwnershipSchema.safeParse({ entity_id: id(9), effective_from: '2026-01-01', shares: [{ member_id: id(1), percent: a }, { member_id: id(2), percent: b }] })
    expect(o('33.333333', '66.666667').success).toBe(true)
    expect(o('33.333333', '66.666666').success).toBe(false)
  })
})

describe('splitCents', () => {
  it('gives leftover cents to the largest remainders, then share, then id', () => {
    const third = [{ member_id: id(1), share_units: 33_333_333 }, { member_id: id(2), share_units: 33_333_333 }, { member_id: id(3), share_units: 33_333_334 }]
    expect(splitCents(100_001, third).map((s) => s.cents)).toEqual([33_334, 33_333, 33_334])
    expect(splitCents(1, third).map((s) => s.cents)).toEqual([0, 0, 1])
  })
  it('matches an independent one-cent-at-a-time allocation on 500 random splits', () => {
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
    for (let t = 0; t < 500; t++) {
      const n = 1 + rnd(7)
      const cuts = Array.from({ length: n - 1 }, () => 1 + rnd(FULL_SHARE - 1)).sort((a, b) => a - b)
      const shares = [...cuts, FULL_SHARE].map((c, i) => ({ member_id: id(i + 1), share_units: c - (cuts[i - 1] ?? 0) })).filter((s) => s.share_units > 0)
      const cents = 1 + rnd(t % 2 ? 500 : 2_000_000_000)
      const got = splitCents(cents, shares)
      expect(got.reduce((s, x) => s + x.cents, 0)).toBe(cents)
      // Independent: hand out the leftover cents one at a time to whoever is furthest below their exact share.
      const want = shares.map((s) => Number((BigInt(cents) * BigInt(s.share_units)) / 100000000n))
      for (let left = cents - want.reduce((a, b) => a + b, 0); left > 0; left--) {
        let best = 0
        const short = (i: number) => BigInt(cents) * BigInt(shares[i].share_units) - BigInt(want[i]) * 100000000n
        for (let i = 1; i < shares.length; i++) {
          if (short(i) > short(best) || (short(i) === short(best) && shares[i].share_units > shares[best].share_units)) best = i
        }
        want[best]++
      }
      expect(got.map((g) => g.cents)).toEqual(want)
    }
  })
  it('refuses shares that are not 100%', () => { expect(() => splitCents(1, [{ member_id: id(1), share_units: 5 }])).toThrow() })
})

describe('TransferSchema', () => {
  const side = (n: number) => ({ entity_id: id(n), account_id: id(n + 10) })
  const base = { id: id(50), transfer_date: '2026-11-01', amount: '100.00' }
  const ok = (v: unknown) => TransferSchema.safeParse(v).success
  it('accepts each kind and refuses the wrong sides', () => {
    expect(ok({ kind: 'intercompany', treatment: 'loan', from: side(1), to: side(2), ...base })).toBe(true)
    expect(ok({ kind: 'intercompany', treatment: 'loan', from: side(1), to: side(1), ...base })).toBe(false)
    expect(ok({ kind: 'intercompany', from: side(1), to: side(2), ...base })).toBe(false)
    expect(ok({ kind: 'distribution', from: side(1), ...base })).toBe(true)
    expect(ok({ kind: 'distribution', from: side(1), to: side(2), ...base })).toBe(false)
    expect(ok({ kind: 'contribution', from: side(1), ...base })).toBe(false)
  })
  it('an override needs a reason and must add up', () => {
    const d = (splits: string[], split_reason?: string) => ok({ kind: 'distribution', from: side(1), ...base, splits: splits.map((amount, i) => ({ member_id: id(i + 1), amount })), split_reason })
    expect(d(['60', '40'], 'tax advance')).toBe(true)
    expect(d(['60', '40'])).toBe(false)
    expect(d(['60', '39.99'], 'tax advance')).toBe(false)
  })
})

describe('reports', () => {
  it('pairs from both books net to zero, or show by how much they do not', () => {
    const p = (e: number, c: number, f: number, t: number) => ({ entity_id: id(e), counterparty_id: id(c), due_from_cents: f, due_to_cents: t })
    expect(affiliatePairs([p(1, 2, 500, 0), p(2, 1, 0, 500), p(3, 1, 0, 90), p(1, 3, 100, 0), p(2, 3, 5, 5), p(3, 2, 0, 0)])).toEqual([
      { a: id(1), b: id(2), a_says_cents: 500, b_says_cents: -500, difference_cents: 0 },
      { a: id(1), b: id(3), a_says_cents: 100, b_says_cents: -90, difference_cents: 10 },
    ])
  })
  it('capital ties per company and year, on the net when one account serves both', () => {
    const r = (e: number, m: number, c: number, d: number) => ({ entity_id: id(e), member_id: id(m), year: 2026, contributions_cents: c, distributions_cents: d })
    const l = (e: number, c: number, d: number, same = false) => ({ entity_id: id(e), year: 2026, contributions_cents: c, distributions_cents: d, same_account: same })
    const rows = [r(1, 1, 10, 3), r(1, 2, 10, 4), r(2, 1, 10, 4), r(3, 1, 1, 0)]
    expect(capitalChecks(rows, [l(1, 20, 7), l(2, 6, 0, true), l(4, 5, 0)]).map((x) => [x.entity_id, x.ties])).toEqual([[id(1), true], [id(2), true], [id(3), false], [id(4), false]])
  })
})
