// Source-paper rebuild: ledger entries that can only be made of cited amounts.
// FINANCIAL-DECISION CODE. This file is why a plug is impossible:
//   L1. A line holds no typed-in amount. It lists the facts it is made of, and its cents are the sum.
//   L2. Parts only add. Mixed signs are refused, so "whatever is left over" cannot be written down.
//   L3. An amount is used at most once as a debit and once as a credit in the whole ledger.
//       Only a full mirror of an entry (the bank returned the money) frees its amounts to be used again.
//   L4. An entry whose cited amounts do not balance is refused, never completed.
//   L6. The account for manager payments not yet seen at the bank takes only amounts a manager's report states
//       as sent to the owner, one line per payment, so it cannot absorb anything else.
//   L5. Accounts for unexplained items are refused, and so is an account missing from the chart.
// verifyLedger re-derives all of it from the facts alone, after the engine has finished.
import { PLUG_ACCOUNT, amountOf, type Company, type Fact } from './facts'

/** `month` picks one month of a lease charge; `nth` is the k-th of n equal shares (1-based). */
export type Part = { fact: string; field: string; month?: string; nth?: [number, number] }
export type Line = { account: string; debit_cents: number; credit_cents: number; parts: Part[] }
export type Entry = { id: string; company: string; date: string; kind: string; memo: string; lines: Line[]; match: string; /** The entry this one mirrors. */ reverses?: string }
export type DraftLine = { account: string; side: 'debit' | 'credit'; parts: Part[] }

/** k-th of n shares; the odd cents go to the first shares, so the shares always add back up. */
export function share(cents: number, k: number, n: number): number {
  if (!(Number.isInteger(k) && Number.isInteger(n) && n > 0 && k >= 1 && k <= n)) throw new Error('bad share')
  const whole = Math.floor(cents / n)
  return whole + (k <= cents - whole * n ? 1 : 0)
}

/** Signed cents of a part. Throws when the part does not point at a real amount. */
export function partCents(p: Part, facts: Map<string, Fact>): number {
  const f = facts.get(p.fact)
  if (!f) throw new Error(`no fact ${p.fact}`)
  const v = amountOf(f, p.field)
  if (f.type === 'lease_charge') {
    const first = `${p.month ?? ''}-01`
    if (!p.month || first < f.from || first > f.to) throw new Error(`lease charge ${p.fact} does not cover ${p.month ?? 'a stated month'}`)
  } else if (p.month) throw new Error(`${p.fact} is not a monthly charge`)
  return p.nth ? share(v, p.nth[0], p.nth[1]) : v
}

/** Builds a line. A negative amount (a refund or reversed receipt) moves the line to the other side. */
export function makeLine(d: DraftLine, facts: Map<string, Fact>): Line | null {
  if (!d.parts.length) throw new Error(`the ${d.account} line cites nothing`)
  const values = d.parts.map((p) => partCents(p, facts))
  if (values.some((v) => v > 0) && values.some((v) => v < 0)) throw new Error(`the ${d.account} line mixes added and subtracted amounts`)
  const sum = values.reduce((s, v) => s + v, 0)
  if (!Number.isSafeInteger(sum)) throw new Error('amount too large')
  if (sum === 0) return null
  const debit = (d.side === 'debit') === (sum > 0)
  return { account: d.account, debit_cents: debit ? Math.abs(sum) : 0, credit_cents: debit ? 0 : Math.abs(sum), parts: d.parts }
}

export function verifyEntry(e: Entry, company: Company, facts: Map<string, Fact>): void {
  const chart = new Set(company.accounts.map((a) => a.name))
  let net = 0
  if (e.lines.length < 2) throw new Error('an entry needs at least two lines')
  for (const l of e.lines) {
    if (!chart.has(l.account)) throw new Error(`"${l.account}" is not in the chart`)
    if (PLUG_ACCOUNT.test(l.account)) throw new Error(`"${l.account}" is an account for unexplained items`)
    if (l.account === company.roles.manager_clearing && (l.parts.length !== 1 || facts.get(l.parts[0].fact)?.type !== 'manager_remittance')) throw new Error(`"${l.account}" takes only payments a manager's report states`)
    const values = l.parts.map((p) => partCents(p, facts))
    if (!values.length || (values.some((v) => v > 0) && values.some((v) => v < 0))) throw new Error(`the ${l.account} line is not a plain sum of cited amounts`)
    if (l.debit_cents < 0 || l.credit_cents < 0 || (l.debit_cents > 0) === (l.credit_cents > 0)) throw new Error(`the ${l.account} line needs one side`)
    if (Math.abs(values.reduce((s, v) => s + v, 0)) !== l.debit_cents + l.credit_cents) throw new Error(`the ${l.account} line does not equal the amounts it cites`)
    net += l.debit_cents - l.credit_cents
  }
  if (net !== 0) throw new Error(`the cited amounts do not balance (off by ${(net / 100).toFixed(2)})`)
}

const usage = (p: Part, side: string) => [p.fact, p.field, p.month ?? '', p.nth ? 'share' : 'whole', p.nth?.join('/') ?? '', side].join('|')

/** A reversal undoes a whole earlier entry of the same company, account by account, once. */
function verifyReversal(e: Entry, original: Entry | undefined, already: Set<string>): void {
  if (!original || original.company !== e.company || original.date > e.date || original.reverses || already.has(original.id)) throw new Error('a reversal must mirror one earlier entry that is not reversed yet')
  const net = new Map<string, number>()
  for (const l of [...original.lines, ...e.lines]) net.set(l.account, (net.get(l.account) ?? 0) + l.debit_cents - l.credit_cents)
  if ([...net.values()].some((n) => n !== 0)) throw new Error('a reversal must undo its entry exactly')
}
/** A bank line happened once, whatever is reversed later; only the other papers' amounts come free. */
const staysUsed = (key: string, facts: Map<string, Fact>) => facts.get(key.split('|')[0])?.type === 'bank_transaction'

/** Books that accept only entries that pass every rule. */
export class Ledger {
  readonly entries: Entry[] = []
  private used = new Map<string, string>()
  private n = 0
  private reversed = new Set<string>()
  constructor(private facts: Map<string, Fact>, private companies: Map<string, Company>) {}

  /** Posts, or throws and changes nothing. */
  post(company: string, date: string, kind: string, memo: string, match: string, drafts: DraftLine[], reverses?: Entry): Entry {
    const c = this.companies.get(company)
    if (!c) throw new Error(`no company ${company}`)
    const lines = drafts.map((d) => makeLine(d, this.facts)).filter((l): l is Line => l !== null)
    const e: Entry = { id: `${company}-${String(++this.n).padStart(6, '0')}`, company, date, kind, memo, lines, match, ...(reverses ? { reverses: reverses.id } : {}) }
    verifyEntry(e, c, this.facts)
    if (reverses) verifyReversal(e, this.entries.find((x) => x.id === reverses.id), this.reversed)
    const keys = lines.flatMap((l) => l.parts.map((p) => usage(p, l.debit_cents ? 'debit' : 'credit')))
    const again = keys.find((k, i) => this.used.has(k) || keys.indexOf(k) !== i)
    if (again) throw new Error(`${again.split('|')[0]} was already used in entry ${this.used.get(again) ?? 'this one'}`)
    for (const k of keys) this.used.set(k, e.id)
    if (reverses) {
      this.reversed.add(reverses.id)
      for (const [k, id] of this.used) if ((id === e.id || id === reverses.id) && !staysUsed(k, this.facts)) this.used.delete(k)
    }
    this.entries.push(e)
    return e
  }
}

/** Independent pass over finished books: every rule again, from the facts alone. */
export function verifyLedger(entries: Entry[], companies: Company[], facts: Map<string, Fact>): void {
  const byId = new Map(companies.map((c) => [c.id, c]))
  const used = new Set<string>()
  const ids = new Map(entries.map((e) => [e.id, e]))
  if (ids.size !== entries.length) throw new Error('two entries share an id')
  const reversed = new Set<string>()
  for (const e of entries) if (e.reverses) {
    try { verifyReversal(e, ids.get(e.reverses), reversed) } catch (err) { throw new Error(`entry ${e.id}: ${(err as Error).message}`) }
    reversed.add(e.reverses)
  }
  for (const e of entries) {
    const c = byId.get(e.company)
    if (!c) throw new Error(`entry ${e.id}: no company ${e.company}`)
    try { verifyEntry(e, c, facts) } catch (err) { throw new Error(`entry ${e.id}: ${(err as Error).message}`) }
    for (const l of e.lines) for (const p of l.parts) {
      const k = usage(p, l.debit_cents ? 'debit' : 'credit')
      if ((e.reverses || reversed.has(e.id)) && !staysUsed(k, facts)) continue
      if (used.has(k)) throw new Error(`entry ${e.id}: ${p.fact} is counted twice`)
      used.add(k)
    }
    // Shares of one amount must be one split: 1/12 and 2/6 of the same bill is a different total.
  }
  const splits = new Map<string, number>()
  for (const e of entries) for (const l of e.lines) for (const p of l.parts) if (p.nth) {
    const k = `${p.fact}|${p.field}`
    if ((splits.get(k) ?? p.nth[1]) !== p.nth[1]) throw new Error(`entry ${e.id}: ${p.fact} is split two different ways`)
    splits.set(k, p.nth[1])
  }
}

export type TbRow = { account: string; net_cents: number }

export function lastDay(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}

/** Balances at month end as QuickBooks prints them: income and expense from January 1, earlier years in retained earnings. */
export function trialBalanceAt(lines: { date: string; account: string; net_cents: number }[], company: Company, month: string): TbRow[] {
  const end = lastDay(month)
  const year = `${month.slice(0, 4)}-01-01`
  const type = new Map(company.accounts.map((a) => [a.name, a.type]))
  const re = company.roles.retained_earnings
  const net = new Map<string, number>()
  for (const l of lines) {
    if (l.date > end) continue
    const pl = type.get(l.account) === 'income' || type.get(l.account) === 'expense'
    if (pl && l.date < year && !re) throw new Error(`${company.id}: choose a retained_earnings account`)
    const account = pl && l.date < year ? re! : l.account
    net.set(account, (net.get(account) ?? 0) + l.net_cents)
  }
  return company.accounts.filter((a) => net.get(a.name)).map((a) => ({ account: a.name, net_cents: net.get(a.name)! }))
}

export const ledgerLines = (entries: Entry[], company: string) =>
  entries.filter((e) => e.company === company).flatMap((e) => e.lines.map((l) => ({ date: e.date, account: l.account, net_cents: l.debit_cents - l.credit_cents })))
