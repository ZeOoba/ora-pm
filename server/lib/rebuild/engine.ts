// Source-paper rebuild: facts in, balanced entries out. Deterministic: same facts, same books.
// FINANCIAL-DECISION CODE. Rules for every posting are in docs/rebuild.md. The two that matter most:
//   * Cash moves only when a bank statement line says so, and money a manager holds only when the
//     manager's statement says so. Loan, closing and invoice papers say what the money was for.
//   * Whatever cannot be explained by papers is not posted. It is listed with its amount, the reason
//     and what would settle it, and it shows as a gap against the statement balance.
//   * An amount from a whole-dollar paper is posted as printed. It matches an exact amount within its stated
//     rounding, the exact amount is then the one posted, and what rests on it is never called exact.
import { ledgerToday } from '../gl'
import {
  amountFields, amountOf, checkPaper, checkSetup, identityOf, isControl, placeOf, roundingAllowance, roundingOf, type Company, type Fact, type FactOf, type Paper, type Resolution, type Role, type Setup,
} from './facts'
import { checkControls, covers, liveProperties, propertiesOf, type ControlCheck } from './controls'
import { Ledger, lastDay, partCents, verifyLedger, type DraftLine, type Entry, type Part } from './ledger'
import { invoiceKey, nameWords, namesNobody, sayNobody, tellApart, words } from './names'

export type Unposted = { company: string; month: string; fact: string; amount_cents: number; reason: string; needs: string }
export type Statement = { fact: string; document: string; /** Page or section, in words. */ where: string; quote: string; amount_cents: number }
export type Conflict = { id: string; company: string; month: string; kind: string; note: string; statements: Statement[]; resolved: { reason: string; decided_by: string } | null }
export type TieOut = {
  company: string; month: string; date: string; subject: string; what: string; fact: string
  paper_cents: number; books_cents: number
  /** Cited lines not in the books by that date (still unposted, or in transit). */
  waiting_cents: number
  /** The accounts the printed balance covers. More than one: only their sum is checked. */
  accounts: string[]
  /** A balance another paper states for an account, checked on that date only. */
  stated: boolean
  /** What rounding in whole-dollar papers allows here, and the difference it absorbed. */
  rounding_cents: number; rounded_cents: number
  /** The same difference as on this earlier date: everything that moved since agrees with the papers. */
  unchanged_since: string | null
  /** Paper less books less waiting: a gap nobody has pointed at yet. */
  unexplained_cents: number
}
export type RebuildResult = {
  entries: Entry[]; unposted: Unposted[]; conflicts: Conflict[]; tieouts: TieOut[]
  /** Papers refused outright, with the reasons. Nothing from them was used. */
  rejected: { paper: string; document: string; company: string; kind: string; subject: string | null; period_start: string; period_end: string; problems: string[] }[]
  /** Copies set aside: the same file, or the same invoice, twice. */
  duplicates: { company: string; kept: string; dropped: string; why: string }[]
  /** Read and deliberately left out of the books, with the reason. Every other fact is posted, listed above, or a printed balance. */
  notUsed: { company: string; fact: string; amount_cents: number; reason: string }[]
  /** Printed balances and the lines that move them, per account a paper states a balance for. Used to tell what a missing paper changed. */
  balances: { company: string; subject: string; kind: string; account: string; printed: { date: string; cents: number; fact: string; rounding: number }[]; lines: Moved[] }[]
  /** Rounding of each fact read from a whole-dollar paper. Facts that are exact are not listed. */
  rounding: Map<string, number>
  /** Payments a manager's report states and no bank statement shows because one is missing. Held in the clearing account, each on its own. */
  clearing: { company: string; manager: string; fact: string; amount_cents: number; /** First and last day it may have reached the bank. */ from: string; to: string; statements: { subject: string; month: string }[]; /** The report does not say who was paid. The company's own bank is assumed. */ assumed: boolean }[]
  /** Leasing commissions still whole on the balance sheet, and what is needed to expense them. */
  commissions: { company: string; fact: string; date: string; amount_cents: number; tenant: string | null; needs: string }[]
  /** Payments that fit more than one set of bills, and the accounts of all of them. */
  mayPay: Map<string, string[]>
  /** Commissions on a term that starts or ends in mid-month. A part-month is counted as a full one: an assumption, for the CPA. */
  partMonths: { company: string; fact: string; tenant: string; from: string; to: string; amount_cents: number }[]
  /** Bills nobody was seen to pay. */
  unpaid: string[]
  /** What the control papers say about the months they cover. */
  controls: ControlCheck[]
  /** Date each cited fact reached the books. */
  postedOn: Map<string, string>
  papers: Paper[]
  facts: Map<string, Fact>
}

/** How the reason of a closing line that pays for several companies begins. */
const UNSPLIT = 'this line also covers'
/** Said wherever a manager's report is silent on who it paid. */
export const ASSUMED_BANK = "the report does not say who was paid; the company's bank is assumed"

/** A cited line that moves an account a statement states, and how far its amount can be from the real one. */
export type Moved = { id: string; date: string; cents: number; rounding?: number }
type Tx = { fact: string; company: string; subject: string; account: string; date: string; cents: number; text: string }
type Bill = { f: FactOf<'bill'>; account: string; open: number }
type ManagerFact = FactOf<'manager_balance' | 'manager_charge' | 'manager_receipt' | 'manager_payment' | 'manager_remittance'>
type Candidate = { strong: boolean; key: string; post: () => void }

/** Why the second of two papers that say the same thing waits. It may be a copy, so no amount is known to be missing. */
export const ALREADY_STATED = 'another paper already states this'
/** How the reason begins for escrow money a lender gave back that no bank statement shows. */
export const LENDER_RETURNED = 'the lender returned escrow money'
const WHICH_BILL = 'the check stub or remittance, to see which bill it paid'
export const monthOf = (d: string) => d.slice(0, 7)
export function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`)
  t.setUTCDate(t.getUTCDate() + n)
  return t.toISOString().slice(0, 10)
}
export function monthRange(from: string, to: string): string[] {
  const out: string[] = []
  let [y, m] = from.split('-').map(Number)
  for (;;) {
    const s = `${y}-${String(m).padStart(2, '0')}`
    if (s > to) return out
    out.push(s)
    if (++m > 12) { m = 1; y++ }
  }
}
/** Money given back for its own reason: a tenant's deposit, an owner's capital, a refund. Not the bank undoing a line. */
const GIVEN_BACK = /\breturn(ed)? (of )?(capital|premium|equity|(sec(urity)?|tenant) dep)|\b(sec(urity)?|tenant)\b.{0,12}\bdep|\bdeposit (return|refund)|\brefund\b/i
/** The bank taking back or correcting an earlier line, as statements word it. */
const REVERSAL = /\b(return(ed)?|rtn|nsf|insufficient|uncollected|unpaid item|dishonou?red|revers(al|ed|e)|charge ?back|correct(ion|ed)|posted in error|bank error|void(ed)?|stop pa(y|id)\w*)\b/i
/** Moving a company's money to a new account at another bank. */
const ACCOUNT_MOVE = /\b(clos(e|ed|ing)\s+(withdrawal|balance|acc(oun)?t|entry|debit)|(withdrawal|acc(oun)?t|balance)\s+clos(e|ed|ing|ure)|(new|open(ed|ing)?)\s+(deposit|balance|acc(oun)?t))\b/i
const within = (d: string, center: string, before: number, after: number) => d >= addDays(center, -before) && d <= addDays(center, after)

/** Whole months in a service period (Oct 15 to Oct 14 is 12), or null when it is not whole months. */
export function serviceMonths(from: string, to: string): string[] | null {
  const end = addDays(to, 1)
  if (end.slice(8) !== from.slice(8)) return null
  const months = monthRange(monthOf(from), monthOf(end))
  return months.length > 1 ? months.slice(0, -1) : null
}

/** Every name the setup and the papers give, to see which differ only by initials. */
export const knownNames = (setup: Setup, papers: Paper[]): string[] => [
  ...setup.companies.flatMap((c) => [c.name, ...c.aliases, ...c.managers.map((m) => m.name), ...c.loans.map((l) => l.lender)]),
  ...papers.flatMap((p) => p.facts.flatMap((f) => ['tenant', 'vendor', 'payee'].flatMap((k) => { const v = (f as unknown as Record<string, unknown>)[k]; return typeof v === 'string' ? [v] : [] }))),
]

export function rebuild(setup: Setup, input: Paper[], resolutions: Resolution[] = [], today: string = ledgerToday(), refusedBefore: RebuildResult['rejected'] = []): RebuildResult {
  const bad = checkSetup(setup)
  if (bad.length) throw new Error(`the setup file has problems:\n${bad.join('\n')}`)
  const companies = new Map(setup.companies.map((c) => [c.id, c]))
  const res: RebuildResult = { entries: [], unposted: [], conflicts: [], tieouts: [], rejected: [...refusedBefore], duplicates: [], notUsed: [], papers: [], facts: new Map(), balances: [], postedOn: new Map(), rounding: new Map(), controls: [], clearing: [], commissions: [], mayPay: new Map(), partMonths: [], unpaid: [] }
  const facts = res.facts
  const { nameKey, named } = tellApart(knownNames(setup, input))
  const ledger = new Ledger(facts, companies)
  const end = [lastDay(setup.through), today].sort()[0]
  const start = (c: Company) => `${c.books_from}-01`
  const inBooks = (c: Company, d: string) => d >= start(c) && d <= end
  /** The date a cited line reached the books, for in-transit items. */
  const postedOn = res.postedOn
  const settled = new Set<string>()

  const line = (f: Fact) => JSON.stringify({ ...f, id: undefined, source: undefined })
  /** One line of one paper that was written down twice: everything about it is the same, the quoted words and their place too. */
  const readTwice = (a: Fact, b: Fact) => a !== b && JSON.stringify({ ...a, id: undefined }) === JSON.stringify({ ...b, id: undefined })
  // ── Papers ────────────────────────────────────────────────────────────────────────────────
  const paperIds = new Map<string, Paper>()
  const byHash = new Map<string, Paper>()
  const given = new Map(input.map((p) => [p.id, p]))
  for (const raw of [...input].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const problems = checkPaper(raw, setup)
    if (paperIds.has(raw.id)) problems.push(`its id ${raw.id} is already used by ${paperIds.get(raw.id)!.document} of company ${paperIds.get(raw.id)!.company}; ids must differ across all companies in the folder, so give this paper another id`)
    if (raw.adds_to && raw.adds_to !== raw.id) {
      const base = given.get(raw.adds_to)
      if (!base || checkPaper(base, setup).length) problems.push(`it adds to ${raw.adds_to}, and that paper is ${base ? 'refused' : 'not here'}`)
      else if (base.company !== raw.company || base.kind !== raw.kind || base.subject !== raw.subject || isControl(base) || base.adds_to || base.period_start > raw.period_start || base.period_end < raw.period_end) problems.push(`it can only add to a first report by the same manager that covers the same days; ${raw.adds_to} is not one`)
    }
    if (problems.length) { res.rejected.push({ paper: raw.id, document: raw.document, company: raw.company, kind: raw.kind, subject: raw.subject ?? null, period_start: raw.period_start, period_end: raw.period_end, problems }); continue }
    paperIds.set(raw.id, raw)
    const hashKey = [identityOf(raw), raw.company, raw.kind, raw.subject ?? '', raw.period_start, raw.period_end, (raw.properties ?? []).slice().sort().join()].join('|')
    const twin = byHash.get(hashKey)
    // One scan can hold several papers. Only the same file read the same way is a copy.
    const read = (p: Paper) => p.status + p.facts.map((f) => `${line(f)}@${f.source.page ?? ''}`).sort().join()
    if (twin && read(twin) === read(raw)) { res.duplicates.push({ company: raw.company, kept: twin.id, dropped: raw.id, why: 'the same file twice' }); continue }
    if (!twin) byHash.set(hashKey, raw)
    const p: Paper = { ...raw, ...emptyDays(raw), facts: raw.facts.map((f) => ({ ...f, id: `${raw.id}:${f.id}` })) }
    res.papers.push(p)
    for (const f of p.facts) facts.set(f.id, f)
    if (roundingOf(p)) for (const f of p.facts) res.rounding.set(f.id, roundingOf(p))
  }
  /**
   * An account opened on the 9th has no statement for the 1st to the 8th, and one that ended on the 15th has none after it.
   * The setup counts in months. Where the account's first statement opens at zero, or its last one closes at zero with
   * nothing after it, the rest of that month held nothing, so the statement speaks for it too. Only where the statement
   * beside it runs a full month: one that comes twice a month can be missing, and hold nothing between.
   */
  function emptyDays(p: Paper): { period_start?: string; period_end?: string } {
    const c = companies.get(p.company)!
    const x = p.kind === 'bank_statement' ? c.bank_accounts.find((b) => b.key === p.subject) : p.kind === 'manager_statement' ? c.managers.find((m) => m.key === p.subject) : undefined
    if (!x || isControl(p) || p.adds_to || p.status !== 'readable') return {}
    const zero = (when: 'opening' | 'closing') => { const bs = p.facts.filter((f) => (f.type === 'bank_balance' || f.type === 'manager_balance') && f.when === when) as FactOf<'bank_balance'>[]; return bs.length > 0 && bs.every((f) => f.amount_cents === 0) ? bs.map((f) => f.date).sort()[0] : null }
    const others = input.filter((o) => o !== p && o.id !== p.id && o.company === p.company && o.kind === p.kind && o.subject === p.subject && !isControl(o))
    const [m1, m2] = [monthOf(p.period_start), monthOf(p.period_end)]
    const closed = zero('closing')
    const monthly = (m: string) => others.some((o) => o.period_start === `${m}-01` && o.period_end === lastDay(m))
    const beside = (m: string, n: number) => monthOf(addDays(`${m}-15`, 30 * n))
    return {
      ...(m1 === x.from && monthly(beside(m1, 1)) && zero('opening') && !others.some((o) => o.period_start < p.period_start) ? { period_start: `${m1}-01` } : {}),
      ...(m2 === x.to && monthly(beside(m2, -1)) && closed && p.facts.every((f) => !('date' in f) || f.date <= closed) && !others.some((o) => o.period_end > p.period_end) ? { period_end: lastDay(m2) } : {}),
    }
  }
  const fuzz = (id: string) => res.rounding.get(id) ?? 0
  /** The amount on a paper and another amount are one amount, allowing the paper's rounding and no more. */
  const agrees = (id: string, printed: number, other: number) => Math.abs(printed - other) <= fuzz(id)
  /** Within some days of a fact, which may state a period in place of a date. */
  const near = (d: string, f: { date: string; period?: { from: string } }, before: number, after: number) => d >= addDays(f.period?.from ?? f.date, -before) && d <= addDays(f.date, after)

  const cite = (id: string, cents: number): Statement => {
    const s = facts.get(id)!.source
    return { fact: id, document: s.document, where: placeOf(s), quote: s.quote, amount_cents: cents }
  }
  const conflict = (company: string, date: string, kind: string, note: string, statements: Statement[]): Conflict => {
    const id = `${kind}:${statements.map((s) => s.fact).sort().join('+')}`
    const r = resolutions.find((x) => x.conflict === id)
    const c: Conflict = { id, company, month: monthOf(date), kind, note, statements, resolved: r ? { reason: r.reason, decided_by: r.decided_by } : null }
    if (!res.conflicts.some((x) => x.id === id)) res.conflicts.push(c)
    return c
  }
  const kept = (c: Conflict) => resolutions.find((r) => r.conflict === c.id)?.keep_fact ?? null
  const skip = (company: string, date: string, fact: string, cents: number, reason: string, needs: string) => {
    if (settled.has(fact)) return
    settled.add(fact)
    res.unposted.push({ company, month: monthOf(date), fact, amount_cents: cents, reason, needs })
  }
  /** Posts, or lists every cited fact as unposted with the reason. Never completes an entry. */
  const post = (c: Company, date: string, kind: string, memo: string, match: string, lines: DraftLine[], reverses?: Entry): boolean => {
    const cited = [...new Set(lines.flatMap((l) => l.parts.map((p) => p.fact)))]
    try {
      const e = ledger.post(c.id, date, kind, memo.slice(0, 500), match, lines, reverses)
      for (const f of cited) entryOf.set(f, e)
      for (const f of cited) if (!postedOn.has(f)) postedOn.set(f, date)
      return true
    } catch (err) {
      for (const f of cited) if (!postedOn.has(f)) skip(c.id, date, f, amountOf(facts.get(f)!, amountFields(facts.get(f)!)[0]), (err as Error).message, 'a corrected paper or a decision on which paper is right')
      return false
    }
  }
  const whole = (fact: string, field = 'amount_cents'): Part => ({ fact, field })
  const entryOf = new Map<string, Entry>()
  /** What a posted bank line settled, to open again if the bank sends the money back. */
  const reopen = new Map<string, () => void>()
  /** Leases and lease ends whose dates a commission entry rests on. They hold no amount, so nothing cites them. */
  const usedDates = new Set<string>()
  const decided = (cf: Conflict) => cf.resolved !== null

  // ── Accounts ──────────────────────────────────────────────────────────────────────────────
  const role = (c: Company, r: Role): string => {
    const a = c.roles[r]
    if (!a) throw new Error(`choose the ${r} account for ${c.id}`)
    return a
  }
  const categoryAccount = (c: Company, cat: string): string => {
    if (c.categories[cat]) return c.categories[cat]
    if (cat === 'security_deposit') return role(c, 'deposits_held')
    const loan = c.loans.find((l) => cat === `loan.${l.key}` || cat === `escrow.${l.key}`)
    if (loan) {
      const a = cat.startsWith('loan.') ? loan.principal_account : loan.escrow_account
      if (a) return a
    }
    if (cat in c.roles) return role(c, cat as Role)
    throw new Error(`no account is chosen for the category "${cat}"`)
  }
  /** The same account, for a question about a category and not a posting: none when none is chosen. */
  const accountOf = (c: Company, cat: string): string | undefined => { try { return categoryAccount(c, cat) } catch { return undefined } }
  /** Runs one posting step; a missing account becomes an unposted item, not a crash. */
  const attempt = (c: Company, date: string, fact: string, cents: number, fn: () => void) => {
    try { fn() } catch (err) { skip(c.id, date, fact, cents, (err as Error).message, 'an account choice in the setup file') }
  }

  const all = <T extends Fact['type']>(c: Company, type: T): FactOf<T>[] =>
    res.papers.filter((p) => p.company === c.id && !isControl(p)).flatMap((p) => p.facts.filter((f): f is FactOf<T> => f.type === type))

  // ── Overlapping manager statements: revised statements are common, and never added together ──
  const dropped = new Set<string>()
  const spare: { c: Company; f: FactOf<'account_balance'> }[] = []
  for (const c of companies.values()) for (const m of c.managers) {
    // A report marked as adding to another is no rival of it, or of another addition to it. It is still a rival of a different version.
    const ps = res.papers.filter((p) => p.company === c.id && p.kind === 'manager_statement' && p.subject === m.key && p.status !== 'unreadable' && !isControl(p)).sort((a, b) => Number(!!a.adds_to) - Number(!!b.adds_to))
    const first = (p: Paper) => { const id = p.adds_to ?? p.id; return res.duplicates.find((d) => d.company === c.id && d.dropped === id && /^(the same file|two copies of one manager)/.test(d.why))?.kept ?? id }
    wholeAndParts(c, ps.filter((p) => !p.adds_to))
    for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
      const [a, b] = [ps[i], ps[j]]
      if (dropped.has(a.id) || dropped.has(b.id) || a.period_end < b.period_start || b.period_end < a.period_start || !a.facts.length || !b.facts.length) continue
      const [pa, pb] = [propertiesOf(a, c), propertiesOf(b, c)]
      if (pa && pb && !pa.some((x) => pb.includes(x))) continue // one property each
      if (a.facts.map(line).sort().join() === b.facts.map(line).sort().join()) {
        dropped.add(b.id)
        res.duplicates.push({ company: c.id, kept: a.id, dropped: b.id, why: 'two copies of one manager statement' })
        continue
      }
      if (first(a) === first(b)) continue
      const pick = (p: Paper) => p.facts.find((f) => f.type === 'manager_balance' && f.when === 'closing') ?? p.facts[0]
      const cf = conflict(c.id, a.period_end, 'two_manager_statements', 'Two different manager statements cover the same days. Neither is used until someone says which is right (keep_fact: any fact of the right one). A year or trailing report should be marked use: "control".',
        [a, b].map((p) => cite(pick(p).id, amountOf(pick(p), 'amount_cents'))))
      const keep = kept(cf)
      if (keep?.startsWith(`${a.id}:`)) dropped.add(b.id)
      else if (keep?.startsWith(`${b.id}:`)) dropped.add(a.id)
      else {
        // What adds to a report nobody has chosen waits with it: the other version may already include it.
        for (const p of [a, b, ...ps.filter((x) => x.adds_to && !dropped.has(x.id) && [first(a), first(b)].includes(first(x)) && x !== a && x !== b)]) {
          dropped.add(p.id)
          for (const f of p.facts as ManagerFact[]) if (f.type.startsWith('manager_') && f.type !== 'manager_balance' && inBooks(c, f.date)) skip(c.id, f.date, f.id, f.amount_cents, 'two different manager statements cover these days', 'a decision on which statement is right')
        }
      }
    }
  }
  for (const id of dropped) for (const f of res.papers.find((p) => p.id === id)!.facts) if (!spare.some((x) => x.f === f)) facts.delete(f.id)
  for (const id of [...res.conflicts.flatMap((cf) => cf.statements.map((s) => s.fact)), ...res.unposted.map((u) => u.fact)]) if (!facts.has(id)) {
    // Keep both papers' facts readable in the report even when neither is posted.
    const p = res.papers.find((x) => id.startsWith(`${x.id}:`))!
    facts.set(id, p.facts.find((f) => f.id === id)!)
  }
  res.papers = res.papers.map((p) => (dropped.has(p.id) ? { ...p, note: `${p.note ?? ''} [set aside: another statement covers the same days]`.trim(), facts: [] } : p))

  /** A second paper that says what one already says. The first is used; the second waits for "both are real". */
  const secondCopy = (c: Company, date: string, facts2: Fact[], first: Fact[]): boolean => {
    const cf = conflict(c.id, date, 'possible_second_copy', 'Two papers seem to state the same thing. The first is used. If both are real, resolve this without keep_fact; if only the second is right, name it as keep_fact.', [first[0], facts2[0]].map((f) => cite(f.id, amountOf(f, amountFields(f)[0]))))
    if (decided(cf) && !kept(cf)) return false
    for (const f of facts2) skip(c.id, date, f.id, amountOf(f, amountFields(f)[0]), ALREADY_STATED, 'a decision that both are real, or which one is right')
    return true
  }

  // ── Opening balances and CPA entries ──────────────────────────────────────────────────────
  for (const c of companies.values()) {
    const groups = new Map<string, (FactOf<'opening_line'> | FactOf<'cpa_line'>)[]>()
    const paperOf = (id: string) => id.split(':')[0]
    const openings = [...new Set(all(c, 'opening_line').map((f) => paperOf(f.id)))].map((p) => all(c, 'opening_line').filter((f) => paperOf(f.id) === p))
    if (openings.length > 1) {
      const same = openings.every((g) => g.map(line).sort().join() === openings[0].map(line).sort().join())
      if (same) for (const g of openings.slice(1)) { for (const f of g) settled.add(f.id); res.duplicates.push({ company: c.id, kept: paperOf(openings[0][0].id), dropped: paperOf(g[0].id), why: 'two copies of the opening balances' }) }
      else {
        const cf = conflict(c.id, start(c), 'two_opening_balances', 'Two papers state different opening balances. Neither is used until someone says which is right (keep_fact: any line of the right one).', openings.map((g) => cite(g[0].id, g[0].amount_cents)))
        for (const g of openings) if (!g.some((f) => f.id === kept(cf))) for (const f of g) skip(c.id, start(c), f.id, f.amount_cents, 'two papers state different opening balances', 'a decision on which one is right')
      }
    }
    for (const f of all(c, 'opening_line')) if (!settled.has(f.id)) groups.set('opening', [...(groups.get('opening') ?? []), f])
    for (const f of all(c, 'cpa_line')) { const k = `${f.id.split(':')[0]}|${f.entry}`; groups.set(k, [...(groups.get(k) ?? []), f]) }
    // The same entry on two of the CPA's papers (a draft and a final, two scans) is one entry.
    const entries = new Map<string, FactOf<'cpa_line'>[]>()
    for (const [k, ls] of groups) if (k !== 'opening') {
      const mark = (ls as FactOf<'cpa_line'>[]).map((f) => `${f.date}|${f.account}|${f.side}|${f.amount_cents}`).sort().join(';')
      const first = entries.get(mark)
      if (!first) { entries.set(mark, ls as FactOf<'cpa_line'>[]); continue }
      if (secondCopy(c, ls[0].date, ls, first)) groups.delete(k)
    }
    const dep: FactOf<'depreciation'>[] = []
    for (const f of all(c, 'depreciation')) {
      const overlap = (g: FactOf<'depreciation'>) => g.monthly_from && f.monthly_from ? g.monthly_from <= f.monthly_to! && f.monthly_from <= g.monthly_to! : g.date.slice(0, 4) === f.date.slice(0, 4)
      // On one paper, two assets may each have a line. The same words read twice are one line.
      const first = dep.find((g) => g.kind === f.kind && (paperOf(g.id) !== paperOf(f.id) ? overlap(g) : readTwice(g, f)))
      if (first && secondCopy(c, f.date, [f], [first])) continue
      dep.push(f)
    }
    for (const [k, ls] of groups) {
      const opening = k === 'opening'
      const date = ls[0].date
      const problem = ls.some((f) => f.date !== date) ? 'its lines carry different dates'
        : opening && date !== addDays(start(c), -1) ? `opening balances must be dated ${addDays(start(c), -1)}, not ${date}`
          : !opening && !inBooks(c, date) ? 'it is dated outside these books' : null
      if (problem) { for (const f of ls) skip(c.id, start(c), f.id, f.amount_cents, problem, 'a corrected paper'); continue }
      post(c, date, opening ? 'opening' : 'cpa_entry', opening ? 'Opening balances' : (ls[0] as FactOf<'cpa_line'>).description, 'stated entry',
        ls.map((f) => ({ account: f.account, side: f.side, parts: [whole(f.id)] })))
    }
    for (const f of dep) attempt(c, f.date, f.id, f.amount_cents, () => {
      const [dr, cr] = f.kind === 'depreciation' ? [role(c, 'depreciation'), role(c, 'accumulated_depreciation')] : [role(c, 'amortization'), role(c, 'accumulated_amortization')]
      const lines = (nth?: [number, number]): DraftLine[] => [{ account: dr, side: 'debit', parts: [{ ...whole(f.id), nth }] }, { account: cr, side: 'credit', parts: [{ ...whole(f.id), nth }] }]
      if (!f.monthly_from) { if (inBooks(c, f.date)) post(c, f.date, f.kind, `CPA ${f.kind}`, 'CPA schedule', lines()); return }
      const months = monthRange(f.monthly_from, f.monthly_to!)
      months.forEach((m, i) => { if (inBooks(c, lastDay(m))) post(c, lastDay(m), f.kind, `CPA ${f.kind} ${m}`, 'CPA schedule, equal months', lines([i + 1, months.length])) })
    })
  }

  /**
   * One report for every property, next to reports for single properties, states the same money twice. When they agree
   * one is posted. When the whole is larger than its parts a property is missing or misread, and that is said.
   */
  function wholeAndParts(c: Company, ps: Paper[]) {
    for (const w of ps) {
      if (dropped.has(w.id) || propertiesOf(w, c) || !w.facts.length) continue
      const parts = ps.filter((p) => p !== w && !dropped.has(p.id) && propertiesOf(p, c) && p.facts.length && p.period_start >= w.period_start && p.period_end <= w.period_end)
      if (!parts.length) continue
      const key = (f: Fact) => `${f.type}|${'category' in f ? f.category : 'when' in f ? f.when : ''}`
      const total = (qs: Paper[]) => { const t = new Map<string, number>(); for (const f of qs.flatMap((q) => q.facts)) if ('amount_cents' in f && f.type !== 'account_balance') t.set(key(f), (t.get(key(f)) ?? 0) + f.amount_cents); return t }
      const [a, b] = [total([w]), total(parts)]
      const printed = (k: string) => [w, ...parts].flatMap((q) => (roundingOf(q) ? q.facts.filter((f) => key(f) === k).map((f) => amountOf(f, 'amount_cents')) : []))
      // Balances and remittances may be printed on one of them only; that is not a difference.
      const off = [...new Set([...a.keys(), ...b.keys()])].filter((k) => !(/balance|remittance/.test(k) && (!a.has(k) || !b.has(k))))
        .map((k) => ({ k, by: (a.get(k) ?? 0) - (b.get(k) ?? 0) })).filter((x) => Math.abs(x.by) > roundingAllowance(printed(x.k), Math.max(roundingOf(w), ...parts.map(roundingOf))))
      const states = (qs: Paper[]) => qs.every((q) => q.facts.some((f) => f.type === 'manager_balance' && f.when === 'closing'))
      const aside = (qs: Paper[], kept: string, why: string) => { for (const q of qs) { dropped.add(q.id); res.duplicates.push({ company: c.id, kept, dropped: q.id, why }) } }
      const have = new Set(parts.flatMap((p) => propertiesOf(p, c)!))
      const without = liveProperties(c, monthOf(w.period_end), w.subject).filter((x) => !have.has(x))
      if (!off.length) {
        // A property with nothing to report has no report of its own; only the one for all of them says so.
        if ((states([w]) && !states(parts)) || without.length) aside(parts, w.id, 'the report for all properties adds up to these')
        else {
          aside([w], parts[0].id, 'the reports for single properties add up to it')
          // What it prints for the whole company's accounts no single report says. It is still checked; it posts nothing.
          for (const f of w.facts) if (f.type === 'account_balance') spare.push({ c, f })
        }
        continue
      }
      const larger = off.every((x) => Math.abs(a.get(x.k) ?? 0) > Math.abs(b.get(x.k) ?? 0))
      const first = (qs: Paper[], k: string) => qs.flatMap((q) => q.facts).find((f) => key(f) === k)
      const cf = conflict(c.id, w.period_end, 'whole_differs_from_parts', `The report for all properties is ${larger ? 'larger than' : 'different from'} the sum of the single-property reports: ${off.map((x) => `${x.k.replace(/_/g, ' ').replace('|', ' ')} by ${(x.by / 100).toFixed(2)}`).join(', ')}.${without.length ? ` No report was read for ${without.join(', ')}.` : ''} ${larger ? 'The report for all properties is used. Name a fact of a single-property report as keep_fact to use those instead.' : 'Neither is used until someone says which is right (keep_fact: any fact of the right one).'}`,
        [first([w], off[0].k) ?? w.facts[0], first(parts, off[0].k) ?? parts[0].facts[0]].map((f) => cite(f.id, amountOf(f, amountFields(f)[0]))))
      const keep = kept(cf)
      if (parts.some((p) => keep?.startsWith(`${p.id}:`))) aside([w], parts[0].id, 'someone decided the single-property reports are right')
      else if (larger || keep?.startsWith(`${w.id}:`)) aside(parts, w.id, larger ? 'the report for all properties holds more' : 'someone decided the report for all properties is right')
      else for (const p of [w, ...parts]) {
        dropped.add(p.id)
        for (const f of p.facts as ManagerFact[]) if (f.type.startsWith('manager_') && f.type !== 'manager_balance' && inBooks(c, f.date)) skip(c.id, f.date, f.id, f.amount_cents, 'the report for all properties and the single ones differ', 'a decision on which is right')
      }
    }
  }

  // ── Bills ─────────────────────────────────────────────────────────────────────────────────
  const bills = new Map<string, Bill[]>()
  /** Bills that may be copies. The first is used; the rest wait for a decision. */
  const again = (c: Company, g: FactOf<'bill'>[]): FactOf<'bill'>[] => {
    const cf = conflict(c.id, g[0].date, 'possible_duplicate_bill', 'These bills may be copies of one. The first is used; name the other as keep_fact if both are real, or leave keep_fact out if all are.', g.map((f) => cite(f.id, f.amount_cents)))
    const use = [g[0]]
    for (const f of g.slice(1)) { if (kept(cf) === f.id || (decided(cf) && !kept(cf))) use.push(f); else skip(c.id, f.date, f.id, f.amount_cents, 'it looks like a copy of another bill', 'an invoice number, or a decision that both are real') }
    return use
  }
  for (const c of companies.values()) {
    const list: Bill[] = []
    const groups = new Map<string, FactOf<'bill'>[]>()
    for (const f of all(c, 'bill')) {
      const k = f.invoice_no ? `${nameKey(f.vendor)}|${invoiceKey(f.invoice_no)}` : `${nameKey(f.vendor)}||${f.date}|${f.amount_cents}`
      groups.set(k, [...(groups.get(k) ?? []), f])
    }
    for (const g of groups.values()) {
      let use = [g[0]]
      if (g.length > 1 && g[0].invoice_no) {
        if (g.every((f) => f.amount_cents === g[0].amount_cents && f.date === g[0].date)) {
          for (const f of g.slice(1)) { settled.add(f.id); res.duplicates.push({ company: c.id, kept: g[0].id, dropped: f.id, why: 'two copies of one invoice' }) }
        } else if (new Set(g.map((f) => f.date)).size === g.length) {
          // Different dates: a vendor that prints its account number as the invoice number, or one invoice sent again.
          use = again(c, g)
        } else {
          const cf = conflict(c.id, g[0].date, 'two_invoice_amounts', 'The same invoice number appears with different amounts. None is posted until someone says which is right.', g.map((f) => cite(f.id, f.amount_cents)))
          const keep = g.find((f) => f.id === kept(cf))
          use = keep ? [keep] : []
          for (const f of g) if (f !== keep) skip(c.id, f.date, f.id, f.amount_cents, 'the same invoice number appears with different amounts', 'a decision on which invoice is right')
        }
      } else if (g.length > 1) {
        use = again(c, g)
      }
      for (const f of use) attempt(c, f.date, f.id, f.amount_cents, () => {
        const account = categoryAccount(c, f.category)
        const spread = c.basis === 'accrual' && c.spread_categories.includes(f.category) && f.service_from
        const months = spread ? serviceMonths(f.service_from!, f.service_to!) : null
        if (spread && !months) throw new Error('its service period is not a whole number of months, so it cannot be spread evenly')
        // A bill dated before the books start is already in the opening payables or opening cash.
        const before = f.date < start(c)
        if (f.date > end) return
        if (c.basis === 'accrual' && !before) {
          if (!post(c, f.date, 'bill', `${f.vendor}${f.invoice_no ? ` ${f.invoice_no}` : ''}: ${f.description}`, 'bill', [
            { account: months ? role(c, 'prepaid') : account, side: 'debit', parts: [whole(f.id)] },
            { account: role(c, 'payable'), side: 'credit', parts: [whole(f.id)] }])) return
        }
        months?.forEach((m, i) => {
          if (inBooks(c, lastDay(m))) post(c, lastDay(m), 'spread', `${f.vendor}: ${f.category} for ${m} (${i + 1} of ${months.length})`, 'equal months of the service period', [
            { account, side: 'debit', parts: [{ ...whole(f.id), nth: [i + 1, months.length] }] },
            { account: role(c, 'prepaid'), side: 'credit', parts: [{ ...whole(f.id), nth: [i + 1, months.length] }] }])
        })
        list.push({ f, account, open: f.amount_cents })
      })
    }
    bills.set(c.id, list.sort((a, b) => (a.f.date + a.f.id < b.f.date + b.f.id ? -1 : 1)))
  }

  /** Does a bank line that speaks of an invoice print this number? The whole number, not part of a longer one. */
  const prints = (text: string, no: string | undefined) => {
    const key = no ? invoiceKey(no) : ''
    if (key.length < 3 || !/\binv/i.test(text)) return false
    const w = words(text)
    return w.some((_, i) => [1, 2, 3].some((n) => invoiceKey(w.slice(i, i + n).join('')) === key))
  }
  /** The number a bank line gives after "invoice", when it is not the number, or the cut-off start, of any of these bills. */
  const otherInvoice = (text: string, bs: Bill[]) => {
    const w = words(text)
    const at = w.findIndex((x) => /^inv(oice)?s?$|^inv\d/.test(x))
    if (at < 0) return false
    // A number may be printed in pieces, so each run of words after "invoice" is one it could be. A longer number that only
    // begins like a bill's is another invoice.
    const said = [1, 2, 3, 4].map((n) => invoiceKey(w.slice(at, at + n).join('')))
    const no = said[3]
    return (/\d{2}/.test(no) || said.some((x) => /^\d$/.test(x))) && !bs.some((b) => { const k = invoiceKey(b.f.invoice_no!); return prints(text, b.f.invoice_no) || said.includes(k) || (no.length >= 4 && k.startsWith(no)) })
  }
  const choice = (fact: string, ways: Bill[][]) => {
    res.mayPay.set(fact, [...new Set(ways.flat().map((b) => b.account))])
    return `it could pay ${ways.slice(0, 4).map((w) => w.map((b) => `${b.f.vendor} ${b.f.invoice_no ?? b.f.date} (${b.f.category})`).join(' and ')).join(' or ')}${ways.length > 4 ? ` or ${ways.length - 4} other sets` : ''}, for the same amount`
  }
  /** The open bill or bills a payment settles: exact amount, or a run of one vendor's bills that adds up to it. */
  const findBills = (c: Company, date: string, cents: number, text: string, invoiceNo?: string, slack = 0, category?: string): { bills: Bill[]; strong: boolean; /** Bills of one amount for different costs: on the cash basis the books would depend on which was paid. */ unsure?: Bill[][] } | null => {
    // On the accrual basis, a payment made before a bill is dated is that bill's only when the vendor sent none of
    // that amount before: otherwise the bill it paid may be one nobody read.
    const early = (b: Bill) => c.basis === 'accrual' && b.f.date > date && bills.get(c.id)!.some((o) => o !== b && o.f.date < b.f.date && o.f.amount_cents === b.f.amount_cents && nameKey(o.f.vendor) === nameKey(b.f.vendor))
    const open = bills.get(c.id)!.filter((b) => b.open === b.f.amount_cents && within(date, b.f.date, 10, 180) && !early(b))
    const mine = open.filter((b) => named(b.f.vendor, text))
    const is = (b: Bill) => b.open === cents || Math.abs(b.open - cents) <= slack + fuzz(b.f.id)
    if (invoiceNo) {
      const hit = mine.filter((b) => b.f.invoice_no && invoiceKey(b.f.invoice_no) === invoiceKey(invoiceNo))
      return hit.length === 1 && is(hit[0]) ? { bills: hit, strong: true } : null
    }
    // The line names an invoice, and it is none of these: that invoice is the one that was not read.
    if (!category && mine.length && mine.every((b) => b.f.invoice_no) && otherInvoice(text, mine)) return null
    // Every way this vendor's bills make up the amount: one of them, or several in a row.
    const ways = (fits: (bs: Bill[]) => boolean): Bill[][] => {
      const out = mine.filter((b) => fits([b])).map((b) => [b])
      for (const v of new Set(mine.map((b) => nameKey(b.f.vendor)))) {
        const own = mine.filter((b) => nameKey(b.f.vendor) === v)
        for (let i = 0; i < own.length; i++) for (let j = i + 1; j < own.length; j++) {
          if (fits(own.slice(i, j + 1))) out.push(own.slice(i, j + 1))
        }
      }
      return out
    }
    const total = (bs: Bill[]) => bs.reduce((n, b) => n + b.open, 0)
    const costs = (bs: Bill[]) => { const by = new Map<string, number>(); for (const b of bs) by.set(b.account, (by.get(b.account) ?? 0) + b.open); return JSON.stringify([...by].sort()) }
    /** Every set of one vendor's bills that makes exactly this amount, whatever order they came in. */
    const anySet = (bs: Bill[]): Bill[][] => {
      const out: Bill[][] = []
      for (const v of new Set(bs.map((b) => nameKey(b.f.vendor)))) {
        const own = bs.filter((b) => nameKey(b.f.vendor) === v && b.open <= cents)
        const go = (i: number, w: Bill[], left: number) => {
          if (left === 0) { out.push(w); return }
          for (let k = i; k < own.length && out.length < 50; k++) if (own[k].open <= left) go(k + 1, [...w, own[k]], left - own[k].open)
        }
        if (own.length <= 20) go(0, [], cents)
        // Too many to try every set of. If they are for different costs, any one of those could be in it.
        else if (own.some((b) => b.account !== own[0].account)) out.push(...own.map((b) => [b]))
      }
      return out
    }
    const exact = ways((bs) => total(bs) === cents)
    const all = exact.length ? exact : ways((bs) => (bs.length === 1 ? is(bs[0]) : Math.abs(total(bs) - cents) <= slack + roundingAllowance(bs.filter((b) => fuzz(b.f.id)).map((b) => b.open), 50)))
    if (all.length) {
      // On the cash basis any other set of these bills that makes the amount counts too, in whatever order they came.
      if (c.basis === 'cash') for (const w of anySet(mine)) if (!all.some((x) => x.length === w.length && w.every((b) => x.includes(b)))) all.push(w)
      // It names an invoice that is open, and that one does not fit: one of the two was read wrong.
      const told = category ? [] : mine.filter((b) => prints(text, b.f.invoice_no))
      if (told.length && !all.some((w) => w.some((b) => told.includes(b)))) return null
      // On the cash basis the cost follows the bill that was paid, so it matters which. The payment may say it.
      const differ = c.basis === 'cash' && all.some((w) => costs(w) !== costs(all[0]))
      const said = differ ? all.filter((w) => w.every((b) => (category ? b.f.category === category : prints(text, b.f.invoice_no)))) : []
      const sure = said.length > 0 && said.every((w) => costs(w) === costs(said[0]))
      // The books are the same on the accrual basis, but the bill that stays open is not: a cost of the same kind comes first.
      const kind = all.find((w) => w.every((b) => (category ? b.f.category === category : prints(text, b.f.invoice_no))))
      return { bills: sure ? said[0] : kind ?? all[0], strong: true, ...(differ && !sure ? { unsure: all } : {}) }
    }
    const any = open.filter(is)
    // An unnamed check: only when every bill it could be settling is the same vendor and account.
    if (namesNobody(text) && any.length && c.basis === 'cash') { const sets = anySet(open); if (sets.some((w) => costs(w) !== costs(sets[0]))) return { bills: sets[0], strong: false, unsure: sets } }
    return namesNobody(text) && any.length && any.every((b) => b.account === any[0].account && nameKey(b.f.vendor) === nameKey(any[0].f.vendor)) ? { bills: [any[0]], strong: false } : null
  }
  /** Debit side of a payment that settles bills. Marks them paid only once the entry is in. */
  const payBills = (c: Company, date: string, flow: string, field: string, paid: Bill[], from: string, match: string) => {
    const bank = facts.get(flow)!.type === 'bank_transaction'
    const exact = paid.reduce((s, b) => s + b.f.amount_cents, 0) === Math.abs(amountOf(facts.get(flow)!, field))
    const by = [...new Set(paid.map((b) => b.account))]
    // One of the two is rounded: both sides take the exact one, so nothing is left over to explain.
    const useBills = !exact && c.basis === 'cash' && !bank && fuzz(flow) > 0
    if (!exact && c.basis === 'cash' && !useBills && by.length > 1) throw new Error('the bills are rounded, so the payment cannot be divided between their accounts')
    const lines: DraftLine[] = c.basis === 'cash' && !exact && !useBills ? [{ account: by[0], side: bank ? 'credit' : 'debit', parts: [whole(flow, field)] }] : c.basis === 'accrual'
      ? [{ account: role(c, 'payable'), side: facts.get(flow)!.type === 'bank_transaction' ? 'credit' : 'debit', parts: [whole(flow, field)] }]
      : [...new Set(paid.map((b) => b.account))].map((a) => ({ account: a, side: 'debit' as const, parts: paid.filter((b) => b.account === a).map((b) => whole(b.f.id)) }))
    if (post(c, date, 'bill_payment', `Paid ${paid[0].f.vendor}${paid.map((b) => (b.f.invoice_no ? ` ${b.f.invoice_no}` : '')).join(',')}`, match, [...lines, useBills ? { account: from, side: 'credit', parts: paid.map((b) => whole(b.f.id)) } : creditFlow(flow, field, from)])) {
      if (!postedOn.has(flow)) postedOn.set(flow, date)
      for (const b of paid) b.open = 0
      const said = facts.get(flow)!
      const theirs = 'category' in said ? accountOf(c, said.category) : undefined
      const other = theirs ? paid.filter((b) => b.account !== theirs) : []
      if (other.length) {
        const cf = conflict(c.id, [date, ...other.map((b) => b.f.date)].sort()[0], 'cost_in_two_accounts', `One cost, two accounts: the invoice puts it in ${[...new Set(other.map((b) => b.account))].join(' and ')}, the ${said.type === 'escrow_payment' ? "lender's paper" : "manager's report"} in ${theirs}. The books follow the invoice. If the report is right, correct the category in the invoice's facts file; if the invoice is, name it as keep_fact.`, [...other.map((b) => cite(b.f.id, b.f.amount_cents)), cite(flow, amountOf(said, field))])
        // The books cannot follow the report by a decision alone, so a decision for it leaves this open.
        if (kept(cf) === flow) cf.resolved = null
      }
      reopen.set(flow, () => { for (const b of paid) b.open = b.f.amount_cents })
    }
  }
  /** The money side of a payment. Bank lines are negative going out, which already means a credit. */
  const creditFlow = (fact: string, field: string, account: string): DraftLine =>
    ({ account, side: facts.get(fact)!.type === 'bank_transaction' ? 'debit' : 'credit', parts: [whole(fact, field)] })

  // ── What tenants were billed (accrual), and what leases say ───────────────────────────────
  /** A tenant billed the same amount the month before and the month after, and not in between: a charge line was probably skipped. */
  const unbilled = (c: Company, charges: FactOf<'manager_charge'>[]) => {
    const key = (f: FactOf<'manager_charge'>) => `${nameKey(f.tenant ?? '')}|${f.category}`
    const inMonth = new Map<string, FactOf<'manager_charge'>>()
    for (const f of charges) if (f.tenant) inMonth.set(`${key(f)}|${monthOf(f.date)}`, f)
    for (const f of charges) if (f.tenant) {
      const [m1, m2] = [monthOf(addDays(`${monthOf(f.date)}-28`, 5)), monthOf(addDays(`${monthOf(f.date)}-28`, 36))]
      const after = inMonth.get(`${key(f)}|${m2}`)
      if (inMonth.has(`${key(f)}|${m1}`) || !after || after.amount_cents !== f.amount_cents) continue
      const p = res.papers.find((x) => x.company === c.id && x.kind === 'manager_statement' && !isControl(x) && x.facts.length > 0 && x.period_start <= `${m1}-01` && x.period_end >= `${m1}-01` && x.status === 'readable')
      if (p) conflict(c.id, `${m1}-01`, 'charge_not_on_statement', `${f.tenant} was billed ${f.category} the month before and the month after, and ${p.document} shows no such charge. Nothing is posted for it; read the statement again.`, [cite(f.id, f.amount_cents), cite(after.id, after.amount_cents)])
    }
  }
  type Due = { f: FactOf<'lease_charge'>; month: string; paid: boolean }
  /** Is this day after the end a paper gives for the lease the tenant had then? */
  const leaseEnds = new Map([...companies.values()].map((c) => [c.id, all(c, 'lease_end')]))
  const endOf = (c: Company, tenant: string, from: string, to: string) => leaseEnds.get(c.id)!.filter((x) => nameKey(x.tenant) === nameKey(tenant) && x.date >= from && x.date < to)
  const endedBy = (c: Company, tenant: string, from: string, day: string) => { const f = endOf(c, tenant, from, day); return f.length > 0 }
  const dues = new Map<string, Due[]>()
  for (const c of companies.values()) {
    const clash = new Set<Due>()
    const due: Due[] = all(c, 'lease_charge').flatMap((f) => monthRange(monthOf(f.from), monthOf(f.to)).filter((m) => `${m}-01` >= f.from && inBooks(c, `${m}-01`) && !endedBy(c, f.tenant, f.from, `${m}-01`)).map((month) => ({ f, month, paid: false })))
    // Copies of a lease, and a lease next to its amendment, must not bill the same month twice.
    const billed = new Map<string, Due>()
    for (const d of due.slice().sort((a, b) => (a.f.id < b.f.id ? -1 : 1))) {
      const k = `${nameKey(d.f.tenant)}|${d.f.category}|${d.month}`
      const first = billed.get(k)
      if (!first) { billed.set(k, d); continue }
      if (first.f.id.split(':')[0] === d.f.id.split(':')[0]) { if (readTwice(first.f, d.f) && secondCopy(c, `${d.month}-01`, [d.f], [first.f])) due.splice(due.indexOf(d), 1); continue }
      const drop = (x: Due) => due.splice(due.indexOf(x), 1)
      if (line(first.f) === line(d.f)) { drop(d); if (!settled.has(d.f.id)) { settled.add(d.f.id); res.duplicates.push({ company: c.id, kept: first.f.id, dropped: d.f.id, why: 'two copies of one lease charge' }) } continue }
      const cf = conflict(c.id, `${d.month}-01`, 'two_lease_charges', `Two papers state a ${d.f.category} charge for ${d.f.tenant} for the same months. Neither is used for those months until someone says which is right; leave keep_fact out if both are owed.`, [cite(first.f.id, first.f.monthly_cents), cite(d.f.id, d.f.monthly_cents)])
      if (kept(cf) === d.f.id) { drop(first); billed.set(k, d) } else if (kept(cf) === first.f.id) drop(d)
      else if (!decided(cf)) { drop(d); clash.add(first) }
    }
    for (const d of clash) if (due.includes(d)) { due.splice(due.indexOf(d), 1); skip(c.id, `${d.month}-01`, d.f.id, d.f.monthly_cents, 'two papers state different charges for the same months', 'a decision on which lease paper is right') }
    dues.set(c.id, due.sort((a, b) => (a.month + a.f.id < b.month + b.f.id ? -1 : 1)))
    const charges = all(c, 'manager_charge').filter((f) => inBooks(c, f.date))
    const billedByManager = new Set(charges.map((f) => monthOf(f.date)))
    if (c.basis !== 'accrual') continue
    unbilled(c, charges)
    for (const f of charges) {
      attempt(c, f.date, f.id, f.amount_cents, () => post(c, f.date, 'charge', `Billed ${f.tenant ?? 'tenants'}: ${f.category}`, 'manager statement', [
        { account: role(c, 'receivable'), side: 'debit', parts: [whole(f.id)] }, { account: categoryAccount(c, f.category), side: 'credit', parts: [whole(f.id)] }]))
      const lease = due.filter((d) => d.month === monthOf(f.date) && d.f.category === f.category && f.tenant && nameKey(d.f.tenant) === nameKey(f.tenant))
      const same = charges.filter((g) => monthOf(g.date) === monthOf(f.date) && g.category === f.category && g.tenant && f.tenant && nameKey(g.tenant) === nameKey(f.tenant))
      const billed = same.reduce((s, g) => s + g.amount_cents, 0)
      const owed = lease.reduce((s, d) => s + d.f.monthly_cents, 0)
      if (lease.length && billed !== owed && same[0] === f) conflict(c.id, f.date, 'billed_differs_from_lease', `The manager billed ${f.tenant} a different ${f.category} than the lease states. The books follow what was billed.`,
        [...same.map((g) => cite(g.id, g.amount_cents)), ...lease.map((d) => cite(d.f.id, d.f.monthly_cents))])
    }
    // A report with no tenant names cannot say who was not billed.
    for (const d of due) if (billedByManager.has(d.month) && charges.some((f) => monthOf(f.date) === d.month && f.tenant) && !charges.some((f) => monthOf(f.date) === d.month && f.category === d.f.category && (!f.tenant || nameKey(f.tenant) === nameKey(d.f.tenant)))) {
      const any = charges.find((f) => monthOf(f.date) === d.month)!
      conflict(c.id, `${d.month}-01`, 'lease_charge_not_billed', `The lease bills ${d.f.tenant} ${d.f.category} in ${d.month}, and the manager's statement shows no such charge. Nothing is posted for it.`, [cite(d.f.id, d.f.monthly_cents), cite(any.id, any.amount_cents)])
    }
    for (const d of due) if (!billedByManager.has(d.month)) attempt(c, `${d.month}-01`, d.f.id, d.f.monthly_cents, () => post(c, `${d.month}-01`, 'charge', `Billed ${d.f.tenant}: ${d.f.category} ${d.month}`, 'lease', [
      { account: role(c, 'receivable'), side: 'debit', parts: [{ ...whole(d.f.id, 'monthly_cents'), month: d.month }] },
      { account: categoryAccount(c, d.f.category), side: 'credit', parts: [{ ...whole(d.f.id, 'monthly_cents'), month: d.month }] }]))
  }

  // ── Loans: one payment often appears on two statements ────────────────────────────────────
  type LoanPay = { f: FactOf<'loan_payment'>; loan: Company['loans'][number]; done: boolean }
  const loanPays = new Map<string, LoanPay[]>()
  const loanOf = (c: Company, fact: string) => c.loans.find((l) => l.key === res.papers.find((p) => fact.startsWith(`${p.id}:`))!.subject)!
  for (const c of companies.values()) {
    const seen = new Map<string, FactOf<'loan_payment'>>()
    const out: LoanPay[] = []
    for (const f of all(c, 'loan_payment')) {
      const loan = loanOf(c, f.id)
      const k = `${loan.key}|${f.date}|${f.total_cents}`
      const first = seen.get(k)
      if (!first) { seen.set(k, f); if (inBooks(c, f.date)) out.push({ f, loan, done: false }); continue }
      if (line(first) === line(f)) { settled.add(f.id); res.duplicates.push({ company: c.id, kept: first.id, dropped: f.id, why: 'the same loan payment on two statements' }); continue }
      const cf = conflict(c.id, f.date, 'two_loan_splits', 'Two statements split the same loan payment differently. It is not posted until someone says which is right.', [cite(first.id, first.interest_cents), cite(f.id, f.interest_cents)])
      const keep = kept(cf)
      const i = out.findIndex((x) => x.f === first)
      if (keep === f.id && i >= 0) out[i] = { f, loan, done: false }
      else if (keep !== first.id && i >= 0) {
        out.splice(i, 1)
        for (const x of [first, f]) skip(c.id, x.date, x.id, x.total_cents, 'two statements split this payment differently', 'a decision on which statement is right')
      }
    }
    loanPays.set(c.id, out)
  }
  /** No statement for this payment, and the loan's schedule expected exactly this amount. The month still lacks its statement. */
  const scheduled = new Map([...companies.values()].map((c) => [c.id, all(c, 'scheduled_payment').filter((f) => inBooks(c, f.date)).map((f) => ({ f, loan: loanOf(c, f.id), done: false }))]))
  /** Escrow deposits that came inside a payment a manager made in one amount. */
  const withPayment = new Set<string>()
  type Sched = { f: FactOf<'scheduled_payment'>; loan: Company['loans'][number]; done: boolean }
  /** Lines of a schedule that came due before this one and that nothing shows paid, though every paper that would show it is here. */
  const overdue = (c: Company, before: Sched, same: (x: Sched) => boolean): Sched[] => scheduled.get(c.id)!.filter((x) => x.loan === before.loan && same(x) && x.f.date < before.f.date && x.f.date >= addDays(before.f.date, -45) && unpaidUntil(c, x, before.f.date))
  /** Nothing shows this line of a schedule paid before that day, though every paper that would show it is here. */
  const unpaidUntil = (c: Company, x: Sched, day: string): boolean => {
    // A payment due as the books begin may have left before them.
    if (x.done || x.f.date <= addDays(start(c), 10)) return false
    const here = (kind: string, xs: { key: string; from: string; to?: string | null }[]) => xs.every((s) => s.from > monthOf(x.f.date) || (s.to && s.to < monthOf(x.f.date)) || covers(kind === 'bank_statement' ? { ...c, properties: [] } : c, res.papers.filter((p) => p.company === c.id && p.kind === kind && p.subject === s.key && p.status === 'readable' && !isControl(p) && p.facts.length > 0), x.f.date, addDays(day, -1)))
    // Paid then in some other amount, with a fee, or split by the report itself: held or posted on its own, and not overdue.
    const otherwise = (f: Fact) => {
      const cents = f.type === 'manager_payment' ? f.amount_cents : f.type === 'bank_transaction' ? -f.amount_cents : 0
      if (cents < x.f.total_cents / 4 || !('date' in f) || !near(x.f.date, f, 25, 10) || agrees(f.id, cents, x.f.total_cents)) return false
      const account = f.type === 'manager_payment' ? accountOf(c, f.category) : undefined
      return f.type === 'bank_transaction' ? named(x.loan.lender, f.description) : f.type === 'manager_payment' && (f.category === `loan.${x.loan.key}` || (!!f.vendor && named(x.loan.lender, f.vendor)) || (!!account && (account === x.loan.principal_account || account === c.roles.loan_interest)))
    }
    if ([...all(c, 'manager_payment'), ...all(c, 'bank_transaction')].some(otherwise)) return false
    return here('manager_statement', c.managers) && here('bank_statement', c.bank_accounts)
  }
  /**
   * One payment on the lender's statement that the report prints as principal, interest, escrow and fees on lines of their own.
   * The books follow the statement. When the report splits it differently, both papers are named and the month stays open.
   */
  const paidInLines = (c: Company, m: Company['managers'][number], f: FactOf<'manager_payment'>): boolean => {
    type Line = FactOf<'manager_payment'>
    type Field = 'principal_cents' | 'interest_cents' | 'escrow_cents' | 'fees_cents'
    const fields: Field[] = ['principal_cents', 'interest_cents', 'escrow_cents', 'fees_cents']
    const paper = res.papers.find((p) => f.id.startsWith(`${p.id}:`))!
    type Fit = { p: LoanPay; lines: Line[]; differ: Field[]; stray: number }
    let best: Fit | undefined
    let without = false
    for (const l of c.loans) {
      const partOf = (x: Line): Field | undefined => {
        const a = accountOf(c, x.category)
        return x.category === `loan.${l.key}` || (!!a && a === l.principal_account) ? 'principal_cents' : x.category === `escrow.${l.key}` || (!!a && a === l.escrow_account) ? 'escrow_cents'
          : a && a === c.roles.loan_interest ? 'interest_cents' : a && a === c.roles.loan_fees ? 'fees_cents' : undefined
      }
      if (!partOf(f)) continue
      const others = paper.facts.filter((x): x is Line => x.type === 'manager_payment' && x !== f && x.amount_cents > 0 && x.date === f.date && !postedOn.has(x.id) && !!partOf(x) && (!x.vendor || !f.vendor || nameKey(x.vendor) === nameKey(f.vendor))).slice(0, 8)
      const pays = loanPays.get(c.id)!.filter((p) => !p.done && p.loan === l && near(p.f.date, f, 10, 10)).sort((a, b) => Number(monthOf(b.f.date) === monthOf(f.date)) - Number(monthOf(a.f.date) === monthOf(f.date)))
      for (const p of pays) for (let k = 1; k < 2 ** (others.length + 1); k++) {
        const lines = [f, ...others].filter((_, i) => k & (2 ** i))
        if (lines.length < 2 || Math.abs(lines.reduce((n, x) => n + x.amount_cents, 0) - p.f.total_cents) > lines.reduce((n, x) => n + fuzz(x.id), 0)) continue
        const differ = fields.filter((q) => { const its = lines.filter((x) => partOf(x) === q); return Math.abs(its.reduce((n, x) => n + x.amount_cents, 0) - amountOf(p.f, q)) > Math.max(fuzz(f.id), its.reduce((n, x) => n + fuzz(x.id), 0)) })
        // A line for something the statement's payment has none of is a cost of its own, unless the total needs it.
        const fit = { p, lines, differ, stray: lines.filter((x) => !amountOf(p.f, partOf(x)!)).length }
        // Next month's payment is of the same amount and splits differently: when a report prints it as it is, it is not this one.
        if (differ.length && monthOf(p.f.date) !== monthOf(f.date) && fields.every((q) => !amountOf(p.f, q) || all(c, 'manager_payment').some((x) => !lines.includes(x) && monthOf(x.date) === monthOf(p.f.date) && partOf(x) === q && agrees(x.id, x.amount_cents, amountOf(p.f, q))))) continue
        if (!lines.includes(f)) { if (!differ.length && !fit.stray) without = true; continue }
        if (!best || fit.stray < best.stray || (fit.stray === best.stray && fit.differ.length < best.differ.length)) best = fit
      }
    }
    // The other lines are the payment without this one.
    if (!best || (without && (best.stray || best.differ.length))) return false
    const { p, lines, differ } = best
    const papers = [cite(p.f.id, p.f.total_cents), ...lines.map((x) => cite(x.id, x.amount_cents))]
    if (differ.length && monthOf(p.f.date) !== monthOf(f.date)) {
      const cf = conflict(c.id, f.date, 'loan_split_differs', "The manager's report and the lender's statement of another month show a loan payment of one amount, split differently. It may be one payment or two. The books take the report's lines as printed. If it is one payment, name the statement as keep_fact; if it is two, name a line of the report.", papers)
      if (kept(cf) !== p.f.id) return false
      payLoan(c, f.date, p, f.id, m.account, 'manager paid the loan; its lines add up to the payment', lines)
      return p.done
    }
    payLoan(c, f.date, p, f.id, m.account, 'manager paid the loan; its lines add up to the payment', lines)
    if (p.done && differ.length) {
      const cf = conflict(c.id, f.date, 'loan_split_differs', "The manager's report and the lender's statement split one loan payment differently. The books follow the statement. If the statement is right, name it as keep_fact; if the report is, correct the statement's facts file.", papers)
      // The books cannot follow the report by a decision alone, so a decision for it leaves this open.
      if (kept(cf) !== p.f.id) cf.resolved = null
    }
    return p.done
  }
  const loanPapers = (l: Company['loans'][number], m: string) => `the ${l.lender} statement for ${m}, or its payment history`
  /**
   * What a manager paid the lender. Split by the statement; without one, as the schedule expected, which leaves the loan's month
   * open. True when it is settled here: posted, or held because nothing says how it splits. It never goes whole to principal.
   */
  const managerPaysLoan = (c: Company, m: Company['managers'][number], f: FactOf<'manager_payment'>): boolean => {
    if (postedOn.has(f.id)) return true // another line of the same payment took it in
    if (f.amount_cents <= 0) return false
    if (paidInLines(c, m, f)) return true
    if (f.category.startsWith('escrow.')) return false
    const account = accountOf(c, f.category)
    const about = (l: Company['loans'][number]) => f.category === `loan.${l.key}` || (!!f.vendor && named(l.lender, f.vendor)) || (!!account && (account === l.principal_account || account === c.roles.loan_interest))
    const mine = c.loans.filter(about)
    if (!mine.length) return false
    // A report that gives only the month: the month itself. One with a day: the days around it.
    const month = monthOf(f.date)
    const inReach = (d: string) => (f.period ? monthOf(d) === month : within(d, f.date, 10, 10))
    const nearest = <T extends { f: { date: string } }>(xs: T[]) => [...xs].sort((a, b) => Math.abs(Date.parse(a.f.date) - Date.parse(f.date)) - Math.abs(Date.parse(b.f.date) - Date.parse(f.date)))
    const hold = (reason: string) => {
      res.mayPay.set(f.id, [...new Set(mine.flatMap((l) => [l.principal_account, c.roles.loan_interest, l.escrow_account]).filter((a): a is string => !!a))])
      skip(c.id, f.date, f.id, f.amount_cents, reason, loanPapers(mine[0], month))
      return true
    }
    const pays = loanPays.get(c.id)!.filter((x) => !x.done && mine.includes(x.loan) && x.f.total_cents === f.amount_cents && near(x.f.date, f, 10, 10))
    const stated = nearest(pays.filter((x) => monthOf(x.f.date) === month))[0] ?? nearest(pays)[0]
    if (stated) { payLoan(c, f.date, stated, f.id, m.account, 'manager paid the loan'); return true }
    const statements = (l: Company['loans'][number]) => res.papers.flatMap((p) => (p.company === c.id && p.kind === 'loan_statement' && p.subject === l.key ? p.facts.flatMap((x) => (x.type === 'loan_payment' && inReach(x.date) ? [x] : [])) : []))
    const escrowOf = (x: Sched) => (x.loan.escrow_account ? all(c, 'escrow_deposit').find((d) => loanOf(c, d.id) === x.loan && !withPayment.has(d.id) && within(d.date, x.f.date, 10, 25) && near(d.date, f, 10, 15) && agrees(f.id, f.amount_cents, x.f.total_cents + d.amount_cents)) : undefined)
    const same = (x: Sched) => agrees(f.id, f.amount_cents, x.f.total_cents) || !!escrowOf(x)
    const lines = scheduled.get(c.id)!.filter((x) => mine.includes(x.loan) && !statements(x.loan).length && same(x))
    const open = lines.filter((x) => !x.done)
    const own = open.filter((x) => inReach(x.f.date))
    // Nothing is due in the month itself: paid just before it was due, or late.
    const due = own.length ? own : f.period ? open.filter((x) => near(x.f.date, f, 10, 10)) : []
    if (new Set(due.map((x) => x.loan)).size > 1) return hold('this payment fits the schedules of more than one loan')
    const first = nearest(due)[0] ?? nearest(open.filter((x) => x.f.date < f.date && x.f.date >= addDays(f.date, -62) && unpaidUntil(c, x, f.date)))[0]
    const late = first ? overdue(c, first, same) : []
    const fits = [...late, ...(first ? (f.period && due.length ? due : [first]) : [])].sort((a, b) => (a.f.date < b.f.date ? -1 : 1))
    if (fits.length) {
      // As many payments of this amount in the month as lines it could be: the month is the same whichever paid which.
      const payments = all(c, 'manager_payment').filter((x) => !settled.has(x.id) && !postedOn.has(x.id) && monthOf(x.date) === month && x.category === f.category && x.amount_cents === f.amount_cents).length
      if (fits.length > payments) return hold(`this payment fits the lines the schedule has for ${fits.map((x) => x.f.date).join(' and ')}, and nothing says which it paid`)
      return paidAsScheduled(c, m, f, fits[0], agrees(f.id, f.amount_cents, fits[0].f.total_cents) ? undefined : escrowOf(fits[0]))
    }
    const on = mine.find((l) => f.category === `loan.${l.key}` || account === l.principal_account)
    if (!on && account !== c.roles.loan_interest) return false // a fee, or another cost paid to the lender
    // The report may split the payment itself: then this is the principal, or the interest, and says so.
    const field = on ? 'principal_cents' : 'interest_cents'
    const near1 = [...mine.flatMap(statements), ...scheduled.get(c.id)!.filter((x) => mine.includes(x.loan) && inReach(x.f.date)).map((x) => x.f)]
    if (near1.some((x) => agrees(f.id, f.amount_cents, amountOf(x, field)))) return false
    const other = res.papers.some((p) => p.company === c.id && p.kind === 'manager_statement' && p.subject === m.key && !isControl(p) && p.facts.some((x) => x.type === 'manager_payment' && x !== f && monthOf(x.date) === month && (on ? !!c.roles.loan_interest && accountOf(c, x.category) === c.roles.loan_interest : mine.some((l) => l.principal_account === accountOf(c, x.category)))))
    if (other || (!on && !near1.length)) return false
    return hold(lines.length ? 'the schedule line this payment fits is already paid, and nothing says how this one splits between principal, interest and escrow' : "the manager's report does not split this loan payment, and no statement or schedule line fits it")
  }
  const paidAsScheduled = (c: Company, m: Company['managers'][number], f: FactOf<'manager_payment'>, x: Sched, e: FactOf<'escrow_deposit'> | undefined): boolean => {
    const split: [string, Part][] = [...(x.f.principal_cents ? [[x.loan.principal_account, whole(x.f.id, 'principal_cents')] as [string, Part]] : []), ...(x.f.interest_cents ? [[role(c, 'loan_interest'), whole(x.f.id, 'interest_cents')] as [string, Part]] : []), ...(e ? [[x.loan.escrow_account!, whole(e.id)] as [string, Part]] : [])]
    const exact = f.amount_cents === x.f.total_cents + (e?.amount_cents ?? 0)
    x.done = post(c, f.date, 'loan_payment', `${m.name} paid ${x.loan.lender}, split as the schedule expected`, `amortization schedule: expected, not a statement${e ? "; escrow from the lender's history" : ''}`, [
      ...split.map(([a, p]): DraftLine => ({ account: a, side: 'debit', parts: [p] })), { account: m.account, side: 'credit', parts: exact ? [whole(f.id)] : split.map(([, p]) => p) }])
    if (x.done) { if (e) withPayment.add(e.id); if (!postedOn.has(f.id)) postedOn.set(f.id, f.date) }
    return true
  }
  const payLoan = (c: Company, date: string, p: LoanPay, flow: string, from: string, match: string, lines?: FactOf<'manager_payment'>[]) => {
    // Lines in whole dollars do not make the exact total, so the cash side takes the statement's own amounts.
    const exact = !lines || lines.reduce((n, x) => n + x.amount_cents, 0) === p.f.total_cents
    const cash: DraftLine = !lines ? creditFlow(flow, 'amount_cents', from) : { account: from, side: 'credit', parts: exact ? lines.map((x) => whole(x.id)) : (['principal_cents', 'interest_cents', 'escrow_cents', 'fees_cents'] as const).filter((k) => p.f[k]).map((k) => whole(p.f.id, k)) }
    const part = (field: string, account: () => string): DraftLine[] => (amountOf(p.f, field) ? [{ account: account(), side: 'debit', parts: [whole(p.f.id, field)] }] : [])
    p.done = post(c, date, 'loan_payment', `${p.loan.lender} loan payment`, match, [
      ...part('principal_cents', () => p.loan.principal_account),
      ...part('interest_cents', () => role(c, 'loan_interest')),
      ...part('escrow_cents', () => { if (!p.loan.escrow_account) throw new Error(`choose an escrow account for loan ${p.loan.key}`); return p.loan.escrow_account }),
      ...part('fees_cents', () => role(c, 'loan_fees')),
      cash]) || p.done
    if (p.done) for (const x of lines ?? []) if (!postedOn.has(x.id)) postedOn.set(x.id, date)
    if (p.done) reopen.set(flow, () => { p.done = false })
  }
  /** Costs posted from a payment alone, though the payee is known. An invoice of that payee still open at the end may be the same cost. */
  const unbacked: { c: Company; f: FactOf<'manager_payment'> | FactOf<'escrow_payment'>; who: string; days: number }[] = []
  const nameOf = (c: Company, text: string) => [c.name, ...c.aliases].some((n) => named(n, text))
  const escrowBack = new Map([...companies.keys()].map((id) => [id, [] as { f: FactOf<'escrow_payment'>; loan: Company['loans'][number]; done: boolean }[]]))
  for (const c of companies.values()) {
    const seen = new Set<string>()
    for (const f of all(c, 'escrow_payment').filter((x) => inBooks(c, x.date))) attempt(c, f.date, f.id, f.amount_cents, () => {
      const loan = loanOf(c, f.id)
      const k = `${loan.key}|${line(f)}`
      if (seen.has(k)) { settled.add(f.id); res.duplicates.push({ company: c.id, kept: loan.key, dropped: f.id, why: 'the same escrow payment on two statements' }); return }
      seen.add(k)
      if (nameOf(c, f.payee)) { escrowBack.get(c.id)!.push({ f, loan, done: false }); return } // the lender returns what is left: found on the bank statement
      if (!loan.escrow_account) throw new Error(`choose an escrow account for loan ${loan.key}`)
      const hit = findBills(c, f.date, f.amount_cents, f.payee, undefined, 0, f.category)
      if (hit?.unsure) { skip(c.id, f.date, f.id, f.amount_cents, choice(f.id, hit.unsure), WHICH_BILL); return }
      if (hit?.strong) payBills(c, f.date, f.id, 'amount_cents', hit.bills, loan.escrow_account, 'lender paid it from escrow')
      else post(c, f.date, 'escrow_payment', `${loan.lender} paid ${f.payee} from escrow`, 'loan statement', [
        { account: categoryAccount(c, f.category), side: 'debit', parts: [whole(f.id)] }, { account: loan.escrow_account, side: 'credit', parts: [whole(f.id)] }])
      if (!hit?.strong) unbacked.push({ c, f, who: f.payee, days: 200 })
    })
  }

  // ── Outside managers: rents, costs and fees out of the manager's own account ──────────────
  const nameless: { c: Company; f: FactOf<'manager_payment'>; from: string }[] = []
  const remittances = new Map<string, { f: FactOf<'manager_remittance'>; m: Company['managers'][number]; done: boolean }[]>()
  for (const c of companies.values()) {
    const pend: NonNullable<ReturnType<typeof remittances.get>> = []
    // Day by day over all the managers' reports: read one manager at a time, a later payment would settle another's older bill.
    const days = res.papers.filter((x) => x.company === c.id && x.kind === 'manager_statement' && !isControl(x)).flatMap((p) => (p.facts as ManagerFact[]).map((f) => ({ p, f }))).sort((a, b) => (a.f.date < b.f.date ? -1 : a.f.date > b.f.date ? 1 : 0))
    for (const { p, f } of days) {
      const m = c.managers.find((x) => x.key === p.subject)!
      {
        if (!f.type.startsWith('manager_') || f.type === 'manager_balance' || !inBooks(c, f.date)) continue
        const during = f.period ? ` (${f.period.from} to ${f.period.to}, no date printed)` : ''
        attempt(c, f.date, f.id, f.amount_cents, () => {
          if (f.type === 'manager_receipt') {
            post(c, f.date, 'manager_receipt', `${m.name} collected ${f.category}${f.tenant ? ` from ${f.tenant}` : ''}${during}`, 'manager statement', [
              { account: m.account, side: 'debit', parts: [whole(f.id)] },
              { account: c.basis === 'accrual' && f.category !== 'security_deposit' ? role(c, 'receivable') : categoryAccount(c, f.category), side: 'credit', parts: [whole(f.id)] }])
          } else if (f.type === 'manager_payment') {
            if (managerPaysLoan(c, m, f)) return
            if (!f.vendor) { paidToNobody(c, m, f, during); return }
            const hit = f.amount_cents > 0 ? findBills(c, f.date, f.amount_cents, f.vendor, f.invoice_no, fuzz(f.id), f.category) : null
            if (hit?.unsure) skip(c.id, f.date, f.id, f.amount_cents, choice(f.id, hit.unsure), WHICH_BILL)
            else if (hit?.strong) payBills(c, f.date, f.id, 'amount_cents', hit.bills, m.account, 'manager paid the bill')
            else {
              const other = f.invoice_no && bills.get(c.id)!.find((b) => b.open === b.f.amount_cents && b.f.invoice_no && named(b.f.vendor, f.vendor!) && invoiceKey(b.f.invoice_no) === invoiceKey(f.invoice_no!) && b.open !== f.amount_cents)
              if (other) {
                conflict(c.id, f.date, 'paid_differs_from_invoice', 'The manager paid a different amount than the invoice. The payment is not posted until the difference is explained.', [cite(f.id, f.amount_cents), cite(other.f.id, other.f.amount_cents)])
                skip(c.id, f.date, f.id, f.amount_cents, 'the manager paid a different amount than the invoice', 'a corrected invoice, a credit memo or a corrected statement')
              } else {
                post(c, f.date, 'manager_payment', `${m.name} paid ${f.vendor}: ${f.category}${during}`, 'manager statement', [
                  { account: categoryAccount(c, f.category), side: 'debit', parts: [whole(f.id)] }, { account: m.account, side: 'credit', parts: [whole(f.id)] }])
                if (!f.invoice_no) unbacked.push({ c, f, who: f.vendor, days: 45 })
              }
            }
          } else if (f.type === 'manager_remittance' && f.paid_to === 'member') {
            // It never reaches the company's bank, so the report is the only paper there will be.
            post(c, f.date, f.amount_cents > 0 ? 'distribution' : 'contribution', f.amount_cents > 0 ? `${m.name} paid a member${f.payee ? `, ${f.payee}` : ''}${during}` : `A member${f.payee ? `, ${f.payee},` : ''} funded ${m.name}${during}`, 'manager statement: paid to a member', [
              { account: role(c, f.amount_cents > 0 ? 'distributions' : 'contributions'), side: 'debit', parts: [whole(f.id)] }, { account: m.account, side: 'credit', parts: [whole(f.id)] }])
          } else if (f.type === 'manager_remittance') pend.push({ f, m, done: false })
        })
      }
    }
    remittances.set(c.id, pend.sort((a, b) => (a.f.date + a.f.id < b.f.date + b.f.id ? -1 : 1)))
  }

  /**
   * A cost line with no payee. An invoice of the same category may be the same cost, so when the amounts fit it pays the
   * invoice; when they do not, the line is posted and any invoice still open at the end is questioned.
   */
  function paidToNobody(c: Company, m: Company['managers'][number], f: FactOf<'manager_payment'>, during: string) {
    const from = f.period?.from ?? `${monthOf(f.date)}-01`
    const open = bills.get(c.id)!.filter((b) => b.open === b.f.amount_cents && b.f.category === f.category && (!f.property || !b.f.property || f.property === b.f.property) && b.f.date >= addDays(from, -45) && b.f.date <= f.date)
    const fits = (bs: Bill[]) => bs.length > 0 && Math.abs(bs.reduce((s, b) => s + b.open, 0) - f.amount_cents) <= fuzz(f.id) + roundingAllowance(bs.filter((b) => fuzz(b.f.id)).map((b) => b.open), 50)
    const month = open.filter((b) => b.f.date >= from)
    const single = open.filter((b) => fits([b]))
    const pay = fits(month) ? month : single.length === 1 ? single : fits(open) ? open : null
    if (pay) return payBills(c, f.date, f.id, 'amount_cents', pay, m.account, 'category and amount; the report names nobody')
    if (post(c, f.date, 'manager_payment', `${m.name} paid ${f.category}${during}`, 'manager statement; the report names nobody', [
      { account: categoryAccount(c, f.category), side: 'debit', parts: [whole(f.id)] }, { account: m.account, side: 'credit', parts: [whole(f.id)] }])) nameless.push({ c, f, from })
  }

  // ── Bank lines ────────────────────────────────────────────────────────────────────────────
  const txs: Tx[] = []
  /** Bank statements that do not add up: a line on them was skipped or misread. */
  const shortBank: { company: string; subject: string; from: string; to: string }[] = []
  const covered = (c: Company, kind: string, subject: string, from: string, to: string) => {
    const ps = res.papers.filter((p) => p.company === c.id && p.kind === kind && p.subject === subject && p.status === 'readable' && !isControl(p) && (kind !== 'manager_statement' || p.facts.some((f) => f.type === 'manager_balance' || f.type === 'manager_remittance')))
    return kind === 'manager_statement' ? covers(c, ps, from, to) : covers({ ...c, properties: [] }, ps, from, to)
  }
  for (const c of companies.values()) for (const b of c.bank_accounts) {
    const ps = res.papers.filter((p) => p.company === c.id && p.kind === 'bank_statement' && p.subject === b.key).sort((x, y) => (x.period_start < y.period_start ? -1 : 1))
    const kept: { t: Tx; paper: Paper }[] = []
    for (const p of ps) {
      const mine = p.facts.filter((f): f is FactOf<'bank_transaction'> => f.type === 'bank_transaction')
      const k = (d: string, n: number, s: string) => `${d}|${n}|${words(s).join(' ')}`
      const before = kept.filter((x) => x.t.date >= p.period_start && x.t.date <= p.period_end)
      const pool = before.map((x) => k(x.t.date, x.t.cents, x.t.text))
      const fresh: Tx[] = []
      for (const f of mine) {
        const at = pool.indexOf(k(f.date, f.amount_cents, f.description))
        if (at >= 0) { pool.splice(at, 1); settled.add(f.id); continue }
        fresh.push({ fact: f.id, company: c.id, subject: b.key, account: b.account, date: f.date, cents: f.amount_cents, text: f.description })
      }
      const clash = fresh.filter((t) => ps.some((q) => q !== p && q.period_start <= t.date && t.date <= q.period_end && q.status === 'readable' && q.period_start <= p.period_start))
      if (clash.length) conflict(c.id, clash[0].date, 'bank_statements_differ', 'Two statements cover these days but only one shows these lines. The lines are kept; check the statement balances.', clash.map((t) => cite(t.fact, t.cents)))
      kept.push(...fresh.map((t) => ({ t, paper: p })))
      const [open, close] = (['opening', 'closing'] as const).map((w) => p.facts.find((f): f is FactOf<'bank_balance'> => f.type === 'bank_balance' && f.when === w))
      if (open && close) {
        const sum = open.amount_cents + mine.reduce((s, f) => s + f.amount_cents, 0)
        if (sum !== close.amount_cents) shortBank.push({ company: c.id, subject: b.key, from: p.period_start, to: p.period_end })
        if (sum !== close.amount_cents) conflict(c.id, p.period_end, 'bank_statement_does_not_add_up', `Opening balance plus the lines read is ${(sum / 100).toFixed(2)}, not the closing balance. A line was misread or skipped.`, [cite(open.id, open.amount_cents), cite(close.id, close.amount_cents)])
      }
    }
    txs.push(...kept.map((x) => x.t).filter((t) => inBooks(c, t.date)))
  }
  txs.sort((a, b) => (a.date + a.fact < b.date + b.fact ? -1 : 1))

  const byAmount = new Map<number, Tx[]>()
  for (const t of txs) byAmount.set(t.cents, [...(byAmount.get(t.cents) ?? []), t])

  type CashLine = { f: FactOf<'closing_line'>; settled: 'bank' | 'owner' | null; owner?: string }
  const closings = [...companies.values()].flatMap((c) => {
    const groups = new Map<string, FactOf<'closing_line'>[]>()
    for (const f of all(c, 'closing_line').filter((x) => inBooks(c, x.date))) { const k = `${f.id.split(':')[0]}|${f.entry}`; groups.set(k, [...(groups.get(k) ?? []), f]) }
    return [...groups].map(([k, every]) => ({ k, every, lines: every.filter((f) => !f.shared_with), shared: every.filter((f) => f.shared_with) })).map(({ k, every, lines, shared }) => ({ c, k, every, lines, shared, cash: lines.filter((f) => f.category === 'cash').map((f): CashLine => ({ f, settled: null })) }))
  })
  const records = new Map([...companies.values()].map((c) => [c.id, all(c, 'owner_record').filter((f) => inBooks(c, f.date)).map((f) => ({ f, done: false }))]))
  const deposits = new Map([...companies.values()].map((c) => {
    const g = new Map<string, FactOf<'deposit_item'>[]>()
    for (const f of all(c, 'deposit_item').filter((x) => inBooks(c, x.date))) { const k = `${f.id.split(':')[0]}|${f.batch}`; g.set(k, [...(g.get(k) ?? []), f]) }
    return [c.id, [...g.values()].map((items) => ({ items, done: false }))] as const
  }))
  const tenantDeposits = new Map([...companies.values()].map((c) => [c.id, all(c, 'lease_deposit').map((f) => ({ f, got: false, back: false }))]))
  const done = new Set<string>()
  const cash = (t: Tx): DraftLine => ({ account: t.account, side: 'debit', parts: [whole(t.fact)] })

  const candidates = (t: Tx): Candidate[] => {
    const c = companies.get(t.company)!
    const out: Candidate[] = []
    const abs = Math.abs(t.cents)
    const add = (strong: boolean, key: string, fn: () => void) => { if (strong || namesNobody(t.text)) out.push({ strong, key, post: fn }) }

    if (REVERSAL.test(t.text) && !GIVEN_BACK.test(t.text)) {
      // The bank took back, or gave back, an earlier line of this account: undo that entry.
      const earlier = txs.filter((o) => o.company === t.company && o.subject === t.subject && o.cents === -t.cents && o.fact !== t.fact && done.has(o.fact) && !returned.has(o.fact) && within(o.date, t.date, 45, 0))
      const alike = (o: Tx) => nameWords(sayNobody(o.text)).some((w) => nameWords(sayNobody(t.text)).includes(w)) || (/\d{3,}/.exec(o.text)?.[0] ?? '-') === /\d{3,}/.exec(t.text)?.[0]
      const same = earlier.some(alike) ? earlier.filter(alike) : earlier
      // The same tenant pays the same rent every month; the bank returns a payment within days.
      const recent = same.filter((o) => within(o.date, t.date, 15, 0))
      const pick = recent.length === 1 ? recent : same
      if (pick.length === 1) { add(true, 'reversal', () => reverse(c, t, pick[0])); return out }
      if (pick.length) { add(true, 'reversal', () => skip(c.id, t.date, t.fact, t.cents, 'more than one earlier line could be the one this undoes', 'the bank notice')); return out }
    }

    for (const r of records.get(c.id)!) if (!r.done && agrees(r.f.id, r.f.amount_cents, abs) && (r.f.kind === 'distribution') === (t.cents < 0) && near(t.date, r.f, 7, 7)) {
      add(/distrib|draw|owner|member|contrib|capital/i.test(t.text) || named(r.f.description, t.text), 'owner', () => {
        r.done = post(c, t.date, r.f.kind, `Owner ${r.f.kind}: ${r.f.description}`, 'owner record', [{ account: role(c, r.f.kind === 'distribution' ? 'distributions' : 'contributions'), side: 'credit', parts: [whole(t.fact)] }, cash(t)])
        if (r.done) { postedOn.set(r.f.id, t.date); reopen.set(t.fact, () => { r.done = false }) }
      })
      break
    }
    // A line that says only "funds wired" can be the closing's money too, if it is the exact amount and nothing else fits it.
    for (const cl of closings.filter((x) => x.c === c)) for (const l of cl.cash) if (!l.settled && l.f.amount_cents === abs && (l.f.side === 'credit') === (t.cents < 0) && (t.cents < 0 ? within(t.date, l.f.date, 180, 7) : within(t.date, l.f.date, 7, 120))) {
      add(/title|escrow|closing|settlement|earnest/i.test(t.text), 'closing', () => {
        if (post(c, t.date, 'closing_funds', `Closing funds: ${l.f.description}`, 'closing statement', [{ account: role(c, 'closing_deposits'), side: 'credit', parts: [whole(t.fact)] }, cash(t)])) { l.settled = 'bank'; reopen.set(t.fact, () => { l.settled = null }) }
      })
      if (!namesNobody(t.text)) return out
    }
    const twin = (byAmount.get(-t.cents) ?? []).find((o) => !done.has(o.fact) && within(o.date, t.date, 5, 5) && (o.company === t.company
      ? o.subject !== t.subject && (/transfer|xfer|trnsfr/i.test(`${t.text} ${o.text}`) || ACCOUNT_MOVE.test(`${t.text} | ${o.text}`) || (namesNobody(t.text) && namesNobody(o.text)))
      : nameOf(companies.get(o.company)!, t.text) || nameOf(c, o.text)))
    if (twin?.company === t.company) {
      add(!(namesNobody(t.text) && namesNobody(twin.text)) || /transfer|xfer|trnsfr/i.test(`${t.text} ${twin.text}`), 'own-transfer', () => { const [a, b] = t.cents < 0 ? [t, twin] : [twin, t]; if (post(c, a.date, 'own_transfer', `Transfer from ${a.account} to ${b.account}`, 'both bank statements', [cash(b), cash(a)])) { done.add(twin.fact); postedOn.set(twin.fact, a.date) } })
    } else if (twin) {
      add(true, 'affiliate', () => {
        const o = companies.get(twin.company)!
        // Check both sides' accounts first, so one side can never post without the other.
        const acct = (x: Company, cents: number) => role(x, cents < 0 ? 'due_from_affiliates' : 'due_to_affiliates')
        const [a1, a2] = [acct(c, t.cents), acct(o, twin.cents)]
        for (const [x, y, tx, a] of [[c, o, t, a1], [o, c, twin, a2]] as const) post(x, tx.date, 'affiliate_transfer', `Transfer ${tx.cents < 0 ? 'to' : 'from'} ${y.name}`, 'both bank statements', [{ account: a, side: 'credit', parts: [whole(tx.fact)] }, cash(tx)])
        done.add(twin.fact)
      })
    } else {
      const other = setup.companies.find((x) => x !== c && nameOf(x, t.text))
      if (other && /transfer|xfer|trnsfr|loan (to|from)|advance|due (to|from)/i.test(t.text)) {
        const shows = other.bank_accounts.every((b) => covered(other, 'bank_statement', b.key, t.date, [addDays(t.date, 5), end].sort()[0]))
        add(true, 'affiliate', () => {
          if (shows) {
            conflict(c.id, t.date, 'one_sided_transfer', `This statement shows a transfer with ${other.name}, but ${other.name}'s statements do not.`, [cite(t.fact, t.cents)])
            skip(c.id, t.date, t.fact, t.cents, `${other.name}'s bank statements do not show the other side`, 'the transfer record, or the right counterpart')
          } else post(c, t.date, 'affiliate_transfer', `Transfer ${t.cents < 0 ? 'to' : 'from'} ${other.name} (their statement is missing)`, 'one bank statement; the other is missing', [
            { account: role(c, t.cents < 0 ? 'due_from_affiliates' : 'due_to_affiliates'), side: 'credit', parts: [whole(t.fact)] }, cash(t)])
        })
      }
    }
    if (t.cents < 0) {
      const lp = loanPays.get(c.id)!.filter((x) => !x.done && x.f.total_cents === abs && within(t.date, x.f.date, 7, 10))
      const mine = lp.filter((x) => named(x.loan.lender, t.text) || (/\b(loan|mortgage|mtg)\b/i.test(t.text) && lp.length === 1))
      if (mine.length || lp.length === 1) add(mine.length > 0, 'loan', () => payLoan(c, t.date, mine[0] ?? lp[0], t.fact, t.account, 'loan statement'))
      if (!mine.length && !lp.length) expected(c, t, add)
      const hit = findBills(c, t.date, abs, t.text)
      // As many payments of this amount in the month as bills they could be: whichever paid which, the month is the same.
      const evenly = !!hit?.unsure?.every((w) => w.length === 1) && hit.unsure.length === txs.filter((x) => x.company === c.id && x.cents === t.cents && monthOf(x.date) === monthOf(t.date) && x.date >= t.date && hit.unsure!.every(([b]) => named(b.f.vendor, x.text) && within(x.date, b.f.date, 10, 180))).length
      if (hit && evenly) add(true, 'bill', () => payBills(c, t.date, t.fact, 'amount_cents', hit.bills, t.account, 'vendor and amount; as many payments in the month as bills'))
      else if (hit?.unsure) add(hit.strong, 'bill', () => skip(c.id, t.date, t.fact, t.cents, choice(t.fact, hit.unsure!), WHICH_BILL))
      else if (hit) add(hit.strong, 'bill', () => payBills(c, t.date, t.fact, 'amount_cents', hit.bills, t.account, hit.strong ? 'vendor and amount' : 'amount and date only'))
      const back = tenantDeposits.get(c.id)!.find((d) => !d.back && d.f.amount_cents === abs && named(d.f.tenant, t.text))
      if (back) add(true, 'deposit-refund', () => { back.back = post(c, t.date, 'deposit_refund', `Security deposit returned to ${back.f.tenant}`, 'lease deposit', [{ account: role(c, 'deposits_held'), side: 'credit', parts: [whole(t.fact)] }, cash(t)]); reopen.set(t.fact, () => { back.back = false }) })
      const fund = fitting(remittances.get(c.id)!.filter((r) => !r.done && agrees(r.f.id, r.f.amount_cents, t.cents) && near(t.date, r.f, 20, 20)), t.cents)
      if (fund) add(named(fund.m.name, t.text), 'manager', () => { fund.done = post(c, t.date, 'manager_funding', `Funded ${fund.m.name}`, 'manager statement', [{ account: fund.m.account, side: 'credit', parts: [whole(fund.f.amount_cents === t.cents ? fund.f.id : t.fact)] }, cash(t)]); if (fund.done) postedOn.set(fund.f.id, t.date); if (fund.done) reopen.set(t.fact, () => { fund.done = false }) })
      else unseen(c, t, add)
    } else {
      const rem = fitting(remittances.get(c.id)!.filter((r) => !r.done && agrees(r.f.id, r.f.amount_cents, abs) && within(t.date, r.f.date, 35, 20) && (named(r.m.name, t.text) || namesNobody(t.text))), abs)
      // The bank names nobody, and two managers sent the same amount.
      const either = rem && !named(rem.m.name, t.text) ? remittances.get(c.id)!.find((r) => !r.done && r.m !== rem.m && r.f.amount_cents === rem.f.amount_cents && within(t.date, r.f.date, 35, 20)) : undefined
      if (either) add(false, `manager ${either.m.name}`, () => {})
      if (rem) add(named(rem.m.name, t.text), 'manager', () => { rem.done = post(c, t.date, 'remittance', `Received from ${rem.m.name}`, 'manager statement', [cash(t), { account: rem.m.account, side: 'credit', parts: [whole(rem.f.amount_cents === abs ? rem.f.id : t.fact)] }]); if (rem.done) postedOn.set(rem.f.id, t.date); if (rem.done) reopen.set(t.fact, () => { rem.done = false }) })
      else unseen(c, t, add)
      const eb = escrowBack.get(c.id)!.find((x) => !x.done && x.f.amount_cents === abs && within(t.date, x.f.date, 10, 45))
      if (eb) add(named(eb.loan.lender, t.text) || /escrow/i.test(t.text), 'escrow-refund', () => { eb.done = post(c, t.date, 'escrow_refund', `${eb.loan.lender} returned escrow money`, 'loan statement', [cash(t), { account: eb.loan.escrow_account!, side: 'credit', parts: [whole(eb.f.id)] }]); if (eb.done) reopen.set(t.fact, () => { eb.done = false }) })
      const dep = deposits.get(c.id)!.find((d) => !d.done && within(t.date, d.items[0].date, 3, 7) && d.items.reduce((s, i) => s + i.amount_cents, 0) === abs)
      if (dep) add(true, 'deposit', () => {
        const by = new Map<string, Part[]>()
        for (const i of dep.items) { const a = c.basis === 'accrual' && i.category !== 'security_deposit' ? role(c, 'receivable') : categoryAccount(c, i.category); by.set(a, [...(by.get(a) ?? []), whole(i.id)]) }
        dep.done = post(c, t.date, 'tenant_receipts', `Deposit: ${[...new Set(dep.items.map((i) => i.tenant))].join(', ')}`, 'deposit detail', [cash(t), ...[...by].map(([account, parts]) => ({ account, side: 'credit' as const, parts }))])
        const paid: Due[] = []
        reopen.set(t.fact, () => { dep.done = false; for (const d of paid) d.paid = false })
        if (dep.done) for (const i of dep.items) for (const d of dues.get(c.id)!) if (!d.paid && nameKey(d.f.tenant) === nameKey(i.tenant) && d.f.category === i.category && d.f.monthly_cents === i.amount_cents && d.month <= monthOf(t.date)) { d.paid = true; paid.push(d); break }
      })
      if (!dep) tenantReceipt(c, t, add)
    }
    const rule = c.bank_rules.find((r) => t.text.toLowerCase().includes(r.contains.toLowerCase()))
    // A loan payment is interest and escrow too. No rule can say how it splits.
    if (rule && c.loans.some((l) => l.principal_account === accountOf(c, rule.category))) add(true, 'rule', () => skip(c.id, t.date, t.fact, t.cents, 'the bank rule for this line sends it whole to a loan, and nothing says how it splits', "the lender's statement for that month"))
    else if (rule) add(true, 'rule', () => post(c, t.date, 'bank_rule', `${t.text} (${rule.reason})`, `rule supported by ${rule.document}`, [{ account: categoryAccount(c, rule.category), side: 'credit', parts: [whole(t.fact)] }, cash(t)]))
    return out
  }

  /** The exact amount first, then the closest within rounding. */
  const taken = new Set<string>()
  const fitting = <T extends { f: { amount_cents: number } }>(xs: T[], cents: number): T | undefined => [...xs].sort((a, b) => Math.abs(a.f.amount_cents - cents) - Math.abs(b.f.amount_cents - cents))[0]
  /** Escrow and principal a manager paid the lender. They are in the books by the manager's report; the lender dates them by the day they came. */
  const managerPaid = new Map([...companies.values()].map((c) => [c.id, all(c, 'manager_payment').filter((f) => postedOn.has(f.id)).flatMap((f) => {
    const account = accountOf(c, f.category)
    const loan = c.loans.find((l) => f.category === `escrow.${l.key}` || f.category === `loan.${l.key}` || (!!account && (account === l.escrow_account || account === l.principal_account)))
    const escrow = !!loan && (f.category === `escrow.${loan.key}` || account === loan.escrow_account)
    // Only what the report put on the loan's own account. A payment split by a statement or the schedule is counted there.
    const direct = !!loan && !!entryOf.get(f.id)?.lines.some((l) => l.account === (escrow ? loan.escrow_account : loan.principal_account) && l.parts.some((p) => p.fact === f.id))
    return loan && direct ? [{ f, loan, escrow, came: null as string | null }] : []
  })] as const))
  const escrowIn = new Map([...companies.values()].map((c) => {
    const seen = new Set<string>()
    return [c.id, all(c, 'escrow_deposit').filter((f) => inBooks(c, f.date) && !withPayment.has(f.id)).flatMap((f) => {
      const loan = loanOf(c, f.id)
      const k = `${loan.key}|${line(f)}`
      if (seen.has(k)) { settled.add(f.id); res.duplicates.push({ company: c.id, kept: loan.key, dropped: f.id, why: 'the same escrow deposit on two papers' }); return [] }
      seen.add(k)
      // A payment the loan statement already splits is not a second deposit.
      const split = loanPays.get(c.id)!.find((p) => p.loan === loan && p.f.escrow_cents === f.amount_cents && within(f.date, p.f.date, 15, 15) && !taken.has(p.f.id))
      if (split) { taken.add(split.f.id); settled.add(f.id); res.notUsed.push({ company: c.id, fact: f.id, amount_cents: f.amount_cents, reason: 'the loan statement already states this deposit as part of a payment' }); return [] }
      const paid = managerPaid.get(c.id)!.find((p) => p.loan === loan && p.escrow && !p.came && agrees(p.f.id, p.f.amount_cents, f.amount_cents) && near(f.date, p.f, 10, 15))
      if (paid) { paid.came = f.date; settled.add(f.id); res.notUsed.push({ company: c.id, fact: f.id, amount_cents: f.amount_cents, reason: "the manager's report already states this deposit as its own payment to the lender" }); return [] }
      return [{ f, loan, done: false }]
    })] as const
  }))
  const expected = (c: Company, t: Tx, add: (strong: boolean, key: string, fn: () => void) => void) => {
    // The lender's escrow history can show the rest of the payment.
    const extra = (x: { f: FactOf<'scheduled_payment'>; loan: Company['loans'][number] }) => escrowIn.get(c.id)!.find((d) => !d.done && d.loan === x.loan && x.f.total_cents + d.f.amount_cents === -t.cents && within(d.f.date, t.date, 10, 15))
    const fits = scheduled.get(c.id)!.filter((x) => !x.done && (x.f.total_cents === -t.cents || extra(x)) && within(t.date, x.f.date, 5, 20) && !res.papers.some((p) => p.company === c.id && p.kind === 'loan_statement' && p.subject === x.loan.key && p.facts.some((f) => (f.type === 'loan_payment' && within(t.date, f.date, 10, 20)) || (f.type === 'loan_balance' && f.principal_cents !== undefined && p.status === 'readable' && p.period_start <= t.date && t.date <= p.period_end))))
    const lender = (x: Sched) => named(x.loan.lender, t.text)
    const due = fits.find(lender) ?? (fits.length === 1 && /\b(loan|mortgage|mtg)\b/i.test(t.text) ? fits[0] : undefined)
    const could = due ? [...overdue(c, due, (x) => x.f.total_cents === -t.cents || !!extra(x)), due].sort((a, b) => (a.f.date < b.f.date ? -1 : 1)) : []
    const s = could[0]
    const payments = 1 + txs.filter((x) => x.company === c.id && x.fact !== t.fact && x.cents === t.cents && !done.has(x.fact) && monthOf(x.date) === monthOf(t.date) && !!due && named(due.loan.lender, x.text)).length
    if (could.length > payments) add(true, 'schedule', () => { res.mayPay.set(t.fact, [s.loan.principal_account, role(c, 'loan_interest')]); skip(c.id, t.date, t.fact, t.cents, `this payment fits the lines the schedule has for ${could.map((x) => x.f.date).join(' and ')}, and nothing says which it paid`, loanPapers(s.loan, monthOf(t.date))) })
    else if (s) add(true, 'schedule', () => {
      const e = s.f.total_cents === -t.cents ? undefined : extra(s)
      if (e && !s.loan.escrow_account) throw new Error(`choose an escrow account for loan ${s.loan.key}`)
      s.done = post(c, t.date, 'loan_payment', `${s.loan.lender} loan payment, split as the schedule expected`, e ? "amortization schedule: expected, not a statement; escrow from the lender's history" : 'amortization schedule: expected, not a statement', [
        ...(s.f.principal_cents ? [{ account: s.loan.principal_account, side: 'debit' as const, parts: [whole(s.f.id, 'principal_cents')] }] : []),
        ...(s.f.interest_cents ? [{ account: role(c, 'loan_interest'), side: 'debit' as const, parts: [whole(s.f.id, 'interest_cents')] }] : []), ...(e ? [{ account: s.loan.escrow_account!, side: 'debit' as const, parts: [whole(e.f.id)] }] : []), cash(t)])
      if (s.done) { if (e) e.done = true; reopen.set(t.fact, () => { s.done = false; if (e) e.done = false }) }
    })
  }

  /** A receipt that names a tenant: the security deposit, the oldest unpaid month, or (accrual) a payment on account. */
  const tenantReceipt = (c: Company, t: Tx, add: (strong: boolean, key: string, fn: () => void) => void) => {
    const mine = dues.get(c.id)!.filter((d) => named(d.f.tenant, t.text) && !d.paid && d.month <= monthOf(addDays(t.date, 10)))
    const held = tenantDeposits.get(c.id)!.find((d) => !d.got && d.f.amount_cents === t.cents && named(d.f.tenant, t.text) && within(t.date, d.f.date, 60, 45))
    const saysDeposit = /sec(urity)?\.? dep/i.test(t.text)
    const months = [...new Set(mine.map((d) => d.month))]
    const month = months.find((m) => mine.filter((d) => d.month === m).reduce((s, d) => s + d.f.monthly_cents, 0) === t.cents)
    if (held && (saysDeposit || !month)) return add(true, 'tenant', () => { held.got = post(c, t.date, 'deposit_received', `Security deposit from ${held.f.tenant}`, 'lease deposit', [cash(t), { account: role(c, 'deposits_held'), side: 'credit', parts: [whole(held.f.id)] }]); if (held.got) reopen.set(t.fact, () => { held.got = false }) })
    if (held && month) return add(true, 'tenant', () => skip(c.id, t.date, t.fact, t.cents, 'the security deposit and one month of charges are the same amount', 'the deposit slip or check stub'))
    if (!mine.length) return
    if (month || c.basis === 'accrual') return add(true, 'tenant', () => {
      const paid = month ? mine.filter((d) => d.month === month) : []
      const credits: DraftLine[] = c.basis === 'accrual' ? [{ account: role(c, 'receivable'), side: 'credit', parts: [whole(t.fact)] }]
        : [...new Set(paid.map((d) => categoryAccount(c, d.f.category)))].map((a) => ({ account: a, side: 'credit' as const, parts: paid.filter((d) => categoryAccount(c, d.f.category) === a).map((d) => ({ ...whole(d.f.id, 'monthly_cents'), month: d.month })) }))
      if (post(c, t.date, 'tenant_receipt', `Received from ${mine[0].f.tenant}${month ? ` for ${month}` : ''}`, month ? 'lease' : 'tenant name', [cash(t), ...credits])) { for (const d of paid) d.paid = true; reopen.set(t.fact, () => { for (const d of paid) d.paid = false }) }
    })
    const cats = [...new Set(mine.map((d) => d.f.category))]
    if (cats.length === 1) add(true, 'tenant', () => post(c, t.date, 'tenant_receipt', `Received from ${mine[0].f.tenant}`, 'tenant name; the lease has one kind of charge', [cash(t), { account: categoryAccount(c, cats[0]), side: 'credit', parts: [whole(t.fact)] }]))
  }

  /** Money to or from a manager whose own statement for those days is not here. It moves what the manager holds, whatever it was for. */
  const unseen = (c: Company, t: Tx, add: (strong: boolean, key: string, fn: () => void) => void) => {
    const m = c.managers.find((x) => named(x.name, t.text))
    if (!m || covered(c, 'manager_statement', m.key, addDays(t.date, -20), t.date)
      || remittances.get(c.id)!.some((r) => r.m === m && !r.done && (r.f.amount_cents > 0) === (t.cents > 0) && within(t.date, r.f.date, 3, 20))) return
    add(true, 'manager', () => { post(c, t.date, t.cents < 0 ? 'manager_funding' : 'remittance', `${t.cents < 0 ? 'Sent to' : 'Received from'} ${m.name} (their statement is missing)`, 'one bank statement; the manager statement is missing', [{ account: m.account, side: 'credit', parts: [whole(t.fact)] }, cash(t)])
      let left = t.date
      while (covered(c, 'manager_statement', m.key, left, left)) left = addDays(left, -1)
      sentUnseen.push({ account: m.account, company: c.id, id: t.fact, date: left, cents: -t.cents })
    })
  }
  /** Money that left a manager on some day no statement covers: at the latest, the last such day. */
  const sentUnseen: { account: string; company: string; id: string; date: string; cents: number }[] = []
  const returned = new Set<string>()
  /** Mirrors the entry an earlier bank line made, or shows the pair in the bank account alone when neither side was explained. */
  const reverse = (c: Company, t: Tx, o: Tx) => {
    const e = entryOf.get(o.fact)
    if (!e) {
      if (monthOf(o.date) !== monthOf(t.date)) return skip(c.id, t.date, t.fact, t.cents, 'it undoes an earlier line that is not in the books either', 'the paper behind the earlier line')
      const at = res.unposted.findIndex((u) => u.fact === o.fact)
      if (post(c, t.date, 'bank_correction', `${t.text} (undoes ${o.text})`, 'both lines of the bank statement', [cash(o), cash(t)])) { if (at >= 0) res.unposted.splice(at, 1); returned.add(o.fact); returned.add(t.fact) }
      return
    }
    const others = e.lines.filter((l) => l.account !== t.account)
    if (e.lines.length !== others.length + 1) return skip(c.id, t.date, t.fact, t.cents, 'it undoes an entry between two accounts of this bank', 'the bank notice')
    const ok = post(c, t.date, 'bank_reversal', `${t.text} (undoes ${e.memo})`, 'the bank returned an earlier line', [cash(t), ...others.map((l): DraftLine => {
      const own = others.length === 1 || l.parts.every((p) => p.fact === o.fact)
      const parts = own ? [whole(t.fact)] : l.parts
      // `parts` with a negative amount already sit on the other side.
      const positive = own ? t.cents > 0 : partCents(parts[0], facts) > 0
      return { account: l.account, side: (l.debit_cents > 0) === positive ? 'credit' : 'debit', parts }
    })], e)
    if (!ok) return
    returned.add(o.fact); returned.add(t.fact)
    // A transfer between two accounts of the company comes back on both statements. The entry already moves both.
    const twin = e.kind === 'own_transfer' ? txs.find((x) => x.company === c.id && x.subject !== t.subject && x.cents === -t.cents && !done.has(x.fact) && within(x.date, t.date, 5, 5) && REVERSAL.test(x.text)) : undefined
    if (twin) { done.add(twin.fact); postedOn.set(twin.fact, t.date); returned.add(twin.fact) }
    for (const f of new Set(others.flatMap((l) => l.parts.map((p) => p.fact)))) if (facts.get(f)!.type !== 'bank_transaction') { postedOn.delete(f); entryOf.delete(f) }
    reopen.get(o.fact)?.()
  }

  for (const t of txs) {
    if (done.has(t.fact)) continue
    done.add(t.fact)
    const c = companies.get(t.company)!
    attempt(c, t.date, t.fact, t.cents, () => {
      let found = candidates(t)
      // A paper that names the other party beats one that only shares the amount.
      if (found.some((x) => x.strong)) found = found.filter((x) => x.strong)
      if (found.length > 1) return skip(c.id, t.date, t.fact, t.cents, `more than one paper could explain this line (${found.map((x) => x.key).join(', ')})`, 'the check image or remittance advice')
      if (!found.length) return skip(c.id, t.date, t.fact, t.cents, t.cents < 0 ? 'no bill, loan, closing, owner or transfer record explains this payment' : 'no lease, manager statement, deposit detail or owner record explains this deposit', t.cents < 0 ? 'the invoice or record behind it' : 'the deposit slip or remittance advice')
      found[0].post()
    })
  }

  /** Two papers that say the same, line for line: one paper kept in two places, unless someone says both are real. */
  const alike = (a: Fact[], b: Fact[]) => a.map(line).sort().join() === b.map(line).sort().join()

  // ── Closings: posted only when every wire is found ────────────────────────────────────────
  for (const { c, k, every, lines, shared, cash: wires } of closings) {
    // One amount for two companies, and nothing says how much is whose.
    for (const f of shared) skip(c.id, f.date, f.id, f.amount_cents, `${UNSPLIT} ${f.shared_with!.map((x) => companies.get(x)!.name).join(' and ')}, and it is not split`, 'the split of this line between the companies')
    if (!lines.length) continue
    // Printed totals tell what an unreadable line must be. That is a check for the person who reads it again, not a fact.
    const read = (side: 'debit' | 'credit', of = lines) => of.reduce((s, f) => s + (f.side === side ? f.amount_cents : 0), 0)
    const totals = all(c, 'closing_total').filter((f) => `${f.id.split(':')[0]}|${f.entry}` === k)
    const short = totals.map((f) => ({ side: f.side, by: f.amount_cents - read(f.side, every) })).filter((x) => x.by !== 0)
    const off = read('debit') - read('credit')
    if (short.length || off) {
      const must = (side: string, by: number) => (by > 0 ? `the ${side} lines not read must total ${(by / 100).toFixed(2)}` : `the ${side} lines read are ${(-by / 100).toFixed(2)} more than the printed total`)
      if (shared.length && !short.length) { for (const f of lines) skip(c.id, f.date, f.id, f.amount_cents, `the closing cannot be posted until ${shared.map((x) => `"${x.description}" (${(x.amount_cents / 100).toFixed(2)})`).join(', ')} is split between the companies`, 'the split of the shared lines'); continue }
      const why = short.length ? short.map((x) => must(x.side, x.by)).join(', and ') : `if one line was not read, it is a ${off > 0 ? 'credit' : 'debit'} of ${(Math.abs(off) / 100).toFixed(2)}`
      for (const f of lines) skip(c.id, f.date, f.id, f.amount_cents, `the closing lines do not balance (off by ${(Math.abs(off) / 100).toFixed(2)}); for the ${totals.length ? 'printed totals' : 'two sides'} to agree, ${why}. This is a check, not a fact`, 'the unreadable line, read from a better copy')
      continue
    }
    for (const w of wires) if (!w.settled && w.f.side === 'credit') {
      const r = records.get(c.id)!.find((x) => !x.done && x.f.kind === 'contribution' && x.f.amount_cents === w.f.amount_cents && within(x.f.date, w.f.date, 180, 30))
      if (r) { r.done = true; w.settled = 'owner'; w.owner = r.f.id; settled.add(r.f.id) }
    }
    const open = wires.filter((w) => !w.settled)
    // Two closings alike line for line are one, even when a wire was found for each: the wire may be on the bank statement twice.
    const copy = closings.find((x) => x.c === c && x.lines !== lines && x.lines.length > 0 && postedOn.has(x.lines[0].id) && alike(x.lines, lines))
    if (copy && secondCopy(c, lines[0].date, lines, copy.lines)) continue
    if (open.length) {
      for (const f of lines) skip(c.id, f.date, f.id, f.amount_cents, `the closing funds (${open.map((w) => (w.f.amount_cents / 100).toFixed(2)).join(', ')}) are not on any bank statement`, 'the bank statement showing the wire, or the owner record if a member paid it')
      continue
    }
    attempt(c, lines[0].date, lines[0].id, lines[0].amount_cents, () => post(c, lines[0].date, 'closing', 'Closing statement', 'closing statement', lines.map((f) => {
      const w = wires.find((x) => x.f === f)
      return { account: w ? role(c, w.settled === 'owner' ? 'contributions' : 'closing_deposits') : categoryAccount(c, f.category), side: f.side, parts: [whole(f.id)] }
    })))
  }

  // ── A payoff on the old lender's last statement is the closing statement's payoff, not another payment ──
  const payoffs = new Set<string>()
  for (const c of companies.values()) for (const p of loanPays.get(c.id)!) if (!p.done && p.f.principal_cents > 0) {
    const cl = closings.filter((x) => x.c === c).flatMap((x) => x.lines).find((f) => f.category === `loan.${p.loan.key}` && f.side === 'debit' && f.amount_cents === p.f.principal_cents && postedOn.has(f.id) && within(p.f.date, f.date, 5, 15))
    if (!cl) continue
    p.done = true
    payoffs.add(p.f.id)
    settled.add(p.f.id)
    postedOn.set(p.f.id, postedOn.get(cl.id)!)
    res.notUsed.push({ company: c.id, fact: p.f.id, amount_cents: p.f.total_cents, reason: 'the payoff; the closing statement already records it' })
    const interest = closings.filter((x) => x.c === c).flatMap((x) => x.lines).filter((f) => f.date === cl.date && f.category === 'loan_interest' && f.side === 'debit')
    if (p.f.interest_cents && !interest.some((f) => f.amount_cents === p.f.interest_cents)) conflict(c.id, p.f.date, 'payoff_differs_from_closing', 'The old lender and the closing statement state different payoff interest. The books follow the closing statement.', [cite(p.f.id, p.f.interest_cents), cite((interest[0] ?? cl).id, (interest[0] ?? cl).amount_cents)])
  }

  // ── One manager hands the owner's money to the next: on both statements, never at the bank ──
  for (const c of companies.values()) {
    const open = remittances.get(c.id)!.filter((r) => !r.done)
    for (const out of open) if (out.f.amount_cents > 0) {
      const fits = open.filter((r) => !r.done && r.m !== out.m && r.f.amount_cents === -out.f.amount_cents && within(r.f.date, out.f.date, 15, 45))
      if (fits.length !== 1) continue
      out.done = fits[0].done = post(c, out.f.date, 'manager_handover', `${out.m.name} passed the money it held to ${fits[0].m.name}`, 'both manager statements', [
        { account: fits[0].m.account, side: 'credit', parts: [whole(fits[0].f.id)] }, { account: out.m.account, side: 'credit', parts: [whole(out.f.id)] }])
    }
  }

  // ── A cost with no payee next to an invoice nobody paid: the same cost may be in the books twice ──
  for (const { c, f, from } of nameless) if (c.basis === 'accrual') {
    const open = bills.get(c.id)!.filter((b) => b.open > 0 && postedOn.has(b.f.id) && b.f.category === f.category && (!f.property || !b.f.property || f.property === b.f.property) && b.f.date >= addDays(from, -45) && b.f.date <= f.date && b.f.amount_cents <= f.amount_cents + fuzz(f.id))
    if (open.length) conflict(c.id, f.date, 'cost_may_be_counted_twice', `The manager's report has one ${f.category} amount with no payee, and invoices of that kind are still unpaid. If the report includes them, the cost is in the books twice.`, [cite(f.id, f.amount_cents), ...open.map((b) => cite(b.f.id, b.f.amount_cents))])
  }

  for (const { c, f, who, days } of unbacked) if (c.basis === 'accrual' && f.amount_cents > 0) {
    const open = bills.get(c.id)!.filter((b) => b.open > 0 && postedOn.has(b.f.id) && b.f.category === f.category && named(b.f.vendor, who) && b.f.date >= addDays(f.date, -days) && b.f.date <= addDays(f.date, 10))
    if (open.length) conflict(c.id, [f.date, open[0].f.date].sort()[0], 'cost_may_be_counted_twice', `${who} was paid an amount that fits none of its invoices, and an invoice of the same kind is still unpaid. If it is the same cost, one of the two amounts was misread and the cost is in the books twice.`, [cite(f.id, f.amount_cents), ...open.map((b) => cite(b.f.id, b.f.amount_cents))])
  }

  /** The days a payment may have reached the bank on a statement that is not here; null when every nearby statement is. */
  function missingBank(c: Company, date: string): { from: string; to: string; missing: string; statements: { subject: string; month: string }[] } | null {
    const open = (d: string) => c.bank_accounts.filter((b) => b.from <= monthOf(d) && (!b.to || monthOf(d) <= b.to) && !covered(c, 'bank_statement', b.key, d, d))
    if (!c.bank_accounts.length) return { from: date, to: addDays(date, 40), missing: date, statements: [] }
    for (let n = 0; n <= 25; n++) {
      const first = addDays(date, n)
      const without = open(first)
      if (!without.length) continue
      // It may be the line skipped on the statement before the missing one, too.
      const skipped = shortBank.filter((x) => x.company === c.id && x.from < first && x.to >= date).map((x) => (x.from > date ? x.from : date)).sort()[0]
      const from = skipped ?? first
      let to = first
      // It may also be the line skipped on the statement that follows.
      const hides = (d: string) => open(d).length > 0 || shortBank.some((x) => x.company === c.id && x.from <= d && d <= x.to)
      while (to < addDays(date, 40) && hides(addDays(to, 1))) to = addDays(to, 1)
      return { from, to, missing: first, statements: without.map((b) => ({ subject: b.key, month: monthOf(first) })) }
    }
    return null
  }

  // ── A record of a distribution the manager's report already states ───────────────────────
  for (const c of companies.values()) for (const f of all(c, 'manager_remittance')) if (f.paid_to === 'member' && postedOn.has(f.id)) {
    const r = records.get(c.id)!.find((x) => !x.done && agrees(f.id, f.amount_cents, x.f.kind === 'distribution' ? x.f.amount_cents : -x.f.amount_cents) && near(x.f.date, f, 15, 15))
    if (r) { r.done = true; settled.add(r.f.id); res.notUsed.push({ company: c.id, fact: r.f.id, amount_cents: r.f.amount_cents, reason: "the manager's report already records this payment to a member" }) }
  }

  /** The papers that would show who paid the lender on a day: the ones that are not here, or neither. */
  const whoPaid = (c: Company, date: string): string => {
    const missing = <T extends { key: string; from: string; to?: string | null }>(kind: string, xs: T[], to: string) => xs.filter((x) => x.from <= monthOf(date) && (!x.to || monthOf(date) <= x.to) && !covered(c, kind, x.key, date, to))
    const banks = missing('bank_statement', c.bank_accounts, [addDays(date, 7), end].sort()[0])
    const managers = missing('manager_statement', c.managers, date)
    if (banks.length || !managers.length) return banks.length || !c.bank_accounts.length ? 'the bank statement for that month' : 'the paper that shows who paid it; the bank statements are here and do not'
    return managers.map((m) => `the ${m.name} statement for ${monthOf(date)}`).join(' or ')
  }

  leasingCommissions()
  // ── What nothing on a bank or manager statement backed up ─────────────────────────────────
  for (const c of companies.values()) {
    // Still in transit when the books end: the next bank statement will show it. The tie-out lists it as waiting.
    const inTransit = (d: string, days: number) => addDays(d, days) > end
    for (const p of loanPays.get(c.id)!) if (!p.done && !inTransit(p.f.date, 7)) skip(c.id, p.f.date, p.f.id, p.f.total_cents, 'the loan statement shows this payment but no bank or manager statement does', whoPaid(c, p.f.date))
    for (const r of remittances.get(c.id)!) if (!r.done) {
      const gap = missingBank(c, r.f.date)
      // A statement the books do not reach is not missing: the money is on its way.
      if (!gap || gap.missing > end) continue
      const { missing: _, ...h } = gap
      // The manager's cash went down; where it arrived is on a statement nobody has. Held by name until that comes.
      r.done = post(c, h.from, 'manager_clearing', `${r.f.amount_cents > 0 ? 'Sent by' : 'Sent to'} ${r.m.name}, ${r.f.date}; not yet seen at the bank${r.f.paid_to ? '' : ` (${ASSUMED_BANK})`}`, r.f.paid_to ? 'manager statement; the bank statement is missing' : `manager statement; the bank statement is missing; assumption: ${ASSUMED_BANK}`, [
        { account: role(c, 'manager_clearing'), side: 'debit', parts: [whole(r.f.id)] }, { account: r.m.account, side: 'credit', parts: [whole(r.f.id)] }])
      if (r.done) res.clearing.push({ company: c.id, manager: r.m.key, fact: r.f.id, amount_cents: r.f.amount_cents, ...h, assumed: !r.f.paid_to })
    }
    for (const x of escrowIn.get(c.id)!) if (!x.done && !inTransit(x.f.date, 10)) skip(c.id, x.f.date, x.f.id, x.f.amount_cents, 'the lender received this escrow deposit and no loan statement, schedule or bank line shows the payment it came in', 'the loan statement or the bank statement for that month')
    for (const r of remittances.get(c.id)!) if (!r.done && !inTransit(r.f.date, 10)) skip(c.id, r.f.date, r.f.id, r.f.amount_cents, 'the manager reports this payment but no bank statement shows it', 'the bank statement around that date')
    for (const r of records.get(c.id)!) if (!r.done) {
      const twin = records.get(c.id)!.find((x) => x.done && x !== r && alike([x.f], [r.f]))
      if (!twin || !secondCopy(c, r.f.date, [r.f], [twin.f])) skip(c.id, r.f.date, r.f.id, r.f.amount_cents, `the ${r.f.kind} record has no matching bank line`, 'the bank statement around that date')
    }
    for (const x of escrowBack.get(c.id)!) if (!x.done && !inTransit(x.f.date, 20)) skip(c.id, x.f.date, x.f.id, x.f.amount_cents, `${LENDER_RETURNED} and no bank statement shows it`, 'the bank statement around that date')
    for (const d of deposits.get(c.id)!) if (!d.done) {
      const twin = deposits.get(c.id)!.find((x) => x.done && alike(x.items, d.items))
      if (!twin || !secondCopy(c, d.items[0].date, d.items, twin.items)) for (const i of d.items) skip(c.id, i.date, i.id, i.amount_cents, 'no bank deposit matches this deposit detail', 'the bank statement around that date')
    }
  }

  // ── Do the books agree with the balances the papers print? ────────────────────────────────
  res.entries = ledger.entries.slice().sort((a, b) => (a.date + a.id < b.date + b.id ? -1 : 1))
  const entriesOf = new Map(setup.companies.map((c) => [c.id, res.entries.filter((e) => e.company === c.id)]))
  const net = (company: string, account: string, date: string) => entriesOf.get(company)!.reduce((s, e) => s + (e.date <= date ? e.lines.reduce((x, l) => x + (l.account === account ? l.debit_cents - l.credit_cents : 0), 0) : 0), 0)
  const waiting = (items: Moved[], date: string) => items.filter((i) => i.date <= date && !(postedOn.get(i.id)! <= date)).reduce((s, i) => s + i.cents, 0)
    - items.filter((i) => i.date > date && postedOn.get(i.id)! <= date).reduce((s, i) => s + i.cents, 0)
  const tie = (c: Company, date: string, subject: string, what: string, f: Fact, paper: number, account: string, moved: Moved[], opening = false, printedRounding = fuzz(f.id)) => {
    const items = moved.map((i) => (fuzz(i.id) ? { ...i, rounding: fuzz(i.id) } : i))
    let b = res.balances.find((x) => x.company === c.id && x.subject === subject && x.account === account)
    if (!b) res.balances.push(b = { company: c.id, subject, kind: facts.get(f.id)!.type.replace('_balance', '_statement'), account, printed: [], lines: items })
    // Statements print the opening balance next to the first day; it is the balance before that day's lines.
    const p = opening ? res.papers.find((x) => f.id.startsWith(`${x.id}:`)) : undefined
    b.printed.push({ date: p ? addDays(p.period_start, -1) : date, cents: paper, fact: f.id, rounding: printedRounding })
    if (opening) return // the closing balance before it was already checked
    if (date < addDays(start(c), -1) || date > end) return
    const books = net(c.id, account, date)
    record(c, date, subject, what, f, paper, books, waiting(items, date), [account], false, printedRounding + roundingAllowance(items.filter((i) => i.rounding && i.date <= date).map((i) => i.cents), Math.max(0, ...items.map((i) => i.rounding ?? 0))))
  }
  const record = (c: Company, date: string, subject: string, what: string, f: Fact, paper: number, books: number, w: number, accounts: string[], stated: boolean, allowed: number) => {
    const off = paper - books - w
    const absorbed = off !== 0 && Math.abs(off) <= allowed
    res.tieouts.push({ company: c.id, month: monthOf(date), date, subject, what, fact: f.id, paper_cents: paper, books_cents: books, waiting_cents: w, accounts, stated, rounding_cents: allowed, rounded_cents: absorbed ? off : 0, unchanged_since: null, unexplained_cents: absorbed ? 0 : off })
  }
  /** A balance another paper states, such as a year-end balance sheet. Earlier years' income sits in retained earnings there. */
  const statedBalance = (c: Company, f: FactOf<'account_balance'>) => {
    const type = new Map(c.accounts.map((a) => [a.name, a.type]))
    const year = `${f.date.slice(0, 4)}-01-01`
    const lines = entriesOf.get(c.id)!.filter((e) => e.date <= f.date).flatMap((e) => e.lines.map((l) => ({ l, date: e.date }))).filter(({ l, date }) => {
      const pl = ['income', 'expense'].includes(type.get(l.account)!)
      return f.accounts.includes(l.account) || (pl && (date < year ? f.accounts.includes(c.roles.retained_earnings!) : f.with_income === true))
    })
    const each = lines.map(({ l }) => ({ cents: l.debit_cents + l.credit_cents, by: Math.max(0, ...l.parts.map((p) => fuzz(p.fact))) })).filter((x) => x.by > 0)
    record(c, f.date, f.accounts.join(' + '), 'stated balance', f, f.side === 'debit' ? f.amount_cents : -f.amount_cents, lines.reduce((s, { l }) => s + l.debit_cents - l.credit_cents, 0), 0, f.with_income ? [...f.accounts, 'the income of the year'] : f.accounts, true, fuzz(f.id) + roundingAllowance(each.map((x) => x.cents), Math.max(0, ...each.map((x) => x.by))))
  }
  /** Closing and CPA lines that move an account a statement also states. */
  const repeats = new Set([...res.duplicates.map((d) => d.dropped), ...res.unposted.filter((u) => u.reason === ALREADY_STATED).map((u) => u.fact)])
  const others = (c: Company, account: string, category: string | null) => [...all(c, 'closing_line').filter((x) => x.category === category && !x.shared_with), ...all(c, 'cpa_line').filter((x) => x.account === account)]
    .filter((x) => inBooks(c, x.date) && !repeats.has(x.id)).map((x) => ({ id: x.id, date: x.date, cents: x.side === 'debit' ? x.amount_cents : -x.amount_cents }))
  for (const c of companies.values()) {
    const byProperty = new Map<string, { p: Paper; f: FactOf<'manager_balance'> }[]>()
    const managed = (m: Company['managers'][number]) => res.papers.filter((x) => x.company === c.id && x.subject === m.key && !isControl(x)).flatMap((x) => x.facts).flatMap((x) =>
      x.type === 'manager_receipt' ? [{ id: x.id, date: x.date, cents: x.amount_cents }] : x.type === 'manager_payment' || x.type === 'manager_remittance' ? [{ id: x.id, date: x.date, cents: -x.amount_cents }] : []).filter((x) => inBooks(c, x.date)).concat(sentUnseen.filter((x) => x.company === c.id && x.account === m.account))
    for (const p of res.papers.filter((x) => x.company === c.id)) for (const f of p.facts) {
      if (f.type === 'account_balance') {
        if (f.date >= addDays(start(c), -1) && f.date <= end) statedBalance(c, f)
        else res.notUsed.push({ company: c.id, fact: f.id, amount_cents: f.amount_cents, reason: 'dated outside these books, so the balance cannot be checked' })
      } else if (f.type === 'bank_balance') {
        const b = c.bank_accounts.find((x) => x.key === p.subject)!
        tie(c, f.date, b.key, 'bank balance', f, f.amount_cents, b.account, txs.filter((t) => t.company === c.id && t.subject === b.key).map((t) => ({ id: t.fact, date: t.date, cents: t.cents })), f.when === 'opening')
      } else if (f.type === 'manager_balance') {
        const m = c.managers.find((x) => x.key === p.subject)!
        // A longer report repeats the balance the monthly ones state, so it is added up on its own.
        if (f.property || propertiesOf(p, c)) { const k = `${m.key}|${f.when}|${f.date}|${isControl(p) ? p.id : ''}`; byProperty.set(k, [...(byProperty.get(k) ?? []), { p, f }]) }
        else tie(c, f.date, m.key, 'money held by the manager', f, f.amount_cents, m.account, managed(m), f.when === 'opening')
      } else if (f.type === 'loan_balance') {
        const l = c.loans.find((x) => x.key === p.subject)!
        // The lender counts a payment the day it arrives; the books count it the day it leaves the bank.
        const pays = all(c, 'loan_payment').filter((x) => inBooks(c, x.date) && !repeats.has(x.id) && loanOf(c, x.id) === l)
        if (f.principal_cents !== undefined) tie(c, f.date, l.key, 'loan principal', f, -f.principal_cents, l.principal_account, [...pays.filter((x) => !payoffs.has(x.id)).map((x) => ({ id: x.id, date: x.date, cents: x.principal_cents })), ...others(c, l.principal_account, `loan.${l.key}`), ...managerPaid.get(c.id)!.filter((x) => x.loan === l && !x.escrow).map((x) => ({ id: x.f.id, date: x.f.date, cents: x.f.amount_cents }))])
        if (f.escrow_cents !== undefined && l.escrow_account) tie(c, f.date, l.key, 'loan escrow', f, f.escrow_cents, l.escrow_account, [
          ...pays.map((x) => ({ id: x.id, date: x.date, cents: x.escrow_cents })), ...others(c, l.escrow_account, `escrow.${l.key}`), ...managerPaid.get(c.id)!.filter((x) => x.loan === l && x.escrow).map((x) => ({ id: x.f.id, date: x.came ?? x.f.date, cents: x.f.amount_cents })), ...escrowIn.get(c.id)!.filter((x) => x.loan === l).map((x) => ({ id: x.f.id, date: x.f.date, cents: x.f.amount_cents })),
          ...all(c, 'escrow_deposit').filter((x) => withPayment.has(x.id) && loanOf(c, x.id) === l).map((x) => ({ id: x.id, date: x.date, cents: x.amount_cents })), ...all(c, 'escrow_payment').filter((x) => inBooks(c, x.date) && !repeats.has(x.id) && loanOf(c, x.id) === l).map((x) => ({ id: x.id, date: x.date, cents: -x.amount_cents }))])
      }
    }
    // One balance per property: only their total can be compared, and only when every property states one.
    for (const [k, xs] of byProperty) {
      const [key, w, date] = k.split('|')
      const m = c.managers.find((x) => x.key === key)!
      const have = new Set(xs.flatMap((x) => (x.f.property ? [x.f.property] : propertiesOf(x.p, c)!)))
      if (liveProperties(c, monthOf(date), m.key).every((x) => have.has(x)) && c.properties.length) tie(c, date, m.key, `money held by the manager for ${have.size} properties`, xs[0].f, xs.reduce((s, x) => s + x.f.amount_cents, 0), m.account, managed(m), w === 'opening', roundingAllowance(xs.filter((x) => fuzz(x.f.id)).map((x) => x.f.amount_cents), Math.max(...xs.map((x) => fuzz(x.f.id)))))
      else for (const x of xs) res.notUsed.push({ company: c.id, fact: x.f.id, amount_cents: x.f.amount_cents, reason: 'another property states no balance on that day, so the total cannot be checked' })
    }
  }
  for (const { c, f } of spare) if (f.date >= addDays(start(c), -1) && f.date <= end) statedBalance(c, f)
  verifyLedger(res.entries, setup.companies, facts)
  res.unpaid = [...bills.values()].flat().filter((b) => b.open > 0).map((b) => b.f.id)
  // ── Rounding, balance by balance ──────────────────────────────────────────────────────────
  // Rounding builds up over the years, so each balance is compared with the one before it: what is new must be
  // explained by the lines in between. Otherwise a real error could hide inside years of allowance.
  for (const b of res.balances) {
    const ties = res.tieouts.filter((t) => !t.stated && t.company === b.company && t.subject === b.subject && t.accounts[0] === b.account).sort((x, y) => (x.date + x.fact < y.date + y.fact ? -1 : 1))
    const lines = b.lines.filter((l) => l.rounding)
    if (!lines.length && !b.printed.some((p) => p.rounding)) continue
    let last: { date: string; off: number; rounding: number } | null = null
    for (const t of ties) {
      const off = t.paper_cents - t.books_cents - t.waiting_cents
      const printed = b.printed.find((p) => p.fact === t.fact)?.rounding ?? 0
      const since: string = last?.date ?? '0000-01-01'
      const allow = (after: string) => roundingAllowance(lines.filter((l) => l.date > after && l.date <= t.date).map((l) => l.cents), Math.max(0, ...lines.map((l) => l.rounding!)))
      const local: number = printed + (last?.rounding ?? 0) + allow(since)
      // And all of it together: a small error made again every month fits in each month, and not in what rounding does over years.
      const fits = Math.abs(off - (last?.off ?? 0)) <= local && Math.abs(off) <= printed + allow('0000-01-01')
      t.rounded_cents = fits ? off : 0
      t.unexplained_cents = fits ? 0 : off
      // How far the books can be from the real balance: what the paper shows, give or take its own rounding.
      // An amount still on its way was taken as printed, so its rounding is in the balance too.
      t.rounding_cents = fits ? Math.abs(off) + printed + lines.reduce((s, l) => s + ((l.date <= t.date) !== (postedOn.get(l.id)! <= t.date) ? l.rounding! : 0), 0) : printed
      if (fits) last = { date: t.date, off, rounding: printed }
    }
  }
  // A difference that stays the same is one difference, usually an opening entry nobody has. What moved since is right.
  const byAccount = new Map<string, TieOut[]>()
  for (const t of [...res.tieouts].sort((x, y) => (x.date + x.fact < y.date + y.fact ? -1 : 1))) { const k = `${t.company}|${t.accounts.join('|')}`; byAccount.set(k, [...(byAccount.get(k) ?? []), t]) }
  for (const ts of byAccount.values()) ts.forEach((t, i) => {
    const p = ts[i - 1]
    if (p?.unexplained_cents && t.unexplained_cents && p.date < t.date && Math.abs(t.unexplained_cents - p.unexplained_cents) <= Math.max(t.rounding_cents, p.rounding_cents)) t.unchanged_since = p.unchanged_since ?? p.date
  })
  res.controls = checkControls(setup, res)
  for (const x of res.controls) if (x.result === 'differs') {
    // Cite the report and every amount it was compared with, so a person can find the one that is wrong.
    const months = x.against === 'books' ? [] : res.papers.filter((p) => p.company === x.company && !isControl(p) && p.kind === 'manager_statement').flatMap((p) => p.facts).filter((f) => f.type === x.type && 'category' in f && f.category === x.category && 'date' in f && f.date >= x.from && f.date <= x.to && (!x.property || f.property === x.property))
    const own = x.facts.length ? x.facts : [res.papers.find((p) => p.id === x.paper)!.facts[0].id]
    const cf = conflict(x.company, x.from, 'control_differs', `${x.note}. Every month of the period is in doubt until the wrong amount is found.`, [...own, ...months.map((f) => f.id)].map((id) => { const f = facts.get(id)!; return cite(id, amountOf(f, amountFields(f)[0])) }))
    x.decided = cf.resolved !== null
    if (cf.resolved) x.note += ` (decided: ${cf.resolved.reason})`
  }
  accountForAll()
  return res

  /** A commission for a lease over a year is spread over the lease. Without the lease's dates it stays whole, and the paper is named. */
  function leasingCommissions() {
    const undone = new Set(ledger.entries.flatMap((e) => (e.reverses ? [e.reverses, e.id] : [])))
    for (const c of companies.values()) {
      const rule = c.leasing_commissions
      if (!rule) continue
      const terms = all(c, 'lease_term')
      const spent = ledger.entries.filter((e) => e.company === c.id && !undone.has(e.id)).flatMap((e) => e.lines.filter((l) => l.account === rule.asset && l.debit_cents > 0).flatMap((l) => l.parts.map((p) => ({ date: e.date, f: facts.get(p.fact)! }))))
      for (const { date, f } of spent) {
        if ((f.type !== 'bill' && f.type !== 'manager_payment') || !rule.categories.includes(f.category)) continue
        const hold = (needs: string) => { res.commissions.push({ company: c.id, fact: f.id, date, amount_cents: f.amount_cents, tenant: f.tenant ?? null, needs }) }
        if (!f.tenant) { hold('the commission invoice, to see which tenant and lease it is for'); continue }
        // Paid around signing: up to a year before the lease starts, or in its first year. Later than that it is for a renewal,
        // which may be signed years ahead: then the only term still to come is the one. The invoice may name the term itself.
        const own = f.type === 'bill' && f.service_from && f.service_to && f.service_to >= addDays(f.service_from, 59) ? { from: f.service_from, to: f.service_to } : null
        const known = [...new Map(terms.filter((t) => nameKey(t.tenant) === nameKey(f.tenant!) && date <= t.to).map((t) => [`${t.from}|${t.to}`, { from: t.from, to: t.to }])).values()]
        const near = known.filter((t) => date >= addDays(t.from, -365) && date <= addDays(t.from, 365))
        if (own && near.some((t) => own.from <= t.to && t.from <= own.to) && !near.some((t) => t.from === own.from && t.to === own.to)) { hold(`a decision on the term: the invoice says ${own.from} to ${own.to}, and the lease with ${f.tenant} ${near.map((t) => `${t.from} to ${t.to}`).join(' and ')}`); continue }
        const fits = own ? [own] : near.length ? near : known.filter((t) => t.from > date)
        if (fits.length > 1) { hold(`the commission invoice, to see which of ${f.tenant}'s leases it is for`); continue }
        if (!fits.length) { hold(known.length ? `the renewal or amendment with ${f.tenant}, or a note on the invoice: the only lease read began on ${known[0].from}, more than a year before the commission` : `the lease with ${f.tenant}, for its start and end dates`); continue }
        const term = fits[0]
        const whole = serviceMonths(term.from, term.to)
        const months = whole ?? monthRange(monthOf(term.from), monthOf(term.to))
        const long = whole ? whole.length > 12 : term.to >= `${Number(term.from.slice(0, 4)) + 1}${term.from.slice(4)}`
        const say = `Leasing commission, ${f.tenant}`
        if (long && (!term.from.endsWith('-01') || term.to !== lastDay(monthOf(term.to)))) res.partMonths.push({ company: c.id, fact: f.id, tenant: f.tenant, from: term.from, to: term.to, amount_cents: f.amount_cents })
        const shares = long ? months : [monthOf(date)]
        // The lease ended early: what is left is a cost on that day.
        const ended = endOf(c, f.tenant, term.from, term.to)
        // The tenant had another lease running on that day, in another unit: which of the two ended decides whether this cost is over.
        const running = ended.length ? [...new Set(terms.filter((t) => nameKey(t.tenant) === nameKey(f.tenant!) && t.from <= ended[0].date && t.to > ended[0].date).map((t) => `${t.from} to ${t.to}`))] : []
        if (running.length > 1) { hold(`the paper that ends the lease with ${f.tenant} on ${ended[0].date}, to see which one it ends: ${running.join(' or ')}`); continue }
        for (const x of [...terms.filter((t) => nameKey(t.tenant) === nameKey(f.tenant!) && t.from === term.from && t.to === term.to), ...ended]) usedDates.add(x.id)
        const last = new Set(ended.map((x) => x.date)).size === 1 ? ended[0].date : null
        if (ended.length > 1 && !last) conflict(c.id, date, 'two_lease_ends', `Two papers give different days on which the lease with ${f.tenant} ended. The commission is spread as if it had not.`, ended.map((x) => cite(x.id, f.amount_cents)))
        const booked = lastDay(monthOf(date))
        const at = new Map<string, Part[]>()
        shares.forEach((m, i) => {
          // Months of the lease before the commission was booked are caught up in the month it was.
          const on = shares.length === 1 ? date : last && m >= monthOf(last) ? (last > date ? last : date) : [lastDay(m), booked].sort()[1]
          at.set(on, [...(at.get(on) ?? []), { fact: f.id, field: 'amount_cents', nth: [i + 1, shares.length] }])
        })
        for (const [on, parts] of at) if (inBooks(c, on)) post(c, on, 'leasing', shares.length === 1 ? `${say}: a lease of ${months.length} months is expensed at once` : last && on === last ? `${say}: what was left when the lease ended on ${last}` : `${say}, ${parts.length === 1 ? `${parts[0].nth![0]}` : `${parts[0].nth![0]} to ${parts[parts.length - 1].nth![0]}`} of ${shares.length}`,
          shares.length > 1 && res.partMonths.some((x) => x.fact === f.id) ? 'equal months of the lease; a part-month counts as a full one, an assumption for the CPA to confirm' : 'equal months of the lease', [{ account: rule.expense, side: 'debit', parts }, { account: rule.asset, side: 'credit', parts }])
      }
    }
  }

  /** Nothing read from a paper may simply vanish: whatever is not posted or listed yet is listed here, with the reason. */
  function accountForAll() {
    const listed = new Set([...res.unposted.map((u) => u.fact), ...res.duplicates.map((d) => d.dropped), ...res.notUsed.map((u) => u.fact)])
    for (const p of res.papers) for (const f of p.facts) {
      if (postedOn.has(f.id) || listed.has(f.id) || 'when' in f || f.type === 'loan_balance' || f.type === 'account_balance') continue
      const c = companies.get(p.company)!
      if (isControl(p)) {
        if (!res.controls.some((x) => x.facts.includes(f.id))) res.notUsed.push({ company: c.id, fact: f.id, amount_cents: amountOf(f, amountFields(f)[0]), reason: 'on a control paper, and nothing here could be compared with it' })
        continue
      }
      if (f.type === 'closing_total') { res.notUsed.push({ company: c.id, fact: f.id, amount_cents: f.amount_cents, reason: 'a printed total; it checks the closing lines' }); continue }
      if (f.type === 'scheduled_payment') {
        const loan = loanOf(c, f.id)
        const real = all(c, 'loan_payment').find((x) => loanOf(c, x.id) === loan && monthOf(x.date) === monthOf(f.date))
        res.notUsed.push({ company: c.id, fact: f.id, amount_cents: f.total_cents, reason: !real ? 'expected by the schedule; no payment of this amount without a statement was found' : real.principal_cents === f.principal_cents && real.interest_cents === f.interest_cents ? 'expected by the schedule, and the loan statement says the same' : 'expected by the schedule; the loan statement states a different split, and the books follow the statement' })
        continue
      }
      const outside = 'date' in f && !inBooks(c, f.date) && f.type !== 'lease_deposit'
      const reason = outside && f.date > end ? 'dated after the last month of these books'
        : outside ? 'dated before these books start; the opening balances should hold it'
          : f.type === 'bill' ? (c.basis === 'cash' ? 'not paid in these books; on the cash basis an unpaid bill is not recorded' : 'its cost falls outside these books')
            : f.type === 'manager_charge' ? 'billed, not yet income: on the cash basis rent counts when it is received'
              : usedDates.has(f.id) ? "used for its dates: they set how the tenant's leasing commission is expensed"
              : f.type === 'lease_end' ? 'the day a lease ended; no commission in these books needed it, and no rent after it is billed'
              : f.type === 'manager_remittance' || f.type === 'loan_payment' || f.type === 'escrow_payment' || f.type === 'escrow_deposit' ? 'still on its way when the books end; the next bank statement will show it'
                : f.type === 'lease_charge' ? 'receipts or a manager statement say what was billed'
                  : f.type === 'lease_term' ? 'the lease dates; no leasing commission in these books needed them'
                  : f.type === 'lease_deposit' ? (f.date < start(c) ? 'paid before these books start' : 'no receipt of this deposit was found')
                    : f.type === 'bank_transaction' ? 'the same line is on an overlapping statement' : f.type === 'depreciation' ? 'it covers months outside these books' : 'nothing in these books uses it'
      res.notUsed.push({ company: c.id, fact: f.id, amount_cents: amountFields(f).length ? amountOf(f, amountFields(f)[0]) : 0, reason })
    }
  }
}
