// Source-paper rebuild: which papers each company-month has, and what a missing one prevents.
import { isControl, placeOf, type Company, type Paper, type Setup } from './facts'
import { covers, liveProperties, readInFull } from './controls'
import { ASSUMED_BANK, addDays, monthOf, monthRange, type RebuildResult } from './engine'
import { gaps, type MonthGaps } from './gaps'
import { lastDay } from './ledger'
import { missingStatements, proofs, roundedAmount, type Grade, type Proof } from './proof'

export type PaperNeed = {
  kind: string; subject: string | null
  status: 'present' | 'partial' | 'missing' | 'unreadable'
  papers: string[]
  detail: string
  /** What cannot be known without it; empty when present. */
  prevents: string
}
export type CoverageMonth = {
  company: string; month: string
  /**
   * complete: every paper is here, everything on them is in the books, and so was everything before.
   * carried: this month's own papers are all here and posted, but a gap from an earlier month is still in its balances.
   */
  state: 'complete' | 'carried' | 'incomplete'
  /**
   * cent: complete, every printed balance agrees to the cent and no amount in it is rounded.
   * dollar: complete, and some amounts came from whole-dollar papers; the allowance is stated per account.
   * not_proved: anything else.
   */
  grade: Grade
  /** Each balance with what stands behind it. Even in a complete month some accounts are stated by no paper. */
  accounts: Proof[]
  /** What is known about the difference each open gap leaves in this month's balances. Never posted. */
  corrections: MonthGaps['corrections']
  unplaced: MonthGaps['unplaced']
  needs: PaperNeed[]
  unposted_count: number
  unposted_cents: number
  open_conflicts: number
  /** Later payments nobody can explain. On the accrual basis the bill behind one may belong to this month. */
  unexplained_later_payments: number
  /** Dollars by which printed balances and the books differ with nobody able to say why. */
  unexplained_cents: number
}

const PREVENTS: Record<string, string> = {
  bank_statement: 'No cash in or out of this account can be recorded, and the cash balance cannot be checked.',
  manager_statement: 'Rents collected, costs paid, the management fee and the money the manager holds are unknown; a remittance on the bank statement cannot be broken into its parts.',
  loan_statement: 'The loan payment cannot be split into principal, interest and escrow, so it stays out of the books; the loan balance cannot be checked.',
  closing_statement: 'The purchase, sale or refinance cannot be recorded: price, loan, closing costs and prorations are unknown.',
  tax_bill: 'Property tax cannot be recorded or matched to its payment.',
  insurance_bill: 'Insurance cannot be recorded or spread over the policy term.',
  invoice: 'The cost cannot be matched to its payment or its account.',
  lease: 'Rent billed directly to tenants cannot be recorded, and receipts cannot be matched to a tenant.',
  deposit_detail: 'A bank deposit cannot be broken down by tenant.',
  owner_record: 'Payments to and from the owners cannot be told apart from other transfers.',
  cpa_schedule: 'Depreciation, amortization and year-end reclassifications are missing for the year.',
  amortization_schedule: 'The expected split of each loan payment is unknown.',
  tax_return: 'The year-end balances and totals cannot be checked against the return.',
  opening_balance: 'Every balance-sheet account starts from zero instead of its real balance.',
}

function dayGaps(spans: { from: string; to: string }[], from: string, to: string): string | null {
  const open: string[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) if (!spans.some((s) => s.from <= d && d <= s.to)) open.push(d)
  return open.length ? (open[0] === open[open.length - 1] ? open[0] : `${open[0]} to ${open[open.length - 1]}`) : null
}

/** An account that held nothing on its last day, in the last month the setup lists it: nothing comes after. */
const ended = (c: Company, p: Paper, on: string) => [...c.bank_accounts, ...c.managers].some((x) => x.key === p.subject && x.to === monthOf(on) && p.period_end === lastDay(x.to)) && p.facts.every((f) => (!('when' in f) || f.when !== 'closing' || f.amount_cents === 0) && (!('date' in f) || f.date <= on))

/**
 * A lender's statement can run from the 21st to the 20th, so one in the folder does not mean the whole month is. Days no
 * statement covers are fine only where the next balance the lender prints is the one the books reach.
 */
function unseenLoanDays(c: Company, r: RebuildResult, subject: string, usable: Paper[], from: string, to: string): string | null {
  const days = usable.length ? dayGaps(usable.map((p) => ({ from: p.period_start, to: p.period_end })), from, to) : null
  if (!days) return null
  const l = c.loans.find((x) => x.key === subject)!
  const last = days.slice(-10)
  const agrees = (account: string | undefined) => {
    const ties = r.tieouts.filter((t) => t.company === c.id && t.subject === subject && !t.stated && t.accounts[0] === account)
    const next = ties.filter((t) => t.date >= last).sort((a, b) => (a.date < b.date ? -1 : 1))[0]
    return !account || (!!next && !next.unexplained_cents)
  }
  // The first statement of a loan may begin after the first of its month.
  const begins = monthOf(from) === l.from && days.startsWith(from) && !usable.some((p) => p.period_start < from) && usable.some((p) => p.period_end >= to)
  // And its last one may stop at the payoff.
  const ends = monthOf(from) === l.to && days.endsWith(to) && usable.some((p) => p.period_start <= from)
  return begins || ends || (agrees(l.principal_account) && agrees(l.escrow_account)) ? null : days
}

export function coverage(setup: Setup, r: RebuildResult): CoverageMonth[] {
  const months = monthsAlone(setup, r)
  const g = gaps(setup, r, months)
  const proved = proofs(setup, r, g.months)
  return months.map((m, i) => {
    const own = g.gaps.some((x) => x.company === m.company && x.months.includes(m.month))
    const { corrections, unplaced } = g.months[i]
    // A printed balance the books miss, and no gap says so.
    const stray = m.unexplained_cents !== 0 && !corrections.length && !unplaced.length
    const alone = m.state === 'incomplete' || own || stray ? 'incomplete' : corrections.length || unplaced.length ? 'carried' : 'complete'
    const accounts = proved.get(`${m.company}/${m.month}`) ?? []
    // A longer report that disagrees puts every month it covers in doubt, even where the printed balances agree.
    const doubted = r.controls.some((x) => x.company === m.company && x.result === 'differs' && !x.decided && monthOf(x.from) <= m.month && m.month <= monthOf(x.to))
    const state = alone === 'complete' && doubted ? 'carried' : alone
    return { ...m, corrections: corrections.map((x) => roundedAmount(x, accounts.find((a) => a.account === x.account)?.rounding_cents ?? 0)), unplaced, state, accounts, grade: state !== 'complete' || !m.needs.length ? 'not_proved' : accounts.some((a) => a.rounding_cents || a.grade === 'dollar') ? 'dollar' : 'cent' }
  })
}

/** Each month by its own papers only. */
function monthsAlone(setup: Setup, r: RebuildResult): CoverageMonth[] {
  const out: CoverageMonth[] = []
  const full = new Map<string, Set<string>>()
  const inFull = (c: Company, subject: string) => { const k = `${c.id}|${subject}`; if (!full.has(k)) full.set(k, readInFull(c, r, subject).proved); return full.get(k)! }
  const need = (c: Company, kind: string, subject: string | null, from: string, to: string, everyDay: boolean): PaperNeed => {
    const ps = r.papers.filter((p) => p.company === c.id && p.kind === kind && (subject === null || p.subject === subject) && p.period_start <= to && p.period_end >= from && !isControl(p))
    const usable = ps.filter((p) => p.status !== 'unreadable' && !p.note?.includes('[set aside'))
    const readable = usable.filter((p) => p.status === 'readable')
    const days = everyDay && usable.length ? dayGaps(usable.map((p) => ({ from: p.period_start, to: p.period_end })), from, to) : null
    // Papers that come one property at a time: every property needs its own.
    const without = kind === 'manager_statement' && usable.length && !days ? liveProperties(c, from.slice(0, 7), subject ?? undefined).filter((x) => !covers(c, usable, from, to, x)) : []
    const gap = days ?? (kind === 'loan_statement' ? unseenLoanDays(c, r, subject!, usable, from, to) : null) ?? (without.length ? `property ${without.join(', ')}` : null)
    // Without its closing balance a statement cannot prove that every line was read.
    const closing = (p: (typeof usable)[number]) => p.facts.flatMap((f) => ('when' in f && f.when === 'closing' ? [f.date] : [])).sort().pop()
    // It does not matter which paper prints it: a later one, or the year report, shows the same.
    const shown = kind === 'manager_statement' && inFull(c, subject!).has(from.slice(0, 7))
    const unproved = everyDay && !shown && usable.some((p) => !closing(p))
    // Lines after the last balance could be missing and nothing would show it.
    const early = everyDay && !shown ? usable.find((p) => (closing(p) ?? p.period_end) < p.period_end && !ended(c, p, closing(p)!)) : undefined
    const escrowOnly = kind === 'loan_statement' && usable.length > 0 && !usable.some((p) => p.facts.some((f) => f.type === 'loan_payment' || (f.type === 'loan_balance' && f.principal_cents !== undefined)))
    const status = !ps.length ? 'missing' : !usable.length ? 'unreadable' : gap || unproved || early || escrowOnly || (everyDay ? readable.length < usable.length : !readable.length) ? 'partial' : 'present'
    const detail = status === 'missing' ? 'not in the folder'
      : status === 'unreadable' ? (ps[0].note || 'here, but it cannot be read')
        : gap ? `nothing covers ${gap}` : unproved ? (usable.some((p) => p.facts.some((f) => f.type === 'manager_balance' || f.type === 'bank_balance' || f.type === 'manager_remittance')) || !usable.some((p) => p.facts.length) ? 'its closing balance was not read' : 'it states no balance for the money the manager holds, and none sent to the owner') : early ? `its closing balance is dated ${closing(early)}, before the statement ends on ${early.period_end}` : escrowOnly ? 'it shows the escrow account only, not how payments split' : status === 'partial' ? (usable.find((p) => p.status === 'partial')?.note || 'part of it cannot be read') : ''
    return { kind, subject, status, papers: ps.map((p) => p.id), detail, prevents: status === 'present' ? '' : PREVENTS[kind] }
  }
  for (const c of setup.companies) for (const m of monthRange(c.books_from, setup.through)) {
    const [from, to] = [`${m}-01`, lastDay(m)]
    const live = <T extends { from: string; to?: string | null }>(xs: T[]) => xs.filter((x) => x.from <= m && (!x.to || m <= x.to))
    // A CPA schedule can hold monthly depreciation, so a missing one leaves the whole year in doubt.
    const needs = [
      ...live(c.bank_accounts).map((b) => need(c, 'bank_statement', b.key, from, to, true)),
      ...live(c.managers).map((x) => need(c, 'manager_statement', x.key, from, to, true)),
      ...live(c.loans).map((x) => need(c, 'loan_statement', x.key, from, to, false)),
      ...(m === c.books_from ? c.expects.filter((e) => e.every === 'once').map((e) => need(c, e.kind, e.subject ?? null, '0000-01-01', '9999-12-31', false)) : []),
      ...c.expects.filter((e) => e.every === 'year' && (e.kind === 'cpa_schedule' || e.month === Number(m.slice(5)))).map((e) => need(c, e.kind, e.subject ?? null, `${m.slice(0, 4)}-01-01`, `${m.slice(0, 4)}-12-31`, false)),
    ]
    const unposted = r.unposted.filter((u) => u.company === c.id && u.month === m)
    const conflicts = r.conflicts.filter((x) => x.company === c.id && x.month === m && !x.resolved)
    const gap = r.tieouts.filter((t) => t.company === c.id && t.month === m).reduce((s, t) => s + (t.unchanged_since ? 0 : Math.abs(t.unexplained_cents)), 0)
    const later = c.basis === 'accrual' ? r.unposted.filter((u) => {
      const f = r.facts.get(u.fact)
      return u.company === c.id && u.month > m && f?.type === 'bank_transaction' && f.amount_cents < 0 && addDays(f.date, -60) <= to
    }).length : 0
    out.push({
      unexplained_later_payments: later,
      company: c.id, month: m, needs, unposted_count: unposted.length, unposted_cents: unposted.reduce((s, u) => s + Math.abs(u.amount_cents), 0),
      open_conflicts: conflicts.length, unexplained_cents: gap, corrections: [], unplaced: [], accounts: [], grade: 'not_proved',
      state: needs.every((n) => n.status === 'present') && !unposted.length && !conflicts.length && !later ? 'complete' : 'incomplete',
    })
  }
  return out
}

const usd = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`

/** The coverage report people read. */
export function coverageMarkdown(setup: Setup, r: RebuildResult, months: CoverageMonth[]): string {
  const name = new Map(setup.companies.map((c) => [c.id, c.name]))
  const count = (state: CoverageMonth['state'], ms = months) => ms.filter((m) => m.state === state).length
  const graded = (g: Grade, ms = months) => ms.filter((m) => m.grade === g).length
  const list = gaps(setup, r, months).gaps
  const out = ['# Rebuild coverage', '', `Through ${setup.through}. Of ${months.length} company-months, ${count('complete')} are complete, ${count('carried')} lack only what an earlier month lacks, and ${count('incomplete')} have a paper of their own missing or in doubt.`, '',
    `Tied to the cent: ${graded('cent')}. Tied to the dollar, from papers that print no cents: ${graded('dollar')}. Not proved: ${graded('not_proved')}.`, '',
    'Tied means that every paper is here and every balance a paper prints agrees. It does not mean that a paper prints every balance: the Proof column of each trial balance says what checked each account, and NOT PROVED where nothing did. A month in which the setup lists no bank account, manager or loan has nothing to check it and is not proved.', '']
  out.push('| Company | To the cent | To the dollar | Not proved | Earlier gap only | Papers missing | Unreadable or partial | Not posted | Open conflicts |', '|---|---|---|---|---|---|---|---|---|')
  for (const c of setup.companies) {
    const ms = months.filter((m) => m.company === c.id)
    const n = (s: string[]) => ms.flatMap((m) => m.needs).filter((x) => s.includes(x.status)).length
    out.push(`| ${c.name} | ${graded('cent', ms)} of ${ms.length} | ${graded('dollar', ms)} | ${graded('not_proved', ms)} | ${count('carried', ms)} | ${n(['missing'])} | ${n(['unreadable', 'partial'])} | ${usd(ms.reduce((s, m) => s + m.unposted_cents, 0))} | ${ms.reduce((s, m) => s + m.open_conflicts, 0)} |`)
  }
  if (r.rejected.length) out.push('', '## Papers refused', '', ...r.rejected.map((x) => `- ${x.document} (${x.paper}): ${x.problems.join('; ')}`))
  if (list.length) out.push('', '## What to find or decide', '', 'Each item keeps later months open until it is settled. Amounts are what the books still need, debit positive. None of this is posted.')
  for (const c of setup.companies) {
    const mine = list.filter((g) => g.company === c.id)
    if (!mine.length) continue
    out.push('', `### ${c.name}`, '')
    for (const g of mine) {
      const sums = new Map<string, number>()
      for (const e of g.effects) if (e.amount_cents !== null) sums.set(e.account, (sums.get(e.account) ?? 0) + e.amount_cents)
      const known = [...sums].map(([a, n]) => `${a} ${g.effects.some((e) => e.account === a && e.about) ? 'about ' : ''}${usd(n)}`)
      const open = [...new Set(g.effects.filter((e) => e.amount_cents === null).map((e) => e.account))]
      const loose = g.unplaced.length ? [`${usd(g.unplaced.reduce((s, u) => s + u.amount_cents, 0))} on accounts the paper will tell`] : []
      out.push(`- **${g.months.length > 1 ? `${g.months[0]} to ${g.months[g.months.length - 1]}` : g.month}** \`${g.id}\` ${g.paper}.${known.length ? ` Known: ${known.join(', ')}.` : ''}${loose.length ? ` ${loose.join(', ')}.` : ''}${open.length ? ` May change: ${open.join(', ')}.` : ''}`)
    }
  }
  if (r.clearing.length) {
    out.push('', '## Payments from a manager not yet seen at the bank', '', "A manager's report states each of these, and the bank statement that would show it is missing. They wait in one account, never proved, until it comes.", '')
    for (const x of r.clearing) { const s = r.facts.get(x.fact)!.source; out.push(`- ${name.get(x.company)}: ${usd(x.amount_cents)}, ${s.document} ${placeOf(s)}; needs ${missingStatements(x)}${x.assumed ? `. ASSUMPTION: ${ASSUMED_BANK}` : ''}`) }
  }
  if (r.partMonths.length) {
    out.push('', '## Leasing commissions on terms that start or end in mid-month', '', 'ASSUMPTION for the CPA to confirm: a part-month at the start or end of the lease is counted as a full month, and every month carries the same share.', '')
    for (const x of r.partMonths) { const s = r.facts.get(x.fact)!.source; out.push(`- ${name.get(x.company)}: ${usd(x.amount_cents)}, ${x.tenant}, ${x.from} to ${x.to}, ${s.document} ${placeOf(s)}`) }
  }
  if (r.commissions.length) {
    out.push('', '## Leasing commissions waiting for a lease', '', 'They stay whole on the balance sheet.', '')
    for (const x of r.commissions) { const s = r.facts.get(x.fact)!.source; out.push(`- ${name.get(x.company)}: ${usd(x.amount_cents)}, ${s.document} ${placeOf(s)}; needs ${x.needs}`) }
  }
  const sheets = r.papers.filter((p) => p.amounts === 'spreadsheet')
  if (sheets.length) out.push('', '## Papers taken as exact because the facts file says so', '', 'Each of these shows no cents and is marked "spreadsheet": exact amounts that are only shown short, 450.00 as 450. Nothing here can check that. If one is really rounded, mark it whole_dollars: what it proves to the cent is then proved to the dollar only.', '', ...sheets.map((p) => `- ${name.get(p.company)}: ${p.document} (${p.id}), ${p.kind.replace(/_/g, ' ')}, ${p.period_start} to ${p.period_end}`))
  const loose = r.papers.filter((p) => !p.sha256)
  if (loose.length) out.push('', '## Not hashed', '', `${loose.length} papers are known only by their address. If a file changes at that address, nothing here will notice.`, '', ...loose.slice(0, 50).map((p) => `- ${p.document}: ${p.source_uri}`), ...(loose.length > 50 ? [`- and ${loose.length - 50} more, listed in \`not-hashed.json\``] : []))
  if (r.controls.length) {
    const agree = r.controls.filter((x) => x.result === 'agrees' || x.result === 'agrees_to_the_dollar')
    out.push('', '## Papers that check others', '', `Year, year-to-date and trailing reports post nothing. ${agree.length} of ${r.controls.length} amounts on them agree.`, '')
    for (const x of r.controls) if (!agree.includes(x) || x.missing_months.length) out.push(`- ${name.get(x.company)}, ${x.document}: ${x.note}.`)
  }
  // The same account unproved for years is one line, not one line a month.
  out.push('', '## Balances nothing has checked', '')
  for (const c of setup.companies) {
    const last = months.filter((m) => m.company === c.id).pop()
    const open = last?.accounts.filter((a) => a.grade === 'not_proved') ?? []
    if (last) out.push(`- ${c.name}, ${last.month}: ${open.length} of ${last.accounts.length} accounts${open.length ? `: ${open.map((a) => a.account).join(', ')}` : ''}.`)
  }
  const odd = r.notUsed.filter((u) => u.reason.startsWith('dated') || u.reason.startsWith('no receipt'))
  if (odd.length) out.push('', '## Read but not used', '', 'Check these dates; a misread year puts a paper outside the books. The full list is in `not-used.json`.', '', ...odd.map((u) => `- ${name.get(u.company)}: ${usd(u.amount_cents)}, ${r.facts.get(u.fact)?.source.document ?? u.fact}: ${u.reason}`))
  const open = months.filter((m) => m.state !== 'complete')
  if (open.length) out.push('', '## Months that are not complete')
  for (const m of open) {
    out.push('', `### ${name.get(m.company)}, ${m.month}${m.state === 'carried' ? ' (own papers all here)' : ''}`, '')
    for (const n of m.needs) if (n.status !== 'present') out.push(`- ${n.kind.replace(/_/g, ' ')}${n.subject ? ` (${n.subject})` : ''}: ${n.status}, ${n.detail}. ${n.prevents}`)
    if (m.unexplained_later_payments) out.push(`- ${m.unexplained_later_payments} payment(s) in the next 60 days have no bill. If a bill is dated in this month, its cost is missing here.`)
    for (const t of r.tieouts) if (t.company === m.company && t.month === m.month && t.unexplained_cents && !t.unchanged_since) out.push(`- ${t.what} (${t.subject}) on ${t.date}: the paper says ${usd(t.paper_cents)}, the books ${usd(t.books_cents)}, ${usd(t.waiting_cents)} is waiting, ${usd(t.unexplained_cents)} is unexplained.`)
    const known = m.corrections.filter((x) => x.amount_cents !== null).map((x) => `${x.account} ${usd(x.amount_cents!)}`)
    const vague = m.corrections.filter((x) => x.amount_cents === null).map((x) => `${x.account}${x.about_cents !== undefined ? ` (about ${usd(x.about_cents)})` : ''}`)
    if (known.length) out.push(`- The books still need: ${known.join(', ')}.`)
    if (vague.length) out.push(`- Not known: ${vague.join(', ')}.`)
    const ids = [...new Set([...m.corrections.flatMap((x) => x.gaps), ...m.unplaced.map((u) => u.gap)])]
    if (ids.length) out.push(`- Because of: ${ids.map((g) => `\`${g}\``).join(', ')}.`)
  }
  return `${out.join('\n')}\n`
}
