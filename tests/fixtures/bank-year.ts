// A generated year of one company's bank account and books, with the truth known for every bank line.
// Written from how the mess happens (a drawer of checks, a bank that truncates names, a bookkeeper who
// skips, repeats or mistypes an entry), not from the matcher's rules. All names are invented.
import type { BankLine, OpenItem } from '../../server/lib/bank-match'

export type YearOptions = { seed: number; errorRate?: number; sameRents?: boolean }
export type Year = { lines: BankLine[]; items: OpenItem[]; truth: Map<string, string[]>; notes: Record<string, number> }

export function rng(seed: number) {
  let a = seed >>> 0
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const iso = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10)
const firstOf = (m: number) => Math.round((Date.UTC(2026, m, 1) - Date.UTC(2026, 0, 1)) / 86_400_000)

const TENANTS = ['Arbor Print Works', 'Bluebird Upholstery', 'Cobalt Cycle Repair', 'Dovetail Cabinetry', 'Elm Street Coffee Roasters', 'Foxglove Floral Supply', 'Granite State Signs', 'Granite Peak Fitness',
  'Harbor Tile', 'Ironwood Gym', 'Juniper Pet Supply', 'Kestrel Drones', 'Lantern Lighting', 'Maple Audio']
const MONTHLY: [string, number, 'ach' | 'check'][] = [['Greenleaf Landscaping', 45000, 'check'], ['Greenway Sweeping', 45000, 'check'], ['Brightpath Janitorial', 38000, 'ach'], ['Sentinel Alarm', 12000, 'ach'], ['Tri Rivers Water', 0, 'ach'], ['Summit Electric', 0, 'ach']]
const ADHOC = ['Summit Roofing', 'Oak Plumbing', 'Volt Electric', 'Apex Paving', 'Dockside Doors', 'Northwind HVAC']

export function bankYear({ seed, errorRate = 0.02, sameRents = false }: YearOptions): Year {
  const r = rng(seed)
  const chance = (p: number) => r() < p
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1))
  const pick = <T,>(a: T[]) => a[int(0, a.length - 1)]
  const lines: BankLine[] = []
  const items: OpenItem[] = []
  const truth = new Map<string, string[]>()
  const notes: Record<string, number> = {}
  const note = (k: string) => { notes[k] = (notes[k] ?? 0) + 1 }
  // Ids carry no information about the pairing: they are scrambled at the end.
  let n = 0
  const bank = (day: number, cents: number, description: string, book: (string | null)[], check: string | null = null) => {
    const id = `b${++n}`
    if (day > 364) return
    lines.push({ id, posted_date: iso(day), amount_cents: cents, description, check_number: check })
    const known = book.filter((x): x is string => x !== null)
    // A line whose books are missing or mistyped has no right answer: any match is wrong.
    truth.set(id, known.length === book.length ? known : [])
  }
  /** Records something in the books, sometimes wrongly. Returns the id when it is recorded correctly. */
  const book = (day: number, cents: number, over: Partial<OpenItem>): string | null => {
    const id = `i${++n}`
    if (chance(errorRate)) { note('missing from the books'); return null }
    let amount = cents
    if (chance(errorRate)) {
      const d = String(Math.abs(cents)).split('')
      const k = d.findIndex((c, i) => i + 1 < d.length && c !== d[i + 1] && !(i === 0 && d[1] === '0'))
      if (k >= 0) { [d[k], d[k + 1]] = [d[k + 1], d[k]]; amount = Math.sign(cents) * Number(d.join('')); note('digits swapped in the books') }
    }
    const item: OpenItem = { id, source: 'ledger', date: iso(Math.min(364, day)), amount_cents: amount, description: '', party: null, method: null, check_number: null, can_split: false, ...over }
    items.push(item)
    if (chance(errorRate)) { items.push({ ...item, id: `i${++n}` }); note('entered twice') }
    return amount === cents ? id : null
  }
  const workday = (d: number) => { const w = new Date(Date.UTC(2026, 0, 1 + d)).getUTCDay(); return w === 0 ? d + 1 : w === 6 ? d + 2 : d }
  const cut = (s: string) => s.toUpperCase().slice(0, pick([14, 18, 22, 40]))

  const tenants = TENANTS.map((name, k) => ({ name, rent: sameRents ? 250000 : k % 4 === 0 ? 250000 : k % 4 === 1 ? int(12, 60) * 10000 : int(120000, 780000), how: pick(['check', 'check', 'check', 'ach_stripe', 'zelle']) }))
  let drawer: { id: string | null; cents: number; day: number }[] = []
  let payouts: { id: string | null; cents: number; day: number }[] = []
  let nextCheck = 1040
  for (let m = 0; m < 12; m++) {
    const start = firstOf(m)
    const events: { day: number; run: () => void }[] = []
    for (const t of tenants) {
      if (chance(0.03)) continue // vacant or simply late: no payment this month
      const pay = (day: number, cents: number, method: string) => events.push({ day, run: () => {
        const id = book(day, cents, { source: 'undeposited', description: `Payment (${method === 'zelle' ? 'other' : method})`, party: t.name, method: method === 'zelle' ? 'other' : method })
        if (method === 'zelle') bank(day + int(0, 1), cents, pick(['ZELLE FROM ', 'ACH CREDIT ', 'ONLINE TRANSFER FROM ']) + cut(t.name), [id])
        else if (method === 'check') {
          drawer.push({ id, cents, day })
          if (chance(0.02)) bounced(day, cents, t.name)
        } else payouts.push({ id, cents, day })
      } })
      const bounced = (day: number, cents: number, name: string) => {
        note('bounced check')
        const back = day + int(5, 9)
        events.push({ day: back, run: () => {
          const id = chance(0.7) ? book(back + int(0, 2), -cents, { source: 'undeposited', description: 'Payment returned', party: name, method: 'check' }) : null
          bank(back, -cents, pick(['RETURNED ITEM', 'RETURNED DEPOSITED ITEM', 'NSF RETURN']), [id])
          bank(back, -1500, 'RETURNED ITEM FEE', [null])
        } })
        if (chance(0.7)) events.push({ day: back + int(2, 6), run: () => pay2(back + 4, cents, name) })
      }
      const pay2 = (day: number, cents: number, name: string) => { const id = book(day, cents, { source: 'undeposited', description: 'Payment (check)', party: name, method: 'check' }); drawer.push({ id, cents, day }) }
      const day = workday(start + int(0, 9))
      if (chance(0.05)) { const a = Math.round(t.rent * 0.4); pay(day, a, t.how); pay(day + 5, t.rent - a, t.how) } else pay(day, t.rent, t.how)
    }
    for (const d of [3, 6, 11, 18, 26]) {
      const day = workday(start + d)
      events.push({ day: day + 0.5, run: () => {
        // The drawer goes to the bank; now and then one check is left behind.
        const take = drawer.filter(() => !chance(0.03))
        if (take.length < drawer.length) note('check left in the drawer')
        drawer = drawer.filter((x) => !take.includes(x))
        if (take.length) bank(day + int(0, 1), take.reduce((s, x) => s + x.cents, 0), pick(['DEPOSIT', 'REMOTE DEPOSIT', 'MOBILE DEPOSIT', 'COUNTER CREDIT']), take.map((x) => x.id))
        const ready = payouts.filter((x) => x.day <= day - 2)
        payouts = payouts.filter((x) => !ready.includes(x))
        if (ready.length) bank(day, ready.reduce((s, x) => s + x.cents, 0), 'STRIPE TRANSFER ST-X9', ready.map((x) => x.id))
      } })
    }
    const spend = (day: number, cents: number, name: string, how: 'ach' | 'check') => {
      if (how === 'check') {
        const no = String(nextCheck++)
        const id = book(day, -cents, { description: `Bill payment ${name} check ${no}` })
        if (chance(0.03)) { note('check never cashed'); return }
        const shown = chance(0.95)
        bank(workday(day + (chance(0.06) ? int(35, 80) : int(3, 14))), -cents, shown ? `CHECK ${no}` : 'CHECK', [id], shown ? no : null)
      } else {
        const id = book(day, -cents, { description: `Bill payment ${name}` })
        bank(workday(day + int(0, 3)), -cents, pick(['ACH DEBIT ', 'ONLINE PMT ', 'PURCHASE ', '']) + cut(name), [id])
      }
    }
    for (const [name, cents, how] of MONTHLY) {
      const day = workday(start + int(3, 24))
      spend(day, cents || int(8000, 64000), name, how)
      // The same vendor, the same amount, days apart: an extra visit.
      if (cents && chance(0.08)) { note('near-date tie'); spend(day + int(2, 8), cents, name, how) }
    }
    for (let k = int(2, 5); k > 0; k--) spend(workday(start + int(1, 27)), chance(0.4) ? int(1, 40) * 5000 : int(5000, 900000), pick(ADHOC), chance(0.7) ? 'check' : 'ach')
    // Lines the books usually do not have yet.
    const maybe = (day: number, cents: number, text: string, memo: string) => bank(day, cents, text, [chance(0.3) ? book(day, cents, { description: memo }) : null])
    maybe(start + 27, -int(1200, 4500), 'MONTHLY SERVICE CHARGE', 'Bank service charge')
    maybe(start + 27, int(20, 900), 'INTEREST PAID', 'Interest earned')
    maybe(workday(start + 14), -741822, 'MIDLAND TRUST LOAN PMT', 'Loan payment Midland Trust')
    if (chance(0.5)) maybe(workday(start + 20), -int(1, 10) * 100000, 'ONLINE TRANSFER TO XXXX5512', 'Owner distribution')
    if (chance(0.3)) { bank(start + 16, -3000, 'WIRE FEE', [null]); bank(start + 16, -3000, 'WIRE FEE', [null]); note('two identical lines') }
    if (chance(0.15)) { // one entry, two bank lines
      const [a, b] = [int(50000, 400000), int(50000, 400000)]
      const day = workday(start + int(2, 20))
      const id = book(day, -(a + b), { description: 'Transfer to savings' })
      note('one entry, two bank lines')
      bank(day, -a, 'TRANSFER TO SAVINGS', [id]); bank(day + 1, -b, 'TRANSFER TO SAVINGS', [id])
    }
    if (chance(0.25)) { // unrecorded spending that happens to equal something outstanding
      const open = items.filter((i) => i.source === 'ledger' && i.amount_cents < 0 && i.date >= iso(start) && i.date < iso(start + 28))
      if (open.length) { note('unrecorded line with a familiar amount'); bank(workday(start + int(5, 27)), pick(open).amount_cents, pick(['DEBIT CARD PURCHASE HARDWARE BARN', 'DEBIT', 'CHECK']), [null]) }
    }
    while (events.length) { events.sort((a, b) => a.day - b.day); events.shift()!.run() }
  }
  // Scramble ids so order says nothing.
  const relabel = new Map<string, string>()
  const label = (id: string) => { let v = relabel.get(id); if (!v) { v = `${id[0]}${Math.floor(r() * 1e9).toString(36)}-${relabel.size}`; relabel.set(id, v) } return v }
  return { lines: lines.map((l) => ({ ...l, id: label(l.id) })), items: items.map((i) => ({ ...i, id: label(i.id) })), truth: new Map([...truth].map(([k, v]) => [label(k), v.map(label)])), notes }
}

export type Score = { lines: number; matchable: number; auto: number; autoRight: number; autoWrong: string[]; suggested: number; suggestedRight: number }
export const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join()

export type Matcher = (lines: BankLine[], items: OpenItem[]) => { certain: { transaction_ids: string[]; item_ids: string[] }[]; suggestions: { transaction_ids: string[]; item_ids: string[] }[] }
/** Is a proposed match exactly the truth, both ways round? */
function judge(y: Year) {
  const owners = new Map<string, string[]>()
  for (const [b, v] of y.truth) for (const i of v) owners.set(i, [...(owners.get(i) ?? []), b])
  return (s: { transaction_ids: string[]; item_ids: string[] }) =>
    s.transaction_ids.every((t) => sameSet(y.truth.get(t) ?? [], s.item_ids)) && s.item_ids.every((i) => sameSet(owners.get(i) ?? [], s.transaction_ids))
}
/**
 * `once`: the whole year in one run, nothing resolved by a person (the hardest case).
 * `monthly`: as it is used. Each month end the certain matches apply, then a person settles the month's
 * other lines and clears entries that never belonged, and the next month starts from there.
 */
export function scoreYear(y: Year, match: Matcher, mode: 'once' | 'monthly'): Score {
  const right = judge(y)
  const s: Score = { lines: y.lines.length, matchable: [...y.truth.values()].filter((v) => v.length).length, auto: 0, autoRight: 0, autoWrong: [], suggested: 0, suggestedRight: 0 }
  const real = new Set([...y.truth.values()].flat())
  const doneLines = new Set<string>()
  const doneItems = new Set<string>()
  const ends = mode === 'once' ? ['2026-12-31'] : Array.from({ length: 12 }, (_, m) => new Date(Date.UTC(2026, m + 1, 0)).toISOString().slice(0, 10))
  for (const end of ends) {
    const lines = y.lines.filter((l) => l.posted_date <= end && !doneLines.has(l.id))
    const items = y.items.filter((i) => i.date <= end && !doneItems.has(i.id))
    const out = match(lines, items)
    for (const c of out.certain) {
      s.auto += c.transaction_ids.length
      if (right(c)) s.autoRight += c.transaction_ids.length
      else {
        const l = y.lines.find((x) => x.id === c.transaction_ids[0])!
        s.autoWrong.push(`${l.posted_date} ${l.amount_cents} ${l.description} -> ${c.item_ids.map((id) => { const i = y.items.find((x) => x.id === id)!; return `${i.date} ${i.party ?? i.description}` }).join('; ')}`)
      }
    }
    for (const c of out.suggestions) { s.suggested += c.transaction_ids.length; if (right(c)) s.suggestedRight += c.transaction_ids.length }
    for (const l of lines) { doneLines.add(l.id); for (const i of y.truth.get(l.id)!) doneItems.add(i) }
    for (const i of items) if (!real.has(i.id)) doneItems.add(i.id)
  }
  return s
}
