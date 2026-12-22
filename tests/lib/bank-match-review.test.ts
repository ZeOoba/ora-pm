// Independent review: a messy year written without looking at the builder's generator (tests/fixtures/bank-year.ts).
// Books and bank are both derived from what really happened; then each loses or changes things the way people do.
// The claim under test is only this: a match made without a person is never wrong.
import { describe, expect, it } from 'vitest'
import { matchBank, type BankLine, type OpenItem } from '../../server/lib/bank-match'

const mulberry = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const iso = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10)
const TENANTS = ['Harbor Tile LLC', 'Acorn Cabinets Inc', 'Bluebird Auto Glass', 'Summit Print & Sign', 'Juniper Foods', 'Delta Fasteners', 'Harbor Freight Lines', 'North Star Fitness', 'Acorn Electric', 'Pinecrest Supply']
const VENDORS = ['City Water Works', 'Greenleaf Landscaping', 'Apex Roofing', 'Apex Electric', 'Riverside Waste', 'Summit Insurance Agency']

type Truth = { line: BankLine; items: Set<string> }
export function messyYear(seed: number): { lines: BankLine[]; items: OpenItem[]; truth: Map<string, Set<string>>; mistyped: Set<string> } {
  const r = mulberry(seed)
  const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)]
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
  const items: OpenItem[] = []
  const real: Truth[] = []
  const mistyped = new Set<string>()
  let n = 0
  const id = (p: string) => `${p}${String(Math.floor(r() * 1e6)).padStart(6, '0')}-${++n}`
  const item = (source: OpenItem['source'], day: number, amount_cents: number, description: string, party: string | null, method: string | null, check_number: string | null) => {
    const i: OpenItem = { id: id('i'), source, date: iso(day), amount_cents, description, party, method, check_number, can_split: false }
    items.push(i); return i
  }
  const line = (day: number, amount_cents: number, description: string, check_number: string | null, of: (OpenItem | null)[]) => {
    const l: BankLine = { id: id('l'), posted_date: iso(day), amount_cents, description, check_number }
    real.push({ line: l, items: new Set(of.filter((i) => i !== null).map((i) => i.id)) })
  }
  const rents = TENANTS.map(() => (r() < 0.35 ? pick([250000, 280000, 325000]) : int(120000, 600000)))
  const byCheck = TENANTS.map(() => r() < 0.75)
  for (let m = 0; m < 12; m++) {
    const first = m * 30
    // Rent. Checks wait in a drawer and go to the bank in batches; a person forgets to record some.
    let drawer: { cents: number; i: OpenItem | null; day: number }[] = []
    const late: typeof drawer = []
    TENANTS.forEach((t, k) => {
      if (r() < 0.04) return
      const day = first + (r() < 0.8 ? int(0, 6) : int(7, 24))
      let cents = rents[k]
      if (r() < 0.05) cents = Math.round(cents / 2)
      const recorded = r() < 0.95
      const booked = recorded && r() < 0.02 ? cents + pick([-1000, 900, 5400]) : cents
      const i = recorded ? item('undeposited', day + (r() < 0.1 ? int(1, 4) : 0), booked, `Payment ${t}`, t, byCheck[k] ? 'check' : 'other', null) : null
      if (byCheck[k]) (r() < 0.12 ? late : drawer).push({ cents, i: booked === cents ? i : null, day })
      else line(day + int(0, 1), cents, `ACH CREDIT ${t.toUpperCase().slice(0, 16)} PPD`, null, [booked === cents ? i : null])
    })
    drawer = [...drawer].sort((a, b) => a.day - b.day)
    const batches: (typeof drawer)[] = []
    let size = int(1, 4)
    for (const d of drawer) { if (!batches.length || batches[batches.length - 1].length >= size) { batches.push([]); size = int(1, 4) } batches[batches.length - 1].push(d) }
    if (late.length) batches.push(late)
    for (const b of batches) line(Math.max(...b.map((x) => x.day)) + int(0, 3), b.reduce((s, x) => s + x.cents, 0), pick(['DEPOSIT', 'MOBILE DEPOSIT', 'BRANCH DEPOSIT 0042', 'REMOTE DEPOSIT']), null, b.map((x) => x.i))
    // Bills: checks and bill pay, two companies with near names, same amounts, some never recorded.
    let check = 2000 + m * 40
    for (let k = 0; k < 9; k++) {
      const v = pick(VENDORS)
      const cents = r() < 0.4 ? pick([15000, 25000, 45000]) : int(4000, 300000)
      const day = first + int(1, 27)
      const paper = r() < 0.5
      const no = paper ? String(++check) : null
      const typed = no && r() < 0.03 ? String(Number(no) + 1) : no
      const recorded = r() < 0.93
      const i = recorded ? item('ledger', day, -cents, no ? `Paid ${v} Check ${typed}` : `Paid ${v}`, null, null, null) : null
      if (i && typed !== no) mistyped.add(i.id)
      if (paper) { if (r() < 0.95) line(day + int(2, 25), -cents, `CHECK ${no}`, no, [i]) }
      else line(day + int(0, 3), -cents, `BILL PAY ${v.toUpperCase()}`, null, [i])
      if (recorded && r() < 0.02) item('ledger', day, -cents, `Paid ${v}`, null, null, null) // entered twice
    }
    line(first + 28, -1500, 'MONTHLY SERVICE FEE', null, [])
  }
  // Two payments of one bank line are interchangeable only when the books cannot tell them apart.
  const lines = real.map((x) => x.line).filter((l) => l.posted_date <= '2026-12-31')
  return { lines, items, truth: new Map(real.map((x) => [x.line.id, x.items])), mistyped }
}

function score(years: number, from: number) {
  const out = { lines: 0, certain: 0, mistyped: 0, wrong: [] as string[] }
  for (let s = from; s < from + years; s++) {
    const y = messyYear(s)
    const by = new Map(y.items.map((i) => [i.id, i]))
    out.lines += y.lines.length
    for (const c of matchBank(y.lines, y.items).certain) {
      out.certain++
      const want = y.truth.get(c.transaction_ids[0]) ?? new Set()
      const plain = (ids: Iterable<string>) => [...ids].map((i) => { const x = by.get(i) as OpenItem; return `${x.party ?? x.description}|${x.amount_cents}` }).sort().join()
      if (plain(c.item_ids) === plain(want)) continue
      // The books put another check's number on an entry of the same amount: number and amount both agree, so nothing can tell.
      if (c.item_ids.length === 1 && y.mistyped.has(c.item_ids[0])) out.mistyped++
      else out.wrong.push(`seed ${s}: ${c.reason}; line ${JSON.stringify(y.lines.find((l) => l.id === c.transaction_ids[0]))}; matched ${plain(c.item_ids)}; really ${plain(want)}`)
    }
  }
  return out
}

describe('independent messy years', () => {
  it('an unrecorded payment and a recorded one of the same amount: the deposit adds up, the payers are wrong, so a person confirms it', () => {
    const paid = (id: string, date: string, amount_cents: number, party: string): OpenItem => ({ id, source: 'undeposited', date, amount_cents, description: 'Payment (check)', party, method: 'check', check_number: null, can_split: false })
    // Really North Star, Summit Print and an unrecorded $3,250.00; Acorn's $3,250.00 went in another deposit.
    const r = matchBank([{ id: 'b', posted_date: '2026-01-09', amount_cents: 937820, description: 'REMOTE DEPOSIT', check_number: null }],
      [paid('1', '2026-01-04', 325000, 'Acorn Electric'), paid('2', '2026-01-05', 332820, 'North Star Fitness'), paid('3', '2026-01-06', 280000, 'Summit Print & Sign')])
    expect(r.certain).toEqual([])
    expect(r.suggestions[0]).toMatchObject({ item_ids: ['1', '2', '3'], kind: 'deposit', certain: false })
  })
  const years = Number(process.env.BANK_YEARS ?? 150)
  it(`no automatic match is wrong in ${years} years`, () => {
    const s = score(years, 1)
    console.log(`independent years: ${s.lines} lines, ${s.certain} automatic (${Math.round((100 * s.certain) / s.lines)}%), ${s.wrong.length} wrong, ${s.mistyped} where the books carry the wrong check number`)
    expect(s.mistyped / s.certain).toBeLessThan(0.0002)
    expect(s.wrong.slice(0, 12)).toEqual([])
    expect(s.certain / s.lines).toBeGreaterThan(0.3)
  }, 120_000)
})
