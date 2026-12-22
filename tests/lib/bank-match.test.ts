import { describe, expect, it } from 'vitest'
import { MAX_SUBSET, applyRule, classifyLine, digitsSwapped, matchBank, matchingRule, monthlyInterest, nameEvidence, subsetsWithSum, type BankLine, type BankRule, type OpenItem } from '../../server/lib/bank-match'
import { rng } from '../fixtures/bank-year'

let n = 0
const line = (posted_date: string, amount_cents: number, description: string, check_number: string | null = null): BankLine => ({ id: `b${++n}`, posted_date, amount_cents, description, check_number })
const item = (date: string, amount_cents: number, description: string, over: Partial<OpenItem> = {}): OpenItem =>
  ({ id: `i${++n}`, source: 'ledger', date, amount_cents, description, party: null, method: null, check_number: null, can_split: false, ...over })
const paid = (date: string, cents: number, party: string, method = 'check'): OpenItem => item(date, cents, `Payment (${method})`, { source: 'undeposited', party, method })
const ids = (r: ReturnType<typeof matchBank>) => r.certain.map((c) => [c.transaction_ids, c.item_ids])

describe('certain matches', () => {
  it('a check by its number and amount, even two months later', () => {
    const [b, i] = [line('2026-05-20', -123400, 'CHECK 1043', '1043'), item('2026-03-20', -123400, 'Bill payment Volt Electric check 1043')]
    expect(ids(matchBank([b], [i]))).toEqual([[[b.id], [i.id]]])
  })
  it('not when the check number or a cent differs; it says so instead', () => {
    const b = line('2026-03-25', -123500, 'CHECK 1043', '1043')
    const r = matchBank([b], [item('2026-03-20', -132500, 'Bill payment Volt Electric check 1043')])
    expect(r.certain).toEqual([])
    expect(r.suggestions).toEqual([])
    expect(r.hints[b.id]).toBe('Check 1043 is $1,235.00 at the bank but $1,325.00 in the books (the digits look swapped). Correct the entry, then match it.')
    expect(matchBank([b], [item('2026-03-20', -123500, 'Bill payment Volt Electric check 1044')]).suggestions).toEqual([])
  })
  it('not when the same check number was used twice', () => {
    expect(matchBank([line('2026-03-25', -500, 'CHECK 1043', '1043')], [item('2026-03-20', -500, 'A check 1043'), item('2026-03-21', -900, 'B check 1043')]).certain).toEqual([])
  })
  it('the same name and amount', () => {
    const [b, i] = [line('2026-03-04', 250000, 'ZELLE FROM COBALT CYCLE REP'), paid('2026-03-03', 250000, 'Cobalt Cycle Repair', 'other')]
    const r = matchBank([b], [i, paid('2026-03-03', 250000, 'Harbor Tile', 'other')])
    expect(ids(r)).toEqual([[[b.id], [i.id]]])
    expect(r.certain[0].kind).toBe('deposit')
  })
  it('not for amount alone, a different name, or two equal entries a few days apart', () => {
    const b = line('2026-03-04', -45000, 'ACH DEBIT GREENLEAF LANDSCAPING')
    expect(matchBank([line('2026-03-04', -45000, 'DEBIT')], [item('2026-03-03', -45000, 'Bill payment Greenleaf Landscaping')]).certain).toEqual([])
    expect(matchBank([b], [item('2026-03-03', -45000, 'Bill payment Summit Roofing')]).certain).toEqual([])
    const tie = matchBank([b], [item('2026-03-03', -45000, 'Bill payment Greenleaf Landscaping'), item('2026-02-27', -45000, 'Bill payment Greenleaf Landscaping')])
    expect(tie.certain).toEqual([])
    expect(tie.suggestions[0]).toMatchObject({ rivals: 1, certain: false })
  })
  it('last month\'s identical payment is not a rival', () => {
    const lines = [line('2026-02-03', -45000, 'ACH GREENLEAF LANDSCAPING'), line('2026-03-04', -45000, 'ACH GREENLEAF LANDSCAPING')]
    const items = [item('2026-02-02', -45000, 'Bill payment Greenleaf Landscaping'), item('2026-03-03', -45000, 'Bill payment Greenleaf Landscaping')]
    expect(ids(matchBank(lines, items))).toEqual([[[lines[0].id], [items[0].id]], [[lines[1].id], [items[1].id]]])
  })
  it('an entry dated after the bank line is left to a person', () => {
    expect(matchBank([line('2026-02-25', -38000, 'BRIGHTPATH JANITORIAL')], [item('2026-02-28', -38000, 'Bill payment Brightpath Janitorial')]).certain).toEqual([])
  })
  it('a batched deposit that is everything received so far is offered first, but a person confirms it', () => {
    const b = line('2026-03-05', 640150, 'REMOTE DEPOSIT')
    const p = [paid('2026-03-02', 250000, 'Harbor Tile'), paid('2026-03-03', 310150, 'Elm Coffee'), paid('2026-03-04', 80000, 'Maple Audio')]
    const r = matchBank([b], [...p, paid('2026-03-09', 99900, 'Kestrel Drones')])
    expect(r.certain).toEqual([])
    expect(r.suggestions).toMatchObject([{ transaction_ids: [b.id], item_ids: p.map((x) => x.id), kind: 'deposit', confidence: 85, reason: expect.stringContaining('3 payments, $6,401.50') }])
  })
  it('not when a payment was skipped, another set fits, two are equal, or one is on its own bank line', () => {
    const p = [paid('2026-03-02', 250000, 'Harbor Tile'), paid('2026-03-03', 310150, 'Elm Coffee'), paid('2026-03-04', 80000, 'Maple Audio')]
    expect(matchBank([line('2026-03-05', 390150, 'DEPOSIT')], p).certain).toEqual([]) // skips March 2
    expect(matchBank([line('2026-03-05', 640150, 'DEPOSIT')], [...p, paid('2026-03-04', 330000, 'Granite Signs')]).certain).toEqual([]) // 3300 = 2500 + 800
    expect(matchBank([line('2026-03-05', 810150, 'DEPOSIT')], [p[0], p[1], paid('2026-03-04', 250000, 'Maple Audio')]).certain).toEqual([])
    expect(matchBank([line('2026-03-05', 640150, 'DEPOSIT'), line('2026-03-06', 80000, 'DEPOSIT')], p).certain).toEqual([])
  })
  it('a Stripe payout takes only online payments', () => {
    const b = line('2026-03-06', 330100, 'STRIPE TRANSFER ST-A1')
    const a = [paid('2026-03-02', 210100, 'Harbor Tile', 'ach_stripe'), paid('2026-03-03', 120000, 'Elm Coffee', 'ach_stripe')]
    const r = matchBank([b], [...a, paid('2026-03-02', 77700, 'Maple Audio')])
    expect([r.certain, r.suggestions.map((x) => x.item_ids)]).toEqual([[], [a.map((x) => x.id)]])
  })
  it('a returned payment recorded in the books', () => {
    const [b, i] = [line('2026-03-10', -250000, 'RETURNED DEPOSITED ITEM'), paid('2026-03-11', -250000, 'Harbor Tile')]
    expect(ids(matchBank([b], [i]))).toEqual([[[b.id], [i.id]]])
    expect(matchBank([b], []).hints[b.id]).toMatch(/returned payment/)
  })
  it('never uses an item or a line twice, and never matches amounts that differ', () => {
    const r = rng(7)
    for (let k = 0; k < 200; k++) {
      const names = ['Harbor Tile', 'Elm Coffee', 'Maple Audio']
      const cents = () => (1 + Math.floor(r() * 4)) * 10000 + Math.floor(r() * 2) * 7
      const d = () => `2026-03-${String(1 + Math.floor(r() * 28)).padStart(2, '0')}`
      const items = Array.from({ length: 12 }, () => (r() < 0.5 ? paid(d(), cents(), names[Math.floor(r() * 3)]) : item(d(), -cents(), `Bill payment ${names[Math.floor(r() * 3)]}`)))
      const lines = Array.from({ length: 10 }, () => (r() < 0.5 ? line(d(), cents() * (1 + Math.floor(r() * 3)), 'DEPOSIT') : line(d(), -cents(), `ACH ${names[Math.floor(r() * 3)].toUpperCase()}`)))
      const out = matchBank(lines, items)
      const usedI = out.certain.flatMap((c) => c.item_ids), usedB = out.certain.flatMap((c) => c.transaction_ids)
      expect(new Set(usedI).size).toBe(usedI.length)
      expect(new Set(usedB).size).toBe(usedB.length)
      const sum = (x: string[], of: { id: string; amount_cents: number }[]) => x.reduce((s, id) => s + of.find((o) => o.id === id)!.amount_cents, 0)
      for (const c of [...out.certain, ...out.suggestions]) expect(sum(c.transaction_ids, lines)).toBe(sum(c.item_ids, items))
    }
  })
})

describe('suggestions', () => {
  it('several bank lines for one entry', () => {
    const b = [line('2026-03-04', -300000, 'TRANSFER TO SAVINGS'), line('2026-03-05', -200000, 'TRANSFER TO SAVINGS')]
    const i = item('2026-03-04', -500000, 'Transfer to savings')
    expect(matchBank(b, [i]).suggestions[0]).toMatchObject({ transaction_ids: b.map((x) => x.id), item_ids: [i.id], certain: false })
  })
  it('one bank line for several entries', () => {
    const i = [item('2026-03-03', -10000, 'Bill payment Volt Electric'), item('2026-03-03', -25500, 'Bill payment Volt Electric')]
    expect(matchBank([line('2026-03-04', -35500, 'ACH VOLT ELECTRIC')], i).suggestions[0]).toMatchObject({ item_ids: i.map((x) => x.id), confidence: 80 })
  })
  it('equal rents: everything on hand is offered first, but not as certain', () => {
    const p = ['Harbor Tile', 'Elm Coffee', 'Maple Audio'].map((t, k) => paid(`2026-03-0${k + 1}`, 250000, t))
    const r = matchBank([line('2026-03-02', 500000, 'DEPOSIT')], p)
    expect(r.certain).toEqual([])
    expect(r.suggestions[0]).toMatchObject({ item_ids: [p[0].id, p[1].id], confidence: 85 })
  })
})

describe('subsetsWithSum agrees with trying every combination', () => {
  it('500 random cases', () => {
    const r = rng(11)
    for (let k = 0; k < 500; k++) {
      const cents = Array.from({ length: 1 + Math.floor(r() * 11) }, () => Math.floor(r() * 40) - 5)
      const target = Math.floor(r() * 90)
      let all = 0
      for (let mask = 1; mask < 1 << cents.length; mask++) if (cents.reduce((s, c, i) => s + ((mask >> i) & 1 ? c : 0), 0) === target) all++
      const got = subsetsWithSum(cents, target, 2)
      expect(got.length).toBe(Math.min(2, all))
      for (const g of got) expect(g.reduce((s, i) => s + cents[i], 0)).toBe(target)
    }
  })
  it('refuses more than it can search', () => { expect(() => subsetsWithSum(Array(MAX_SUBSET + 1).fill(1), 3)).toThrow() })
})

describe('reading text', () => {
  it.each([
    ['ACH DEBIT SUMMIT ELECTRIC CO', 'Bill payment Summit Roofing', 'weak'],
    ['ZELLE FROM JOHN SMITH', 'Smith John', 'strong'],
    ['ACH GREENLEAF LANDSC', 'Greenleaf Landscaping', 'strong'],
    ['ACH GREENWAY SWEEPING', 'Greenleaf Landscaping', 'conflict'],
    ['REMOTE DEPOSIT 4471', 'Harbor Tile', 'none'],
  ])('%s vs %s: %s', (a, b, want) => { expect(nameEvidence(a, b)).toBe(want) })
  it('classes and swapped digits', () => {
    expect(classifyLine({ description: 'MONTHLY SERVICE CHARGE', amount_cents: -1500 })).toBe('fee')
    expect(classifyLine({ description: 'STRIPE TRANSFER', amount_cents: 1500 })).toBeNull()
    expect(digitsSwapped(123500, 132500)).toBe(true)
    expect(digitsSwapped(123500, 123600)).toBe(false)
  })
})

describe('saved rules', () => {
  const loan: BankRule = { id: 'r1', name: 'Loan', match_text: 'Midland Trust Loan', direction: 'out', memo: 'Loan payment', is_active: true, lines: [
    { account_id: 'int', method: 'interest', annual_rate_ppm: 62500, day_count: '30/360', loan_account_id: 'loan' },
    { account_id: 'esc', method: 'fixed', cents: 100000 }, { account_id: 'loan', method: 'remainder' }] }
  const pmt = line('2026-03-15', -741822, 'MIDLAND TRUST LOAN PMT 03/15')
  it('works out next month\'s split from what is owed', () => {
    expect(applyRule(loan, pmt, { loan: 90000000 })).toMatchObject({ lines: [{ account_id: 'int', net_cents: 468750 }, { account_id: 'esc', net_cents: 100000 }, { account_id: 'loan', net_cents: 173072 }] })
  })
  it('always adds up to the bank line, or says why not', () => {
    const r = rng(3)
    for (let k = 0; k < 300; k++) {
      const l = { ...pmt, amount_cents: -Math.floor(1 + r() * 900000) }
      const got = applyRule(loan, l, { loan: Math.floor(r() * 90000000) })
      if ('lines' in got) expect(got.lines.reduce((s, x) => s + x.net_cents, 0)).toBe(-l.amount_cents)
      else expect(got.problem).toBeTruthy()
    }
    expect(applyRule(loan, pmt, {})).toHaveProperty('problem')
  })
  it('interest agrees with ordinary arithmetic, by day count', () => {
    const r = rng(5)
    for (let k = 0; k < 300; k++) {
      const owed = Math.floor(r() * 1e9), rate = Math.floor(r() * 120000)
      expect(Math.abs(monthlyInterest(owed, rate, '30/360', '2026-03-15') - (owed * rate) / 1e6 / 12)).toBeLessThanOrEqual(0.5001)
    }
    expect(monthlyInterest(100000000, 60000, 'actual/360', '2026-03-01')).toBe(Math.round((100000000 * 0.06 * 28) / 360))
    expect(monthlyInterest(100000000, 60000, 'actual/365', '2026-04-01')).toBe(Math.round((100000000 * 0.06 * 31) / 365))
  })
  it('money in credits the other side; the longest text wins; direction and inactive rules count', () => {
    const interest: BankRule = { id: 'r2', name: 'Interest', match_text: 'interest', direction: 'in', memo: 'Interest', is_active: true, lines: [{ account_id: 'inc', method: 'remainder' }] }
    expect(applyRule(interest, line('2026-03-31', 77, 'INTEREST PAID'), {})).toMatchObject({ lines: [{ account_id: 'inc', net_cents: -77 }] })
    expect(matchingRule(pmt, [interest, { ...loan, id: 'r0', match_text: 'loan' }, loan])?.id).toBe('r1')
    expect(matchingRule(line('2026-03-31', -77, 'INTEREST PAID'), [interest])).toBeNull()
    expect(matchingRule(pmt, [{ ...loan, is_active: false }])).toBeNull()
  })
})
