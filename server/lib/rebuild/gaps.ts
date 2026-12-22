// Source-paper rebuild: what each missing or conflicting paper leaves unknown, month by month.
// FINANCIAL-DECISION CODE. Nothing here changes an entry or a balance. It answers, for a month that is
// not complete: which paper, which accounts, and how much, and says "not known" where it is not known.
//   * An amount is stated only when papers print it: a line that was not posted, or the difference
//     between a printed balance and the books. A later statement that prints a balance fixes the
//     amount for that account from then on, so one missing paper does not cloud it for good.
//   * The other side of an unknown amount is never worked out as "whatever is left".
import type { Company, Fact, Setup } from './facts'
import type { CoverageMonth } from './coverage'
import { addDays, monthOf, monthRange, type RebuildResult } from './engine'
import { lastDay } from './ledger'
import { named } from './names'

/** What the books still need on one account, debit positive. null: the account is affected, the amount is not known. */
export type Effect = {
  account: string; amount_cents: number | null; from: string; to: string | null
  /** The last day new income or expense from this paper can fall on; a yearly bill can be spread into the next year. */
  lasts: string
}
export type Gap = {
  id: string; company: string
  /** The month of the paper that is missing or in doubt. */
  month: string
  status: 'missing' | 'unreadable' | 'partial' | 'refused' | 'conflicting' | 'does_not_agree' | 'not_posted'
  /** The paper that would settle it, in words, and its file when there is one. */
  paper: string
  document: string | null
  effects: Effect[]
  /** A printed amount whose account only the paper can tell. */
  unplaced: { amount_cents: number; from: string; to: string | null }[]
}
export type MonthGaps = {
  company: string; month: string
  corrections: { account: string; amount_cents: number | null; gaps: string[] }[]
  unplaced: { amount_cents: number; gap: string }[]
}

type NewGap = Omit<Gap, 'id' | 'company'>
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
    case 'escrow_payment': return [[cat(f.category), null], [c.roles.payable, null], [loan?.escrow_account, -f.amount_cents]]
    case 'manager_remittance': return [[manager, -f.amount_cents]]
    case 'manager_receipt': return [[manager, f.amount_cents], [accrual && f.category !== 'security_deposit' ? c.roles.receivable : cat(f.category), null]]
    case 'manager_payment': return [[manager, -f.amount_cents], [cat(f.category), null], ...(accrual ? [[c.roles.payable, null] as [string | undefined, null]] : [])]
    case 'manager_charge': return accrual ? [[c.roles.receivable, null], [cat(f.category), null]] : []
    case 'lease_charge': return accrual ? [[c.roles.receivable, null], [cat(f.category), null]] : []
    case 'bill': return [[cat(f.category), null], ...(accrual ? [[c.roles.payable, null], [c.spread_categories.includes(f.category) ? c.roles.prepaid : undefined, null]] as [string | undefined, null][] : [])]
    case 'closing_line': return [[f.category === 'cash' ? c.roles.closing_deposits : cat(f.category), f.category === 'cash' ? null : signed(f)]]
    case 'deposit_item': return [[accrual && f.category !== 'security_deposit' ? c.roles.receivable : cat(f.category), -f.amount_cents]]
    case 'owner_record': return [[f.kind === 'distribution' ? c.roles.distributions : c.roles.contributions, f.kind === 'distribution' ? f.amount_cents : -f.amount_cents]]
    case 'depreciation': return f.kind === 'depreciation' ? [[c.roles.depreciation, null], [c.roles.accumulated_depreciation, null]] : [[c.roles.amortization, null], [c.roles.accumulated_amortization, null]]
    case 'cpa_line': case 'opening_line': return [[f.account, signed(f)]]
    default: return []
  }
}

export function gaps(setup: Setup, r: RebuildResult, months: CoverageMonth[]): { gaps: Gap[]; months: MonthGaps[] } {
  const all: Gap[] = []
  const out: MonthGaps[] = []
  for (const c of setup.companies) {
    const start = `${c.books_from}-01`
    const mine = r.papers.filter((p) => p.company === c.id)
    const entries = r.entries.filter((e) => e.company === c.id)
    const facts = mine.flatMap((p) => p.facts)
    const type = new Map(c.accounts.map((a) => [a.name, a.type]))
    const list: Gap[] = []
    const add = (g: NewGap) => { list.push({ id: `${c.id}-gap-${String(list.length + 1).padStart(3, '0')}`, company: c.id, ...g }) }
    const effect = (account: string | undefined, amount_cents: number | null, from: string, to: string | null = null, lasts = lastDay(monthOf(from))): Effect[] => (account && amount_cents !== 0 ? [{ account, amount_cents, from: from < start ? start : from, to, lasts }] : [])
    const unknown = (accounts: Iterable<string | undefined>, from: string, to: string | null = null, lasts?: string) => [...new Set(accounts)].flatMap((a) => effect(a, null, from, to, lasts))
    /** A bill for a term is spread over up to twelve months on the accrual basis. */
    const spreads = (kind: string) => c.basis === 'accrual' && c.spread_categories.length > 0 && ['tax_bill', 'insurance_bill', 'invoice'].includes(kind)
    const later = (d: string, kind: string) => (spreads(kind) ? addDays(d, 366) : d)

    // ── Accounts a kind of paper touches, learned from this company's other papers of that kind ──
    const touched = (kind: string, subject: string | null) => {
      const fs = mine.filter((p) => p.kind === kind && (subject === null || p.subject === subject)).flatMap((p) => p.facts)
      return fs.flatMap((f) => wouldPost(c, r, f).map(([a]) => a))
    }
    const throughBank = (account: string) => entries.filter((e) => e.lines.some((l) => l.account === account)).flatMap((e) => e.lines.map((l) => l.account)).filter((a) => a !== account)
    const held = (kind: string, subject: string | null) => (kind === 'bank_statement' ? c.bank_accounts.find((x) => x.key === subject)?.account : kind === 'manager_statement' ? c.managers.find((x) => x.key === subject)?.account : undefined)
    const accountsOf = (kind: string, subject: string | null): (string | undefined)[] => {
      const loan = c.loans.find((l) => l.key === subject)
      const costs = facts.flatMap((f) => (f.type === 'bill' || f.type === 'manager_payment' ? [c.categories[f.category]] : []))
      const bill = (re: RegExp) => [...c.accounts.filter((a) => a.type === 'expense' && re.test(a.name)).map((a) => a.name), ...touched(kind, null), ...(c.basis === 'accrual' ? [c.roles.payable, c.roles.prepaid] : []), ...c.loans.map((l) => l.escrow_account)]
      switch (kind) {
        case 'bank_statement': return [held(kind, subject), ...throughBank(held(kind, subject)!)]
        case 'manager_statement': return [held(kind, subject), ...touched(kind, subject), ...(c.basis === 'accrual' ? [c.roles.receivable] : []), ...(touched(kind, subject).length ? [] : touched(kind, null))]
        case 'loan_statement': return [loan?.principal_account, loan?.escrow_account, c.roles.loan_interest, ...touched(kind, subject)]
        case 'tax_bill': return bill(/\btax/i)
        case 'insurance_bill': return bill(/insur/i)
        case 'invoice': return [...costs, ...(c.basis === 'accrual' ? [c.roles.payable] : [])]
        case 'lease': return [...touched(kind, null), ...(c.basis === 'accrual' ? [c.roles.receivable] : []), c.categories.rent, c.roles.deposits_held]
        case 'cpa_schedule': return [c.roles.depreciation, c.roles.accumulated_depreciation, c.roles.amortization, c.roles.accumulated_amortization, ...touched(kind, null)]
        case 'owner_record': return [c.roles.distributions, c.roles.contributions]
        case 'deposit_detail': return touched(kind, null)
        case 'closing_statement': return [c.roles.closing_deposits, ...c.loans.flatMap((l) => [l.principal_account, l.escrow_account]), c.categories.building, c.categories.land, c.roles.loan_interest, c.roles.loan_fees, ...touched(kind, null)]
        default: return c.accounts.map((a) => a.name)
      }
    }

    // ── Papers that are missing, unreadable, partial or refused ─────────────────────────────
    const seen = new Set<string>()
    for (const m of months.filter((x) => x.company === c.id)) for (const n of m.needs) if (n.status !== 'present') {
      const yearly = !['bank_statement', 'manager_statement', 'loan_statement'].includes(n.kind)
      const k = `${n.kind}|${n.subject}|${yearly ? m.month.slice(0, 4) : m.month}`
      if (seen.has(k)) continue
      seen.add(k)
      const from = `${m.month}-01` // for a yearly paper, the month it is expected in
      const paper = r.papers.find((p) => n.papers.includes(p.id) && p.status !== 'readable')
      add({ month: m.month, status: n.status as Gap['status'], paper: `${n.kind.replace(/_/g, ' ')}${n.subject ? ` ${n.subject}` : ''} for ${yearly ? m.month.slice(0, 4) : m.month}: ${n.detail}`, document: paper?.document ?? null, effects: unknown(accountsOf(n.kind, n.subject), from, null, yearly ? later(`${m.month.slice(0, 4)}-12-31`, n.kind) : undefined), unplaced: [] })
    }
    for (const p of mine) if (p.status !== 'readable' && !['bank_statement', 'manager_statement', 'loan_statement'].includes(p.kind)) {
      add({ month: monthOf(p.period_start < start ? start : p.period_start), status: p.status, paper: `${p.kind.replace(/_/g, ' ')} dated ${p.period_start}: ${p.note ?? 'it could not be read'}`, document: p.document, effects: unknown(accountsOf(p.kind, p.subject ?? null), p.period_start, null, later(p.period_end, p.kind)), unplaced: [] })
    }
    for (const x of r.rejected) if (x.company === c.id) {
      add({ month: monthOf(x.period_start < start ? start : x.period_start), status: 'refused', paper: `${x.kind.replace(/_/g, ' ')} dated ${x.period_start}: ${x.problems[0]}`, document: x.document, effects: unknown(accountsOf(x.kind, x.subject), x.period_start, null, later(x.period_end, x.kind)), unplaced: [] })
    }

    // ── Printed balances ─────────────────────────────────────────────────────────────────────
    const waitingForever = new Set(r.unposted.map((u) => u.fact))
    /** Days a bank statement is missing, or was read wrong. Bank accounts come first in `balances` order below. */
    const bankBroken: [string, string][] = []
    const bankDay = (d: string) => c.bank_accounts.every((b) => monthOf(d) < b.from || (b.to && monthOf(d) > b.to) || mine.some((p) => p.kind === 'bank_statement' && p.subject === b.key && p.status === 'readable' && p.period_start <= d && d <= p.period_end)) && !bankBroken.some(([x, y]) => x < d && d <= y)
    /** The days an unposted payment may have reached the bank unseen: null when every nearby statement is here and does not show it. */
    const hole = (date: string): { first: string; last: string } | null => {
      let first: string | null = null
      for (let n = 0; n <= 25 && !first; n++) if (!bankDay(addDays(date, n))) first = addDays(date, n)
      if (!first) return null
      let last = first
      while (last < addDays(date, 40) && !bankDay(addDays(last, 1))) last = addDays(last, 1)
      return { first, last }
    }
    const viaBank = new Map(r.unposted.filter((u) => u.company === c.id).flatMap((u) => { const f = r.facts.get(u.fact)!; return f.type === 'manager_remittance' || f.type === 'loan_payment' ? [[f.id, f.date] as const] : [] }))
    const checked = new Map<string, (month: string) => { cents: number; fact: string } | null>()
    for (const b of r.balances.filter((x) => x.company === c.id).sort((x, y) => Number(y.kind === 'bank_statement') - Number(x.kind === 'bank_statement'))) {
      const ps = mine.filter((p) => p.subject === b.subject && p.status !== 'unreadable' && p.facts.length)
      const lines = b.lines
      const between = (from: string, to: string) => lines.filter((l) => l.date > from && l.date <= to).reduce((s, l) => s + l.cents, 0)
      const printed = [...b.printed].sort((x, y) => (x.date < y.date ? -1 : 1))
      // Two printed balances with lines between them that do not lead from one to the other: a line was skipped or misread.
      const covered = (from: string, to: string) => { for (let d = addDays(from, 1); d <= to; d = addDays(d, 1)) if (!ps.some((p) => p.period_start <= d && d <= p.period_end)) return false; return true }
      const wrong: [string, string][] = []
      for (let i = 1; i < printed.length; i++) {
        const [x, y] = [printed[i - 1], printed[i]]
        const off = y.cents - x.cents - between(x.date, y.date)
        if (!off || x.date === y.date) { if (off) wrong.push([addDays(x.date, -1), y.date]); continue }
        wrong.push([x.date, y.date])
        if (!covered(x.date, y.date)) continue // the missing statement says so itself
        if (b.kind === 'bank_statement') bankBroken.push([x.date, y.date])
        const s = r.facts.get(y.fact)!.source
        const p = ps.find((q) => y.fact.startsWith(`${q.id}:`))!
        add({ month: monthOf(y.date), status: 'does_not_agree', paper: `${s.document} page ${s.page}: the lines read do not lead from ${usd(x.cents)} on ${x.date} to ${usd(y.cents)} on ${y.date}; ${usd(off)} was skipped or misread`, document: s.document,
          effects: unknown(p.kind === 'bank_statement' ? [b.account] : [b.account, ...accountsOf(p.kind, b.subject)], addDays(x.date, 1)), unplaced: [{ amount_cents: -off, from: addDays(x.date, 1), to: null }] })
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
        let blurred = false
        const pending = (id: string) => {
          const date = viaBank.get(id)
          if (!waitingForever.has(id)) return true
          const h = date ? hole(date) : null
          if (!h || e >= h.last) return false
          if (e >= h.first) blurred = true
          return true
        }
        const onTheWay = lines.reduce((s, l) => { const on = r.postedOn.get(l.id); return s + (l.date <= e ? (on ? on > e : pending(l.id)) ? l.cents : 0 : on && on <= e ? -l.cents : 0) }, 0)
        return blurred ? null : { cents: paper - books - onTheWay, fact: p.fact }
      })
    }

    // ── Amounts papers print that are not in the books ───────────────────────────────────────
    for (const u of r.unposted) if (u.company === c.id) {
      const f = r.facts.get(u.fact)!
      const date = 'date' in f && f.date >= start ? f.date : `${u.month}-01`
      const s = f.source
      const cited = `${usd(u.amount_cents)} on ${s.document} page ${s.page}`
      if (f.type !== 'bank_transaction') {
        const h = viaBank.has(f.id) ? hole(date) : null
        add({ month: u.month, status: /different|copy|already states/.test(u.reason) ? 'conflicting' : 'not_posted', paper: `${cited}: ${u.reason}; needs ${u.needs}`, document: s.document, effects: wouldPost(c, r, f).flatMap(([a, n]) => effect(a, n, h ? h.last : date, null, f.type === 'bill' && f.service_to ? f.service_to : undefined)).concat(h && monthOf(h.first) < monthOf(h.last) ? unknown(wouldPost(c, r, f).map(([a]) => a), h.first, h.last) : []), unplaced: [] })
        continue
      }
      const text = f.description
      const lender = c.loans.filter((l) => named(l.lender, text))
      const manager = c.managers.find((m) => named(m.name, text))
      const vendors = facts.flatMap((x) => ((x.type === 'bill' || x.type === 'manager_payment') && named(x.vendor, text) ? [x] : []))
      const tenants = facts.filter((x) => 'tenant' in x && x.tenant && named(x.tenant, text))
      const affiliate = setup.companies.some((o) => o !== c && [o.name, ...o.aliases].some((n) => named(n, text)))
      const out = f.amount_cents < 0
      let accounts: (string | undefined)[] = []
      let needs = u.needs
      let early = false
      if (affiliate) accounts = [c.roles.due_from_affiliates, c.roles.due_to_affiliates]
      else if (manager) { accounts = [manager.account]; needs = `the ${manager.name} statement for ${monthOf(date)}` }
      else if (lender.length && out) { accounts = lender.flatMap((l) => [l.principal_account, l.escrow_account, c.roles.loan_interest, c.roles.loan_fees]); needs = `the ${lender[0].lender} statement for ${monthOf(date)}` }
      else if (vendors.length && out) { accounts = vendors.flatMap((v) => wouldPost(c, r, v).map(([a]) => a)).filter((a) => a !== c.roles.payable && !c.managers.some((m) => m.account === a)); early = true; needs = `the ${vendors[0].vendor} invoice behind it` }
      else if (tenants.length) accounts = tenants.flatMap((x) => wouldPost(c, r, x).map(([a]) => a)).filter((a) => !c.managers.some((m) => m.account === a))
      else if (out && /insur/i.test(text)) { accounts = accountsOf('insurance_bill', null).filter((a) => a !== c.roles.payable); early = true; needs = 'the insurance bill behind it' }
      else if (out && /\btax|treas|county/i.test(text)) { accounts = accountsOf('tax_bill', null).filter((a) => a !== c.roles.payable); early = true; needs = 'the tax bill behind it' }
      else if (/distrib|draw|owner|member|contrib|capital/i.test(text)) accounts = [c.roles.distributions, c.roles.contributions]
      else early = out
      // On the accrual basis the bill was owed before it was paid, perhaps in an earlier month.
      const since = early && c.basis === 'accrual' ? addDays(date, -60) : date
      const bank = c.bank_accounts.find((b) => mine.some((p) => p.subject === b.key && u.fact.startsWith(`${p.id}:`)))?.account
      add({ month: u.month, status: 'not_posted', paper: `${cited} ("${text}"): ${u.reason}; needs ${needs}`, document: s.document,
        effects: [...effect(bank, f.amount_cents, date), ...unknown(accounts, since, null, early && accounts.includes(c.roles.prepaid) ? addDays(date, 366) : date), ...(since < date && c.basis === 'accrual' ? unknown([c.roles.payable], since, date) : [])], unplaced: [{ amount_cents: -f.amount_cents, from: since < start ? start : since, to: null }] })
    }
    for (const x of r.conflicts) if (x.company === c.id && !x.resolved) {
      const fs = x.statements.map((s) => r.facts.get(s.fact)!).filter((f) => f && !r.unposted.some((u) => u.fact === f.id))
      const accounts = fs.flatMap((f) => (f.type === 'bank_transaction' ? [] : wouldPost(c, r, f).map(([a]) => a)))
      if (accounts.length || x.statements.length) add({ month: x.month, status: 'conflicting', paper: `${x.note} (${x.statements.map((s) => `${s.document} page ${s.page}: ${usd(s.amount_cents)}`).join('; ')})`, document: x.statements[0]?.document ?? null, effects: unknown(accounts, `${x.month}-01`), unplaced: [] })
    }

    // ── Month by month ───────────────────────────────────────────────────────────────────────
    const re = c.roles.retained_earnings!
    for (const month of monthRange(c.books_from, setup.through)) {
      const e = lastDay(month)
      const year = `${month.slice(0, 4)}-01-01`
      const sums = new Map<string, { amount: number | null; gaps: Set<string> }>()
      for (const g of list) for (const x of g.effects) {
        if (x.from > e || (x.to !== null && x.to <= e)) continue
        const pl = type.get(x.account) === 'income' || type.get(x.account) === 'expense'
        const accounts = pl && x.from < year ? (x.amount_cents === null && x.lasts >= year ? [re, x.account] : [re]) : [x.account]
        for (const a of accounts) {
          const s = sums.get(a) ?? { amount: 0, gaps: new Set<string>() }
          s.amount = s.amount === null || x.amount_cents === null ? null : s.amount + x.amount_cents
          s.gaps.add(g.id)
          sums.set(a, s)
        }
      }
      // A printed balance settles the amount for its account, whatever caused it.
      for (const [account, at] of checked) {
        const v = at(month)
        const s = sums.get(account)
        if (v === null) { if (s) s.amount = null; continue }
        if (v.cents === 0) sums.delete(account)
        else sums.set(account, { amount: v.cents, gaps: s?.gaps ?? new Set() })
      }
      const corrections = [...sums].filter(([, s]) => s.amount !== 0).map(([account, s]) => ({ account, amount_cents: s.amount, gaps: [...s.gaps] }))
      const unplaced = list.flatMap((g) => g.unplaced.filter((x) => x.from <= e && (x.to === null || x.to > e)).map((x) => ({ amount_cents: x.amount_cents, gap: g.id })))
      out.push({ company: c.id, month, corrections, unplaced })
    }
    all.push(...list)
  }
  return { gaps: all, months: out }
}
