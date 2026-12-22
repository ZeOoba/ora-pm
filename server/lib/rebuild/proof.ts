// Source-paper rebuild: what stands behind each balance on a trial balance, in words printed next to it.
// FINANCIAL-DECISION CODE. Every balance is made of cited amounts, but that alone does not prove it: a line nobody
// read is not cited anywhere. A balance is proved only when some paper states it, or states the period's total, and
// nothing is known to be missing from it. Everything else says "not checked", on the page itself.
import { amountOf, isControl, placeOf, roundingAllowance, roundingOf, type Company, type Setup } from './facts'
import { covers, propertiesOf } from './controls'
import { monthOf, type RebuildResult } from './engine'
import type { MonthGaps } from './gaps'
import { lastDay } from './ledger'

/** cent: a paper states it, to the cent. dollar: it agrees within the rounding of whole-dollar papers. */
export type Grade = 'cent' | 'dollar' | 'not_proved'
export type Proof = {
  account: string; net_cents: number; grade: Grade
  /** What rounding in whole-dollar papers can put between this balance and the real one, beyond any gap. */
  rounding_cents: number
  why: string
}

/** The bank statements a waiting payment needs, in words. */
export const missingStatements = (x: { statements: { subject: string; month: string }[] }) => (x.statements.length ? x.statements.map((s) => `bank statement ${s.subject} for ${s.month}`).join(' or ') : "the statement of the company's bank account, which is not set up")

const usd = (cents: number) => `$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`

/** One row for every account with a balance, or whose missing balance is known to be missing. */
export function proofs(setup: Setup, r: RebuildResult, months: MonthGaps[]): Map<string, Proof[]> {
  const out = new Map<string, Proof[]>()
  for (const c of setup.companies) {
    const type = new Map(c.accounts.map((a) => [a.name, a.type]))
    const re = c.roles.retained_earnings
    const lines = r.entries.filter((e) => e.company === c.id).flatMap((e) => e.lines.map((l) => ({ date: e.date, account: l.account, net: l.debit_cents - l.credit_cents, rounding: Math.max(0, ...l.parts.map((p) => r.rounding.get(p.fact) ?? 0)) })))
    const stated = r.tieouts.filter((t) => t.company === c.id && t.stated)
    const totals = yearTotals(c, r)
    for (const g of months.filter((m) => m.company === c.id)) {
      const e = lastDay(g.month)
      const year = `${g.month.slice(0, 4)}-01-01`
      const net = new Map<string, number>()
      const rounded = new Map<string, { printed: number[]; each: number }>()
      for (const l of lines) if (l.date <= e) {
        const pl = ['income', 'expense'].includes(type.get(l.account)!)
        const a = pl && l.date < year ? re! : l.account
        net.set(a, (net.get(a) ?? 0) + l.net)
        if (l.rounding) { const x = rounded.get(a) ?? { printed: [], each: 0 }; x.printed.push(l.net); x.each = Math.max(x.each, l.rounding); rounded.set(a, x) }
      }
      const gap = new Map(g.corrections.map((x) => [x.account, x]))
      const proved = new Map(g.proved.map((x) => [x.account, x]))
      const waiting = r.clearing.filter((x) => x.company === c.id && x.from <= e)
      const clearing = c.roles.manager_clearing
      out.set(`${c.id}/${g.month}`, c.accounts.filter((a) => net.get(a.name) || gap.has(a.name) || (a.name === clearing && waiting.length > 0)).map((a): Proof => {
        const x = rounded.get(a.name)
        const own = x ? roundingAllowance(x.printed, x.each) : 0
        const row = { account: a.name, net_cents: net.get(a.name) ?? 0, rounding_cents: own }
        const no = (why: string): Proof => ({ ...row, grade: 'not_proved', why: `NOT PROVED: ${why}` })
        const source = (fact: string) => { const s = r.facts.get(fact)!.source; return `${s.document} ${placeOf(s)}` }
        const yes = (fact: string, allowed: number, more = ''): Proof => (allowed || own
          ? { ...row, rounding_cents: allowed || own, grade: 'dollar', why: `to the dollar: ${source(fact)}${more}, within ${usd(allowed || own)} of rounding` } : { ...row, grade: 'cent', why: `to the cent: ${source(fact)}${more}` })
        // Whatever any paper states for it, money nobody has seen arrive is not proved.
        if (a.name === clearing) {
          const needs = [...new Set(waiting.map(missingStatements))]
          return no(`${waiting.length} payment${waiting.length === 1 ? '' : 's'} the manager reports, not yet seen at the bank; needs ${needs.slice(0, 3).join(', ')}${needs.length > 3 ? ` and ${needs.length - 3} more` : ''}`)
        }
        const still = r.tieouts.find((t) => t.company === c.id && t.accounts.length === 1 && t.accounts[0] === a.name && t.date <= e && monthOf(t.date) === g.month && t.unchanged_since)
        const same = still ? `; the same difference as on ${still.unchanged_since}, so what moved since agrees` : ''
        const missing = gap.get(a.name)
        if (missing) return no(missing.about_cents !== undefined ? `about ${usd(missing.about_cents)} ${missing.about_cents > 0 ? 'debit' : 'credit'} is missing (${missing.gaps.join(', ')})${same}` : missing.amount_cents === null ? `something is missing and the amount is not known (${missing.gaps.join(', ')})` : `${usd(missing.amount_cents)} ${missing.amount_cents > 0 ? 'debit' : 'credit'} is missing (${missing.gaps.join(', ')})${same}`)
        const p = proved.get(a.name)
        if (p) return yes(p.fact, p.rounding_cents)
        const here = stated.filter((t) => t.accounts.includes(a.name) && t.date === e)
        const alone = here.find((t) => t.accounts.length === 1)
        if (alone) return alone.unexplained_cents ? no(`${source(alone.fact)} states ${usd(alone.paper_cents)}`) : yes(alone.fact, alone.rounding_cents)
        const total = totals.find((t) => t.account === a.name && t.to === e && t.from === (year > `${c.books_from}-01` ? year : `${c.books_from}-01`))
        if (total && Math.abs(total.cents - row.net_cents) <= roundingAllowance([...total.printed, ...(x?.printed ?? [])], Math.max(total.each, x?.each ?? 0))) {
          const holes = total.manager && !c.managers.every((m) => m.handles_all) ? c.bank_accounts.filter((b) => !covers({ ...c, properties: [] }, r.papers.filter((p) => p.company === c.id && p.kind === 'bank_statement' && p.subject === b.key && p.status === 'readable'), total.from, e)) : []
          if (holes.length) return no(`it agrees with ${source(total.fact)} for what went through the manager; anything paid straight through ${holes.map((b) => b.key).join(', ')} would not show until those bank statements are here`)
          return yes(total.fact, roundingAllowance(total.printed, total.each) + Math.abs(total.cents - row.net_cents), ', total for the year so far')
        }
        const plan = c.loans.filter((l) => l.principal_account === a.name).flatMap((l) => r.papers.filter((p) => p.company === c.id && p.kind === 'amortization_schedule' && p.subject === l.key).flatMap((p) => p.facts.flatMap((f) => (f.type === 'scheduled_payment' && f.balance_cents !== undefined && f.date <= e ? [f] : [])))).sort((p, q) => (p.date < q.date ? 1 : -1))[0]
        const group = here.find((t) => !t.unexplained_cents)
        if (group) return no(`${source(group.fact)} states only its sum with ${group.accounts.filter((n) => n !== a.name).join(', ')}, and the sum agrees`)
        const last = stated.filter((t) => t.accounts.length === 1 && t.accounts[0] === a.name && t.date < e && !t.unexplained_cents).pop()
        if (last) {
          const moved = lines.some((l) => l.account === a.name && l.date > last.date && l.date <= e)
          return no(moved ? `last stated on ${last.date} (${source(last.fact)}); nothing has checked what moved since` : `last stated on ${last.date} (${source(last.fact)}); nothing was read that moved it since`)
        }
        return no(plan ? `only the schedule speaks of it: ${source(plan.id)} expected ${usd(plan.balance_cents!)}, and the books ${-row.net_cents === plan.balance_cents ? 'have the same' : `differ by ${usd(-row.net_cents - plan.balance_cents!)}`}` : 'no paper states this balance')
      }))
    }
  }
  return out
}

/** What control papers state for an account from January 1 (or the start of the books), debit positive. */
function yearTotals(c: Company, r: RebuildResult): { account: string; from: string; to: string; cents: number; printed: number[]; each: number; fact: string; /** From a manager's report, which knows only what went through that manager. */ manager: boolean }[] {
  const out: ReturnType<typeof yearTotals> = []
  for (const p of r.papers) if (p.company === c.id && isControl(p) && p.status === 'readable') {
    const each = roundingOf(p)
    const add = (account: string | undefined, from: string, to: string, cents: number, fact: string, manager: boolean) => {
      if (!account || !['income', 'expense'].includes(c.accounts.find((a) => a.name === account)?.type ?? '') || lastDay(monthOf(to)) !== to || !(from.endsWith('-01-01') || from === `${c.books_from}-01`)) return
      const x = out.find((t) => t.account === account && t.from === from && t.to === to && t.fact.startsWith(`${p.id}:`))
      if (x) { x.cents += cents; if (each) x.printed.push(cents) } else out.push({ account, from, to, cents, printed: each ? [cents] : [], each, fact, manager })
    }
    const whole = propertiesOf(p, c) === null
    for (const f of p.facts) {
      if (f.type === 'control_total') add(f.account, f.period.from, f.period.to, f.side === 'debit' ? f.amount_cents : -f.amount_cents, f.id, false)
      else if (whole && f.type === (c.basis === 'accrual' ? 'manager_charge' : 'manager_receipt') && f.period) add(c.categories[f.category], f.period.from, f.period.to, -amountOf(f, 'amount_cents'), f.id, true)
      else if (whole && f.type === 'manager_payment' && f.period) add(c.categories[f.category], f.period.from, f.period.to, f.amount_cents, f.id, true)
    }
  }
  return out
}
