// Source-paper rebuild: what each missing or conflicting paper leaves unknown, month by month.
// FINANCIAL-DECISION CODE. Nothing here changes an entry or a balance. It answers, for a month that is
// not complete: which paper, which accounts, and how much, and says "not known" where it is not known.
//   * An amount is stated only when papers print it: a line that was not posted, or the difference
//     between a printed balance and the books. A later statement that prints a balance fixes the
//     amount for that account from then on, so one missing paper does not cloud it for good.
//   * The other side of an unknown amount is never worked out as "whatever is left".
import { isControl, placeOf, roundingAllowance, type Company, type Fact, type Setup } from './facts'
import type { CoverageMonth } from './coverage'
import { ALREADY_STATED, LENDER_RETURNED, addDays, knownNames, monthOf, monthRange, type RebuildResult } from './engine'
import { covers, propertiesOf } from './controls'
import { lastDay } from './ledger'
import { sayNobody, tellApart } from './names'

/** What the books still need on one account, debit positive. null: the account is affected, the amount is not known. */
export type Effect = {
  account: string; amount_cents: number | null; from: string; to: string | null
  /** The last day new income or expense from this paper can fall on; a yearly bill can be spread into the next year. */
  lasts: string
  /** The closing it is read from does not add up, and the line not read may be for this account too. */
  about?: true
}
export type Gap = {
  id: string; company: string
  /** The month of the paper that is missing or in doubt. */
  month: string
  /** Every month of a run of the same missing paper. One gap, however long the run. */
  months: string[]
  status: 'missing' | 'unreadable' | 'partial' | 'refused' | 'conflicting' | 'does_not_agree' | 'not_posted'
  /** The paper that would settle it, in words, and its file when there is one. */
  paper: string
  document: string | null
  effects: Effect[]
  /** A printed amount whose account only the paper can tell. */
  unplaced: { amount_cents: number; from: string; to: string | null; rounding_cents?: number; /** Sent and not yet seen at the bank. */ waiting?: true }[]
}
export type MonthGaps = {
  company: string; month: string
  /** about_cents: the amount is known only within the rounding of a whole-dollar paper, so it is never given as exact. */
  corrections: { account: string; amount_cents: number | null; about_cents?: number; gaps: string[] }[]
  unplaced: { amount_cents: number; gap: string; /** The amount is from a whole-dollar paper. */ rounding_cents?: number; waiting?: true }[]
  /** Accounts whose balance at this month end a statement's own printed balance leads to, and agrees with. */
  proved: { account: string; fact: string; rounding_cents: number }[]
}

type NewGap = Omit<Gap, 'id' | 'company' | 'months'>
const usd = (cents: number) => `$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`

/** Accounts a fact would move, and by how much, had it been posted. */
function wouldPost(c: Company, r: RebuildResult, f: Fact): [string | undefined, number | null][] {
  const cat = (k: string) => c.categories[k] ?? (k === 'security_deposit' ? c.roles.deposits_held
    : k.startsWith('loan.') ? c.loans.find((l) => `loan.${l.key}` === k)?.principal_account : k.startsWith('escrow.') ? c.loans.find((l) => `escrow.${l.key}` === k)?.escrow_account : c.roles[k as keyof Company['roles']])
  const accrual = c.basis === 'accrual'
  const paper = r.papers.find((p) => f.id.startsWith(`${p.id}:`))
  const loan = c.loans.find((l) => l.key === paper?.subject)
  const manager = c.managers.find((m) => m.key === paper?.subject)?.account
  const signed = (x: { side: string; amount_cents: number }) => (x.side === 'debit' ? x.amount_cents : -x.amount_cents)
  switch (f.type) {
    case 'loan_payment': return [[loan?.principal_account, f.principal_cents], [c.roles.loan_interest, f.interest_cents], [loan?.escrow_account, f.escrow_cents], [c.roles.loan_fees, f.fees_cents]]
    case 'escrow_deposit': return [[loan?.escrow_account, f.amount_cents]]
    case 'escrow_payment': return [[cat(f.category), null], [c.roles.payable, null], [loan?.escrow_account, -f.amount_cents]]
    case 'manager_remittance': return [[manager, -f.amount_cents], ...(f.paid_to === 'member' ? [[f.amount_cents > 0 ? c.roles.distributions : c.roles.contributions, f.amount_cents] as [string | undefined, number]] : [])]
    case 'manager_receipt': return [[manager, f.amount_cents], [accrual && f.category !== 'security_deposit' ? c.roles.receivable : cat(f.category), null]]
    case 'manager_payment': return [[manager, -f.amount_cents], [cat(f.category), null], ...(accrual ? [[c.roles.payable, null] as [string | undefined, null]] : [])]
    case 'manager_charge': return accrual ? [[c.roles.receivable, null], [cat(f.category), null]] : []
    case 'lease_charge': return accrual ? [[c.roles.receivable, null], [cat(f.category), null]] : []
    case 'bill': return [[cat(f.category), null], ...(accrual ? [[c.roles.payable, null], [c.spread_categories.includes(f.category) ? c.roles.prepaid : undefined, null]] as [string | undefined, null][] : [])]
    case 'closing_line': return f.shared_with ? [[f.category === 'cash' ? c.roles.closing_deposits : cat(f.category), null]] : [[f.category === 'cash' ? c.roles.closing_deposits : cat(f.category), f.category === 'cash' ? null : signed(f)]]
    case 'deposit_item': return [[accrual && f.category !== 'security_deposit' ? c.roles.receivable : cat(f.category), -f.amount_cents]]
    case 'owner_record': return [[f.kind === 'distribution' ? c.roles.distributions : c.roles.contributions, f.kind === 'distribution' ? f.amount_cents : -f.amount_cents]]
    case 'depreciation': return f.kind === 'depreciation' ? [[c.roles.depreciation, null], [c.roles.accumulated_depreciation, null]] : [[c.roles.amortization, null], [c.roles.accumulated_amortization, null]]
    case 'cpa_line': case 'opening_line': return [[f.account, signed(f)]]
    default: return []
  }
}

export function gaps(setup: Setup, r: RebuildResult, months: CoverageMonth[]): { gaps: Gap[]; months: MonthGaps[] } {
  const { nameKey, named } = tellApart(knownNames(setup, r.papers))
  const all: Gap[] = []
  const out: MonthGaps[] = []
  for (const c of setup.companies) {
    const start = `${c.books_from}-01`
    const mine = r.papers.filter((p) => p.company === c.id && !isControl(p))
    const entries = r.entries.filter((e) => e.company === c.id)
    const facts = mine.flatMap((p) => p.facts)
    const type = new Map(c.accounts.map((a) => [a.name, a.type]))
    const list: Gap[] = []
    /** Totals the missing months must reach, where no exact amount can be placed. */
    const spoken: { months: string[]; note: string }[] = []
    const add = (g: NewGap) => { list.push({ id: `${c.id}-gap-${String(list.length + 1).padStart(3, '0')}`, company: c.id, months: [g.month], ...g }) }
    /** Lines waiting for the same paper are one gap, so the list says what to look for, not every line. */
    const groups = new Map<string, { gap: Gap; count: number; total: number }>()
    const together = (key: string, g: NewGap, cents: number) => {
      const x = groups.get(key)
      if (!x) { add(g); groups.set(key, { gap: list[list.length - 1], count: 1, total: cents }); return }
      x.count++; x.total += cents
      x.gap.unplaced.push(...g.unplaced)
      for (const e of g.effects) {
        const same = e.amount_cents === null && x.gap.effects.find((y) => y.amount_cents === null && y.account === e.account && y.to === e.to)
        if (same) { if (e.from < same.from) same.from = e.from; if (e.lasts > same.lasts) same.lasts = e.lasts } else x.gap.effects.push(e)
      }
    }
    const effect = (account: string | undefined, amount_cents: number | null, from: string, to: string | null = null, lasts = lastDay(monthOf(from))): Effect[] => (account && amount_cents !== 0 ? [{ account, amount_cents, from: from < start ? start : from, to, lasts }] : [])
    const unknown = (accounts: Iterable<string | undefined>, from: string, to: string | null = null, lasts?: string) => [...new Set(accounts)].flatMap((a) => effect(a, null, from, to, lasts))
    /** A bill for a term is spread over up to twelve months on the accrual basis. */
    const spreads = (kind: string) => c.basis === 'accrual' && c.spread_categories.length > 0 && ['tax_bill', 'insurance_bill', 'invoice'].includes(kind)
    const later = (d: string, kind: string) => (spreads(kind) ? addDays(d, 366) : d)

    // ── Leases over a year whose commission is not in the books: what it is spread over is missing with it ──
    const rule = c.leasing_commissions
    const isCommission = (f: Fact) => (f.type === 'bill' || f.type === 'manager_payment') && !!rule?.categories.includes(f.category)
    const uncommissioned = rule ? facts.flatMap((f) => (f.type === 'lease_term' && !facts.some((x) => isCommission(x) && r.postedOn.has(x.id) && 'tenant' in x && !!x.tenant && nameKey(x.tenant) === nameKey(f.tenant)) ? [f] : [])) : []
    // A lease that could not be read, or whose dates were not, may have had one too.
    const undatedLeases = rule ? mine.filter((p) => p.kind === 'lease' && !p.facts.some((f) => f.type === 'lease_term' || f.type === 'lease_end') && (p.status !== 'readable' || facts.some((f) => f.type === 'lease_term'))) : []
    const commissionNear = (date: string) => [...uncommissioned.map((f) => f.from), ...undatedLeases.map((p) => p.period_start)].some((from) => date >= addDays(from, -365) && date <= addDays(from, 180))
    const commissionOpen = uncommissioned.length > 0 || facts.some((f) => isCommission(f) && !r.postedOn.has(f.id))

    // ── Accounts a kind of paper touches, learned from this company's other papers of that kind ──
    const touched = (kind: string, subject: string | null) => {
      const fs = mine.filter((p) => p.kind === kind && (subject === null || p.subject === subject)).flatMap((p) => p.facts)
      return fs.flatMap((f) => wouldPost(c, r, f).map(([a]) => a))
    }
    const throughBank = (account: string) => entries.filter((e) => e.lines.some((l) => l.account === account)).flatMap((e) => e.lines.map((l) => l.account)).filter((a) => a !== account)
    /** Accounts of bank lines that are usually split over several, by direction: one skipped rent deposit is rent and other charges. */
    const splits = (account: string, moneyIn: boolean) => entries.filter((e) => e.lines.length > 2 && e.lines.some((l) => l.account === account && (l.debit_cents > 0) === moneyIn)).flatMap((e) => e.lines.map((l) => l.account)).filter((a) => a !== account)
    const held = (kind: string, subject: string | null) => (kind === 'bank_statement' ? c.bank_accounts.find((x) => x.key === subject)?.account : kind === 'manager_statement' ? c.managers.find((x) => x.key === subject)?.account : undefined)
    const accountsOf = (kind: string, subject: string | null): (string | undefined)[] => {
      const loan = c.loans.find((l) => l.key === subject)
      const owed = c.basis === 'accrual' ? [c.roles.payable] : []
      const costs = facts.flatMap((f) => (f.type === 'bill' || f.type === 'manager_payment' ? [c.categories[f.category]] : []))
      const bill = (re: RegExp) => [...c.accounts.filter((a) => a.type === 'expense' && re.test(a.name)).map((a) => a.name), ...touched(kind, null), ...(c.basis === 'accrual' ? [c.roles.payable, c.roles.prepaid] : []), ...c.loans.map((l) => l.escrow_account)]
      switch (kind) {
        // What this account is known to pay, and what only a bank pays. Costs a manager pays are not in doubt because of it.
        case 'bank_statement': {
          const bank = held(kind, subject)!
          const seen = throughBank(bank)
          const unpaid = facts.flatMap((f) => (f.type === 'bill' && r.unpaid.includes(f.id) ? [c.categories[f.category]] : []))
          return [bank, ...(commissionOpen ? [rule!.asset] : []), ...seen, ...unpaid, ...(c.managers.length ? [] : costs), ...owed, ...c.managers.map((m) => m.account), c.roles.closing_deposits, c.roles.deposits_held, ...c.loans.flatMap((l) => [l.principal_account, l.escrow_account]), ...(c.loans.length ? [c.roles.loan_interest] : []), c.roles.distributions, c.roles.contributions, c.roles.due_from_affiliates, c.roles.due_to_affiliates]
        }
        // A deposit the manager holds can be kept as income, in a category no other month has.
        case 'manager_statement': return [held(kind, subject), ...(touched(kind, null).includes(c.roles.deposits_held) ? Object.values(c.categories).filter((a) => type.get(a) === 'income') : []), ...touched(kind, null).filter((a) => !c.managers.some((m) => m.account === a)), c.roles.deposits_held, ...(c.basis === 'accrual' ? [c.roles.receivable] : [])]
        // A lender that holds escrow pays taxes and insurance out of it, whether or not another statement shows it doing so.
        case 'loan_statement': return [loan?.principal_account, loan?.escrow_account, c.roles.loan_interest, ...touched(kind, subject), ...(loan?.escrow_account ? [...owed, ...c.accounts.filter((a) => a.type === 'expense' && /\btax|\binsur/i.test(a.name)).map((a) => a.name)] : [])]
        case 'tax_bill': return bill(/\btax/i)
        case 'insurance_bill': return bill(/insur/i)
        case 'invoice': return [...Object.values(c.categories).filter((a) => type.get(a) === 'expense'), ...(costs.length ? costs : c.accounts.filter((x) => x.type === 'expense').map((x) => x.name)), ...(c.basis === 'accrual' ? [c.roles.payable] : [])]
        case 'lease': return [...touched(kind, null), ...(c.basis === 'accrual' ? [c.roles.receivable] : []), c.categories.rent, c.roles.deposits_held]
        case 'cpa_schedule': return [c.roles.depreciation, c.roles.accumulated_depreciation, c.roles.amortization, c.roles.accumulated_amortization, ...touched(kind, null)]
        case 'amortization_schedule': return [loan?.principal_account, c.roles.loan_interest]
        case 'tax_return': return [c.roles.depreciation, c.roles.accumulated_depreciation, c.roles.amortization, c.roles.accumulated_amortization]
        case 'owner_record': return [c.roles.distributions, c.roles.contributions]
        case 'deposit_detail': return touched(kind, null)
        case 'closing_statement': return [c.roles.closing_deposits, c.roles.deposits_held, ...c.loans.flatMap((l) => [l.principal_account, l.escrow_account]), c.categories.building, c.categories.land, c.roles.loan_interest, c.roles.loan_fees, ...touched(kind, null), ...Object.values(c.categories)]
        default: return c.accounts.map((a) => a.name)
      }
    }

    // ── What a year, year-to-date or trailing report says the missing months total ───────────
    /** One report per account, so two reports over the same months are not added together. Only amounts exact to the cent. */
    const bounds: { subject: string; account: string; cents: number; missing: string[]; note: string }[] = []
    const billed = new Set(facts.flatMap((f) => (f.type === 'bill' ? [f.category] : [])))
    for (const x of r.controls) if (x.company === c.id && x.against === 'months' && x.result === 'months_missing' && x.sure && !x.rounding_cents && !x.property && x.account && x.missing_months.length) {
      const pl = ['income', 'expense'].includes(type.get(x.account) ?? '')
      // The other side of each amount follows the basis; an invoiced cost on the accrual basis settles payables instead.
      const fits = x.type === 'manager_payment' ? c.basis === 'cash' || !billed.has(x.category!) : x.type === 'manager_charge' ? c.basis === 'accrual' : x.type === 'manager_receipt' && c.basis === 'cash'
      const subject = r.papers.find((p) => p.id === x.paper)?.subject
      if (!pl || !fits || !subject || propertiesOf(r.papers.find((p) => p.id === x.paper)!, c)) continue
      const cents = x.type === 'manager_payment' ? x.difference_cents : -x.difference_cents
      const same = bounds.find((b) => b.account === x.account)
      // Two lines of one report can share an account; another report may not add to it.
      if (same && (same.note.startsWith(`${x.document}: `) && same.missing.join() === x.missing_months.join())) { same.cents += cents; same.note += `, ${x.note}`; continue }
      if (!same) bounds.push({ subject, account: x.account, cents, missing: x.missing_months, note: `${x.document}: ${x.note}` })
    }
    for (const x of r.controls) if (x.company === c.id && x.result === 'months_missing' && !bounds.some((b) => b.note.includes(x.note))) spoken.push({ months: x.missing_months, note: `${x.document}: ${x.note}` })

    /** Accounts a year report says the months not read in full must hold something in, even when no other month has it. */
    const toldFor = (subject: string | null, month: string) => r.controls.flatMap((x) => (x.company === c.id && x.result === 'months_missing' && x.account && x.missing_months.includes(month) && r.papers.find((p) => p.id === x.paper)?.subject === subject ? [x.account] : []))
    /** The bank shows nothing from this manager for the month: what it sent may have gone to a member instead. What came in the first ten days was the month before's. */
    const sentElsewhere = (subject: string | null, month: string) => {
      const m = c.managers.find((x) => x.key === subject)
      return m && !entries.some((e) => e.date > `${month}-10` && e.date <= addDays(lastDay(month), 10) && e.lines.some((l) => l.account === m.account && l.credit_cents > 0) && e.lines.some((l) => c.bank_accounts.some((b) => b.account === l.account) && l.debit_cents > 0)) ? [c.roles.distributions, c.roles.contributions] : []
    }
    /** The month's own report is not here. Only then is a year's total less the other months what that month held: if a report is here
     *  and does not add up, the year report may as well be the one misread. */
    const lacks = (subject: string | null, month: string) => months.some((x) => x.company === c.id && x.month === month && x.needs.some((n) => n.kind === 'manager_statement' && n.subject === subject && (n.status === 'missing' || n.status === 'unreadable')))
    // ── Papers that are missing, unreadable, partial or refused ─────────────────────────────
    const runs = new Map<string, { gap: Gap; status: string; detail: string; first: string; next: string; notes: string[] }>()
    const after = (when: string) => (when.length === 4 ? String(Number(when) + 1) : monthOf(addDays(`${when}-28`, 5)))
    const seen = new Set<string>()
    for (const m of months.filter((x) => x.company === c.id)) for (const n of m.needs) if (n.status !== 'present') {
      const yearly = !['bank_statement', 'manager_statement', 'loan_statement'].includes(n.kind)
      const k = `${n.kind}|${n.subject}|${yearly ? m.month.slice(0, 4) : m.month}`
      if (seen.has(k)) continue
      seen.add(k)
      const direct = n.kind === 'bank_statement' && c.managers.length > 0 && !c.managers.some((x) => x.handles_all) ? '; a cost or rent paid straight through this account would not show' : ''
      const from = `${m.month}-01` // for a yearly paper, the month it is expected in
      const paper = r.papers.find((p) => n.papers.includes(p.id) && p.status !== 'readable')
      if (n.kind === 'cpa_schedule') add({ month: `${m.month.slice(0, 4)}-12`, status: n.status as Gap['status'], paper: `cpa schedule for ${m.month.slice(0, 4)}: ${n.detail}; it can also move costs between accounts at year end`, document: paper?.document ?? null, effects: unknown([...c.accounts.filter((a) => a.type === 'expense').map((a) => a.name), ...Object.values(c.categories)], `${m.month.slice(0, 4)}-12-31`), unplaced: [] })
      const bounded = n.kind === 'manager_statement' ? bounds.filter((b) => b.subject === n.subject && b.missing.includes(m.month) && b.missing.every((k) => lacks(n.subject, k))) : []
      const until = (e: Effect): Effect[] => { const b = e.amount_cents === null ? bounded.find((x) => x.account === e.account) : undefined; const last = b && `${b.missing[b.missing.length - 1]}-01`; return !b ? [e] : m.month === b.missing[b.missing.length - 1] ? effect(b.account, b.cents, last!) : [{ ...e, to: last! }] }
      const label = `${n.kind.replace(/_/g, ' ')}${n.subject ? ` ${n.subject}` : ''} for `
      const told = n.kind === 'manager_statement' ? [...toldFor(n.subject, m.month), ...sentElsewhere(n.subject, m.month)] : []
      const effects = unknown([...accountsOf(n.kind, n.subject), ...told], from, null, yearly ? later(`${m.month.slice(0, 4)}-12-31`, n.kind) : undefined).flatMap(until)
      const when = yearly ? m.month.slice(0, 4) : m.month
      // The same paper missing month after month is one thing to find.
      const run = runs.get(`${n.kind}|${n.subject}`)
      const notes = [...new Set(bounded.map((b) => b.note))]
      if (run && run.status === n.status && run.detail === n.detail && run.next === when) {
        run.gap.months.push(m.month)
        run.gap.effects.push(...effects)
        run.gap.paper = `${label}${run.first} to ${when} (${run.gap.months.length} ${yearly ? 'years' : 'months'}): ${n.detail}${direct}`
        for (const x of notes) if (!run.notes.includes(x)) run.notes.push(x)
        if (run.notes.length) run.gap.paper += `; ${run.notes.join('; ')}`
        run.next = after(when)
        continue
      }
      add({ month: m.month, status: n.status as Gap['status'], paper: `${label}${when}: ${n.detail}${direct}${notes.length ? `; ${notes.join('; ')}` : ''}`, document: paper?.document ?? null, effects, unplaced: [] })
      runs.set(`${n.kind}|${n.subject}`, { gap: list[list.length - 1], status: n.status, detail: n.detail, first: when, next: after(when), notes })
    }
    for (const p of mine) if (p.status !== 'readable' && !['bank_statement', 'manager_statement', 'loan_statement'].includes(p.kind)) {
      add({ month: monthOf(p.period_start < start ? start : p.period_start), status: p.status, paper: `${p.kind.replace(/_/g, ' ')} dated ${p.period_start}: ${p.note ?? 'it could not be read'}`, document: p.document, effects: unknown(accountsOf(p.kind, p.subject ?? null), p.period_start, null, later(p.period_end, p.kind)), unplaced: [] })
    }
    for (const x of r.rejected) if (x.company === c.id) {
      add({ month: monthOf(x.period_start < start ? start : x.period_start), status: 'refused', paper: `${x.kind.replace(/_/g, ' ')} dated ${x.period_start}: ${x.problems[0]}`, document: x.document, effects: unknown(accountsOf(x.kind, x.subject), x.period_start, null, later(x.period_end, x.kind)), unplaced: [] })
    }

    // ── Printed balances ─────────────────────────────────────────────────────────────────────
    const daysOf = (ps: { period_start: string; period_end: string }[]) => { const s = new Set<string>(); for (const p of ps) for (let d = p.period_start; d <= p.period_end; d = addDays(d, 1)) s.add(d); return s }
    const bankDays = new Map(c.bank_accounts.map((b) => [b.key, daysOf(mine.filter((p) => p.kind === 'bank_statement' && p.subject === b.key && p.status === 'readable'))]))
    const waitingForever = new Set(r.unposted.map((u) => u.fact))
    /** Days a bank statement is missing, or was read wrong. Bank accounts come first in `balances` order below. */
    const bankBroken: [string, string][] = []
    const bankDay = (d: string) => c.bank_accounts.every((b) => monthOf(d) < b.from || (b.to && monthOf(d) > b.to) || bankDays.get(b.key)!.has(d)) && !bankBroken.some(([x, y]) => x < d && d <= y)
    /** The days an unposted payment may have reached the bank unseen: null when every nearby statement is here and does not show it. */
    const hole = (date: string): { first: string; last: string } | null => {
      let first: string | null = null
      for (let n = 0; n <= 25 && !first; n++) if (!bankDay(addDays(date, n))) first = addDays(date, n)
      if (!first) return null
      let last = first
      while (last < addDays(date, 40) && !bankDay(addDays(last, 1))) last = addDays(last, 1)
      return { first, last }
    }
    /** Another paper states exactly the amount a bank statement skipped, in those days: that paper says what it was. */
    const matched = (cents: number, from: string, to: string) => r.unposted.some((u) => {
      const f = u.company === c.id ? r.facts.get(u.fact) : undefined
      return !!f && 'date' in f && f.date >= addDays(from, -7) && f.date <= to
        && (f.type === 'loan_payment' ? cents === -f.total_cents : f.type === 'manager_remittance' ? cents === f.amount_cents : f.type === 'owner_record' && cents === (f.kind === 'contribution' ? f.amount_cents : -f.amount_cents))
    })
    /** Bills nothing paid, of exactly the amount a bank statement skipped. */
    const owed = (cents: number, by: string) => facts.flatMap((f) => (f.type === 'bill' && f.amount_cents === cents && r.unpaid.includes(f.id) && f.date <= by && f.date >= addDays(by, -210) ? wouldPost(c, r, f).map(([a]) => a) : []))
    const viaBank = new Map(r.unposted.filter((u) => u.company === c.id).flatMap((u) => { const f = r.facts.get(u.fact)!; return f.type === 'manager_remittance' || f.type === 'loan_payment' || (f.type === 'escrow_payment' && u.reason.startsWith(LENDER_RETURNED)) ? [[f.id, f.date] as const] : [] }))
    /** A bank line that names this manager or lender, about then, and that nothing explains. */
    const unclear = (fact: string, date: string) => {
      const subject = mine.find((p) => fact.startsWith(`${p.id}:`))?.subject
      const name = c.managers.find((m) => m.key === subject)?.name ?? c.loans.find((l) => l.key === subject)?.lender
      return !!name && r.unposted.some((u) => { const t = u.company === c.id ? r.facts.get(u.fact) : undefined; return t?.type === 'bank_transaction' && t.date >= addDays(date, -5) && named(name, t.description) })
    }
    /** Money the bank received from a manager just after this day, with no report saying when it was sent. */
    const unreported = (account: string, subject: string, e: string) => entries.some((x) => x.date > e && x.date <= addDays(e, 10) && x.lines.some((l) => l.account === account && l.credit_cents > 0) && x.lines.some((l) => l.parts.some((p) => r.facts.get(p.fact)?.type === 'bank_transaction')) && !x.lines.some((l) => l.parts.some((p) => r.facts.get(p.fact)?.type === 'manager_remittance')))
      || r.unposted.some((u) => { const t = u.company === c.id ? r.facts.get(u.fact) : undefined; const m = c.managers.find((x) => x.key === subject); return t?.type === 'bank_transaction' && !!m && t.date > e && t.date <= addDays(e, 10) && named(m.name, t.description) })
    const checked = new Map<string, (month: string) => { cents: number; fact: string; rounding: number; /** Printed once, and nothing else confirms it was read right. */ once: boolean; /** Carried on from an earlier balance by the lines read since. A line nobody read would not show, so it proves nothing. */ carried: boolean } | null>()
    for (const b of r.balances.filter((x) => x.company === c.id).sort((x, y) => Number(y.kind === 'bank_statement') - Number(x.kind === 'bank_statement'))) {
      // The days whose lines were read: only papers that show this account. A schedule expects payments and shows none,
      // a monthly statement that prints no escrow balance does not say what the lender paid out, and an escrow history
      // does not say what was paid on the loan.
      const escrow = b.kind === 'loan_statement' && c.loans.some((l) => l.escrow_account === b.account)
      const ps = mine.filter((p) => p.subject === b.subject && p.kind === b.kind && p.status !== 'unreadable' && p.facts.length && (b.kind !== 'loan_statement' || p.facts.some((f) => (escrow ? f.type === 'escrow_payment' || (f.type === 'loan_balance' && f.escrow_cents !== undefined) : f.type === 'loan_payment' || (f.type === 'loan_balance' && f.principal_cents !== undefined)))))
      const lines = b.lines
      const rounds = lines.filter((l) => l.rounding)
      /** What rounding in the papers can explain over these lines. */
      const allowed = (from: string, to: string, ...ps: { rounding: number }[]) => roundingAllowance(rounds.filter((l) => l.date > from && l.date <= to).map((l) => l.cents), Math.max(0, ...rounds.map((l) => l.rounding!))) + ps.reduce((s, p) => s + p.rounding, 0)
      const between = (from: string, to: string) => lines.filter((l) => l.date > from && l.date <= to).reduce((s, l) => s + l.cents, 0)
      let printed = [...b.printed].sort((x, y) => (x.date < y.date ? -1 : 1))
      // Two printed balances with lines between them that do not lead from one to the other: a line was skipped or misread.
      const days = daysOf(ps)
      // One property's report does not cover the days of another's.
      if (c.properties.length && b.kind === 'manager_statement') for (const d of days) if (!covers(c, ps, d, d)) days.delete(d)
      const covered = (from: string, to: string) => { for (let d = addDays(from, 1); d <= to; d = addDays(d, 1)) if (!days.has(d)) return false; return true }
      // A balance is sure when the lines lead to it from another printed balance, or from it to one, or when it is printed twice.
      type Printed = (typeof printed)[number]
      const meets = (p: Printed, q: Printed) => { const [x, y] = p.date <= q.date ? [p, q] : [q, p]; return covered(x.date, y.date) && Math.abs(y.cents - x.cents - between(x.date, y.date)) <= allowed(x.date, y.date, x, y) }
      const near = (p: Printed) => { const i = printed.indexOf(p); return printed.slice(Math.max(0, i - 3), i + 4).filter((q) => q !== p) }
      const linked = (p: Printed) => near(p).some((q) => q.date !== p.date && meets(p, q))
      const misread = printed.flatMap((p) => { const q = linked(p) ? undefined : near(p).find((o) => o.date === p.date && !meets(p, o) && linked(o)); return q ? [{ p, q }] : [] })
      for (const { p, q } of misread) {
        const [s, o] = [r.facts.get(p.fact)!.source, r.facts.get(q.fact)!.source]
        add({ month: monthOf(p.date < start ? start : p.date), status: 'does_not_agree', paper: `${s.document} ${placeOf(s)}: it was read as ${usd(p.cents)} on ${p.date}, and ${o.document} ${placeOf(o)} prints ${usd(q.cents)} for the same day, which is where the lines lead; the first balance may be misread`, document: s.document, effects: [], unplaced: [] })
      }
      printed = printed.filter((p) => !misread.some((x) => x.p === p))
      const wrong: [string, string][] = []
      for (let i = 1; i < printed.length; i++) {
        const [x, y] = [printed[i - 1], printed[i]]
        const raw = y.cents - x.cents - between(x.date, y.date)
        const off = Math.abs(raw) <= allowed(x.date, y.date, x, y) ? 0 : raw
        if (!off || x.date === y.date) { if (off) wrong.push([addDays(x.date, -1), y.date]); continue }
        if (!covered(x.date, y.date)) continue // the missing statement says so itself
        wrong.push([x.date, y.date])
        if (b.kind === 'bank_statement') bankBroken.push([x.date, y.date])
        const s = r.facts.get(y.fact)!.source
        add({ month: monthOf(y.date), status: 'does_not_agree', paper: `${s.document} ${placeOf(s)}: the lines read do not lead from ${usd(x.cents)} on ${x.date} to ${usd(y.cents)} on ${y.date}; ${allowed(x.date, y.date, x, y) ? 'about ' : ''}${usd(off)} was skipped or misread${near(y).some((q) => meets(y, q)) ? '' : ', or the last balance itself was'}`, document: s.document,
          effects: unknown(b.kind === 'bank_statement' ? [b.account, ...(matched(off, x.date, y.date) ? [] : splits(b.account, off > 0)), ...owed(-off, y.date)] : [b.account, ...accountsOf(b.kind, b.subject), ...(b.kind === 'manager_statement' ? toldFor(b.subject, monthOf(y.date)) : [])], addDays(x.date, 1)), unplaced: allowed(x.date, y.date, x, y) ? [] : [{ amount_cents: -off, from: addDays(x.date, 1), to: null }] })
      }
      // At each month end: the nearest printed balance that readable lines connect to it.
      const usable = (from: string, to: string) => from === to || (covered(from, to) && !wrong.some(([x, y]) => x < to && y > from))
      checked.set(b.account, (month) => {
        const e = lastDay(month)
        const after = printed.find((p) => p.date >= e && usable(e, p.date))
        const before = after ? undefined : printed.slice().reverse().find((p) => p.date <= e && usable(p.date, e))
        const p = after ?? before
        if (!p) return null
        const paper = after ? p.cents - between(e, p.date) : p.cents + between(p.date, e)
        const books = entries.reduce((s, x) => s + (x.date <= e ? x.lines.reduce((n, l) => n + (l.account === b.account ? l.debit_cents - l.credit_cents : 0), 0) : 0), 0)
        // A payment its sender reports and the bank has not shown yet: on its way until the statement that hides it.
        // With no report for the month end, a payment the bank shows (or may hide) soon after may already have left. Only the report says when.
        const nearHole = Array.from({ length: 10 }, (_, n) => addDays(e, n + 1)).some((d) => d <= lastDay(setup.through) && !bankDay(d))
        let blurred = b.kind === 'manager_statement' && !days.has(e) && (nearHole || unreported(b.account, b.subject, e))
        const pending = (id: string) => {
          const date = viaBank.get(id)
          if (!waitingForever.has(id)) {
            // Too late in the books for the bank to have to show it. Unless its statement is missing, or shows something else from the same sender.
            const f = r.facts.get(id)
            if (f && 'date' in f && (f.type === 'manager_remittance' || f.type === 'loan_payment') && (Array.from({ length: 31 }, (_, n) => addDays(f.date, n)).some((d) => d <= e && !bankDay(d)) || unclear(f.id, f.date))) blurred = true
            return true
          }
          const h = date ? hole(date) : null
          // A lender's payment clears the bank within days, so a statement missing later on does not hide it. A payoff may be the
          // closing's, and never reach this bank at all: then nothing here says that it was on its way.
          const loan = r.facts.get(id)?.type === 'loan_payment'
          if (!h || e >= h.last || (loan && h.first > addDays(date!, 10))) return false
          if (e >= h.first || (loan && r.unposted.some((u) => { const f = u.company === c.id ? r.facts.get(u.fact) : undefined; return f?.type === 'closing_line' && f.category === `loan.${b.subject}` }))) blurred = true
          return true
        }
        const onTheWay = lines.reduce((s, l) => { const on = r.postedOn.get(l.id); return s + (l.date <= e ? (on ? on > e : pending(l.id)) ? l.cents : 0 : on && on <= e ? -l.cents : 0) }, 0)
        const left = paper - books - onTheWay
        // The balance itself was already compared with the books; only the lines between it and month end can add to that.
        const t = r.tieouts.find((x) => x.fact === p.fact)
        const sent = rounds.reduce((s, l) => { const on = r.postedOn.get(l.id); return s + ((l.date <= e) !== (!!on && on <= e) && (l.date <= e || on) ? l.rounding! : 0) }, 0)
        const slack = t ? (t.unexplained_cents ? p.rounding : t.rounding_cents) + allowed([e, p.date].sort()[0], [e, p.date].sort()[1]) : allowed('0000-01-01', e, p)
        const fits = Math.abs(left) <= slack
        // A payment that left for the lender just before this day, and that nothing says how to split: a balance that agrees with the books without it is from before it arrived.
        if (fits && b.kind === 'loan_statement' && r.unposted.some((u) => { const f = u.company === c.id ? r.facts.get(u.fact) : undefined; return !!f && 'date' in f && f.date <= e && f.date > addDays(e, -15) && !!r.mayPay.get(u.fact)?.includes(b.account) })) blurred = true
        // The report does not add up, and money left this manager soon after: a payment may be the line not read, and then it was still on its way.
        if (!fits && b.kind === 'manager_statement' && (nearHole || unreported(b.account, b.subject, e))) blurred = true
        // Counted back over lines no earlier balance leads into: a line skipped on that very paper would be in the amount.
        const alone = !!after && p.date !== e && !printed.some((q) => q.date <= e && meets(q, p))
        return blurred ? null : { carried: !after, once: alone || !near(p).some((q) => meets(p, q)), cents: fits ? 0 : left, fact: p.fact, rounding: fits ? Math.max(slack, (p.rounding || sent) && Math.abs(left) + p.rounding + sent) : slack }
      })
    }

    // ── Payments the manager reports and a missing bank statement hides ─────────────────────
    for (const x of r.clearing) if (x.company === c.id) {
      const [first, last] = [monthOf(x.from), monthOf(x.to)]
      const at = `${last}-01`
      const effects = [...(first < last ? unknown([c.roles.manager_clearing], x.from, at) : []), ...effect(c.roles.manager_clearing, -x.amount_cents, at)]
      // Until it reached the bank, books kept by the bank's dates still show it with the manager.
      const waits = first < last ? [{ amount_cents: x.amount_cents, from: x.from, to: at, waiting: true as const, ...(r.rounding.has(x.fact) ? { rounding_cents: r.rounding.get(x.fact)! } : {}) }] : []
      const g = list.find((y) => y.paper.startsWith('bank statement') && y.status !== 'does_not_agree' && y.months.includes(x.statements[0]?.month ?? first))
      if (g) { g.effects.push(...effects); g.unplaced.push(...waits) }
      else { const s = r.facts.get(x.fact)!.source; add({ month: first, status: 'missing', paper: `a bank statement for ${first}: ${s.document} ${placeOf(s)} says ${usd(x.amount_cents)} was sent, and no bank account is set up to receive it`, document: null, effects, unplaced: waits }) }
    }
    // ── Leasing commissions whose lease nobody has read ─────────────────────────────────────
    for (const x of r.commissions) if (x.company === c.id) {
      const s = r.facts.get(x.fact)!.source
      add({ month: monthOf(x.date), status: 'missing', paper: `${x.needs}: ${usd(x.amount_cents)} of leasing commission on ${s.document} ${placeOf(s)} stays whole until then`, document: null, effects: unknown([c.leasing_commissions!.asset, c.leasing_commissions!.expense], x.date, null, lastDay(setup.through)), unplaced: [] })
    }

    /** The month before a deposit, and every month before that whose bank statement is missing: earlier deposits like it would not show. */
    const firstUnseen = (date: string) => { let m = monthOf(addDays(`${monthOf(date)}-01`, -1)); const before = (x: string) => monthOf(addDays(`${x}-01`, -1)); while (`${m}-01` > start && (!bankDay(`${m}-15`) || !bankDay(`${before(m)}-15`))) m = before(m); return `${m}-01` < start ? start : `${m}-01` }
    /** And the last month after it, as far as the bank statements stay missing: a tenant nobody billed goes on owing. */
    const lastUnseen = (date: string) => { let m = monthOf(date); for (;;) { const n = monthOf(addDays(`${m}-28`, 5)); if (n > setup.through || bankDay(`${n}-15`)) return lastDay(m); m = n } }
    // ── Amounts papers print that are not in the books ───────────────────────────────────────
    for (const u of r.unposted) if (u.company === c.id) {
      const f = r.facts.get(u.fact)!
      const date = 'date' in f && f.date >= start ? f.date : `${u.month}-01`
      const s = f.source
      const cited = `${usd(u.amount_cents)} on ${s.document} ${placeOf(s)}`
      if (f.type !== 'bank_transaction') {
        const seenLate = viaBank.has(f.id) ? hole(date) : null
        // A lender's payment clears within days. A statement that is missing weeks later does not say when it was paid.
        const h = seenLate && f.type === 'loan_payment' && seenLate.first > addDays(date, 10) ? null : seenLate
        // Which month the bank paid it is not known. When that could be in either of two years, neither is the year's own income or expense for it.
        const turn = h && h.first.slice(0, 4) < h.last.slice(0, 4) ? `${Number(h.last.slice(0, 4)) + 1}-01-01` : null
        const during = (a: string | undefined, n: number | null) => (turn && a && n !== null && ['income', 'expense'].includes(type.get(a) ?? '')
          ? [...effect(a, null, h!.first, turn, h!.last), ...effect(a, n, addDays(turn, -1))] : effect(a, n, h ? h.last : date, null, f.type === 'bill' && f.service_to ? f.service_to : undefined))
        // A closing has several lines for one account, so the one not read may belong with one that was.
        // The lines of an opening sheet or a CPA entry that do not add up may each be the misread one.
        const about = (f.type === 'closing_line' || f.type === 'cpa_line' || f.type === 'opening_line') && / do not balance/.test(u.reason) ? { about: true as const } : {}
        together(`${s.document}|${u.reason}`, { month: u.month, status: /different|copy|already states/.test(u.reason) ? 'conflicting' : 'not_posted', paper: `${cited}: ${u.reason}; needs ${u.needs}`, document: s.document, effects: wouldPost(c, r, f).map(([a, n]) => [a, u.reason === ALREADY_STATED ? null : n] as const).flatMap(([a, n]) => during(a, n)).map((e) => (e.amount_cents === null ? e : { ...e, ...about })).concat(h && monthOf(h.first) < monthOf(h.last) ? unknown(wouldPost(c, r, f).map(([a]) => a), h.first, h.last) : []).concat(unknown(r.mayPay.get(u.fact) ?? [], date)), unplaced: [] }, u.amount_cents)
        continue
      }
      const text = f.description
      const lender = c.loans.filter((l) => named(l.lender, text))
      const manager = c.managers.find((m) => named(m.name, text))
      const vendors = facts.flatMap((x) => ((x.type === 'bill' || x.type === 'manager_payment') && x.vendor && named(x.vendor, text) ? [x] : []))
      // A commission or the lease's dates name a tenant too, and say nothing about what the tenant pays.
      const tenants = facts.filter((x) => 'tenant' in x && !['bill', 'manager_payment', 'lease_term'].includes(x.type) && x.tenant && named(x.tenant, text))
      const affiliate = setup.companies.some((o) => o !== c && [o.name, ...o.aliases].some((n) => named(n, text)))
      const out = f.amount_cents < 0
      let accounts: (string | undefined)[] = []
      let needs = u.needs
      let early = false
      /** An invoice of the same payee that nothing paid. It stays in payables by its own amount, not by this one. */
      let owing: Fact | undefined
      if (affiliate) accounts = [c.roles.due_from_affiliates, c.roles.due_to_affiliates]
      else if (manager) { accounts = [manager.account]; needs = `the ${manager.name} statement for ${monthOf(date)}` }
      else if (lender.length && out) { accounts = lender.flatMap((l) => [l.principal_account, l.escrow_account, c.roles.loan_interest, c.roles.loan_fees]); needs = `the ${lender[0].lender} statement for ${monthOf(date)}` }
      else if (vendors.length && out) { accounts = vendors.flatMap((v) => wouldPost(c, r, v).map(([a]) => a)).filter((a) => a !== c.roles.payable && !c.managers.some((m) => m.account === a)); early = true; needs = `the ${vendors[0].vendor} invoice behind it`; owing = c.basis === 'accrual' ? vendors.find((v) => v.type === 'bill' && r.unpaid.includes(v.id) && r.postedOn.has(v.id) && v.date <= addDays(date, 10) && v.date >= addDays(date, -180)) : undefined; if (owing) needs += `: one for ${usd(owing.amount_cents)} is in the books unpaid, and one of the two amounts may be misread` }
      else if (tenants.length) accounts = tenants.flatMap((x) => wouldPost(c, r, x).map(([a]) => a)).filter((a) => !c.managers.some((m) => m.account === a))
      else if (/\b(title|settlement|closing|earnest)\b/i.test(text)) { accounts = accountsOf('closing_statement', null); needs = 'the closing statement behind it' }
      else if (out && /insur|\bins\b|mutual|assurance|indemnity/i.test(text)) { accounts = accountsOf('insurance_bill', null).filter((a) => a !== c.roles.payable); early = true; needs = 'the insurance bill behind it' }
      else if (out && /\btax|treas|county/i.test(text)) { accounts = accountsOf('tax_bill', null).filter((a) => a !== c.roles.payable); early = true; needs = 'the tax bill behind it' }
      else if (/distrib|draw|owner|member|contrib|capital/i.test(text)) accounts = [c.roles.distributions, c.roles.contributions]
      else if (out && commissionNear(date)) { accounts = [c.leasing_commissions!.asset, c.leasing_commissions!.expense]; early = true; needs = 'the invoice or record behind it; it may be the commission for a lease whose commission was not read' }
      else if (out) early = true
      else {
        // Nobody in the papers is named, so it is most likely a tenant whose lease is missing: rent, charges or a deposit.
        accounts = [...Object.values(c.categories).filter((a) => type.get(a) === 'income'), c.roles.deposits_held, ...(c.basis === 'accrual' ? [c.roles.receivable] : [])]
        needs = 'the lease, deposit slip or remittance advice behind it'
      }
      // On the accrual basis the bill was owed before it was paid, perhaps in an earlier month. So was a tenant's rent, a month at most.
      const since = c.basis !== 'accrual' ? date : early ? addDays(date, -60) : !out && accounts.includes(c.roles.receivable) ? firstUnseen(date) : date
      // Not a payment the lender's statements show, so it may be a fee, billed the month before.
      const feeEarlier = c.basis === 'accrual' && lender.length > 0 && out && !affiliate && !manager && !facts.some((x) => x.type === 'loan_payment' && x.total_cents === -f.amount_cents) ? unknown([c.roles.loan_fees, c.roles.payable], addDays(date, -60), date) : []
      const bank = c.bank_accounts.find((b) => mine.some((p) => p.subject === b.key && u.fact.startsWith(`${p.id}:`)))?.account
      together(`${sayNobody(text) || u.fact}|${out}|${needs}`, { month: u.month, status: 'not_posted', paper: `${cited} ("${text}"): ${u.reason}; needs ${needs}`, document: s.document,
        effects: [...unknown(r.mayPay.get(u.fact) ?? [], since), ...feeEarlier, ...effect(bank, f.amount_cents, date), ...unknown(accounts, since, null, rule && accounts.includes(rule.expense) ? lastDay(setup.through) : early && accounts.includes(c.roles.prepaid) ? addDays(date, 366) : c.basis === 'accrual' && !out && accounts.includes(c.roles.receivable) ? lastUnseen(date) : date), ...(owing ? unknown([c.roles.payable], since) : early && since < date ? unknown([c.roles.payable], since, date) : [])], unplaced: [{ amount_cents: -f.amount_cents, from: since < start ? start : since, to: null }] }, u.amount_cents)
    }
    // An opening sheet, a CPA entry or a closing balances on paper. When the lines read do not, one was skipped or misread, and by how much is known.
    for (const p of mine) {
      const sides = new Map<string, number>()
      for (const f of p.facts) if (f.type === 'opening_line' || f.type === 'cpa_line' || (f.type === 'closing_line' && !f.shared_with)) { const k = f.type === 'opening_line' ? '' : `${f.type}|${f.entry}`; sides.set(k, (sides.get(k) ?? 0) + (f.side === 'debit' ? f.amount_cents : -f.amount_cents)) }
      for (const [k, net] of sides) if (net) {
        const f = p.facts.find((x) => (x.type === 'opening_line' && k === '') || ((x.type === 'cpa_line' || (x.type === 'closing_line' && !x.shared_with)) && `${x.type}|${x.entry}` === k))! as Extract<Fact, { type: 'opening_line' | 'cpa_line' | 'closing_line' }>
        const g = groups.get(`${f.source.document}|${r.unposted.find((u) => u.fact === f.id)?.reason}`)?.gap
        if (!g || (f.type === 'closing_line' && !/ do not balance/.test(g.paper))) continue
        // A line skipped on an opening sheet is an account it does not show. There may be more than one.
        if (f.type === 'opening_line') { const on = new Set(p.facts.flatMap((x) => (x.type === 'opening_line' ? [x.account] : []))); g.effects.push(...unknown(c.accounts.filter((a) => !['income', 'expense'].includes(a.type) && !on.has(a.name) && a.name !== c.roles.retained_earnings && a.name !== c.roles.manager_clearing).map((a) => a.name), f.date)) }
        g.unplaced.push({ amount_cents: -net, from: f.date < start ? start : f.date, to: null })
        g.paper += `; the lines read are ${usd(net)} short on the ${net < 0 ? 'debit' : 'credit'} side, so a line was skipped or misread`
      }
    }
    // Some years have the lender's escrow history and one has not. Its monthly statements do not say what was paid out.
    for (const l of c.loans) if (l.escrow_account) {
      const shows = (y: string) => mine.some((p) => p.kind === 'loan_statement' && p.subject === l.key && p.status !== 'unreadable' && p.facts.some((f) => (f.type === 'loan_balance' && f.escrow_cents !== undefined && f.date.startsWith(y)) || (f.type === 'escrow_payment' && f.date.startsWith(y))))
      const years = [...new Set(monthRange(c.books_from, setup.through).filter((m) => m >= l.from && (!l.to || m <= l.to)).map((m) => m.slice(0, 4)))]
      if (years.some(shows)) for (const y of years) if (!shows(y)) {
        const first = `${y}-01-01` < start ? start : `${y}-01-01`
        const costs = facts.flatMap((f) => (f.type === 'escrow_payment' ? [c.categories[f.category]] : []))
        add({ month: monthOf(first), status: 'missing', paper: `the ${l.lender} escrow history for ${y}: other years have one, and nothing read says what the lender paid out of escrow in this one`, document: null, effects: unknown([l.escrow_account, ...costs, ...(c.basis === 'accrual' ? [c.roles.payable] : [])], first, null, `${y}-12-31`), unplaced: [] })
      }
    }
    // The lender paid a tax or insurance bill nobody has. It is in the books when it was paid; it was owed from the bill's date.
    if (c.basis === 'accrual') for (const e of entries) if (e.kind === 'escrow_payment') {
      const s = r.facts.get(e.lines[0].parts[0].fact)!.source
      const since = addDays(e.date, -60)
      if (monthOf(since) < monthOf(e.date)) add({ month: monthOf(since < start ? start : since), status: 'missing', paper: `the bill behind ${usd(e.lines[0].debit_cents)} the lender paid on ${s.document} ${placeOf(s)}; without it the cost is recorded on the payment date`, document: null,
        effects: unknown([c.roles.payable, ...e.lines.filter((l) => l.debit_cents > 0).map((l) => l.account)], since, `${monthOf(e.date)}-01`), unplaced: [] })
    }
    // ── Papers nobody listed as expected, but whose absence shows ────────────────────────────
    // A building is depreciated every year, and only the CPA says how much.
    for (const y of new Set(monthRange(c.books_from, setup.through).map((m) => m.slice(0, 4)))) {
      if (`${y}-12` > setup.through || seen.has(`cpa_schedule|null|${y}`) ) continue
      const has = mine.some((p) => p.kind === 'cpa_schedule' && p.period_start <= `${y}-12-31` && p.period_end >= `${y}-01-01`)
      // A schedule that is here and shows no depreciation: the line may not have been read.
      if (has && entries.some((e) => e.kind !== 'opening' && e.date.startsWith(y) && e.lines.some((l) => l.account === c.roles.accumulated_depreciation || l.account === c.roles.depreciation))) continue
      const holds = [c.categories.building, c.roles.accumulated_depreciation].some((a) => a && entries.reduce((s, e) => s + (e.date <= `${y}-12-31` ? e.lines.reduce((n, l) => n + (l.account === a ? l.debit_cents - l.credit_cents : 0), 0) : 0), 0) !== 0)
      if (holds) add({ month: `${y}-12`, status: 'missing', paper: `cpa schedule for ${y}: the company owns a building and nothing ${has ? 'read from it states its depreciation' : 'states its depreciation or the year-end entries'}`, document: null,
        effects: unknown([...accountsOf('cpa_schedule', null), ...Object.values(c.categories), ...c.accounts.filter((a) => a.type === 'expense').map((a) => a.name)], `${y}-12-01`, null, `${y}-12-31`), unplaced: [] })
    }
    // Cash basis: a tenant paid something else than its lease charges, and all of it was put to the one charge the lease shows.
    for (const e of entries) if (e.kind === 'tenant_receipt' && e.match.startsWith('tenant name; the lease has one kind')) {
      const f = r.facts.get(e.lines.find((l) => l.credit_cents > 0)!.parts[0].fact)!
      if (f.type !== 'bank_transaction') continue
      const charges = facts.flatMap((x) => (x.type === 'lease_charge' && named(x.tenant, f.description) && x.from <= addDays(e.date, 10) ? [x] : []))
      if (!charges.length || charges.some((x) => f.amount_cents % x.monthly_cents === 0)) continue
      together(`paid|${nameKey(charges[0].tenant)}`, { month: monthOf(e.date), status: 'does_not_agree', paper: `${usd(f.amount_cents)} from ${charges[0].tenant} on ${f.source.document} ${placeOf(f.source)}: its lease as read charges ${usd(charges[0].monthly_cents)} a month and nothing else; a line of the lease may not have been read, so how the receipt splits is not known`, document: f.source.document,
        effects: unknown([...Object.values(c.categories).filter((a) => type.get(a) === 'income'), c.roles.deposits_held], e.date), unplaced: [] }, f.amount_cents)
    }
    if (c.basis === 'accrual') {
      // Money received from a tenant nobody billed: the lease is missing.
      const billed = new Set(facts.flatMap((f) => (f.type === 'manager_charge' && f.tenant ? [`${nameKey(f.tenant)}|${monthOf(f.date)}`] : f.type === 'lease_charge' ? monthRange(monthOf(f.from), monthOf(f.to)).map((m) => `${nameKey(f.tenant)}|${m}`) : [])))
      for (const f of facts) if ((f.type === 'deposit_item' || f.type === 'manager_receipt') && f.tenant && f.category !== 'security_deposit' && f.amount_cents > 0 && r.postedOn.has(f.id)) {
        const m = monthOf(f.date)
        if ([addDays(`${m}-01`, -1), `${m}-01`, addDays(`${m}-28`, 5)].some((d) => billed.has(`${nameKey(f.tenant!)}|${monthOf(d)}`))) continue
        together(`tenant|${nameKey(f.tenant)}`, { month: m, status: 'missing', paper: `the lease or charges for ${f.tenant}: ${usd(f.amount_cents)} received on ${f.source.document} ${placeOf(f.source)}, and nothing says what was billed`, document: null, effects: unknown([c.roles.receivable, ...accountsOf('lease', null).filter((a) => a !== c.roles.deposits_held)], `${monthOf(addDays(`${m}-01`, -1))}-01`, null, lastDay(m)), unplaced: [] }, f.amount_cents)
      }
      // A manager bills a tenant the same before and after, and not in this month, though the tenant paid as always. For the first
      // month there is no before, so the two after it speak.
      const series = new Map<string, { name: string; category: string; billed: Map<string, number>; got: Map<string, number> }>()
      for (const f of facts) if ((f.type === 'manager_charge' || f.type === 'manager_receipt') && f.tenant && r.postedOn.has(f.id)) {
        const k = `${nameKey(f.tenant)}|${f.category}`
        const s = series.get(k) ?? { name: f.tenant, category: f.category, billed: new Map<string, number>(), got: new Map<string, number>() }
        const by = f.type === 'manager_charge' ? s.billed : s.got
        by.set(monthOf(f.date), (by.get(monthOf(f.date)) ?? 0) + f.amount_cents)
        series.set(k, s)
      }
      const after1 = (m: string) => monthOf(addDays(`${m}-28`, 5))
      for (const s of series.values()) for (const month of s.got.keys()) {
        const before1 = (m: string) => monthOf(addDays(`${m}-01`, -1))
        const first = ![...s.billed.keys()].some((m) => m < month)
        // The last month of the books has no month after it: the two before it speak.
        const last = !first && month === setup.through
        const usual = s.billed.get(last ? before1(month) : after1(month)) ?? 0
        const now = s.billed.get(month) ?? 0
        if (usual <= 0 || now === usual || s.billed.get(first ? after1(after1(month)) : last ? before1(before1(month)) : before1(month)) !== usual || s.got.get(month) !== usual) continue
        add({ month, status: 'does_not_agree', paper: `the ${s.category} charge for ${s.name} in ${month}: ${now ? `it was read as ${usd(now)}` : 'none was read'}, and the tenant was billed ${usd(usual)} ${first ? 'in the two months after' : last ? 'in each of the two months before' : 'the month before and the month after'} and paid ${usd(usual)} in this one; the line may have been ${now ? 'misread' : 'skipped'}`, document: null, effects: unknown([c.roles.receivable, c.categories[s.category]], `${month}-01`), unplaced: [] })
      }
      // A tenant that keeps paying more than it was billed, next month's rent included: a charge on its lease was not read.
      const tenantsBilled = new Map<string, { name: string; billed: Map<string, number>; got: Map<string, number> }>()
      const count = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n)
      for (const f of facts) if (f.type === 'lease_charge' || f.type === 'manager_charge') {
        const t = tenantsBilled.get(nameKey(f.tenant ?? '')) ?? { name: f.tenant ?? '', billed: new Map<string, number>(), got: new Map<string, number>() }
        if (!t.name) continue
        if (f.type === 'manager_charge') count(t.billed, monthOf(f.date), f.amount_cents)
        else for (const m of monthRange(monthOf(f.from), monthOf(f.to))) count(t.billed, m, f.monthly_cents)
        tenantsBilled.set(nameKey(t.name), t)
      }
      for (const e of entries) for (const l of e.lines) if (l.account === c.roles.receivable && l.credit_cents > 0) for (const p of l.parts) {
        const f = r.facts.get(p.fact)!
        const who = f.type === 'bank_transaction' ? [...tenantsBilled.values()].filter((t) => named(t.name, f.description)) : 'tenant' in f && f.tenant ? [tenantsBilled.get(nameKey(f.tenant))].flatMap((t) => (t ? [t] : [])) : []
        if (who.length === 1 && l.parts.length === 1) count(who[0].got, monthOf(e.date), l.credit_cents)
      }
      for (const t of tenantsBilled.values()) {
        let [billed, got] = [0, 0]
        let first: string | null = null
        let [over, most, rises] = [false, 0, 0]
        // What a tenant owed before these books began is in the opening receivables.
        const before = entries.filter((e) => e.kind === 'opening').flatMap((e) => e.lines).reduce((n, l) => n + (l.account === c.roles.receivable ? l.debit_cents : 0), 0)
        for (const m of monthRange(c.books_from, setup.through)) {
          billed += t.billed.get(m) ?? 0; got += t.got.get(m) ?? 0
          if (got - before > billed) first ??= m
          if (got - billed > most) { if (most) rises++; most = got - billed }
          if (got - before > billed + (t.billed.get(monthOf(addDays(`${m}-28`, 5))) ?? 0)) over = true
        }
        // The line may be missing for as long as the lease has run; the first extra money can come a month late.
        const began = [...t.billed.keys(), first ?? '9999-12'].sort().find((m) => m >= c.books_from) ?? first!
        if (over && rises >= 2 && first) add({ month: began, status: 'missing', paper: `a charge on the lease for ${t.name}: it paid ${usd(got)} by the end of these books and the papers read billed ${usd(billed)}; a line of the lease may not have been read`, document: null, effects: unknown([c.roles.receivable, ...Object.values(c.categories).filter((a) => type.get(a) === 'income')], `${began}-01`, null, lastDay(setup.through)), unplaced: [] })
      }
      // A vendor that billed in each of the last six months and not in this one. If the bill exists, its payment shows it within weeks.
      const vendors = new Map<string, { name: string; category: string; months: Set<string> }>()
      for (const f of facts) if (f.type === 'bill') { const k = `${nameKey(f.vendor)}|${f.category}`; const v = vendors.get(k) ?? { name: f.vendor, category: f.category, months: new Set<string>() }; v.months.add(monthOf(f.date)); vendors.set(k, v) }
      const all = monthRange(c.books_from, setup.through)
      for (const v of vendors.values()) for (let i = 6; i < all.length; i++) if (!v.months.has(all[i]) && all.slice(i - 6, i).every((m) => v.months.has(m))) {
        // It does not when the bills are alike and an earlier payment is on a statement nobody has: each payment then settles the bill before.
        const before = facts.flatMap((f) => (f.type === 'bill' && nameKey(f.vendor) === nameKey(v.name) && f.category === v.category && f.date < `${all[i]}-01` && r.postedOn.has(f.id) ? [f] : [])).sort((a, b) => (a.date < b.date ? 1 : -1))
        const alike = before.length > 1 && before[0].amount_cents === before[1].amount_cents
        const first = before.findIndex((f) => f.amount_cents !== before[0].amount_cents)
        const since = before[(first < 0 ? before.length : first) - 1].date
        const taken = alike && (() => { for (let d = since; d < addDays(`${all[i]}-01`, 90); d = addDays(d, 1)) if (!bankDay(d)) return true; return false })()
        add({ month: all[i], status: 'missing', paper: `the ${v.name} bill for ${all[i]}: it billed in each of the six months before`, document: null, effects: unknown([c.categories[v.category], c.roles.payable], `${all[i]}-01`, taken ? null : addDays(`${all[i]}-01`, 90)), unplaced: [] })
      }
    }
    // Another company's closing statement has a line that is partly this company's. How much, nothing says.
    for (const p of r.papers) if (p.company !== c.id && p.kind === 'closing_statement') for (const f of p.facts) if (f.type === 'closing_line' && f.shared_with?.includes(c.id) && f.date >= start && monthOf(f.date) <= setup.through) {
      // This company's own copy of the statement already says so.
      if (facts.some((x) => x.type === 'closing_line' && x.shared_with && x.date === f.date && x.side === f.side && x.amount_cents === f.amount_cents && x.category === f.category)) continue
      const own = [f.category === 'cash' ? c.roles.closing_deposits : c.categories[f.category] ?? c.roles[f.category as keyof Company['roles']]].filter(Boolean)
      add({ month: monthOf(f.date), status: 'not_posted', paper: `${usd(f.amount_cents)} on ${f.source.document} ${placeOf(f.source)} ("${f.description}"): it also covers ${setup.companies.find((o) => o.id === p.company)!.name}, and it is not split; needs the split of this line between the companies`, document: f.source.document,
        effects: unknown(own.length ? own : accountsOf('closing_statement', null), f.date), unplaced: [] })
    }
    // Another company's statement shows money to or from this one, and this one's own statement is missing.
    for (const e of r.entries) if (e.company !== c.id && e.kind === 'affiliate_transfer' && e.match.startsWith('one bank statement')) {
      const o = setup.companies.find((x) => x.id === e.company)!
      if (![c.name, ...c.aliases].some((n) => e.memo.includes(n) || named(n, e.memo))) continue
      const l = e.lines.find((x) => !o.bank_accounts.some((b) => b.account === x.account))!
      const cents = l.debit_cents - l.credit_cents
      const s = r.facts.get(l.parts[0].fact)!.source
      add({ month: monthOf(e.date), status: 'not_posted', paper: `${usd(cents)} on ${s.document} ${placeOf(s)}: ${o.name} shows a transfer with this company; needs this company's bank statement`, document: s.document, effects: effect(cents > 0 ? c.roles.due_to_affiliates : c.roles.due_from_affiliates, -cents, e.date), unplaced: [] })
    }
    // A lender's first balance the books do not reach, on a loan no closing in these books brought: it was owed before.
    const owedBefore = c.loans.find((l) => l.from <= c.books_from && !entries.some((e) => ['opening', 'closing'].includes(e.kind) && e.lines.some((x) => x.account === l.principal_account)) && r.balances.some((b) => b.company === c.id && b.account === l.principal_account && b.printed.some((p) => p.cents !== 0)))
    // The CPA depreciates a building these books never bought.
    const builtBefore = entries.some((e) => e.lines.some((x) => x.account === c.roles.accumulated_depreciation)) && !!c.categories.building && !mine.some((p) => p.kind === 'closing_statement') && !entries.some((e) => e.lines.some((x) => x.account === c.categories.building))
    if (!mine.some((p) => p.kind === 'opening_balance') && !r.rejected.some((x) => x.company === c.id && x.kind === 'opening_balance') && (r.balances.some((b) => b.company === c.id && b.printed.some((p) => p.date < start && p.cents !== 0)) || owedBefore || builtBefore)) {
      add({ month: c.books_from, status: 'missing', paper: `opening balances as of ${addDays(start, -1)}: a statement shows the company already had money or a loan then, or a building${owedBefore ? ` (${owedBefore.principal_account})` : ''}`, document: null, effects: unknown(c.accounts.filter((a) => (a.type !== 'income' && a.type !== 'expense') || !c.books_from.endsWith('-01')).map((a) => a.name), start), unplaced: [] })
    }
    // ── Balances other papers state, and reports that disagree with the months ───────────────
    // Something went wrong between the last balance that agreed and the one that does not; when, nobody knows.
    const stated = r.tieouts.filter((t) => t.company === c.id && t.stated).sort((a, b) => (a.date < b.date ? -1 : 1))
    for (const t of stated) if (t.unexplained_cents && t.accounts.some((a) => !checked.has(a))) {
      const before = stated.filter((x) => x.subject === t.subject && x.date < t.date && !x.unexplained_cents).pop()
      const e = lastDay(monthOf(t.date))
      // Gaps already found on these accounts may be the reason.
      if (list.some((g) => g.effects.some((x) => t.accounts.includes(x.account) && x.from <= e && (x.to === null || x.to > e)))) continue
      const s = r.facts.get(t.fact)!.source
      const since = before ? addDays(before.date, 1) : start
      // A statement already proves some of these accounts; the difference is in the others.
      const named = t.accounts.filter((a) => type.has(a) && !checked.has(a))
      const one = t.accounts.length === 1 && t.date >= start && !t.rounding_cents && t.date === e
      add({ month: monthOf(since > t.date ? t.date < start ? start : t.date : since), status: 'does_not_agree', paper: `${s.document} ${placeOf(s)}: it states ${usd(t.paper_cents)} for ${t.subject} on ${t.date} and the books have ${usd(t.books_cents)}; the difference arose after ${before ? before.date : 'the books began'}${!before && t.accounts.length === 1 && !entries.some((x) => x.kind === 'opening' && x.lines.some((l) => l.account === t.accounts[0])) ? ', or the opening balance for it is missing' : ''}`, document: s.document,
        effects: one ? [...(monthOf(since) < monthOf(t.date) ? unknown(named, since, `${monthOf(t.date)}-01`) : []), ...effect(t.accounts[0], t.unexplained_cents, `${monthOf(t.date)}-01`)] : unknown(named, since), unplaced: [] })
    }
    for (const x of r.controls) if (x.company === c.id && x.result === 'differs' && !x.decided) {
      const last = `${monthOf(x.to)}-01`
      const holder = c.managers.find((m) => m.key === r.papers.find((p) => p.id === x.paper)?.subject)?.account
      const own = c.basis === 'accrual' && x.type !== 'manager_receipt' ? [x.account ?? undefined] : c.basis === 'cash' && x.type !== 'manager_charge' ? [x.account ?? undefined] : []
      const exact = x.against === 'books' && !x.rounding_cents ? effect(x.account!, x.difference_cents * (x.type === 'debit' ? 1 : -1), last) : null
      const all = x.against === 'books' ? [x.account!] : [...own, holder, ...(c.basis === 'accrual' ? [c.roles.receivable, c.roles.payable] : [])]
      add({ month: monthOf(x.from), status: 'does_not_agree', paper: `${x.document}: ${x.note}`, document: x.document, effects: exact ? [...(monthOf(x.from) < monthOf(x.to) ? unknown(all, x.from, last) : []), ...exact] : unknown(all, x.from), unplaced: [] })
    }
    for (const x of r.conflicts) if (x.company === c.id && !x.resolved && x.kind !== 'control_differs') {
      const fs = x.statements.map((s) => r.facts.get(s.fact)!).filter((f) => f && !r.unposted.some((u) => u.fact === f.id))
      const accounts = fs.flatMap((f) => (f.type === 'bank_transaction' ? [] : wouldPost(c, r, f).map(([a]) => a)))
      if (accounts.length || x.statements.length) add({ month: x.month, status: 'conflicting', paper: `${x.note} (${x.statements.map((s) => `${s.document} ${s.where}: ${usd(s.amount_cents)}`).join('; ')})`, document: x.statements[0]?.document ?? null, effects: unknown(accounts, `${x.month}-01`), unplaced: [] })
    }

    // What a commission not in the books would have been spread to is missing with it.
    if (rule) for (const g of list) for (const e of g.effects.filter((x) => x.account === rule.asset && x.amount_cents === null)) if (!g.effects.some((x) => x.account === rule.expense && x.from <= e.from)) g.effects.push({ ...e, account: rule.expense, lasts: lastDay(setup.through) })
    for (const x of spoken) { const g = list.find((y) => y.status !== 'does_not_agree' && y.paper.startsWith('manager statement') && x.months.some((k) => y.months.includes(k))) ?? list.find((y) => x.months.some((k) => y.months.includes(k))); if (g && !g.paper.includes(x.note)) g.paper += `; ${x.note}` }
    for (const { gap, count, total } of groups.values()) if (count > 1) gap.paper += ` (${count} lines like it, ${usd(total)} in all)`

    // ── Month by month ───────────────────────────────────────────────────────────────────────
    const re = c.roles.retained_earnings!
    const odd = new Map<string, string>()
    /** The first rounded amount in each account. */
    const roundedFrom = [...entries.filter((x) => x.lines.some((l) => l.parts.some((p) => r.rounding.has(p.fact)))).reduce((s, x) => { for (const l of x.lines) if (l.parts.some((p) => r.rounding.has(p.fact)) && !(s.get(l.account)! <= x.date)) s.set(l.account, x.date); return s }, new Map<string, string>())].map(([account, date]) => ({ account, date }))
    /** A loan's first balance that the opening one does not lead to: how the payment was split may be what was misread. */
    const splitWrong = (account: string, month: string) => {
      const l = c.loans.find((x) => x.principal_account === account || x.escrow_account === account)
      return l && opened.has(account) && entries.some((e) => e.kind === 'loan_payment' && e.lines.some((x) => x.account === account)) ? unknown(accountsOf('loan_statement', l.key).filter((a) => a !== account && a !== c.roles.payable), `${month}-01`) : []
    }
    const opened = new Set(entries.filter((e) => e.kind === 'opening' || e.kind === 'closing').flatMap((e) => e.lines.map((l) => l.account)))
    for (const month of monthRange(c.books_from, setup.through)) {
      const e = lastDay(month)
      const year = `${month.slice(0, 4)}-01-01`
      const sums = new Map<string, { amount: number | null; about?: number; vague?: boolean; gaps: Set<string> }>()
      for (const g of list) for (const x of g.effects) {
        if (x.from > e || (x.to !== null && x.to <= e)) continue
        const pl = type.get(x.account) === 'income' || type.get(x.account) === 'expense'
        const accounts = pl && x.from < year ? (x.amount_cents === null && x.lasts >= year ? [re, x.account] : [re]) : [x.account]
        for (const a of accounts) {
          const s = sums.get(a) ?? { amount: 0, gaps: new Set<string>() }
          if (x.about) s.vague = true
          s.amount = s.amount === null || x.amount_cents === null ? null : s.amount + x.amount_cents
          s.gaps.add(g.id)
          sums.set(a, s)
        }
      }
      const proved: MonthGaps['proved'] = []
      // A printed balance settles the amount for its account, whatever caused it.
      for (const [account, at] of checked) {
        const v = at(month)
        const s = sums.get(account)
        if (v === null) { if (s) s.amount = null; continue }
        if (v.carried && s) { s.amount = null; if (v.cents) s.about = v.cents }
        if (v.carried && (s || !v.cents)) continue
        if (v.cents === 0) { sums.delete(account); proved.push({ account, fact: v.fact, rounding_cents: v.rounding }) }
        else {
          const by = s?.gaps ?? new Set<string>()
          if (!by.size) {
            // Nothing else says why, so the statement itself is the paper that disagrees.
            const src = r.facts.get(v.fact)!.source
            const id = odd.get(account) ?? (add({ month, status: 'does_not_agree', paper: `${src.document} ${placeOf(src)}: it states a balance the books do not reach, ${v.rounding || v.once || v.carried ? 'about ' : ''}${usd(v.cents)} apart on ${account}, ${opened.has(account) ? 'and no paper says why' : 'and the books have no opening balance for it; an opening entry is probably missing'}`, document: src.document, effects: [...(v.rounding || v.once || v.carried ? unknown([account], `${month}-01`, null, lastDay(setup.through)) : effect(account, v.cents, `${month}-01`)), ...splitWrong(account, month)], unplaced: [] }), list[list.length - 1].id)
            odd.set(account, id)
            by.add(id)
            for (const x of splitWrong(account, month)) if (!checked.has(x.account) && !sums.has(x.account)) sums.set(x.account, { amount: null, gaps: new Set([id]) })
          }
          sums.set(account, v.rounding || v.once || v.carried ? { amount: null, about: v.cents, gaps: by } : { amount: v.cents, gaps: by })
        }
      }
      // So does a balance another paper states for one account, on that day only.
      for (const t of stated) if (t.date === e && t.accounts.length === 1 && !checked.has(t.accounts[0])) {
        const s = sums.get(t.accounts[0])
        if (!t.unexplained_cents) sums.delete(t.accounts[0])
        else if (s && !t.rounding_cents) s.amount = t.unexplained_cents
      }
      // An amount is exact only when nothing else on the account is rounded, or on its way between the manager and the bank.
      for (const [account, s] of sums) if (s.amount !== null && (s.amount || s.vague)) {
        const holds = r.clearing.some((x) => x.company === c.id && x.from <= e && `${monthOf(x.to)}-01` > e && c.managers.some((m) => m.key === x.manager && m.account === account))
        // An amount of an earlier year on an account nobody can name is most likely in retained earnings by now.
        const loose = account === re && list.some((g) => g.unplaced.some((x) => !x.waiting && x.from < year && (x.to === null || x.to > e)))
        if (s.vague || holds || loose || roundedFrom.some((x) => x.date <= e && (x.account === account || (account === re && x.date < year && ['income', 'expense'].includes(type.get(x.account)!))))) { s.about = s.amount; s.amount = null }
      }
      const corrections = [...sums].filter(([, s]) => s.amount !== 0).map(([account, s]) => ({ account, amount_cents: s.amount, ...(s.about !== undefined ? { about_cents: s.about } : {}), gaps: [...s.gaps] }))
      const unplaced = list.flatMap((g) => g.unplaced.filter((x) => x.from <= e && (x.to === null || x.to > e)).map((x) => ({ amount_cents: x.amount_cents, gap: g.id, ...(x.waiting ? { waiting: x.waiting } : {}), ...(x.rounding_cents ? { rounding_cents: x.rounding_cents } : {}) })))
      out.push({ company: c.id, month, corrections, unplaced, proved })
    }
    all.push(...list)
  }
  return { gaps: all, months: out }
}
