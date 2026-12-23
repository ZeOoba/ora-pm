// Source-paper rebuild: papers that check others. A year, year-to-date or trailing report repeats months other
// papers already state, so it posts nothing. It is compared with them, account by account.
// FINANCIAL-DECISION CODE. When months are missing, the difference is what those months must total together. That is
// a printed total less printed amounts, so it may be stated; how it splits between the months is not known.
import { amountOf, handledBy, isControl, roundingAllowance, roundingOf, type Company, type Fact, type FactOf, type Paper, type Setup } from './facts'
import { addDays, monthOf, monthRange, type RebuildResult } from './engine'
import { lastDay } from './ledger'

export type ControlCheck = {
  company: string; paper: string; document: string; facts: string[]
  /** months: against the monthly papers of the same manager. books: against what went through the account. */
  against: 'months' | 'books'
  type: string; category: string | null; account: string | null; property: string | null
  from: string; to: string
  stated_cents: number; found_cents: number
  /** Stated less found. */
  difference_cents: number
  rounding_cents: number
  /** Months of the period with a paper missing, unreadable, partly read, or whose lines do not lead to its balance. */
  missing_months: string[]
  /** Every other month's own balances prove its lines were all read, so the difference belongs to the missing months alone. */
  sure: boolean
  result: 'agrees' | 'agrees_to_the_dollar' | 'months_missing' | 'differs' | 'cannot_check'
  note: string
  /** A person looked at the difference and settled it in resolutions.json. */
  decided?: boolean
}

const usd = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`
const say = (s: string) => s.replace(/_/g, ' ')

/** Do these properties make up the whole company? */
export const isWhole = (c: Company, properties: readonly string[]) => c.properties.length > 0 && c.properties.every((x) => properties.includes(x.key))
/** Which properties a paper speaks for: null means the whole company, or everything the manager who wrote it handles. */
export function propertiesOf(p: Paper, c: Company): string[] | null {
  const said = p.properties ?? (p.facts.length && p.facts.every((f) => f.property) ? [...new Set(p.facts.map((f) => f.property!))] : null)
  if (!said || isWhole(c, said)) return null
  if (p.kind !== 'manager_statement' || !c.managers.find((m) => m.key === p.subject)?.properties) return said
  const mine = new Set(monthRange(monthOf(p.period_start), monthOf(p.period_end)).flatMap((m) => handledBy(c, p.subject, m)))
  return mine.size && [...mine].every((x) => said.includes(x)) ? null : said
}
/** The properties there are to report on in a month: the company's, or one manager's. */
export const liveProperties = (c: Company, month: string, manager?: string) => handledBy(c, manager, month)

/** Is every day here, for every property the question is about? Papers may come one property at a time. */
export function covers(c: Company, papers: Paper[], from: string, to: string, property: string | null = null): boolean {
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const today = papers.filter((p) => p.period_start <= d && d <= p.period_end)
    const parts = today.map((p) => propertiesOf(p, c))
    if (parts.includes(null)) continue
    const have = new Set(parts.flatMap((x) => x ?? []))
    const want = property ? [property] : liveProperties(c, monthOf(d), papers[0]?.kind === 'manager_statement' ? papers[0].subject : undefined)
    if (!have.size || !want.every((x) => have.has(x))) return false
  }
  return true
}

/**
 * Months whose manager lines were all read, shown by printed balances wherever they are printed: two balances the lines
 * lead between, or one that agrees with everything read since the manager started. A year report's closing cash is enough.
 */
export function readInFull(c: Company, r: RebuildResult, subject: string): { proved: Set<string>; broken: Set<string> } {
  const proved = new Set<string>()
  const broken = new Set<string>()
  const m = c.managers.find((x) => x.key === subject)
  const b = r.balances.find((x) => x.company === c.id && x.subject === subject)
  if (!m || !b) return { proved, broken }
  const papers = r.papers.filter((p) => p.company === c.id && p.subject === subject && p.kind === 'manager_statement' && !isControl(p) && p.status === 'readable')
  const printed = [...b.printed].sort((x, y) => (x.date < y.date ? -1 : 1))
  for (let i = 1; i < printed.length; i++) {
    const [x, y] = [printed[i - 1], printed[i]]
    if (x.date >= y.date) { if (Math.abs(x.cents - y.cents) > x.rounding + y.rounding) broken.add(monthOf(y.date)); continue }
    const ls = b.lines.filter((l) => l.date > x.date && l.date <= y.date)
    const off = Math.abs(y.cents - x.cents - ls.reduce((s, l) => s + l.cents, 0))
    const ok = off <= x.rounding + y.rounding + roundingAllowance(ls.filter((l) => l.rounding).map((l) => l.cents), Math.max(0, ...ls.map((l) => l.rounding ?? 0)))
    const months = monthRange(monthOf(addDays(x.date, 1)), monthOf(y.date))
    if (!ok) for (const k of months) broken.add(k)
    else if (covers(c, papers, addDays(x.date, 1), y.date)) for (const k of months) proved.add(k)
  }
  const first = `${m.from > c.books_from ? m.from : c.books_from}-01`
  for (const t of r.tieouts) if (t.company === c.id && t.subject === subject && !t.stated && !t.unexplained_cents && t.date >= first && covers(c, papers, first, t.date)) for (const k of monthRange(monthOf(first), monthOf(t.date))) if (!broken.has(k)) proved.add(k)
  return { proved, broken }
}

export function checkControls(setup: Setup, r: RebuildResult): ControlCheck[] {
  const out: ControlCheck[] = []
  for (const c of setup.companies) {
    const mine = r.papers.filter((p) => p.company === c.id)
    const start = `${c.books_from}-01`
    const posting = mine.filter((p) => !isControl(p) && p.status !== 'unreadable' && !p.note?.includes('[set aside'))
    const readable = posting.filter((p) => p.status === 'readable')
    /** Months whose own statements are not all here, or have lines that could not be posted. */
    const short = (m: string) => {
      const [a, b] = [`${m}-01`, lastDay(m)]
      const on = <T extends { key: string; from: string; to?: string | null }>(xs: T[], kind: string) => xs.filter((x) => x.from <= m && (!x.to || m <= x.to)).some((x) => !covers(c, readable.filter((p) => p.kind === kind && p.subject === x.key), a, b))
      return on(c.bank_accounts, 'bank_statement') || on(c.managers, 'manager_statement') || c.loans.some((l) => l.from <= m && (!l.to || m <= l.to) && !readable.some((p) => p.kind === 'loan_statement' && p.subject === l.key && p.period_start <= b && p.period_end >= a))
        || r.unposted.some((u) => u.company === c.id && u.month === m)
    }
    for (const p of mine) if (isControl(p)) {
      const base = { company: c.id, paper: p.id, document: p.document }
      if (p.status !== 'readable' && !p.facts.length) {
        out.push({ ...base, facts: [], against: 'months', type: '', category: null, account: null, property: null, from: p.period_start, to: p.period_end, stated_cents: 0, found_cents: 0, difference_cents: 0, rounding_cents: 0, missing_months: [], sure: false, result: 'cannot_check', note: p.note ?? 'it could not be read' })
        continue
      }
      const each = roundingOf(p)
      const first = out.length
      /** blind: the other papers do not say which property an amount belongs to, so there is nothing to compare one property with. */
      const finish = (x: Omit<ControlCheck, 'difference_cents' | 'result' | 'note' | 'company' | 'paper' | 'document'>, what: string, blind = false) => {
        const difference_cents = x.stated_cents - x.found_cents
        const early = x.from < start || x.to > lastDay(setup.through)
        const result: ControlCheck['result'] = early || blind ? 'cannot_check' : difference_cents === 0 ? (x.rounding_cents ? 'agrees_to_the_dollar' : 'agrees') : Math.abs(difference_cents) <= x.rounding_cents ? 'agrees_to_the_dollar' : x.missing_months.length ? 'months_missing' : 'differs'
        const span = `${x.from} to ${x.to}`
        const note = result === 'cannot_check' ? `${what}, ${span}: ${early ? 'part of the period is outside these books' : 'it covers one property, and the other papers do not say which property their amounts belong to'}`
          : result === 'agrees' || result === 'agrees_to_the_dollar' ? `${what}, ${span}: ${usd(x.stated_cents)} agrees${result === 'agrees' ? '' : `, allowing ${usd(x.rounding_cents)} for rounding`}${x.missing_months.length ? `; ${x.missing_months.join(', ')} must total nothing` : ''}`
            : result === 'months_missing' ? `${what}, ${span}: ${x.missing_months.join(', ')} must total ${x.rounding_cents ? 'about ' : ''}${usd(difference_cents)}${x.missing_months.length > 1 ? ' together' : ''}${x.sure ? '' : ', if the other months were read in full'}`
              : `${what}, ${span}: this paper says ${usd(x.stated_cents)}, ${x.against === 'months' ? 'the monthly papers add up to' : 'the books have'} ${usd(x.found_cents)}`
        out.push({ ...base, ...x, difference_cents, result, note })
      }

      // ── The same lines, month by month ────────────────────────────────────────────────────
      const groups = new Map<string, Fact[]>()
      for (const f of p.facts) if (f.type === 'manager_charge' || f.type === 'manager_receipt' || f.type === 'manager_payment' || f.type === 'manager_remittance') {
        const span = f.period ?? { from: f.date, to: f.date }
        const k = [f.type, 'category' in f ? f.category : '', f.property ?? '', span.from, span.to].join('|')
        groups.set(k, [...(groups.get(k) ?? []), f])
      }
      const monthly = posting.filter((x) => x.kind === 'manager_statement' && x.subject === p.subject)
      const whole = propertiesOf(p, c)
      const { proved, broken } = readInFull(c, r, p.subject ?? '')
      const done = new Set<string>()
      const compare = (type: string, category: string, property: string | null, from: string, to: string, lines: Fact[]) => {
        // One line of the report written down twice, the same words at the same place, is one amount.
        const seen = new Set<string>()
        const stated = lines.filter((f) => { const k = JSON.stringify({ ...f, id: undefined }); return !seen.has(k) && !!seen.add(k) })
        const scope = property ? [property] : whole
        const same = monthly.flatMap((x) => {
          const own = propertiesOf(x, c)
          return x.facts.filter((f) => f.type === type && ('category' in f ? f.category : '') === category && 'date' in f && f.date >= from && f.date <= to
            && (!scope || scope.includes(f.property ?? '') || (own !== null && own.every((o) => scope.includes(o))))).map((f) => ({ f, each: roundingOf(x) }))
        })
        const missing = monthRange(monthOf(from < start ? start : from), monthOf(to)).filter((m) => !covers(c, monthly.filter((x) => x.status === 'readable'), `${m}-01` < from ? from : `${m}-01`, lastDay(m) > to ? to : lastDay(m), property) || broken.has(m))
        const others = monthRange(monthOf(from < start ? start : from), monthOf(to)).filter((m) => !missing.includes(m))
        const rounded = same.filter((x) => x.each)
        const inScope = (o: string) => !scope || scope.includes(o)
        const blind = !!scope && monthly.some((x) => {
          const own = propertiesOf(x, c)
          const mixed = own === null || (own.some(inScope) && !own.every(inScope))
          return mixed && x.facts.some((f) => f.type === type && !f.property && 'date' in f && f.date >= from && f.date <= to)
        })
        const sum = (fs: Fact[]) => fs.reduce((s, f) => s + amountOf(f, 'amount_cents'), 0)
        for (const x of same) done.add(x.f.id)
        finish({
          facts: lines.map((f) => f.id), against: 'months', type, category: category || null, account: c.categories[category] ?? null, property, from, to,
          stated_cents: sum(stated), found_cents: sum(same.map((x) => x.f)), rounding_cents: roundingAllowance([...(each ? stated.length ? stated.map((f) => amountOf(f, 'amount_cents')) : [0] : []), ...rounded.map((x) => amountOf(x.f, 'amount_cents'))], Math.max(each, ...rounded.map((x) => x.each))), missing_months: missing, sure: p.status === 'readable' && stated.length === lines.length && others.every((m) => proved.has(m)),
        }, `${say(type)}${category ? ` ${category}` : ''}${property ? ` (${property})` : ''}`, blind)
      }
      for (const [k, fs] of groups) { const [type, category, property, from, to] = k.split('|'); compare(type, category, property || null, from, to, fs) }
      // A category the monthly papers have and this report does not. It is a zero only where the report is known to print it.
      const declared = (k: string) => (p.prints === 'profit_and_loss' ? ['income', 'expense'].includes(c.accounts.find((a) => a.name === c.categories[k])?.type ?? '') : p.prints?.includes(k) ?? false)
      const spans = [...new Set([...groups.keys()].filter((k) => k.split('|')[2] === '').map((k) => k.split('|').slice(3).join('|')))]
      if (p.status === 'readable' && spans.length === 1) {
        const [from, to] = spans[0].split('|')
        const types = new Set([...groups.keys()].map((k) => k.split('|')[0]))
        const silent = new Map<string, true>()
        for (const f of monthly.flatMap((x) => x.facts)) if ((f.type === 'manager_charge' || f.type === 'manager_receipt' || f.type === 'manager_payment') && types.has(f.type) && declared(f.category) && f.date >= from && f.date <= to && !groups.has([f.type, f.category, '', from, to].join('|')) && !done.has(f.id)) silent.set(`${f.type}|${f.category}`, true)
        for (const k of silent.keys()) { const [type, category] = k.split('|'); compare(type, category, null, from, to, []) }
      }

      // The months already hold more than the whole period, in any one category: some month was misread, perhaps into
      // another category, or money was given back. Then no difference on this report belongs to the missing months alone.
      const over = out.slice(first).filter((x) => x.result === 'months_missing' && x.difference_cents < 0 && x.stated_cents >= 0)
      if (over.length) for (const x of out.slice(first)) if (x.result === 'months_missing') {
        x.sure = false
        x.note = over.includes(x) ? `${x.note.split(': ')[0]}: the months read already total ${usd(-x.difference_cents)} more than this report; one of them was misread, or ${x.missing_months.join(', ')} gave money back`
          : `${x.note.replace(/, if the other months were read in full$/, '')}, if the other months were read right`
      }

      // ── One account in the books ──────────────────────────────────────────────────────────
      // Several lines of a report can go to one account, and there can be one for each property: only their sum compares.
      const totals = new Map<string, FactOf<'control_total'>[]>()
      for (const f of p.facts) if (f.type === 'control_total') { const k = [f.account, f.period.from, f.period.to].join('|'); totals.set(k, [...(totals.get(k) ?? []), f]) }
      for (const fs of totals.values()) {
        const { account, side, period } = fs[0]
        const props = p.properties ?? fs.flatMap((f) => (f.property ? [f.property] : []))
        const blind = props.length > 0 && !isWhole(c, props)
        let ls = r.entries.filter((e) => e.company === c.id && e.date >= period.from && e.date <= period.to).flatMap((e) => e.lines).filter((l) => l.account === account)
        const sumOf = (xs: typeof ls) => xs.reduce((s, l) => s + l.debit_cents - l.credit_cents, 0) * (side === 'debit' ? 1 : -1)
        const all = fs.reduce((s, f) => s + (f.side === side ? f.amount_cents : -f.amount_cents), 0)
        // The same total printed twice is one total, unless the books have both.
        const twice = fs.length > 1 && fs.every((f) => f.side === side && f.amount_cents === fs[0].amount_cents && f.property === fs[0].property) && Math.abs(sumOf(ls) - all) > Math.abs(sumOf(ls) - fs[0].amount_cents)
        // A manager's report totals what went through the manager. What the company paid or received itself is no difference.
        const held = p.kind === 'manager_statement' ? c.managers.find((m) => m.key === p.subject)?.account : undefined
        const through = held ? r.entries.filter((e) => e.company === c.id && e.date >= period.from && e.date <= period.to && e.lines.some((l) => l.account === held)).flatMap((e) => e.lines).filter((l) => l.account === account) : null
        const stated_cents = twice ? fs[0].amount_cents : all
        if (through && sumOf(ls) !== stated_cents && Math.abs(sumOf(through) - stated_cents) < Math.abs(sumOf(ls) - stated_cents)) ls = through
        const found = sumOf(ls)
        const rounded = ls.map((l) => ({ cents: l.debit_cents + l.credit_cents, each: Math.max(0, ...l.parts.map((x) => r.rounding.get(x.fact) ?? 0)) })).filter((x) => x.each > 0)
        finish({
          facts: fs.map((f) => f.id), against: 'books', type: side, category: null, account, property: fs.length === 1 ? fs[0].property ?? null : null, from: period.from, to: period.to, stated_cents, found_cents: found,
          rounding_cents: roundingAllowance([...(each ? (twice ? fs.slice(0, 1) : fs).map((f) => f.amount_cents) : []), ...rounded.map((x) => x.cents)], Math.max(each, ...rounded.map((x) => x.each))), missing_months: monthRange(monthOf(period.from < start ? start : period.from), monthOf(period.to)).filter(short), sure: false,
        }, account, blind)
      }
    }
  }
  return out
}
