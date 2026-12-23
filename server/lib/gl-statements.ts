// Financial statements from the native ledger: balance sheet, income statement (with comparisons
// and by month), statement of cash flows (indirect), trial balance and account detail, for one
// company or several side by side. FINANCIAL-DECISION CODE (refute-gated). Read-only and pure: the
// routes (server/routes/gl-reports.ts) load the ledger, this file turns it into statements.
//
// Conventions (QuickBooks Desktop, calendar fiscal year):
//   * No year-end closing entry. As of any date, income and expense from earlier years are added to
//     retained earnings and the current year's are shown as "Net income" in equity.
//   * An imported opening balance is a QuickBooks trial balance, so it carries income and expense
//     from January 1 to its date as one amount. A period that would split that amount, or that
//     falls before it, is "not available" (null), never zero and never a guess.
//   * Integer cents, debit-positive inside; each section states which side it shows as positive.
//   * Every statement carries checks. If one fails the rows are withheld (ok: false, rows: []).

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense'
export type Basis = 'accrual' | 'cash'
export interface StEntity { id: string; name: string; accounting_basis: Basis; ledger_start_date: string | null }
export interface StAccount { id: string; entity_id: string; number: string | null; qb_name: string; account_type: AccountType; qb_account_type: string | null }
/** Debits and credits of one account over [start, end]; netByAccount throws if one crosses a period it adds up. */
export interface Bucket { account_id: string; start: string; end: string; debit_cents: number; credit_cents: number }
export interface Book {
  entity: StEntity
  accounts: StAccount[]
  /** gl_account_roles and the tenant-side gl_ar_accounts roles, role to account id. */
  roles: Partial<Record<string, string>>
  /** Date of the live (not reversed) opening balance. */
  openingDate: string | null
  buckets: Bucket[]
}

export type ColumnStatus = 'ok' | 'opening' | 'unavailable'
export interface Column {
  key: string
  label: string
  sub: string | null
  kind: 'money' | 'percent'
  status: ColumnStatus
  note: string | null
  from: string | null
  to: string | null
  entity_id: string | null
}
export type RowKind = 'heading' | 'group' | 'account' | 'subtotal' | 'total' | 'grand'
export interface Row {
  id: string
  kind: RowKind
  label: string
  depth: number
  /** Cents (basis points in a percent column); null = blank or not available. */
  values: (number | null)[]
  accounts: { entity_id: string; account_id: string }[]
}
export interface Check { id: string; label: string; ok: boolean; items: { column: string; left_cents: number; right_cents: number }[] }
export interface Treatment { account: string; companies: string[]; shown_as: string; reason: string; review: boolean }
export interface Statement {
  kind: 'balance_sheet' | 'income_statement' | 'income_statement_months' | 'cash_flow' | 'trial_balance'
  title: string
  period: string
  basis: Basis | 'mixed'
  basis_label: string
  companies: { id: string; name: string; basis: Basis }[]
  ok: boolean
  columns: Column[]
  rows: Row[]
  checks: Check[]
  problems: string[]
  warnings: string[]
  treatments: Treatment[]
}

// ── Dates ────────────────────────────────────────────────────────────────────────────────────────
export const LEDGER_EPOCH = '2000-01-01'
const utc = (iso: string) => new Date(`${iso}T00:00:00Z`)
const iso = (d: Date) => d.toISOString().slice(0, 10)
export function addDays(date: string, n: number): string {
  const d = utc(date)
  d.setUTCDate(d.getUTCDate() + n)
  return iso(d)
}
export const yearStart = (date: string) => `${date.slice(0, 4)}-01-01`
export const monthStart = (date: string) => `${date.slice(0, 7)}-01`
export function addMonths(firstOfMonth: string, n: number): string {
  return iso(new Date(Date.UTC(Number(firstOfMonth.slice(0, 4)), Number(firstOfMonth.slice(5, 7)) - 1 + n, 1)))
}
export const monthEnd = (date: string) => addDays(addMonths(monthStart(date), 1), -1)
const isMonthEnd = (date: string) => monthEnd(date) === date

function sameDayLastYear(date: string): string {
  const y = Number(date.slice(0, 4)) - 1
  const month = `${y}${date.slice(4, 7)}-01`
  if (isMonthEnd(date)) return monthEnd(month)
  return `${y}${date.slice(4)}`
}
/** The same range one year earlier; a month-end stays a month-end (Feb 28 vs Feb 29). */
export const priorYear = (from: string, to: string) => ({ from: from.endsWith('-02-29') ? `${Number(from.slice(0, 4)) - 1}-02-28` : `${Number(from.slice(0, 4)) - 1}${from.slice(4)}`, to: sameDayLastYear(to) })
/** The range of equal length just before: whole months step by months, anything else by days. */
export function priorPeriod(from: string, to: string): { from: string; to: string } {
  const end = addDays(from, -1)
  if (from.endsWith('-01') && isMonthEnd(to)) {
    const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1
    return { from: addMonths(from, -months), to: end }
  }
  const days = Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000)
  return { from: addDays(end, -days), to: end }
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const longDate = (d: string) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`
export function rangeLabel(from: string, to: string): string {
  if (from === to) return longDate(from)
  if (from.endsWith('-01') && to === monthEnd(from)) return `${MON[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`
  if (from.endsWith('-01-01') && to === `${from.slice(0, 4)}-12-31`) return from.slice(0, 4)
  return `${from.slice(0, 4) === to.slice(0, 4) ? longDate(from).replace(/, \d{4}$/, '') : longDate(from)} to ${longDate(to)}`
}

// ── Cents ────────────────────────────────────────────────────────────────────────────────────────
function safe(n: number): number {
  if (!Number.isSafeInteger(n)) throw new Error('statement amount is not a whole number of cents')
  return n + 0 // never -0
}
/** A database BIGINT (number or string) as non-negative integer cents; throws on anything else. */
export function readCents(v: unknown): number {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error(`bad cents value: ${String(v)}`)
  return n
}
const sum = (ns: Iterable<number>) => { let t = 0; for (const n of ns) t = safe(t + n); return t }
export function dollars(cents: number): string {
  const a = Math.abs(cents)
  return `${cents < 0 ? '-' : ''}$${Math.floor(a / 100).toLocaleString('en-US')}.${String(a % 100).padStart(2, '0')}`
}

// ── Reading a book ───────────────────────────────────────────────────────────────────────────────
/** Net debit cents per account over [from, to]. Throws if a bucket crosses either end. */
export function netByAccount(book: Book, from: string, to: string): Map<string, number> {
  const out = new Map<string, number>()
  const known = new Set(book.accounts.map((a) => a.id))
  for (const b of book.buckets) {
    if (!known.has(b.account_id)) throw new Error(`activity on account ${b.account_id} outside the chart`)
    if (b.end < from || b.start > to) continue
    if (b.start < from || b.end > to) throw new Error(`bucket ${b.start}..${b.end} crosses ${from}..${to}`)
    out.set(b.account_id, safe((out.get(b.account_id) ?? 0) + b.debit_cents - b.credit_cents))
  }
  return out
}
const isPl = (a: StAccount) => a.account_type === 'income' || a.account_type === 'expense'

export interface Balances {
  /** Net debit per account as of the date: balance-sheet accounts for all time, income and expense for the year to date. */
  net: Map<string, number>
  /** Income less expense of all earlier years (credit-positive): belongs in retained earnings. */
  priorEarnings: number
  /** Income less expense, January 1 to the date (credit-positive). */
  netIncome: number
}
export function balancesAt(book: Book, asOf: string): Balances {
  const jan1 = yearStart(asOf)
  const all = netByAccount(book, LEDGER_EPOCH, addDays(jan1, -1))
  const ytd = netByAccount(book, jan1, asOf)
  const net = new Map<string, number>()
  let priorEarnings = 0
  let netIncome = 0
  for (const a of book.accounts) {
    const before = all.get(a.id) ?? 0
    const now = ytd.get(a.id) ?? 0
    if (isPl(a)) {
      priorEarnings = safe(priorEarnings - before)
      netIncome = safe(netIncome - now)
      net.set(a.id, now)
    } else net.set(a.id, safe(before + now))
  }
  return { net, priorEarnings, netIncome }
}

const leaf = (name: string) => name.slice(name.lastIndexOf(':') + 1).trim()
/** The account prior-year earnings roll into: the chosen role, else the one account named Retained Earnings. */
export function retainedEarningsAccount(book: Book): StAccount | null {
  const role = book.accounts.find((a) => a.id === book.roles.retained_earnings)
  if (role) return role
  const named = book.accounts.filter((a) => a.account_type === 'equity' && /^retained earnings$/i.test(leaf(a.qb_name)))
  return named.length === 1 ? named[0] : null
}

// ── What a date or range can show ────────────────────────────────────────────────────────────────
interface Cover { status: ColumnStatus; note: string | null }
const started = (b: Book) => b.openingDate !== null || b.entity.ledger_start_date !== null || b.buckets.length > 0
const noLedger = (b: Book): Cover => ({ status: 'unavailable', note: `${b.entity.name} has no opening balance and no entries for this period.` })
const before = (b: Book, start: string): Cover => ({ status: 'unavailable', note: `${b.entity.name}'s ledger starts ${longDate(start)}; earlier figures are in QuickBooks.` })

export function coverAsOf(b: Book, asOf: string): Cover {
  if (!started(b)) return noLedger(b)
  if (b.openingDate) {
    if (asOf < b.openingDate) return before(b, addDays(b.openingDate, 1))
  } else if (b.entity.ledger_start_date && asOf < b.entity.ledger_start_date) return before(b, b.entity.ledger_start_date)
  return { status: 'ok', note: null }
}
export function coverRange(b: Book, from: string, to: string): Cover {
  const base = coverAsOf(b, to)
  if (base.status !== 'ok') return base
  const d = b.openingDate
  if (!d || from > d) return base
  if (from === yearStart(d)) return { status: 'opening', note: `${b.entity.name}: ${rangeLabel(from, d)} comes from the QuickBooks opening balance as one amount.` }
  const s = longDate(addDays(d, 1))
  return { status: 'unavailable', note: from < yearStart(d)
    ? `${b.entity.name}'s ledger has nothing before ${longDate(yearStart(d))}. Start the period on ${longDate(yearStart(d))} or later.`
    : `${b.entity.name}'s opening balance holds ${rangeLabel(yearStart(d), d)} as one amount, which cannot be split. Start the period on ${longDate(yearStart(d))} or on ${s} or later.` }
}
/** One month of a by-month statement: the month holding the opening balance shows its year-to-date amount, labelled. */
function coverMonth(b: Book, from: string, to: string): Cover {
  const d = b.openingDate
  if (d && from <= d && d <= to) {
    return { status: 'opening', note: `${b.entity.name}: ${rangeLabel(from, to)} shows ${rangeLabel(yearStart(d), d)} as one amount, from the QuickBooks opening balance.` }
  }
  return coverRange(b, from, to)
}
/** Cash flows need a balance the day before the range starts. */
export function coverFlow(b: Book, from: string, to: string): Cover {
  const base = coverAsOf(b, to)
  if (base.status !== 'ok') return base
  const start = b.openingDate ? addDays(b.openingDate, 1) : null
  if (start && from < start) return { status: 'unavailable', note: `${b.entity.name}'s first starting balance is ${longDate(addDays(start, -1))}. Start the cash flow on ${longDate(start)} or later.` }
  return base
}
function bookWarnings(books: Book[]): string[] {
  const names = books.filter((b) => started(b) && !b.openingDate).map((b) => b.entity.name)
  return names.length ? [`No opening balance for ${names.join(', ')}. The figures show only what has been entered since the ledger began, which is right only for a new company.`] : []
}

// ── How accounts are treated ─────────────────────────────────────────────────────────────────────
export interface Placed { section: string; reason: string; review: boolean }
const QB_SECTION: Record<string, string> = {
  BANK: 'bank', AR: 'receivable', OCASSET: 'other_current_asset', FIXASSET: 'fixed_asset', OASSET: 'other_asset',
  AP: 'payable', CCARD: 'credit_card', OCLIAB: 'other_current_liability', LTLIAB: 'long_term_liability',
}
const CASH_NAME = /\b(checking|savings|money market|petty cash)\b/i
/** Balance sheet section. QuickBooks type decides; without one, an assigned role, then a plain cash name. */
export function placeBalanceSheet(a: StAccount, roles: Book['roles']): Placed {
  if (a.account_type === 'equity') return { section: 'equity', reason: 'Equity account', review: false }
  if (a.qb_account_type && QB_SECTION[a.qb_account_type]) return { section: QB_SECTION[a.qb_account_type], reason: 'QuickBooks account type', review: false }
  const by = (section: string, reason: string, review = false): Placed => ({ section, reason, review })
  if (a.account_type === 'asset') {
    if (roles.ar === a.id) return by('receivable', 'Chosen as the receivables account')
    if (isUndeposited(a, roles)) return by('other_current_asset', 'Undeposited funds')
    if (CASH_NAME.test(leaf(a.qb_name))) return by('bank', 'No QuickBooks type; the name says it is a bank account', true)
    return by('untyped_asset', 'No QuickBooks account type', true)
  }
  if (roles.accounts_payable === a.id) return by('payable', 'Chosen as the payables account')
  if (roles.deposits_held === a.id || roles.prepaid_rent === a.id) return by('other_current_liability', 'Chosen as the tenant deposit or prepaid rent account')
  return by('untyped_liability', 'No QuickBooks account type', true)
}
function isUndeposited(a: StAccount, roles: Book['roles']): boolean {
  return a.account_type === 'asset' && (roles.undeposited_funds === a.id || /^undeposited funds$/i.test(leaf(a.qb_name)))
}
/** Cash on the cash-flow statement: bank accounts plus undeposited funds. Believed to match QuickBooks; not yet confirmed against a real QuickBooks cash flow report. */
export function isCash(a: StAccount, roles: Book['roles']): boolean {
  return a.account_type === 'asset' && (isUndeposited(a, roles) || placeBalanceSheet(a, roles).section === 'bank')
}

const RX = {
  depreciation: /\bdepreciation\b/i,
  amortization: /\bamortization\b/i,
  interest: /\binterest\b|\b(loan|financing|mortgage) (fees?|costs?|expenses?)\b|\bdebt service\b/i,
  /** Costs that belong in net operating income, or words that show an account mixes them with interest. */
  operatingCost: /\b(insurance|repairs?|maintenance|utilit(y|ies)|management|landscap\w*|janitorial|penalt(y|ies)|tax(es)?)\b/i,
  operatingIncome: /\b(rents?|cam|reimburse\w*|recover(y|ies)|fees?|parking|storage)\b/i,
  incomeTax: /\bincome tax(es)?\b/i,
  capital: /\bcapital (improvement|expenditure|expense|project|item|reserve)s?\b|\bcap ?ex\b|\b(tenant|building) improvements?\b|\bleasing commissions?\b/i,
  // Never bare "distribution" inside a longer name: a building can be a distribution center.
  sale: /\b(gain|loss)(es)?\b.*\b(sales?|sold|dispos\w*)\b|\b(sales?|dispos\w*)\b.*\b(gain|loss)(es)?\b/i,
  owner: /\b(owner|member|partner|shareholder)s?['’]?s? (distribution|draw)s?\b|(^|:)\s*(distributions?|draws?)\s*(:|$)/i,
  maybeNotOperating: /\b(replacements?|improvements?|commissions?|asset management|roof|repav\w*|legal settlement|mortgages?|loans?|principal|notes? payable|financing|lender|franchise tax)\b/i,
  maybeNotRent: /\b(gain|proceeds|settlement|forgiveness|sale of)\b/i,
}
/** The name mentions interest together with an operating word: in the account's own name, or else in a parent's. */
const mixedInterest = (name: string, rx: RegExp, operating: RegExp) => operating.test(rx.test(leaf(name)) ? leaf(name) : name)
/** Income statement section. Anything not clearly below the line stays in operating, and doubtful names are marked for review. */
export function placeIncome(a: StAccount, roles: Book['roles']): Placed {
  const n = a.qb_name
  const by = (section: string, reason: string, review = false): Placed => ({ section, reason, review })
  if (a.account_type === 'income') {
    if (roles.interest_income === a.id) return by('interest_income', 'Chosen as the interest income account')
    const interest = /\binterest\b/i
    let mixed = false
    if (interest.test(n) && !/\b(late|tenant)\b/i.test(n)) {
      mixed = mixedInterest(n, interest, RX.operatingIncome)
      if (!mixed) return by('interest_income', 'Name mentions interest')
    }
    if (a.qb_account_type === 'EXINC') return by('other_income', 'QuickBooks type Other Income')
    return by('operating_income', a.qb_account_type ? 'QuickBooks type Income' : 'Income account', mixed || RX.maybeNotRent.test(n))
  }
  if (RX.depreciation.test(n)) return by('depreciation', 'Name says depreciation')
  if (RX.amortization.test(n)) return by('amortization', 'Name says amortization')
  const mixed = RX.interest.test(n) && mixedInterest(n, RX.interest, RX.operatingCost)
  // Debt service usually includes principal, which is not an expense at all.
  if (RX.interest.test(n) && !mixed) return by('interest_expense', 'Name mentions interest or loan costs', /\bdebt service\b/i.test(n))
  if (RX.incomeTax.test(n)) return by('income_tax', 'Name says income tax')
  if (RX.owner.test(n)) return by('owner_distributions', 'Name says owner distributions, booked as an expense', true)
  if (RX.capital.test(n)) return by('capital_items', 'Name says a capital item', true)
  if (a.qb_account_type === 'EXEXP') return by('other_expense', 'QuickBooks type Other Expense', mixed)
  if (a.qb_account_type === 'COGS') return by('cost_of_sales', 'QuickBooks type Cost of Goods Sold', mixed)
  return by('operating_expense', a.qb_account_type ? 'QuickBooks type Expense' : 'Expense account', mixed || RX.maybeNotOperating.test(n))
}

const CONTRA = /\baccum(ulated|\.)? ?(depreciation|deprec|dep|amortization|amort)\b/i
const LOAN = /\b(loans?|mortgages?|notes? payable|line of credit|loc)\b/i
const LENT = /\b(loans?|notes?) receivable\b|\bloans? to\b/i
const ESCROW = /\b(escrows?|impounds?|reserves?|restricted)\b/i
const DEPOSIT = /\b(security|tenant) deposits?\b/i
/** Cash-flow section of a balance sheet account that is not cash. */
export function placeCashFlow(a: StAccount, roles: Book['roles'], affiliate: 'from' | 'to' | null): Placed {
  const by = (section: string, reason: string, review = false): Placed => ({ section, reason, review })
  if (affiliate === 'from') return by('investing', 'Advances to affiliated companies')
  if (affiliate === 'to') return by('financing', 'Advances from affiliated companies')
  if (a.account_type === 'equity') return by('financing', 'Equity account')
  if (CONTRA.test(a.qb_name)) return by('contra', 'Accumulated depreciation or amortization')
  const s = placeBalanceSheet(a, roles).section
  if (a.account_type === 'asset') {
    if (s !== 'receivable' && LENT.test(a.qb_name)) return by('investing', 'Name says it is a loan to someone', true)
    // GAAP counts restricted cash as cash (ASU 2016-18); QuickBooks goes by the account type.
    if (ESCROW.test(a.qb_name)) return by(s === 'fixed_asset' || s === 'other_asset' ? 'investing' : 'working_capital', 'Escrow or reserve that is not a bank account; GAAP counts restricted cash as cash', true)
    if (s === 'fixed_asset' || s === 'other_asset') return by('investing', 'Fixed or other long-term asset')
    return by('working_capital', s === 'untyped_asset' ? 'No QuickBooks account type; treated as operating' : 'Current asset', s === 'untyped_asset')
  }
  if (roles.deposits_held === a.id || DEPOSIT.test(a.qb_name)) return by('working_capital', 'Tenant deposits')
  if (s === 'long_term_liability') return by('financing', 'Long-term liability')
  if ((s === 'other_current_liability' || s === 'untyped_liability') && LOAN.test(a.qb_name)) return by('financing', 'Name says it is a loan', true)
  return by('working_capital', s === 'untyped_liability' ? 'No QuickBooks account type; treated as operating' : 'Current liability', s === 'untyped_liability')
}

/** due_from / due_to affiliates: the role's account and its subaccounts. */
function affiliateSide(book: Book): (a: StAccount) => 'from' | 'to' | null {
  const name = (role: string) => book.accounts.find((a) => a.id === book.roles[role])?.qb_name
  const from = name('due_from_affiliates')
  const to = name('due_to_affiliates')
  const under = (a: StAccount, p: string | undefined) => p !== undefined && (a.qb_name === p || a.qb_name.startsWith(`${p}:`))
  return (a) => (a.account_type === 'asset' && under(a, from) ? 'from' : a.account_type === 'liability' && under(a, to) ? 'to' : null)
}

// ── Grid: section lines by raw column (one per period and company, plus eliminations) ────────────
interface Line { section: string; path: string[]; number: string | null; order: number; keep: boolean; vals: Map<string, number>; accounts: { entity_id: string; account_id: string }[] }
class Grid {
  lines = new Map<string, Line>()
  add(section: string, path: string[], raw: string, cents: number, o: { account?: StAccount; order?: number; keep?: boolean } = {}) {
    const key = `${section}|${path.map((p) => p.toLowerCase()).join(':')}`
    let l = this.lines.get(key)
    if (!l) this.lines.set(key, l = { section, path, number: null, order: o.order ?? 0, keep: o.keep ?? false, vals: new Map(), accounts: [] })
    l.vals.set(raw, safe((l.vals.get(raw) ?? 0) + cents))
    const a = o.account
    if (a) {
      if (a.number !== null && (l.number === null || a.number < l.number)) l.number = a.number
      if (!l.accounts.some((x) => x.account_id === a.id)) l.accounts.push({ entity_id: a.entity_id, account_id: a.id })
    }
  }
  total(sections: string[], raw: string): number {
    return sum([...this.lines.values()].filter((l) => sections.includes(l.section)).map((l) => l.vals.get(raw) ?? 0))
  }
}
const pathOf = (a: StAccount) => a.qb_name.split(':').map((s) => s.trim()).filter(Boolean)

type LayoutItem =
  | { t: 'heading'; label: string }
  | { t: 'section'; key: string; label: string; total?: string; bare?: boolean; always?: boolean }
  | { t: 'total'; key: string; label: string; of: [string, 1 | -1][]; grand?: boolean }

interface ColumnSpec extends Column { parts: string[]; diff?: [number, number]; pct?: [number, number] }
const colValue = (specs: ColumnSpec[], partValue: (raw: string) => number): (number | null)[] => {
  const base = specs.map((c) => (c.diff || c.pct || c.status === 'unavailable' ? null : sum(c.parts.map(partValue))))
  return specs.map((c, i) => {
    const pair = c.diff ?? c.pct
    if (!pair) return base[i]
    const [x, y] = [base[pair[0]], base[pair[1]]]
    if (x === null || y === null) return null
    if (c.diff) return safe(x - y)
    return y === 0 ? null : Math.round(((x - y) / Math.abs(y)) * 10_000)
  })
}
const allZero = (vs: (number | null)[]) => vs.every((v) => !v)

interface Node { label: string; key: string; line: Line | null; children: Map<string, Node> }
function sectionRows(grid: Grid, section: string, specs: ColumnSpec[], depth: number): Row[] {
  const root: Node = { label: '', key: section, line: null, children: new Map() }
  for (const l of grid.lines.values()) {
    if (l.section !== section || !l.keep && allZero(colValue(specs, (r) => l.vals.get(r) ?? 0))) continue
    let n = root
    for (const part of l.path) {
      const k = part.toLowerCase()
      let c = n.children.get(k)
      if (!c) n.children.set(k, c = { label: part, key: `${n.key}:${k}`, line: null, children: new Map() })
      n = c
    }
    n.line = l
  }
  const first = (n: Node): Line | null => n.line ?? [...n.children.values()].map(first).find(Boolean) ?? null
  const sorted = (n: Node) => [...n.children.values()].sort((x, y) => {
    const [a, b] = [first(x), first(y)]
    return (a?.order ?? 0) - (b?.order ?? 0)
      || (a?.number ?? '\uffff').localeCompare(b?.number ?? '\uffff', 'en-US', { numeric: true }) || x.label.localeCompare(y.label)
  })
  const linesUnder = (n: Node): Line[] => [...(n.line ? [n.line] : []), ...[...n.children.values()].flatMap(linesUnder)]
  const valuesOf = (ls: Line[]) => colValue(specs, (r) => sum(ls.map((l) => l.vals.get(r) ?? 0)))
  const render = (n: Node, d: number): Row[] => {
    const own = n.line
    if (!n.children.size) return own ? [{ id: n.key, kind: 'account', label: n.label, depth: d, values: valuesOf([own]), accounts: own.accounts }] : []
    return [
      { id: `${n.key}#group`, kind: 'group', label: n.label, depth: d, values: specs.map(() => null), accounts: [] },
      ...sorted(n).flatMap((c) => render(c, d + 1)),
      ...(own ? [{ id: n.key, kind: 'account' as const, label: `${n.label} - Other`, depth: d + 1, values: valuesOf([own]), accounts: own.accounts }] : []),
      { id: `${n.key}#total`, kind: 'subtotal', label: `Total ${n.label}`, depth: d, values: valuesOf(linesUnder(n)), accounts: [] },
    ]
  }
  return sorted(root).flatMap((n) => render(n, depth))
}
function layoutRows(layout: LayoutItem[], grid: Grid, specs: ColumnSpec[]): Row[] {
  const blank = specs.map(() => null)
  return layout.flatMap((it, i): Row[] => {
    if (it.t === 'heading') return [{ id: `h${i}`, kind: 'heading', label: it.label, depth: 0, values: blank, accounts: [] }]
    if (it.t === 'total') {
      return [{ id: `t:${it.key}`, kind: it.grand ? 'grand' : 'total', label: it.label, depth: 0, accounts: [],
        values: colValue(specs, (r) => sum(it.of.map(([s, sign]) => sign * grid.total([s], r)))) }]
    }
    if (it.bare) return sectionRows(grid, it.key, specs, 0)
    const rows = sectionRows(grid, it.key, specs, 1)
    if (!rows.length && !it.always) return []
    return [
      { id: `s:${it.key}`, kind: 'group', label: it.label, depth: 0, values: blank, accounts: [] },
      ...rows,
      { id: `t:${it.key}`, kind: 'subtotal', label: it.total ?? `Total ${it.label.toLowerCase()}`, depth: 0, values: colValue(specs, (r) => grid.total([it.key], r)), accounts: [] },
    ]
  })
}

// ── Columns ──────────────────────────────────────────────────────────────────────────────────────
export interface Period { label: string; from: string | null; to: string }
const rawKey = (p: number, e: number | 'x') => `${p}|${e}`
export type View = 'companies' | 'total'

function merge(covers: Cover[]): Cover {
  const bad = covers.filter((c) => c.status === 'unavailable')
  const pick = bad.length ? bad : covers.filter((c) => c.status === 'opening')
  return pick.length ? { status: bad.length ? 'unavailable' : 'opening', note: [...new Set(pick.map((c) => c.note))].join(' ') } : { status: 'ok', note: null }
}
const basisOf = (books: Book[]): Basis | 'mixed' => {
  const s = new Set(books.map((b) => b.entity.accounting_basis))
  return s.size === 1 ? [...s][0] : 'mixed'
}
const BASIS_LABEL = {
  accrual: 'Accrual basis',
  cash: 'Cash basis',
  mixed: 'Mixed basis: accrual and cash companies together. The combined column is not a statement on either basis.',
} as const

function buildColumns(books: Book[], periods: Period[], covers: Cover[][], view: View, elims: boolean, compare: boolean): ColumnSpec[] {
  const mk = (key: string, label: string, sub: string | null, c: Cover, parts: string[], p: number, entity: string | null): ColumnSpec =>
    ({ key, label, sub, kind: 'money', status: c.status, note: c.note, from: periods[p].from, to: periods[p].to, entity_id: entity, parts })
  const everyone = (p: number) => [...books.map((_, e) => rawKey(p, e)), ...(elims ? [rawKey(p, 'x')] : [])]
  const mixed = basisOf(books) === 'mixed'
  if (view === 'companies' && books.length > 1) {
    const out = books.map((b, e) => mk(`e:${b.entity.id}`, b.entity.name, b.entity.accounting_basis, covers[0][e], [rawKey(0, e)], 0, b.entity.id))
    const subset = (basis: Basis) => books.flatMap((b, e) => (b.entity.accounting_basis === basis ? [e] : []))
    if (mixed) for (const basis of ['accrual', 'cash'] as const) {
      const es = subset(basis)
      out.push(mk(`basis:${basis}`, `${basis === 'accrual' ? 'Accrual' : 'Cash'} companies`, 'subtotal, before eliminations', merge(es.map((e) => covers[0][e])), es.map((e) => rawKey(0, e)), 0, null))
    }
    const all = merge(covers[0])
    if (elims) out.push(mk('elim', 'Eliminations', 'due to / due from affiliates', all, [rawKey(0, 'x')], 0, null))
    out.push(mk('total', mixed ? 'Combined, mixed basis' : elims ? 'Consolidated' : 'Combined', mixed ? 'accrual + cash' : null, all, everyone(0), 0, null))
    return out
  }
  const single = books.length === 1 ? books[0].entity.id : null
  const out = periods.map((p, i) => mk(`p:${i}`, p.label, single ? null : mixed ? 'mixed basis' : null, merge(covers[i]), everyone(i), i, single))
  if (!compare) return out
  // Column order: this period, then for each earlier one its amount, the change and the change in percent.
  return out.flatMap((c, i): ColumnSpec[] => {
    if (i === 0) return [c]
    const pair: [number, number] = [0, 1 + (i - 1) * 3]
    const rest = { ...c, sub: `from ${c.label}`, note: null, parts: [], entity_id: null }
    return [c, { ...rest, key: `d:${i}`, label: 'Change', diff: pair }, { ...rest, key: `%:${i}`, label: '% change', kind: 'percent', pct: pair }]
  })
}
const publicColumn = ({ parts: _p, diff: _d, pct: _c, ...c }: ColumnSpec): Column => c

// ── Checks ───────────────────────────────────────────────────────────────────────────────────────
class Checks {
  list: Check[] = []
  add(id: string, label: string, column: string, left: number, right: number) {
    let c = this.list.find((x) => x.id === id)
    if (!c) this.list.push(c = { id, label, ok: true, items: [] })
    c.items.push({ column, left_cents: left, right_cents: right })
    if (left !== right) c.ok = false
  }
  problems(): string[] {
    return this.list.filter((c) => !c.ok).flatMap((c) => c.items.filter((i) => i.left_cents !== i.right_cents)
      .map((i) => `${c.label} failed for ${i.column}: ${dollars(i.left_cents)} against ${dollars(i.right_cents)}, a difference of ${dollars(i.left_cents - i.right_cents)}.`))
  }
}
function checkEntries(checks: Checks, books: Book[]) {
  for (const b of books) checks.add('entries', 'Debits equal credits', b.entity.name, sum(b.buckets.map((x) => x.debit_cents)), sum(b.buckets.map((x) => x.credit_cents)))
}

class Treatments {
  private m = new Map<string, Treatment>()
  add(book: Book, a: StAccount, shown_as: string, p: Placed) {
    const k = `${a.qb_name.toLowerCase()}|${shown_as}|${p.reason}`
    const t = this.m.get(k)
    if (!t) this.m.set(k, { account: a.qb_name, companies: [book.entity.name], shown_as, reason: p.reason, review: p.review })
    else {
      if (!t.companies.includes(book.entity.name)) t.companies.push(book.entity.name)
      t.review ||= p.review
    }
  }
  list() { return [...this.m.values()].sort((a, b) => Number(b.review) - Number(a.review) || a.shown_as.localeCompare(b.shown_as) || a.account.localeCompare(b.account)) }
}

/** Doubtful placements that change a subtotal, in the notes where they are seen; the full list is folded away. */
function reviewWarning(kind: Statement['kind'], list: Treatment[]): string[] {
  const doubtful = list.filter((t) => t.review)
  if (!doubtful.length || kind === 'balance_sheet' || kind === 'trial_balance') return []
  const names = doubtful.slice(0, 8).map((t) => `${t.account} (${t.shown_as})`).join(', ')
  const more = doubtful.length > 8 ? ` and ${doubtful.length - 8} more, listed under "How accounts were treated"` : ''
  return [`${kind === 'cash_flow' ? 'Check the section of these accounts' : 'Check these accounts, because where they are shown changes net operating income'}: ${names}${more}.`]
}
const ELIMINATION_NOTE = 'Eliminations assume every affiliate balance is with a company in this report. A balance with a company left out is removed too, so include every affiliated company.'

interface Draft { kind: Statement['kind']; title: string; period: string; books: Book[]; specs: ColumnSpec[]; rows: () => Row[]; checks: Checks; warnings: string[]; treatments: Treatments }
function finish(d: Draft): Statement {
  const basis = basisOf(d.books)
  const treatments = d.treatments.list()
  const usable = d.specs.some((c) => c.status !== 'unavailable')
  const failed = d.checks.problems()
  const notes = [...new Set(d.specs.map((c) => c.note).filter((n): n is string => !!n))]
  const total = d.specs.find((c) => c.key === 'total' || (c.entity_id === null && c.key === 'p:0'))
  const problems = usable ? failed : [...notes, ...failed]
  const ok = usable && failed.length === 0
  return {
    kind: d.kind, title: d.title, period: d.period, basis, basis_label: BASIS_LABEL[basis],
    companies: d.books.map((b) => ({ id: b.entity.id, name: b.entity.name, basis: b.entity.accounting_basis })),
    ok, columns: d.specs.map(publicColumn), rows: ok ? d.rows() : [], checks: d.checks.list, problems,
    warnings: [...new Set([
      ...(usable ? notes : []),
      ...(usable && d.books.length > 1 && total?.status === 'unavailable' ? ['The combined column is blank because a company has no figures for this period. Leave that company out to see a total.'] : []),
      ...d.warnings, ...reviewWarning(d.kind, treatments), ...bookWarnings(d.books),
    ])],
    treatments,
  }
}

// ── Balance sheet ────────────────────────────────────────────────────────────────────────────────
const ASSET_SECTIONS = ['bank', 'receivable', 'other_current_asset', 'fixed_asset', 'other_asset', 'untyped_asset', 'unmatched_asset']
const LIAB_SECTIONS = ['payable', 'credit_card', 'other_current_liability', 'long_term_liability', 'untyped_liability', 'unmatched_liability']
const plus = (ks: string[]): [string, 1 | -1][] => ks.map((k) => [k, 1])
const BS_LABEL: Record<string, string> = {
  bank: 'Bank accounts', receivable: 'Accounts receivable', other_current_asset: 'Other current assets', fixed_asset: 'Fixed assets', other_asset: 'Other assets',
  untyped_asset: 'Assets with no QuickBooks type', unmatched_asset: 'Affiliate balances that do not match',
  payable: 'Accounts payable', credit_card: 'Credit cards', other_current_liability: 'Other current liabilities', long_term_liability: 'Long-term liabilities',
  untyped_liability: 'Liabilities with no QuickBooks type', unmatched_liability: 'Affiliate balances that do not match', equity: 'Equity',
}
const BS_LAYOUT: LayoutItem[] = [
  { t: 'heading', label: 'Assets' },
  ...ASSET_SECTIONS.map((k): LayoutItem => ({ t: 'section', key: k, label: BS_LABEL[k] })),
  { t: 'total', key: 'assets', label: 'Total assets', of: plus(ASSET_SECTIONS), grand: true },
  { t: 'heading', label: 'Liabilities and equity' },
  ...LIAB_SECTIONS.map((k): LayoutItem => ({ t: 'section', key: k, label: BS_LABEL[k] })),
  { t: 'total', key: 'liabilities', label: 'Total liabilities', of: plus(LIAB_SECTIONS) },
  { t: 'section', key: 'equity', label: 'Equity' },
  { t: 'total', key: 'liabilities_equity', label: 'Total liabilities and equity', of: plus([...LIAB_SECTIONS, 'equity']), grand: true },
]
const LOOKS_AFFILIATE = /\bdue (to|from)\b|\binter-?company\b|\baffiliates?\b/i

export function balanceSheet(books: Book[], o: { asOf: string; compareAsOf?: string | null; view?: View }): Statement {
  const dates = [o.asOf, ...(o.compareAsOf ? [o.compareAsOf] : [])]
  const periods: Period[] = dates.map((d) => ({ label: longDate(d), from: null, to: d }))
  const covers = dates.map((d) => books.map((b) => coverAsOf(b, d)))
  const many = books.length > 1
  const view = dates.length > 1 ? 'total' : o.view ?? 'companies'
  const grid = new Grid()
  const checks = new Checks()
  const treatments = new Treatments()
  const warnings: string[] = []
  checkEntries(checks, books)

  dates.forEach((asOf, p) => {
    let from = 0
    let to = 0
    books.forEach((book, e) => {
      if (covers[p][e].status === 'unavailable') return
      const raw = rawKey(p, e)
      const bal = balancesAt(book, asOf)
      const re = retainedEarningsAccount(book)
      const side = affiliateSide(book)
      let assets = 0
      let claims = 0
      for (const a of book.accounts) {
        if (isPl(a)) continue
        const net = bal.net.get(a.id) ?? 0
        const pl = placeBalanceSheet(a, book.roles)
        const shown = a.account_type === 'asset' ? net : -net + (a.id === re?.id ? bal.priorEarnings : 0)
        if (a.account_type === 'asset') assets = safe(assets + net)
        else claims = safe(claims - net)
        if (shown === 0) continue
        grid.add(pl.section, pathOf(a), raw, shown, { account: a })
        treatments.add(book, a, BS_LABEL[pl.section], pl)
        const s = side(a)
        if (many && s) {
          warnings.push(ELIMINATION_NOTE)
          grid.add(pl.section, pathOf(a), rawKey(p, 'x'), -shown, { account: a })
          if (s === 'from') from = safe(from + shown)
          else to = safe(to + shown)
        } else if (many && p === 0 && LOOKS_AFFILIATE.test(a.qb_name)) {
          warnings.push(`${book.entity.name}: "${a.qb_name}" looks like an affiliate balance but is not chosen as one, so it is not eliminated.`)
        }
      }
      if (!re && bal.priorEarnings !== 0) {
        grid.add('equity', ['Retained earnings (prior years)'], raw, bal.priorEarnings, { order: 1 })
        warnings.push(`${book.entity.name} has no retained earnings account chosen, so prior-year earnings are on their own line.`)
      }
      grid.add('equity', ['Net income'], raw, bal.netIncome, { order: 2, keep: true })
      const col = `${book.entity.name}, ${longDate(asOf)}`
      checks.add('assets_ledger', 'Assets shown equal the ledger', col, grid.total(ASSET_SECTIONS, raw), assets)
      checks.add('claims_ledger', 'Liabilities and equity shown equal the ledger', col, grid.total([...LIAB_SECTIONS, 'equity'], raw), safe(claims + bal.priorEarnings + bal.netIncome))
      if (coverRange(book, yearStart(asOf), asOf).status !== 'unavailable') {
        checks.add('net_income', 'Net income agrees with the income statement', col, bal.netIncome, incomeTotal(book, yearStart(asOf), asOf))
      }
    })
    if (many && merge(covers[p]).status !== 'unavailable' && from !== to) {
      const gap = safe(from - to)
      grid.add(gap > 0 ? 'unmatched_asset' : 'unmatched_liability', [gap > 0 ? 'Due from affiliates with no matching due to' : 'Due to affiliates with no matching due from'], rawKey(p, 'x'), Math.abs(gap))
      warnings.push(`As of ${longDate(asOf)}, due from affiliates (${dollars(from)}) and due to affiliates (${dollars(to)}) differ by ${dollars(Math.abs(gap))}. The difference is on its own line. Check for a transfer recorded in only one company, or a company left out of this report.`)
    }
  })
  const specs = buildColumns(books, periods, covers, view, many, dates.length > 1)
  for (const c of specs) {
    if (c.diff || c.pct || c.status === 'unavailable') continue
    const t = (ks: string[]) => sum(c.parts.map((r) => grid.total(ks, r)))
    checks.add('balance', 'Assets equal liabilities plus equity', c.sub && books.length > 1 ? `${c.label} (${c.sub})` : c.label, t(ASSET_SECTIONS), t([...LIAB_SECTIONS, 'equity']))
  }
  return finish({ kind: 'balance_sheet', title: 'Balance sheet', period: `As of ${longDate(o.asOf)}`, books, specs, rows: () => layoutRows(BS_LAYOUT, grid, specs), checks, warnings, treatments })
}

// ── Income statement ─────────────────────────────────────────────────────────────────────────────
const IS_LABEL: Record<string, string> = {
  operating_income: 'Operating income', cost_of_sales: 'Cost of sales', operating_expense: 'Operating expenses', interest_income: 'Interest income', other_income: 'Other income',
  interest_expense: 'Interest and loan costs', depreciation: 'Depreciation', amortization: 'Amortization', capital_items: 'Capital items expensed',
  owner_distributions: 'Owner distributions booked as expense', income_tax: 'Income taxes', other_expense: 'Other expenses',
}
const BELOW: [string, 1 | -1][] = [['interest_income', 1], ['other_income', 1], ['interest_expense', -1], ['depreciation', -1], ['amortization', -1], ['capital_items', -1], ['owner_distributions', -1], ['income_tax', -1], ['other_expense', -1]]
const NOI: [string, 1 | -1][] = [['operating_income', 1], ['cost_of_sales', -1], ['operating_expense', -1]]
const isSection = (k: string): LayoutItem => ({ t: 'section', key: k, label: IS_LABEL[k] })
const IS_LAYOUT: LayoutItem[] = [
  ...NOI.map(([k]) => isSection(k)),
  { t: 'total', key: 'noi', label: 'Net operating income', of: NOI, grand: true },
  ...BELOW.map(([k]) => isSection(k)),
  { t: 'total', key: 'below', label: 'Total below net operating income', of: BELOW },
  { t: 'total', key: 'net_income', label: 'Net income', of: [...NOI, ...BELOW], grand: true },
]
const IS_ALL = [...NOI, ...BELOW]
function addIncome(grid: Grid, book: Book, from: string, to: string, raw: string, treatments?: Treatments) {
  const net = netByAccount(book, from, to)
  for (const a of book.accounts) {
    const n = net.get(a.id) ?? 0
    if (!isPl(a) || n === 0) continue
    const pl = placeIncome(a, book.roles)
    grid.add(pl.section, pathOf(a), raw, a.account_type === 'income' ? -n : n, { account: a })
    treatments?.add(book, a, IS_LABEL[pl.section], pl)
  }
}
const signedTotal = (grid: Grid, of: [string, 1 | -1][], raw: string) => sum(of.map(([s, sign]) => sign * grid.total([s], raw)))
/** Net income as the income statement computes it (section by section). */
function incomeTotal(book: Book, from: string, to: string): number {
  const g = new Grid()
  addIncome(g, book, from, to, 'r')
  return signedTotal(g, IS_ALL, 'r')
}
/** Net income straight from the ledger: every income and expense account, no sections. */
function ledgerIncome(book: Book, from: string, to: string): number {
  const net = netByAccount(book, from, to)
  return sum(book.accounts.filter(isPl).map((a) => -(net.get(a.id) ?? 0)))
}
const INCOME_NOTE = 'Rent, fees or interest that one of these companies charges another are not eliminated from income and expense.'

export type Compare = 'prior_period' | 'prior_year'
export function incomePeriods(from: string, to: string, compare: Compare[]): Period[] {
  const mk = (r: { from: string; to: string }): Period => ({ label: rangeLabel(r.from, r.to), ...r })
  return [mk({ from, to }), ...(compare.includes('prior_period') ? [mk(priorPeriod(from, to))] : []), ...(compare.includes('prior_year') ? [mk(priorYear(from, to))] : [])]
}
export function incomeStatement(books: Book[], o: { from: string; to: string; compare?: Compare[]; view?: View }): Statement {
  const periods = incomePeriods(o.from, o.to, o.compare ?? [])
  const covers = periods.map((p) => books.map((b) => coverRange(b, p.from!, p.to)))
  const grid = new Grid()
  const checks = new Checks()
  const treatments = new Treatments()
  checkEntries(checks, books)
  periods.forEach((p, i) => books.forEach((b, e) => {
    if (covers[i][e].status === 'unavailable') return
    addIncome(grid, b, p.from!, p.to, rawKey(i, e), treatments)
    checks.add('net_income', 'Net income equals the ledger', `${b.entity.name}, ${p.label}`, signedTotal(grid, IS_ALL, rawKey(i, e)), ledgerIncome(b, p.from!, p.to))
  }))
  const specs = buildColumns(books, periods, covers, periods.length > 1 ? 'total' : o.view ?? 'companies', false, periods.length > 1)
  return finish({ kind: 'income_statement', title: 'Income statement', period: rangeLabel(o.from, o.to), books, specs, rows: () => layoutRows(IS_LAYOUT, grid, specs), checks,
    warnings: books.length > 1 ? [INCOME_NOTE] : [], treatments })
}

/** Twelve months ending in the month of `through`, plus their total. */
export function incomeStatementMonths(books: Book[], o: { through: string }): Statement {
  const first = addMonths(monthStart(o.through), -11)
  const last = monthEnd(o.through)
  const months = Array.from({ length: 12 }, (_, i): Period => {
    const from = addMonths(first, i)
    return { label: rangeLabel(from, monthEnd(from)), from, to: monthEnd(from) }
  })
  const periods = [...months, { label: 'Total', from: first, to: last }]
  const covers = periods.map((p, i) => books.map((b) => (i < 12 ? coverMonth(b, p.from!, p.to) : coverRange(b, p.from!, p.to))))
  const grid = new Grid()
  const checks = new Checks()
  const treatments = new Treatments()
  checkEntries(checks, books)
  periods.forEach((p, i) => books.forEach((b, e) => {
    if (covers[i][e].status === 'unavailable') return
    addIncome(grid, b, p.from!, p.to, rawKey(i, e), treatments)
    if (i < 12) return
    checks.add('net_income', 'Net income equals the ledger', b.entity.name, signedTotal(grid, IS_ALL, rawKey(12, e)), ledgerIncome(b, first, last))
    checks.add('months', 'The twelve months add up to the total', b.entity.name, sum(months.map((_, m) => signedTotal(grid, IS_ALL, rawKey(m, e)))), signedTotal(grid, IS_ALL, rawKey(12, e)))
  }))
  const specs = buildColumns(books, periods, covers, 'total', false, false).map((c) => {
    const opened = c.status === 'opening' && c.key !== 'p:12'
    return { ...c, sub: opened ? 'includes year to date from QuickBooks' : c.sub }
  })
  return finish({ kind: 'income_statement_months', title: 'Income statement by month', period: rangeLabel(first, last), books, specs, rows: () => layoutRows(IS_LAYOUT, grid, specs), checks,
    warnings: books.length > 1 ? [INCOME_NOTE] : [], treatments })
}

// ── Statement of cash flows (indirect) ───────────────────────────────────────────────────────────
const CF_OPERATING = ['cf_income', 'noncash', 'working_capital']
const CF_ALL = [...CF_OPERATING, 'investing', 'financing', 'unmatched']
const CF_LABEL: Record<string, string> = { working_capital: 'Operating', investing: 'Investing', financing: 'Financing', contra: 'Offsets depreciation and amortization', cash: 'Cash' }
const CF_LAYOUT: LayoutItem[] = [
  { t: 'heading', label: 'Operating activities' },
  { t: 'section', key: 'cf_income', label: '', bare: true },
  { t: 'section', key: 'noncash', label: 'Adjustments to net income', total: 'Total adjustments' },
  { t: 'section', key: 'working_capital', label: 'Changes in operating accounts', total: 'Total changes in operating accounts' },
  { t: 'total', key: 'operating', label: 'Cash from operating activities', of: plus(CF_OPERATING) },
  { t: 'heading', label: 'Investing activities' },
  { t: 'section', key: 'investing', label: '', bare: true },
  { t: 'total', key: 'investing', label: 'Cash from investing activities', of: plus(['investing']) },
  { t: 'heading', label: 'Financing activities' },
  { t: 'section', key: 'financing', label: '', bare: true },
  { t: 'section', key: 'unmatched', label: '', bare: true },
  { t: 'total', key: 'financing', label: 'Cash from financing activities', of: plus(['financing', 'unmatched']) },
  { t: 'total', key: 'change', label: 'Change in cash', of: plus(CF_ALL), grand: true },
  { t: 'total', key: 'cash_start', label: 'Cash at start', of: plus(['cash_start']) },
  { t: 'section', key: 'cash_end', label: 'Cash at end', total: 'Total cash at end', always: true },
]
export function cashFlow(books: Book[], o: { from: string; to: string; view?: View }): Statement {
  const { from, to } = o
  const covers = [books.map((b) => coverFlow(b, from, to))]
  const many = books.length > 1
  const grid = new Grid()
  const checks = new Checks()
  const treatments = new Treatments()
  const warnings: string[] = many ? [INCOME_NOTE] : []
  checkEntries(checks, books)
  let unmatched = 0
  books.forEach((book, e) => {
    if (covers[0][e].status === 'unavailable') return
    const raw = rawKey(0, e)
    const change = netByAccount(book, from, to)
    const opening = balancesAt(book, addDays(from, -1))
    const ending = balancesAt(book, to)
    const side = affiliateSide(book)
    const noncashParts = new Grid()
    addIncome(noncashParts, book, from, to, raw)
    grid.add('cf_income', ['Net income'], raw, signedTotal(noncashParts, IS_ALL, raw), { keep: true })
    let addedBack = 0
    let contra = 0
    let bsCash = 0
    let anyCash = false
    for (const a of book.accounts) {
      const d = change.get(a.id) ?? 0
      if (isPl(a)) {
        const pl = placeIncome(a, book.roles)
        if (d !== 0 && (pl.section === 'depreciation' || pl.section === 'amortization')) {
          grid.add('noncash', pathOf(a), raw, d, { account: a })
          treatments.add(book, a, 'Added back to net income', pl)
          addedBack = safe(addedBack + d)
        } else if (d !== 0 && RX.sale.test(a.qb_name)) {
          // The gain or loss is part of the sale proceeds, which are investing (ASC 230-10-45-28).
          grid.add('noncash', pathOf(a), raw, d, { account: a })
          grid.add('investing', ['Gain or loss on sales, part of the proceeds'], raw, -d, { order: 1 })
          treatments.add(book, a, 'Moved from operating to investing', { section: 'investing', reason: 'Name says a gain or loss on a sale', review: true })
        }
        continue
      }
      if (isCash(a, book.roles)) {
        anyCash = true
        grid.add('cash_start', ['Cash'], raw, opening.net.get(a.id) ?? 0)
        const end = ending.net.get(a.id) ?? 0
        bsCash = safe(bsCash + end)
        grid.add('cash_end', pathOf(a), raw, end, { account: a })
        if (end !== 0 || d !== 0) treatments.add(book, a, CF_LABEL.cash, isUndeposited(a, book.roles) ? { section: 'cash', reason: 'Payments received but not yet deposited count as cash', review: false } : placeBalanceSheet(a, book.roles))
        continue
      }
      if (d === 0) continue
      const s = side(a)
      const pl = placeCashFlow(a, book.roles, s)
      treatments.add(book, a, CF_LABEL[pl.section], pl)
      if (pl.section === 'contra') { contra = safe(contra - d); continue }
      grid.add(pl.section, pathOf(a), raw, -d, { account: a })
      if (many && s) {
        warnings.push(ELIMINATION_NOTE)
        grid.add(pl.section, pathOf(a), rawKey(0, 'x'), d, { account: a })
        unmatched = safe(unmatched - d)
      }
    }
    if (contra !== addedBack) grid.add('investing', ['Depreciation and amortization taken directly off assets, and disposals'], raw, safe(contra - addedBack), { order: 1 })
    if (!anyCash) warnings.push(`${book.entity.name} has no account with the QuickBooks type Bank, so no cash is shown for it.`)
    const start = grid.total(['cash_start'], raw)
    checks.add('cash', 'Ending cash equals the balance sheet', book.entity.name, safe(start + grid.total(CF_ALL, raw)), bsCash)
    checks.add('net_income', 'Net income equals the ledger', book.entity.name, grid.total(['cf_income'], raw), ledgerIncome(book, from, to))
  })
  if (many && unmatched !== 0 && merge(covers[0]).status !== 'unavailable') {
    grid.add('unmatched', ['Affiliate advances that do not match'], rawKey(0, 'x'), unmatched)
    warnings.push(`Advances between these companies do not match by ${dollars(Math.abs(unmatched))} for the period. The difference is on its own line. Check for a transfer recorded in only one company, or a company left out of this report.`)
  }
  const specs = buildColumns(books, [{ label: rangeLabel(from, to), from, to }], covers, o.view ?? 'companies', many, false)
  for (const c of specs) {
    if (c.status === 'unavailable') continue
    const t = (ks: string[]) => sum(c.parts.map((r) => grid.total(ks, r)))
    checks.add('cash_columns', 'Cash at start plus the change equals cash at end', c.label, safe(t(['cash_start']) + t(CF_ALL)), t(['cash_end']))
  }
  return finish({ kind: 'cash_flow', title: 'Statement of cash flows', period: rangeLabel(from, to), books, specs, rows: () => layoutRows(CF_LAYOUT, grid, specs), checks, warnings, treatments })
}

// ── Trial balance ────────────────────────────────────────────────────────────────────────────────
const TB_ORDER = ['bank', 'receivable', 'other_current_asset', 'fixed_asset', 'other_asset', 'untyped_asset', 'payable', 'credit_card', 'other_current_liability', 'long_term_liability', 'untyped_liability', 'equity', 'income', 'expense']
/** One company: debit and credit columns. Several: one net column each (debits positive, credits negative). */
export function trialBalanceReport(books: Book[], asOf: string): Statement {
  const covers = [books.map((b) => coverAsOf(b, asOf))]
  const checks = new Checks()
  const warnings: string[] = []
  checkEntries(checks, books)
  type TbLine = { label: string; number: string | null; rank: number; nets: number[]; accounts: Row['accounts'] }
  const lines = new Map<string, TbLine>()
  books.forEach((book, e) => {
    if (covers[0][e].status === 'unavailable') return
    const bal = balancesAt(book, asOf)
    const re = retainedEarningsAccount(book)
    const add = (label: string, rank: number, net: number, a: StAccount | null) => {
      if (net === 0) return
      const k = `${rank}|${label.toLowerCase()}`
      let l = lines.get(k)
      if (!l) lines.set(k, l = { label, number: a?.number ?? null, rank, nets: books.map(() => 0), accounts: [] })
      l.nets[e] = safe(l.nets[e] + net)
      if (a) l.accounts.push({ entity_id: a.entity_id, account_id: a.id })
    }
    for (const a of book.accounts) {
      const rank = TB_ORDER.indexOf(isPl(a) ? a.account_type : placeBalanceSheet(a, book.roles).section)
      add(a.qb_name, rank, safe((bal.net.get(a.id) ?? 0) - (a.id === re?.id ? bal.priorEarnings : 0)), a)
    }
    if (!re && bal.priorEarnings !== 0) {
      add('Retained earnings (prior years)', TB_ORDER.indexOf('equity'), -bal.priorEarnings, null)
      warnings.push(`${book.entity.name} has no retained earnings account chosen, so prior-year earnings are on their own line.`)
    }
  })
  const sorted = [...lines.values()].sort((a, b) => a.rank - b.rank || (a.number ?? '\uffff').localeCompare(b.number ?? '\uffff', 'en-US', { numeric: true }) || a.label.localeCompare(b.label))
  const single = books.length === 1
  const base = buildColumns(books, [{ label: longDate(asOf), from: null, to: asOf }], covers, 'companies', false, false)
  const specs: ColumnSpec[] = single
    ? [{ ...base[0], key: 'debit', label: 'Debit' }, { ...base[0], key: 'credit', label: 'Credit' }]
    : base
  const valuesOf = (nets: number[]): (number | null)[] => {
    if (single) return base[0].status === 'unavailable' ? [null, null] : [nets[0] > 0 ? nets[0] : null, nets[0] < 0 ? -nets[0] : null]
    return colValue(base, (r) => nets[Number(r.split('|')[1])] ?? 0)
  }
  books.forEach((b, e) => {
    if (covers[0][e].status === 'unavailable') return
    const nets = sorted.map((l) => l.nets[e])
    checks.add('trial_balance', 'Total debits equal total credits', b.entity.name, sum(nets.filter((n) => n > 0)), -sum(nets.filter((n) => n < 0)))
  })
  const rows = (): Row[] => [
    ...sorted.map((l): Row => ({ id: `${l.rank}|${l.label}`, kind: 'account', label: l.number ? `${l.number} ${l.label}` : l.label, depth: 0, values: valuesOf(l.nets), accounts: l.accounts })),
    { id: 'total', kind: 'grand', label: 'Total', depth: 0, accounts: [],
      values: single
        ? [sum(sorted.map((l) => Math.max(l.nets[0], 0))), sum(sorted.map((l) => Math.max(-l.nets[0], 0)))]
        : valuesOf(books.map((_, e) => sum(sorted.map((l) => l.nets[e])))) },
  ]
  if (!single) warnings.push('Debits are positive and credits negative. Affiliate balances are not eliminated here; see the balance sheet.')
  return finish({ kind: 'trial_balance', title: 'Trial balance', period: `As of ${longDate(asOf)}`, books, specs, rows, checks, warnings, treatments: new Treatments() })
}

// ── General ledger detail for one account ────────────────────────────────────────────────────────
export interface LedgerLine { id: string; entry_id: string; line_no: number; entry_date: string; posted_at: string; source: string; memo: string | null; entry_memo: string; debit_cents: number; credit_cents: number }
export interface LedgerRow { id: string; kind: 'entry' | 'year_close'; date: string; entry_id: string | null; source: string | null; memo: string; debit_cents: number; credit_cents: number; balance_cents: number }
export interface AccountLedger {
  account: { id: string; number: string | null; name: string; account_type: AccountType }
  company: { id: string; name: string; basis: Basis }
  from: string
  to: string
  /** The side on which a balance is shown as positive. */
  normal: 'debit' | 'credit'
  ok: boolean
  opening_cents: number | null
  ending_cents: number | null
  debit_cents: number | null
  credit_cents: number | null
  rows: LedgerRow[]
  checks: Check[]
  problems: string[]
  warnings: string[]
}
/** Balance of one account as every other statement shows it (net debit cents). */
export function accountBalance(book: Book, account: StAccount, asOf: string): number {
  const b = balancesAt(book, asOf)
  return safe((b.net.get(account.id) ?? 0) - (retainedEarningsAccount(book)?.id === account.id ? b.priorEarnings : 0))
}
/**
 * Entries of one account with a running balance. Income and expense restart at zero each January 1
 * and retained earnings takes in the prior year's result that day, so the ending balance is the one
 * on the trial balance. `book` must cover everything from the start of the ledger to `to`.
 */
export function accountLedger(book: Book, account: StAccount, from: string, to: string, lines: LedgerLine[]): AccountLedger {
  const pl = isPl(account)
  const retained = retainedEarningsAccount(book)?.id === account.id
  const normal = account.account_type === 'asset' || account.account_type === 'expense' ? 'debit' : 'credit'
  const sign = normal === 'debit' ? 1 : -1
  const prev = addDays(from, -1)
  // The opening is the balance at the start of `from`, after any January 1 rollover that day.
  const nets = (a: string, b: string) => (a > b ? 0 : netByAccount(book, a, b).get(account.id) ?? 0)
  let opening: number
  if (pl) opening = nets(yearStart(from), prev)
  else if (retained) opening = safe(nets(LEDGER_EPOCH, prev) - ledgerIncome(book, LEDGER_EPOCH, addDays(yearStart(from), -1)))
  else opening = nets(LEDGER_EPOCH, prev)

  type Item = { date: string; rank: number; line: LedgerLine | null; year: number }
  const items: Item[] = lines.map((line) => ({ date: line.entry_date, rank: 1, line, year: 0 }))
  if (pl || retained) {
    for (let y = Number(from.slice(0, 4)) + 1; y <= Number(to.slice(0, 4)); y++) items.push({ date: `${y}-01-01`, rank: 0, line: null, year: y - 1 })
  }
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.rank - b.rank
    || (a.line && b.line ? (a.line.posted_at < b.line.posted_at ? -1 : a.line.posted_at > b.line.posted_at ? 1 : 0) || a.line.entry_id.localeCompare(b.line.entry_id) || a.line.line_no - b.line.line_no : 0))
  let run = opening
  const rows: LedgerRow[] = []
  for (const it of items) {
    if (it.line) {
      const l = it.line
      run = safe(run + l.debit_cents - l.credit_cents)
      rows.push({ id: l.id, kind: 'entry', date: l.entry_date, entry_id: l.entry_id, source: l.source, memo: l.memo ?? l.entry_memo, debit_cents: l.debit_cents, credit_cents: l.credit_cents, balance_cents: safe(sign * run) })
      continue
    }
    const delta = pl ? -run : -ledgerIncome(book, `${it.year}-01-01`, `${it.year}-12-31`)
    if (delta === 0) continue
    run = safe(run + delta)
    rows.push({ id: `close-${it.year}`, kind: 'year_close', date: it.date, entry_id: null, source: null, memo: pl ? `${it.year} moves to retained earnings` : `${it.year} net income`, debit_cents: Math.max(delta, 0), credit_cents: Math.max(-delta, 0), balance_cents: safe(sign * run) })
  }
  const checks = new Checks()
  checkEntries(checks, [book])
  const own = book.buckets.filter((b) => b.account_id === account.id && b.start >= from && b.end <= to)
  checks.add('debits', 'Entries listed equal the ledger (debits)', account.qb_name, sum(lines.map((l) => l.debit_cents)), sum(own.map((b) => b.debit_cents)))
  checks.add('credits', 'Entries listed equal the ledger (credits)', account.qb_name, sum(lines.map((l) => l.credit_cents)), sum(own.map((b) => b.credit_cents)))
  checks.add('ending', 'Ending balance equals the trial balance', account.qb_name, safe(sign * run), safe(sign * accountBalance(book, account, to)))
  const problems = checks.problems()
  const ok = problems.length === 0
  const cover = coverAsOf(book, to)
  const starts = book.openingDate ?? book.entity.ledger_start_date
  return {
    account: { id: account.id, number: account.number, name: account.qb_name, account_type: account.account_type },
    company: { id: book.entity.id, name: book.entity.name, basis: book.entity.accounting_basis },
    from, to, normal, ok,
    opening_cents: ok ? safe(sign * opening) : null, ending_cents: ok ? safe(sign * run) : null,
    debit_cents: ok ? sum(lines.map((l) => l.debit_cents)) : null, credit_cents: ok ? sum(lines.map((l) => l.credit_cents)) : null,
    rows: ok ? rows : [], checks: checks.list, problems,
    warnings: [
      ...(cover.note ? [cover.note] : starts && from < starts ? [`${book.entity.name}'s ledger starts ${longDate(book.openingDate ? addDays(starts, 1) : starts)}; earlier entries are in QuickBooks.`] : []),
      ...bookWarnings([book]),
    ],
  }
}
