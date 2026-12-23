// Finds known kinds of bookkeeping error in any books: the ledger, a rebuilt ledger or an imported
// QuickBooks journal. FINANCIAL-DECISION CODE. A finding is a question for a person: it names the
// entries, the amount, how sure the rule is, and a correcting entry to approve. Nothing is applied.
import { isControl, roundingAllowance, roundingOf, type Company, type Paper } from './facts'
import { propertiesOf } from './controls'
import type { BookCompany, BookEntry, BookLine, Books } from './books'
import { addDays, monthOf, monthRange } from './engine'
import { invoiceKey, nameKey, named } from './names'

export const DETECTORS = ['distribution_as_expense', 'deposit_as_income', 'loan_in_operating_costs', 'capital_work_expensed',
  'duplicate_bill', 'affiliate_transfer', 'missing_recurring', 'manager_disagrees'] as const
export type Detector = (typeof DETECTORS)[number]
export type Finding = {
  id: string; detector: Detector; company: string; month: string
  entries: string[]
  /** Account or vendor the finding is about, when there is no entry to point at. */
  subject: string
  amount_cents: number
  /** 0 to 1. How often this pattern is a real error, by rule; not a probability from data. */
  confidence: number
  explanation: string
  /** For approval, never applied. Null when a paper is needed before an entry can be written. */
  proposed: { company: string; date: string; memo: string; lines: BookLine[] } | null
  needs: string | null
}
export type Evidence = { papers: Paper[]; companies: Company[] }

type Kind = 'cash' | 'receivable' | 'payable' | 'deposits' | 'loan' | 'interest' | 'depreciation' | 'distributions' | 'equity' | 'affiliate' | 'capital' | 'other_asset' | 'other_liability' | 'income' | 'operating'

export function accountKind(a: { name: string; type: string }): Kind {
  const n = a.name.toLowerCase()
  if (/\bdue (to|from)\b|affiliate|inter-?company/.test(n) && a.type !== 'income' && a.type !== 'expense') return 'affiliate'
  if (a.type === 'income') return 'income'
  if (a.type === 'expense') return /\binterest\b/.test(n) ? 'interest' : /deprec|amorti/.test(n) ? 'depreciation' : 'operating'
  if (a.type === 'equity') return /distrib|draw/.test(n) ? 'distributions' : 'equity'
  if (a.type === 'liability') return /deposit/.test(n) ? 'deposits' : /mortgage|\bloans?\b|\bnotes?\b/.test(n) ? 'loan' : /payable/.test(n) ? 'payable' : 'other_liability'
  if (/receivable/.test(n)) return 'receivable'
  if (/check|operating|saving|\bbank\b|\bcash\b|money market|held by/.test(n)) return 'cash'
  return /building|improvement|equipment|\bland\b|fixed asset/.test(n) && !/accum/.test(n) ? 'capital' : 'other_asset'
}

const DAY = 86_400_000
const shift = (m: string, n: number) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)) - 1 + n, 1)).toISOString().slice(0, 7)
const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]
const usd = (c: number) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`

export function detect(books: Books, evidence?: Evidence): Finding[] {
  const out: Finding[] = []
  const companies = new Map(books.companies.map((c) => [c.id, c]))
  const kinds = new Map(books.companies.map((c) => [c.id, new Map(c.accounts.map((a) => [a.name, accountKind(a)]))]))
  const kind = (e: BookEntry, l: BookLine) => kinds.get(e.company)!.get(l.account)
  const byCompany = new Map(books.companies.map((c) => [c.id, books.entries.filter((e) => e.company === c.id).sort((a, b) => (a.date + a.id < b.date + b.id ? -1 : 1))]))
  const text = (e: BookEntry, l?: BookLine) => [e.name, e.memo, l?.memo].filter(Boolean).join(' | ').toLowerCase()
  const accountOf = (c: BookCompany, k: Kind, prefer?: RegExp) => {
    const xs = c.accounts.filter((a) => accountKind(a) === k)
    return (prefer && xs.find((a) => prefer.test(a.name))) ?? xs[0]
  }
  /** The same party: by record when both sides have one, by name otherwise. */
  const who = (e: BookEntry) => e.party ?? nameKey(e.name ?? '')
  const samePerson = (a: BookEntry, b: BookEntry) => (a.party && b.party ? a.party === b.party : nameKey(a.name ?? '') === nameKey(b.name ?? ''))
  const net = (l: BookLine) => l.debit_cents - l.credit_cents
  const line = (account: string, cents: number): BookLine => ({ account, debit_cents: Math.max(cents, 0), credit_cents: Math.max(-cents, 0) })
  const add = (f: Omit<Finding, 'id' | 'month'> & { month?: string }) => {
    const p = f.proposed
    if (p && (p.lines.reduce((s, l) => s + net(l), 0) !== 0 || p.lines.length < 2)) throw new Error('a proposed entry does not balance')
    const month = f.month ?? monthOf(f.proposed?.date ?? '')
    out.push({ ...f, month, id: `${f.detector}:${f.company}:${f.entries.join('+') || `${month}:${f.subject}`}` })
  }
  /** Moves an amount between two accounts, when both exist. */
  const move = (e: BookEntry, from: string, to: { name: string } | undefined, cents: number, memo: string, missing: string): Pick<Finding, 'proposed' | 'needs'> =>
    to ? { proposed: { company: e.company, date: e.date, memo, lines: [line(to.name, cents), line(from, -cents)] }, needs: null } : { proposed: null, needs: `an account for ${missing}` }

  /** Entries later undone by a mirror entry are not errors any more. */
  const undone = new Set<string>(books.undone)
  for (const es of byCompany.values()) {
    const shape = (e: BookEntry, sign: number) => e.lines.map((l) => `${l.account}:${sign * net(l)}`).sort().join('|')
    const open = new Map<string, BookEntry[]>()
    for (const e of es) {
      if (undone.has(e.id)) continue
      const prior = open.get(shape(e, -1))?.pop()
      if (prior && (/revers|void/i.test(text(e)) || (e.name && nameKey(e.name) === nameKey(prior.name ?? '')))) { undone.add(e.id); undone.add(prior.id); continue }
      const k = shape(e, 1)
      open.set(k, [...(open.get(k) ?? []), e])
    }
  }
  /** The second booking of a duplicated bill, so it cannot stand in for a month that is missing. */
  const copies = new Set<string>()
  const live = (c: string) => byCompany.get(c)!.filter((e) => !undone.has(e.id))

  for (const c of books.companies) {
    const es = live(c.id)
    ownerDistributions(c, es)
    depositsAsIncome(c, es)
    loansInOperatingCosts(c, es)
    capitalWork(c, es)
    duplicates(c, es)
    missingRecurring(c, es)
  }
  affiliates()
  managers()
  // When only the net remittance was booked, that month's rents and costs are all absent for one reason, and
  // a late payment that landed in it is gone too. One finding says so.
  const netted = new Set(out.filter((f) => f.detector === 'manager_disagrees' && f.explanation.startsWith('Only the')).flatMap((f) => [-1, 0, 1].map((n) => `${f.company}|${shift(f.month, n)}|${n}`)))
  const inNetted = (f: Finding) => {
    const income = kinds.get(f.company)!.get(f.subject.split(' / ').pop()!) === 'income'
    return netted.has(`${f.company}|${f.month}|0`) || (income && (netted.has(`${f.company}|${f.month}|-1`) || netted.has(`${f.company}|${f.month}|1`)))
  }
  return out.filter((f) => f.detector !== 'missing_recurring' || !inNetted(f)).sort((a, b) => (a.company + a.month + a.id < b.company + b.month + b.id ? -1 : 1))

  // ── 1. Distributions booked as expense ──────────────────────────────────────────────────────
  function ownerDistributions(c: BookCompany, es: BookEntry[]) {
    const owners = new Set(es.filter((e) => e.name && e.lines.some((l) => kind(e, l) === 'distributions')).map((e) => nameKey(e.name!)))
    for (const e of es) for (const l of e.lines) {
      if (kind(e, l) !== 'operating' || l.debit_cents <= 0) continue
      const t = text(e, l)
      if (/distribution (panel|box|cent(er|re)|board|line|system|list|main)|(power|water|electrical|air|mail) distribution|drawing|draw (request|period|schedule)|construction draw|reimburs|refund/.test(t)) continue
      const says = /\bdistributions?\b|\b(owner|member|partner|investor)s?'?s?\b.{0,20}\b(draw|payout|profits?|payment)\b|\bdraws? (to|for) |return (of|on) capital|profit share|\b(member|partner|owner|investor)s?'?s? dist\b|\b(transfer|payment|sent) to .{2,40}\bpersonal\b/.test(t)
      const owner = !!e.name && owners.has(nameKey(e.name)) && l.debit_cents >= 100_000 && !/invoice|\binv\b|\bfee\b/.test(t)
      if (!says && !owner) continue
      add({ detector: 'distribution_as_expense', company: c.id, month: monthOf(e.date), entries: [e.id], subject: l.account, amount_cents: l.debit_cents, confidence: says ? 0.95 : 0.6,
        explanation: `${usd(l.debit_cents)} in ${l.account} ${says ? 'is described as an owner distribution' : `went to ${e.name}, who receives distributions`}. Distributions reduce equity, not income.`,
        ...move(e, l.account, accountOf(c, 'distributions'), l.debit_cents, 'Reclassify owner distribution', 'member distributions') })
    }
  }

  // ── 2. Security deposits counted as income ──────────────────────────────────────────────────
  function depositsAsIncome(c: BookCompany, es: BookEntry[]) {
    const leases = evidence?.papers.filter((p) => p.company === c.id).flatMap((p) => p.facts).flatMap((f) => (f.type === 'lease_deposit' ? [f] : [])) ?? []
    for (const e of es) for (const l of e.lines) {
      if (kind(e, l) !== 'income' || l.credit_cents <= 0) continue
      const t = text(e, l)
      if (/forfeit|appl(y|ied)|retain|non-?\s?refundable|interest on|(direct|bank|mobile|remote|online|counter|atm|ach) deposit|utility deposit|deposit slip|\bkept\b|not (returned|refunded)|damages/.test(t)) continue
      const says = /(security|damage|sec\.?|refundable|move-?in|pet|key)\s+dep(osit|\b)|\bsd\b.{0,12}\b(ste|suite|unit|tenant)\b/.test(t)
      const maybe = /\bdeposit\b/.test(t) && /tenant|lease|suite|\bste\b|unit/.test(t)
      const lease = leases.find((f) => f.amount_cents === l.credit_cents && named(f.tenant, t) && daysApart(f.date, e.date) <= 60)
      const usual = es.filter((x) => x !== e && x.name && e.name && samePerson(x, e) && x.lines.some((y) => y.account === l.account && y.credit_cents === l.credit_cents)).length
      if (!says && !maybe && !(lease && usual < 2)) continue
      add({ detector: 'deposit_as_income', company: c.id, month: monthOf(e.date), entries: [e.id], subject: l.account, amount_cents: l.credit_cents, confidence: says ? 0.95 : 0.65,
        explanation: `${usd(l.credit_cents)} in ${l.account} ${says || maybe ? 'is described as a deposit' : 'equals the security deposit in the lease'}. A deposit is owed back to the tenant until it is applied or forfeited.`,
        ...move(e, l.account, accountOf(c, 'deposits'), -l.credit_cents, 'Reclassify security deposit', 'security deposits held') })
    }
  }

  // ── 3. Loan interest or principal inside operating costs ────────────────────────────────────
  function loansInOperatingCosts(c: BookCompany, es: BookEntry[]) {
    const setup = evidence?.companies.find((x) => x.id === c.id)
    const lenders = new Set([...(setup?.loans.map((l) => nameKey(l.lender)) ?? []),
      ...es.filter((e) => e.name && e.lines.some((l) => kind(e, l) === 'loan' && l.debit_cents > 0)).map((e) => nameKey(e.name!))])
    const statements = (evidence?.papers ?? []).filter((p) => p.company === c.id && p.kind === 'loan_statement').flatMap((p) => p.facts.flatMap((f) => (f.type === 'loan_payment' ? [{ f, loan: setup?.loans.find((l) => l.key === p.subject) }] : [])))
    for (const e of es) for (const l of e.lines) {
      if (kind(e, l) !== 'operating' || l.debit_cents <= 0) continue
      const t = text(e, l)
      if (/\bfees?\b|\bcharges?\b|analysis|appraisal|inspection|penalt|late interest|interest on (late|delinquent|tax)|\btax(es)?\b|\btitle\b|loan(ed|er)\b|principal (engineer|architect|broker|contact)|statement copy/.test(t)) continue
      const says = /\b(mortgage|mtg|debt service|loan (payment|pmt|interest|principal)|principal|p ?& ?i|note payment|interest (on|expense|payment|portion|pmt)|(monthly|term) loan)\b/.test(t)
      const lender = !!e.name && lenders.has(nameKey(e.name))
      if (!says && !lender) continue
      const near = statements.filter((s) => daysApart(s.f.date, e.date) <= 12 && s.loan)
      const hit = near.find((s) => [s.f.total_cents, s.f.interest_cents, s.f.principal_cents].includes(l.debit_cents))
      const interest = accountOf(c, 'interest', /loan|mortgage/i)
      const loan = hit?.loan?.principal_account ?? accountOf(c, 'loan')?.name
      let fix: Pick<Finding, 'proposed' | 'needs'> = { proposed: null, needs: 'the loan statement, to split the payment into principal, interest and escrow' }
      if (hit && interest) {
        const f = hit.f
        const parts = l.debit_cents === f.total_cents ? [[loan!, f.principal_cents], [interest.name, f.interest_cents], [hit.loan!.escrow_account ?? '', f.escrow_cents], [setup?.roles.loan_fees ?? '', f.fees_cents]] as const
          : l.debit_cents === f.interest_cents ? [[interest.name, f.interest_cents]] as const : [[loan!, f.principal_cents]] as const
        const lines = parts.filter(([, n]) => n > 0)
        if (lines.every(([a]) => a)) fix = { proposed: { company: c.id, date: e.date, memo: 'Reclassify loan payment per loan statement', lines: [...lines.map(([a, n]) => line(a, n)), line(l.account, -l.debit_cents)] }, needs: null }
      } else if (/interest/.test(t) && !/principal/.test(t)) fix = move(e, l.account, interest, l.debit_cents, 'Reclassify loan interest', 'loan interest')
      else if (/principal/.test(t) && !/interest/.test(t)) fix = move(e, l.account, loan ? { name: loan } : undefined, l.debit_cents, 'Reclassify loan principal', 'the loan')
      add({ detector: 'loan_in_operating_costs', company: c.id, month: monthOf(e.date), entries: [e.id], subject: l.account, amount_cents: l.debit_cents, confidence: hit ? 0.97 : says ? 0.85 : 0.7,
        explanation: `${usd(l.debit_cents)} in ${l.account} ${hit ? 'matches the loan statement' : says ? 'is described as a loan payment' : `went to ${e.name}, the lender`}. Interest belongs below operating costs and principal reduces the loan.`, ...fix })
    }
  }

  // ── 4. Capital work expensed ────────────────────────────────────────────────────────────────
  function capitalWork(c: BookCompany, es: BookEntry[]) {
    const object = /\b(roof(ing)?|re-?roof(ed|ing)?|hvac|rtus?|truck court|demising|tenant improvements?|ti work|rooftop|furnace|condenser|parking|pav(ing|ement)|asphalt|concrete|electrical|switchgear|panel|plumbing|water heater|boiler|dock|overhead doors?|sprinkler|fire (alarm|system)|windows?|storefront|sewer|lighting|fenc(e|ing)|office|suite|restrooms?|build-?out|leveler|insulation|skylights?)\b/
    const work = /\b(new|replac(e|ed|ing|ement)|install(ed|ing|ation)?|build-?out|repav(e|ed|ing)|resurfac\w*|renovat\w*|remodel\w*|retrofit\w*|upgrad\w*|construct(ed|ion)?|tear-?off|re-?roof\w*|overlay|conver(t|sion)\w*|swap(ped)? out|mill and pave|furnish(ed)? and (set|install(ed)?)|ti work|tenant improvements?)\b/
    const upkeep = /\b(inspect\w*|patch\w*|clean\w*|maint\w*|service (call|contract|agreement|visit)|tune|filters?|snow|lamps?|bulbs?|belts?|leas(e|ing) commission|commission|study|sealcoat\w*|restrip\w*|plan|annual|monthly|quarterly|preventive|warranty|permit renewal|new (lease|tenant|year))\b/
    const small: { e: BookEntry; l: BookLine; what: string }[] = []
    for (const e of es) for (const l of e.lines) {
      if (kind(e, l) !== 'operating' || l.debit_cents <= 0) continue
      const t = text(e, l).replace((e.name ?? '').toLowerCase(), '')
      const m = object.exec(t)
      if (!m || !work.test(t) || upkeep.test(t)) continue
      if (l.debit_cents < c.capitalize_over_cents) { small.push({ e, l, what: m[1] }); continue }
      report([{ e, l }], 0.85, `${usd(l.debit_cents)} in ${l.account} reads as new or replaced work, at or above this company's ${usd(c.capitalize_over_cents)} limit.`)
    }
    const groups = new Map<string, typeof small>()
    for (const s of small) if (s.e.name) { const k = `${who(s.e)}|${/\b\d+ of (\d+)\b/.exec(text(s.e, s.l))?.[0].replace(/^\d+ /, '') ?? s.what}`; groups.set(k, [...(groups.get(k) ?? []), s]) }
    // "2 of 3" says which bills belong together better than the words around it do.
    // One vendor can do several jobs: a pause of more than 60 days, or a new "1 of 3", starts another.
    const jobs = [...groups.values()].flatMap((g) => g.reduce<(typeof small)[]>((js, s) => {
      const job = js[js.length - 1]
      if (job && daysApart(job[job.length - 1].e.date, s.e.date) <= 60 && !/\b(1 of \d+|payment 1|phase (1|one|i))\b/.test(text(s.e, s.l))) job.push(s)
      else js.push([s])
      return js
    }, []))
    for (const run of jobs) {
      const sum = run.reduce((n, s) => n + s.l.debit_cents, 0)
      const oneJob = run.every((s) => /progress|phase|draw|deposit|final|balance|\d+ of \d+|payment \d/.test(text(s.e, s.l)))
      if (run.length > 1 && oneJob && sum >= c.capitalize_over_cents) report(run, 0.75, `${run.length} payments to ${run[0].e.name} for one job add up to ${usd(sum)}, above this company's ${usd(c.capitalize_over_cents)} limit.`)
    }
    function report(items: { e: BookEntry; l: BookLine }[], confidence: number, why: string) {
      const to = accountOf(c, 'capital', /improv/i)
      const last = items[items.length - 1].e
      const sum = items.reduce((n, s) => n + s.l.debit_cents, 0)
      add({ detector: 'capital_work_expensed', company: c.id, month: monthOf(items[0].e.date), entries: items.map((s) => s.e.id), subject: items[0].l.account, amount_cents: sum, confidence,
        explanation: `${why} Work that lasts for years is an asset, depreciated over its life.`,
        proposed: to ? { company: c.id, date: last.date, memo: 'Capitalize work booked as expense', lines: [line(to.name, sum), ...items.map((s) => line(s.l.account, -s.l.debit_cents))] } : null,
        needs: to ? null : 'an account for building improvements' })
    }
  }

  // ── 5. One bill booked twice ────────────────────────────────────────────────────────────────
  function duplicates(c: BookCompany, es: BookEntry[]) {
    type Cost = { e: BookEntry; cents: number; from: 'payable' | 'cash'; inv: string }
    const invoice = (e: BookEntry) => {
      const m = /\b(?:inv(?:oice)?\.?)\s*(?:no\.?|number|#)?\s*([a-z]*-?\d[\w-]*)/i.exec([e.memo, ...e.lines.map((l) => l.memo ?? '')].join(' '))
      return m ? invoiceKey(m[1]) : /bill/i.test(e.type ?? '') && !/pmt|payment/i.test(e.type ?? '') && e.num ? invoiceKey(e.num) : ''
    }
    const costs = new Map<number, Cost[]>()
    for (const e of es) {
      const debits = e.lines.filter((l) => l.debit_cents > 0)
      if (!e.name || !debits.length || !debits.every((l) => ['operating', 'capital', 'other_asset'].includes(kind(e, l)!))) continue
      const credits = e.lines.filter((l) => l.credit_cents > 0)
      if (!credits.every((l) => ['payable', 'cash'].includes(kind(e, l)!) || /escrow/i.test(l.account))) continue
      const cents = debits.reduce((s, l) => s + l.debit_cents, 0)
      costs.set(cents, [...(costs.get(cents) ?? []), { e, cents, from: credits.some((l) => kind(e, l) === 'payable') ? 'payable' : 'cash', inv: invoice(e) }])
    }
    const payments = es.filter((e) => e.name && e.lines.some((l) => kind(e, l) === 'payable' && l.debit_cents > 0) && e.lines.some((l) => kind(e, l) === 'cash' && l.credit_cents > 0))
    for (const all of costs.values()) {
      const flagged = new Set<Cost>()
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
        const [a, b] = [all[i], all[j]]
        if (flagged.has(b) || flagged.has(a) || (a.e.fromBills && b.e.fromBills)) continue
        if (!samePerson(a.e, b.e) && ((a.e.party && b.e.party) || !(named(a.e.name!, b.e.name!) || named(b.e.name!, a.e.name!)))) continue
        const gap = daysApart(a.e.date, b.e.date)
        const family = all.filter((x) => samePerson(x.e, a.e))
        const often = family.filter((x) => daysApart(x.e.date, b.e.date) <= 21).length >= 3 // a weekly service
        // A monthly payment made late lands next to the following one; the month before it is then empty.
        const paidIn = new Set(family.map((x) => monthOf(x.e.date)))
        const catchUp = paidIn.size >= 4 && [-1, 1].some((k) => { const m = shift(monthOf(a.e.date), k); return !paidIn.has(m) && m >= c.from && m <= c.through })
        const same = a.e.memo.trim().toLowerCase() === b.e.memo.trim().toLowerCase()
        let confidence = 0
        let why = ''
        if (a.inv && b.inv) { if (a.inv === b.inv && gap <= 400) { confidence = 0.97; why = `the same invoice number` } }
        else if (a.from !== b.from && gap <= 75) {
          // A bill still unpaid while a check to the same vendor for the same amount went to expense.
          const bill = a.from === 'payable' ? a : b
          const check = bill === a ? b : a
          const bills = family.filter((x) => x.from === 'payable').length
          const paid = payments.filter((p) => samePerson(p, bill.e) && p.lines.some((l) => kind(p, l) === 'payable' && l.debit_cents === bill.cents)).length
          if (check.e.date >= bill.e.date && paid < bills) { confidence = 0.8; why = 'a bill left unpaid and a separate check booked to expense' }
        } else if (gap <= 10 && same && !often && !catchUp && a.e.memo.trim()) { confidence = 0.7; why = `the same description ${gap} days apart` }
        if (!confidence) continue
        flagged.add(b)
        copies.add(b.e.id)
        const payable = accountOf(c, 'payable')
        const mixed = a.from !== b.from && payable
        const extra = (a.from === 'cash' ? a : b).e
        const dr = extra.lines.filter((l) => l.debit_cents > 0)
        add({ detector: 'duplicate_bill', company: c.id, month: monthOf(b.e.date), entries: [a.e.id, b.e.id], subject: b.e.name!, amount_cents: b.cents, confidence,
          explanation: `${b.e.name} is booked twice for ${usd(b.cents)}: ${why}.`,
          proposed: { company: c.id, date: mixed ? extra.date : b.e.date, memo: mixed ? 'Apply the check to the open bill' : 'Reverse the second booking',
            lines: mixed ? [line(payable.name, b.cents), ...dr.map((l) => line(l.account, -l.debit_cents))] : b.e.lines.map((l) => line(l.account, -net(l))) },
          needs: a.from === 'cash' && b.from === 'cash' ? 'the bank statement, to see whether the vendor was really paid twice (then it is a refund due, not a reversal)' : null })
      }
    }
  }

  // ── 6. Transfers between companies: one side only, or booked as income or expense ───────────
  function affiliates() {
    type Flow = { e: BookEntry; other: string | null; cash: number; due: number; contra: Kind[]; line: BookLine | undefined }
    const flows = new Map<string, Flow[]>()
    for (const c of books.companies) flows.set(c.id, live(c.id).flatMap((e) => {
      const sum = (k: Kind) => e.lines.filter((l) => kind(e, l) === k).reduce((s, l) => s + net(l), 0)
      const [cash, due] = [sum('cash'), sum('affiliate')]
      if (!cash && !due) return []
      const accounts = e.lines.filter((l) => kind(e, l) === 'affiliate').map((l) => l.account).join(' ')
      const other = e.counterparty ?? books.companies.find((o) => o.id !== c.id && [o.name, ...o.aliases].some((n) => named(n, `${text(e)} ${e.lines.map((l) => l.memo ?? '').join(' ')} ${accounts}`)))?.id ?? null
      const contra = e.lines.filter((l) => kind(e, l) !== 'cash')
      return [{ e, other, cash, due, contra: contra.map((l) => kind(e, l)!), line: contra[0] }]
    }))
    const used = new Set<string>()
    const pair = (f: Flow, namedOnly: boolean) => (flows.get(f.other!) ?? []).filter((g) => !used.has(g.e.id) && daysApart(g.e.date, f.e.date) <= 7
      && ((f.cash && g.cash === -f.cash) || (f.due && g.due === -f.due)) && (g.other === f.e.company || (!namedOnly && g.other === null)))
      .sort((x, y) => daysApart(x.e.date, f.e.date) - daysApart(y.e.date, f.e.date))[0]
    const charge = (t: string) => /\bfees?\b|\brent\b|reimburs|\binvoice\b|\binv\b|payroll|shared|allocation|services?\b/.test(t)
    const moveWords = (t: string) => /transfer|xfer|advance|\bloan\b|due (to|from)|fund(s|ing)?\b|cover|short/.test(t)
    const all = [...flows.values()].flat().filter((f) => f.other)
    const pairs: [Flow, Flow][] = []
    const single: Flow[] = []
    for (const namedOnly of [true, false]) for (const f of all) {
      if (used.has(f.e.id)) continue
      const g = pair(f, namedOnly)
      if (g) { used.add(f.e.id); used.add(g.e.id); pairs.push([f, g]) } else if (!namedOnly) single.push(f)
    }
    const wrong = (f: Flow) => f.contra.length > 0 && f.contra.every((k) => ['income', 'operating'].includes(k))
    const reclass = (f: Flow, other: string, entries: string[], confidence: number) => {
      const c = companies.get(f.e.company)!
      const cents = Math.abs(f.cash)
      const l = f.line!
      add({ detector: 'affiliate_transfer', company: c.id, month: monthOf(f.e.date), entries, subject: l.account, amount_cents: cents, confidence,
        explanation: `${usd(cents)} ${f.cash > 0 ? 'received from' : 'sent to'} ${companies.get(other)!.name} is booked to ${l.account}. Money moved between companies is owed back; it is not income or expense.`,
        ...move(f.e, l.account, accountOf(c, 'affiliate', f.cash > 0 ? /due to/i : /due from/i), -f.cash, 'Reclassify transfer between companies', 'amounts due between companies') })
    }
    for (const [f, g] of pairs) {
      const [a, b] = [wrong(f), wrong(g)]
      const t = `${text(f.e)} ${text(g.e)}`
      if (a && b && charge(t) && !moveWords(t)) continue
      if (a) reclass(f, g.e.company, [f.e.id, g.e.id], b ? 0.6 : 0.9)
      if (b) reclass(g, f.e.company, [g.e.id, f.e.id], a ? 0.6 : 0.9)
    }
    for (const f of single) {
      const o = companies.get(f.other!)!
      const m = monthOf(f.e.date)
      const isTransfer = f.contra.includes('affiliate') || (wrong(f) && moveWords(text(f.e)) && !charge(text(f.e)))
      // Books that do not cover the date cannot show the other side; say nothing rather than guess.
      if (!isTransfer || m < o.from || monthOf(addDays(f.e.date, 7)) > o.through) continue
      const cash = f.cash !== 0
      const amount = cash ? -f.cash : -f.due
      const due = accountOf(o, 'affiliate', amount > 0 && cash ? /due to/i : /due from/i)
      const bank = accountOf(o, 'cash')
      add({ detector: 'affiliate_transfer', company: f.e.company, month: m, entries: [f.e.id], subject: o.id, amount_cents: Math.abs(amount), confidence: 0.85,
        explanation: `${companies.get(f.e.company)!.name} shows ${usd(Math.abs(amount))} ${amount > 0 ? 'sent to' : 'received from'} ${o.name}, and ${o.name}'s books do not show it.`,
        proposed: cash && due && bank ? { company: o.id, date: f.e.date, memo: `Record transfer with ${companies.get(f.e.company)!.name}`, lines: [line(bank.name, amount), line(due.name, -amount)] } : null,
        needs: `${o.name}'s bank statement, to confirm the other side` })
      if (wrong(f)) reclass(f, o.id, [f.e.id], 0.6)
    }
  }

  // ── 7. A monthly item with a month missing ──────────────────────────────────────────────────
  function missingRecurring(c: BookCompany, es: BookEntry[]) {
    const months = monthRange(c.from, c.through)
    const series = new Map<string, { account: string; name: string; party?: string; hits: { m: string; cents: number; e?: BookEntry }[] }>()
    const hit = (party: string, name: string, account: string, h: { m: string; cents: number; e?: BookEntry }) => {
      const key = `${party}|${account}`
      const s = series.get(key) ?? { account, name, party, hits: [] }
      s.hits.push(h)
      series.set(key, s)
    }
    for (const x of books.items ?? []) if (x.company === c.id) hit(x.party, x.name, x.account, { m: monthOf(x.date), cents: x.cents })
    for (const e of es) if (!copies.has(e.id) && !e.fromBills) for (const l of e.lines) {
      const k = kind(e, l)!
      if (!['operating', 'interest', 'depreciation', 'income'].includes(k)) continue
      if ((k === 'income') === (l.debit_cents > 0)) continue
      const name = e.name || (k === 'depreciation' ? 'schedule' : '')
      if (!name) continue
      hit(e.party ?? nameKey(name), name, l.account, { m: monthOf(e.date), cents: Math.abs(net(l)), e })
    }
    const index = new Map(months.map((m, i) => [m, i]))
    for (const s of series.values()) {
      const count = months.map((m) => s.hits.filter((h) => h.m === m).length)
      const on = [...new Set(s.hits.map((h) => index.get(h.m)).filter((i): i is number => i !== undefined))].sort((a, b) => a - b)
      if (on.length < 6) continue
      const [first, last] = [on[0], on[on.length - 1]]
      const typical = median(on.map((i) => count[i]))
      const amount = median(s.hits.map((h) => h.cents))
      if (on.length / (last - first + 1) < 0.75) continue
      const gaps: { at: number; len: number; tail: boolean }[] = []
      for (let k = 1; k < on.length; k++) if (on[k] - on[k - 1] > 1) gaps.push({ at: on[k - 1] + 1, len: on[k] - on[k - 1] - 1, tail: false })
      if (last === months.length - 2 && on.slice(-6).every((v, i, a) => i === 0 || v === a[i - 1] + 1)) gaps.push({ at: last + 1, len: 1, tail: true })
      for (const g of gaps) {
        if (g.len > 2) continue // stopped and restarted, or seasonal
        // Paid early or late, not missed: the months next to the gap make up the count, even through a run of late ones.
        const sum = (i: number, j: number) => count.slice(Math.max(i, 0), j + 1).reduce((x, y) => x + y, 0)
        if ([1, 2, 3].some((w) => sum(g.at, g.at + g.len - 1 + w) >= typical * (g.len + w)) || sum(g.at - 1, g.at + g.len - 1) >= typical * (g.len + 1)) continue
        for (let i = g.at; i < g.at + g.len; i++) {
          const m = months[i]
          const term = books.active?.get(s.party ?? '')
          if (term && (m < monthOf(term.from) || m > monthOf(term.to))) continue // the lease had not begun, or was over
          // Always made from the bank statement, and that month's is not in yet: the bank check of the close asks for it.
          if (books.banked && !books.banked.has(`${c.id}|${m}`) && s.hits.slice(-3).every((h) => h.e?.fromBank)) continue
          // It is on the bank statement and only waits to be matched.
          if (books.waiting?.some((w) => w.company === c.id && monthOf(w.date) === m && (named(s.name, w.text) || named(w.text, s.name) || s.hits.slice(-3).some((h) => h.cents === Math.abs(w.cents))))) continue
          // Someone else did it that month, or took it over.
          const stand = [...series.values()].some((o) => o !== s && o.account === s.account && o.hits.some((h) => h.m === m && Math.abs(h.cents - amount) <= amount * 0.3)
            && !o.hits.some((h) => h.m === months[i - 1] || h.m === months[i - 2]))
          if (stand) continue
          const model = s.hits.filter((h) => h.m === months[g.at - 1])[0].e
          const steady = s.hits.slice(-Math.max(3, Math.floor(s.hits.length / 2))).every((h) => h.cents === s.hits[s.hits.length - 1].cents)
          const day = !model ? '' : model.date.slice(8) > '28' ? '28' : model.date.slice(8)
          add({ detector: 'missing_recurring', company: c.id, month: m, entries: [], subject: `${s.name} / ${s.account}`, amount_cents: amount, confidence: g.tail ? 0.5 : 0.85,
            explanation: `${s.name} appears in ${s.account} every month but not in ${m}. The usual amount is ${usd(amount)}.`,
            proposed: steady && model ? { company: c.id, date: `${m}-${day}`, memo: `Record the missing ${m} item`, lines: model.lines.map((l) => line(l.account, net(l))) } : null,
            needs: 'the bill or statement for that month' })
        }
      }
    }
  }

  // ── 8. The manager's statement against the books ────────────────────────────────────────────
  function managers() {
    for (const setup of evidence?.companies ?? []) {
      const c = companies.get(setup.id)
      if (!c) continue
      const es = live(c.id)
      // Reports for single properties are read as one statement for the month. Next to a report for all of them, that one is read.
      const byMonth = new Map<string, Paper[]>()
      for (const p of evidence!.papers) if (p.company === c.id && p.kind === 'manager_statement' && p.status === 'readable' && !isControl(p)) { const k = `${p.subject}|${monthOf(p.period_end)}`; byMonth.set(k, [...(byMonth.get(k) ?? []), p]) }
      const statements = [...byMonth.values()].flatMap((ps) => {
        const parts = ps.filter((p) => propertiesOf(p, setup))
        const whole = ps.filter((p) => !parts.includes(p))
        return whole.length || !parts.length ? whole : [{ ...parts[0], amounts: (parts.find((p) => roundingOf(p)) ?? parts[0]).amounts, period_start: parts.map((p) => p.period_start).sort()[0], facts: parts.flatMap((p) => p.facts) }]
      })
      /** Book lines a month's own statement already accounts for; another month cannot claim them. */
      const claimed = new Set<BookLine>()
      for (const p of statements) for (const f of p.facts) if (f.type === 'manager_payment') {
        const account = setup.categories[f.category]
        const hit = es.filter((e) => monthOf(e.date) === monthOf(f.date)).flatMap((e) => e.lines).find((l) => l.account === account && net(l) === f.amount_cents && !claimed.has(l))
        if (hit) claimed.add(hit)
      }
      for (const p of statements) {
        const m = setup.managers.find((x) => x.key === p.subject)
        const month = monthOf(p.period_end)
        if (!m || month < c.from || month > c.through) continue
        const accrual = c.basis === 'accrual'
        const each = roundingOf(p)
        const alike = (a: number, b: number, printed: number[] = [b]) => Math.abs(a - b) <= roundingAllowance(printed, each)
        const charges = p.facts.some((f) => f.type === 'manager_charge')
        // Statement totals per account, debit positive.
        const want = new Map<string, number[]>()
        let remitted = 0
        for (const f of p.facts) {
          if (f.type === 'manager_remittance') { if (f.paid_to !== 'member') remitted += f.amount_cents; continue }
          if (f.type !== 'manager_receipt' && f.type !== 'manager_payment' && f.type !== 'manager_charge') continue
          const account = setup.categories[f.category]
          const t = c.accounts.find((a) => a.name === account)?.type
          if (!account || (t !== 'income' && t !== 'expense')) continue
          if (f.type === 'manager_receipt' ? accrual : f.type === 'manager_charge' ? !accrual : false) continue
          want.set(account, [...(want.get(account) ?? []), f.type === 'manager_payment' ? f.amount_cents : -f.amount_cents])
        }
        if (accrual && !charges) for (const a of [...want.keys()]) if (c.accounts.find((x) => x.name === a)!.type === 'income') want.delete(a)
        const diffs: { account: string; paper: number; booked: number }[] = []
        const touched: string[] = []
        for (const [account, items] of want) {
          const total = items.reduce((s, n) => s + n, 0)
          const near = es.flatMap((e) => e.lines.filter((l) => l.account === account).map((l) => ({ e, l, n: net(l) }))).filter((x) => x.e.date >= addDays(p.period_start, -45) && x.e.date <= addDays(p.period_end, 20))
          const here = near.filter((x) => monthOf(x.e.date) === month)
          const mine = here.filter((x) => named(m.name, text(x.e)))
          const sum = (xs: typeof near) => xs.reduce((s, x) => s + x.n, 0)
          // A report with no payees gives one total, so it is compared with what went through the manager's account.
          const nameless = p.facts.every((f) => f.type !== 'manager_payment' || !f.vendor)
          const through = here.filter((x) => x.e.lines.some((l) => l.account === m.account))
          if (nameless && alike(sum(through), total, items)) continue
          if (alike(sum(here), total, items) || (mine.length && alike(sum(mine), total, items))) continue
          const pool = near.slice()
          let found = 0
          // One total for the month is not one entry: an entry of the same amount does not explain the others beside it.
          const left = nameless && through.length ? items : items.filter((n) => {
            const at = pool.findIndex((x) => alike(x.n, n) && (monthOf(x.e.date) === month)) >= 0 ? pool.findIndex((x) => alike(x.n, n) && monthOf(x.e.date) === month)
              : c.accounts.find((a) => a.name === account)!.type === 'expense' && accrual ? pool.findIndex((x) => alike(x.n, n) && !claimed.has(x.l)) : -1
            if (at < 0) return true
            pool.splice(at, 1); found += n
            return false
          })
          // What the statement states and the books have, and beside it what the books put to this manager and it does not state.
          const beside = pool.filter((x) => mine.includes(x))
          if (!left.length && !beside.length) continue
          const rest = nameless && through.length ? sum(through) : found + sum(beside)
          if (alike(rest, total, items)) continue
          diffs.push({ account, paper: total, booked: rest })
          touched.push(...mine.map((x) => x.e.id))
          // When one entry is the whole difference, say which.
          if (nameless) touched.push(...through.filter((x) => alike(x.n, rest - total, items)).slice(0, 1).map((x) => x.e.id))
        }
        if (!diffs.length) continue
        const income = diffs.find((d) => c.accounts.find((a) => a.name === d.account)!.type === 'income')
        const incomeAccount = income?.account
        // Some reports do not print what was sent. Then it shows in the books: none of the costs, and one receipt from the manager, as income.
        const costs = [...want.keys()].filter((a) => a !== incomeAccount && c.accounts.find((x) => x.name === a)!.type === 'expense')
        const fromManager = remitted || !incomeAccount || costs.length < 2 || p.facts.some((f) => f.type === 'manager_remittance') || !costs.every((a) => diffs.some((d) => d.account === a && d.booked === 0)) ? []
          : es.filter((e) => e.date >= p.period_start && e.date <= addDays(p.period_end, 35) && named(m.name, text(e))).flatMap((e) => e.lines.filter((l) => l.account === incomeAccount && l.credit_cents > 0 && !e.lines.some((x) => x.account === m.account) && e.lines.some((x) => kind(e, x) === 'cash' && x.debit_cents === l.credit_cents)))
        if (fromManager.length === 1) remitted = fromManager[0].credit_cents
        const netted = remitted > 0 && income ? es.find((e) => daysApart(e.date, p.period_end) <= 35 && e.lines.some((l) => l.account === income.account && alike(l.credit_cents, remitted)) && e.lines.some((l) => kind(e, l) === 'cash' && alike(l.debit_cents, remitted))) : undefined
        const lines = diffs.map((d) => line(d.account, d.paper - (netted && d === income ? -remitted : d.booked)))
        const off = lines.reduce((s, l) => s + net(l), 0)
        const other = accrual && diffs.every((d) => c.accounts.find((a) => a.name === d.account)!.type === 'income') ? setup.roles.receivable : m.account
        const amount = diffs.reduce((s, d) => s + Math.abs(d.paper - (netted && d === income ? -remitted : d.booked)), 0)
        add({ detector: 'manager_disagrees', company: c.id, month, entries: [...new Set(netted ? [netted.id] : touched)], subject: m.key, amount_cents: amount, confidence: netted ? 0.95 : 0.8,
          explanation: netted
            ? `Only the ${usd(remitted)} remitted by ${m.name} was booked, as income. The statement shows the rents collected and the costs paid behind it.`
            : `${m.name}'s ${month} statement and the books differ: ${diffs.map((d) => `${d.account} ${usd(Math.abs(d.paper))} on the statement, ${usd(Math.abs(d.booked))} in the books`).join('; ')}.`,
          // An entry is never written from rounded amounts.
          proposed: !each && other && lines.filter((l) => net(l)).length && !(off === 0 && lines.length < 2) ? { company: c.id, date: p.period_end, memo: `Agree the books to ${m.name}'s ${month} statement`, lines: [...lines.filter((l) => net(l)), ...(off ? [line(other, -off)] : [])] } : null,
          needs: each ? 'the same report with cents' : null })
      }
    }
  }
}
