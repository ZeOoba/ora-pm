// Source-paper rebuild: the normalized format for facts read from papers, and its checks.
// FINANCIAL-DECISION CODE. The format is documented for the people and agents who extract facts in
// docs/rebuild.md; keep the two in step.
//
// Every fact carries its document, the document's hash or permanent address, the page or section, and
// the quoted text, and every amount in a fact must be printed in that quote. An amount nobody can
// point to cannot enter. A paper in whole dollars says so, and its rounding follows its amounts.
import { z } from 'zod'
import { isRealIsoDate } from '../gl'
import { namesNobody } from './names'

export const FACTS_FORMAT = 'rebuild-facts/1'
export const SETUP_FORMAT = 'rebuild-setup/1'

const text = z.string().trim().min(1).max(500)
const key = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/, 'Use letters, digits, dash or underscore, and dots after the first character')
const date = z.string().refine(isRealIsoDate, 'Must be a real YYYY-MM-DD date')
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Must be YYYY-MM')
const cents = z.number().int().safe().refine((n) => Math.abs(n) <= 1e14, 'too large')
const nonzero = cents.refine((n) => n !== 0, 'zero is not a fact; leave it out')
const positive = cents.refine((n) => n > 0, 'must be more than zero')
const notNegative = cents.refine((n) => n >= 0, 'must not be negative')
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'Must be the SHA-256 of the file, in lowercase hex')
const side = z.enum(['debit', 'credit'])
const when = z.enum(['opening', 'closing'])

/** A permanent address, for files read through a service that gives text and a link but no bytes. */
const sourceUri = z.string().trim().max(2000).regex(/^[a-z][a-z0-9+.-]*:\S+$/i, 'Must be the permanent address of the file')
/** Where in the document: a page, or a section or line when the text came without pages. */
const source = z.object({ document: text, sha256: sha256.optional(), source_uri: sourceUri.optional(), page: z.number().int().positive().optional(), section: text.optional(), quote: z.string().trim().min(1).max(4000) }).strict()
const base = { id: key, source, property: key.optional() }
/** Days an amount belongs to when the paper prints no date. It is posted on the last of them. */
const period = z.object({ from: date, to: date }).strict()
const undated = { date, period: period.optional() }

const Facts = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('bank_balance'), when, date, amount_cents: cents }).strict(),
  z.object({ ...base, type: z.literal('bank_transaction'), date, amount_cents: nonzero, description: text }).strict(),
  z.object({ ...base, type: z.literal('manager_balance'), when, date, amount_cents: cents }).strict(),
  z.object({ ...base, type: z.literal('manager_charge'), ...undated, category: key, amount_cents: nonzero, tenant: text.optional() }).strict(),
  z.object({ ...base, type: z.literal('manager_receipt'), ...undated, category: key, amount_cents: nonzero, tenant: text.optional() }).strict(),
  /** Leave vendor out when the report does not print who was paid. */
  z.object({ ...base, type: z.literal('manager_payment'), ...undated, category: key, amount_cents: nonzero, vendor: text.optional(), invoice_no: text.optional(), tenant: text.optional() }).strict(),
  /**
   * Positive: paid out to the owner. Negative: the owner funded the manager. paid_to says whose hands it went to when
   * the report says so: a member (a distribution) or the company's own bank account, which is also what leaving it out means.
   */
  z.object({ ...base, type: z.literal('manager_remittance'), ...undated, amount_cents: nonzero, paid_to: z.enum(['company_bank', 'member']).optional(), payee: text.optional() }).strict(),
  z.object({ ...base, type: z.literal('loan_payment'), date, total_cents: positive, principal_cents: notNegative, interest_cents: notNegative, escrow_cents: notNegative, fees_cents: notNegative }).strict(),
  z.object({ ...base, type: z.literal('loan_balance'), date, principal_cents: notNegative.optional(), escrow_cents: cents.optional() }).strict(),
  /** Money the lender's escrow history shows coming in. An asset until the lender pays a bill with it. */
  z.object({ ...base, type: z.literal('escrow_deposit'), date, amount_cents: positive }).strict(),
  /** A row of an amortization schedule: what was expected, not what was received. */
  z.object({ ...base, type: z.literal('scheduled_payment'), date, total_cents: positive, principal_cents: notNegative, interest_cents: notNegative, balance_cents: notNegative.optional() }).strict(),
  z.object({ ...base, type: z.literal('escrow_payment'), date, payee: text, category: key, amount_cents: positive }).strict(),
  /** One line of a closing statement, as this company's debit or credit. category 'cash' = money wired. */
  z.object({ ...base, type: z.literal('closing_line'), entry: key, date, category: key, side, amount_cents: positive, description: text,
    /** Other companies this one line also pays for, when the statement does not say how it is split. It is never posted. */
    shared_with: z.array(key).min(1).max(20).optional() }).strict(),
  /** The total a closing statement prints for one side. Checks the lines; posts nothing. */
  z.object({ ...base, type: z.literal('closing_total'), entry: key, date, side, amount_cents: positive }).strict(),
  z.object({ ...base, type: z.literal('bill'), vendor: text, invoice_no: text.optional(), date, amount_cents: positive, category: key, description: text, service_from: date.optional(), service_to: date.optional(), /** Whose lease a leasing commission is for. */ tenant: text.optional() }).strict(),
  /** Billed on the 1st of every month whose 1st falls in from..to. A partial month is its own fact. */
  z.object({ ...base, type: z.literal('lease_charge'), tenant: text, category: key, from: date, to: date, monthly_cents: positive }).strict(),
  /** The dates the lease itself states, which a list of charges may not show. */
  z.object({ ...base, type: z.literal('lease_term'), tenant: text, from: date, to: date }).strict(),
  /** The lease ended on this day, before the end its term states. */
  z.object({ ...base, type: z.literal('lease_end'), tenant: text, date }).strict(),
  z.object({ ...base, type: z.literal('lease_deposit'), tenant: text, date, amount_cents: positive }).strict(),
  /** One check or payment inside a bank deposit; items with the same batch add up to the deposit. */
  z.object({ ...base, type: z.literal('deposit_item'), batch: key, date, tenant: text, category: key, amount_cents: positive }).strict(),
  z.object({ ...base, type: z.literal('owner_record'), ...undated, kind: z.enum(['distribution', 'contribution']), amount_cents: positive, description: text }).strict(),
  z.object({ ...base, type: z.literal('depreciation'), kind: z.enum(['depreciation', 'amortization']), date, amount_cents: positive, monthly_from: month.optional(), monthly_to: month.optional() }).strict(),
  /** One line of a CPA adjusting or year-end reclassification entry, or of the opening balances. */
  z.object({ ...base, type: z.literal('cpa_line'), entry: key, date, account: text, side, amount_cents: positive, description: text }).strict(),
  z.object({ ...base, type: z.literal('opening_line'), date, account: text, side, amount_cents: positive }).strict(),
  /**
   * A balance some paper states for an account, such as a year-end balance sheet. One printed amount can
   * cover several accounts. with_income: the year's income is already inside it. Checks; posts nothing.
   */
  z.object({ ...base, type: z.literal('account_balance'), date, accounts: z.array(text).min(1).max(100), side, amount_cents: notNegative, with_income: z.boolean().optional() }).strict(),
  /** What went through one account over a period, on a control paper. Checks; posts nothing. */
  z.object({ ...base, type: z.literal('control_total'), date, period, account: text, side, amount_cents: notNegative }).strict(),
])
/** A fact with a period and no date is dated the last day of the period. */
export const FactSchema = z.preprocess((v) => {
  const f = v as { date?: unknown; period?: { to?: unknown } } | null
  return typeof f === 'object' && f !== null && f.date === undefined && typeof f.period?.to === 'string' ? { ...f, date: f.period.to } : v
}, Facts)
export type Fact = z.infer<typeof Facts>
export type FactOf<T extends Fact['type']> = Extract<Fact, { type: T }>

export const PAPER_FACTS: Record<string, readonly Fact['type'][]> = {
  bank_statement: ['bank_balance', 'bank_transaction'],
  manager_statement: ['manager_balance', 'manager_charge', 'manager_receipt', 'manager_payment', 'manager_remittance', 'account_balance', 'control_total'],
  loan_statement: ['loan_payment', 'loan_balance', 'escrow_payment', 'escrow_deposit', 'control_total'],
  amortization_schedule: ['scheduled_payment'],
  closing_statement: ['closing_line', 'closing_total'],
  tax_bill: ['bill'],
  insurance_bill: ['bill'],
  invoice: ['bill'],
  lease: ['lease_charge', 'lease_term', 'lease_end', 'lease_deposit'],
  deposit_detail: ['deposit_item'],
  owner_record: ['owner_record'],
  cpa_schedule: ['depreciation', 'cpa_line', 'account_balance', 'control_total'],
  tax_return: ['account_balance', 'control_total', 'depreciation'],
  opening_balance: ['opening_line'],
}
export const PAPER_KINDS = Object.keys(PAPER_FACTS) as [string, ...string[]]

export const PaperSchema = z.object({
  format: z.literal(FACTS_FORMAT),
  id: key,
  kind: z.enum(PAPER_KINDS),
  company: key,
  /** The bank account, loan or manager key from the setup file. */
  subject: key.optional(),
  document: text,
  /** One of these is the file's identity. A paper with only an address is reported as not hashed. */
  sha256: sha256.optional(),
  source_uri: sourceUri.optional(),
  period_start: date,
  period_end: date,
  /** control: a year, year-to-date or trailing report. It posts nothing and checks the months it covers. */
  use: z.enum(['post', 'control']).optional(),
  /** The manager's report this one adds to: a second report for the same days, with other money on it. Without it, two reports that differ are rivals. */
  adds_to: key.optional(),
  /**
   * What a control report is known to print, so that a category it leaves out is a zero: 'profit_and_loss' for every
   * income and expense category, or the categories by name. Without it, nothing is said about what it does not print.
   */
  prints: z.union([z.literal('profit_and_loss'), z.array(key).min(1).max(200)]).optional(),
  /** How amounts are printed. spreadsheet: exact, but 450.00 shows as 450. whole_dollars: rounded. */
  amounts: z.enum(['cents', 'spreadsheet', 'whole_dollars']).optional(),
  /** How far one whole-dollar amount can be from the real one: 50 when rounded, 100 when cents are cut off. */
  rounding_cents: z.number().int().min(1).max(100).optional(),
  /** The properties this paper covers, when it does not cover all of the company's. */
  properties: z.array(key).min(1).max(200).optional(),
  status: z.enum(['readable', 'partial', 'unreadable']),
  note: z.string().max(2000).optional(),
  facts: z.array(FactSchema).max(5000),
}).strict()
export type Paper = z.infer<typeof PaperSchema>

/** Accounts the engine itself needs. Categories (rent, repairs, ...) are named per company. */
export const ROLES = ['receivable', 'payable', 'deposits_held', 'prepaid', 'loan_interest', 'loan_fees', 'closing_deposits',
  'depreciation', 'accumulated_depreciation', 'amortization', 'accumulated_amortization', 'distributions', 'contributions',
  'due_from_affiliates', 'due_to_affiliates', 'retained_earnings', 'manager_clearing'] as const
export type Role = (typeof ROLES)[number]
/** Holds what a manager's report says it sent to the company's bank while that bank statement is missing. Always listed payment by payment, never proved. */
export const CLEARING_ACCOUNT = 'Payments from manager not yet seen at the bank'

const span = { from: month, to: month.nullish() }
const CompanySchema = z.object({
  id: key,
  name: text,
  aliases: z.array(text).default([]),
  basis: z.enum(['accrual', 'cash']),
  /** First month kept here; the opening balances are dated the day before. */
  books_from: month,
  accounts: z.array(z.object({ name: text, type: z.enum(['asset', 'liability', 'equity', 'income', 'expense']), number: z.string().max(40).optional() }).strict()).min(2),
  roles: z.record(z.enum(ROLES), text).default({}),
  categories: z.record(key, text).default({}),
  bank_accounts: z.array(z.object({ key, account: text, ...span }).strict()).default([]),
  managers: z.array(z.object({
    key, name: text, account: text, ...span,
    /** Set only when a document says every rent and every cost goes through this manager, none through the company's own bank. */
    handles_all: z.object({ document: text, reason: text }).strict().optional(),
    /** The buildings this manager handles, each with its own months when they differ from the manager's. Left out: all of the company's. */
    properties: z.array(z.object({ key, from: month.optional(), to: month.nullish() }).strict()).min(1).max(200).optional(),
  }).strict()).default([]),
  /**
   * Commissions for leases longer than a year: held in `asset` and expensed evenly over the lease once a lease_term
   * fact gives its dates. Leave it out when the CPA's amortization already covers them.
   */
  leasing_commissions: z.object({ categories: z.array(key).min(1), asset: text, expense: text }).strict().optional(),
  /** Properties of the company, when papers come one property at a time. */
  properties: z.array(z.object({ key, name: text, ...span }).strict()).default([]),
  loans: z.array(z.object({ key, lender: text, principal_account: text, escrow_account: text.optional(), ...span }).strict()).default([]),
  /** Categories whose bills are spread evenly over their service months (accrual companies only). */
  spread_categories: z.array(key).default([]),
  /** Bank lines that need no paper of their own (bank fees, interest). Each rule names its support. */
  bank_rules: z.array(z.object({ contains: z.string().trim().min(3).max(200), category: key, document: text, reason: text }).strict()).default([]),
  /** Papers expected besides the monthly bank, manager and loan statements. */
  expects: z.array(z.object({ kind: z.enum(PAPER_KINDS), subject: key.optional(), every: z.enum(['year', 'once']), month: z.number().int().min(1).max(12).default(12) }).strict()).default([]),
  capitalize_over_cents: positive.default(500_000),
}).strict().transform((c) => (!c.managers.length || c.roles.manager_clearing ? c : {
  ...c, roles: { ...c.roles, manager_clearing: CLEARING_ACCOUNT },
  accounts: c.accounts.some((a) => a.name === CLEARING_ACCOUNT) ? c.accounts : [...c.accounts, { name: CLEARING_ACCOUNT, type: 'asset' as const }],
}))
export type Company = z.infer<typeof CompanySchema>
export type CompanyInput = z.input<typeof CompanySchema>

export const SetupSchema = z.object({ format: z.literal(SETUP_FORMAT), through: month, companies: z.array(CompanySchema).min(1).max(500) }).strict()
export type Setup = z.infer<typeof SetupSchema>

export const ResolutionsSchema = z.array(z.object({ conflict: text, keep_fact: text.optional(), reason: z.string().trim().min(10), decided_by: text }).strict())
export type Resolution = z.infer<typeof ResolutionsSchema>[number]

/**
 * Every dollar amount printed in a quote, as absolute cents: "1,234.56", "$1234", "1,234", "(12.00)".
 * A bare whole number is not an amount: "CHECK 1043" does not say $1,043, and "2024" is a year. Nor is a percentage.
 */
export function quotedCents(quote: string): Set<number> {
  const out = new Set<number>()
  for (const m of quote.matchAll(/(?<![\d.,])(\$\s?)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?(?![\d]|[.,]\d|\s?%)/g)) {
    if (m[1] || m[3] || m[2].includes(',')) out.add(Number(m[2].replace(/,/g, '')) * 100 + (m[3] ? Number(m[3].slice(1)) : 0))
  }
  return out
}

/** Is one of these amounts printed with its cents? A rate such as 8.00% or $1.25 a foot does not show that amounts are exact. */
const showsCents = (quote: string, amounts: number[]) => {
  const plain = quote.replace(/,(?=\d{3})/g, '')
  return amounts.some((n) => new RegExp(`(?<![\\d.])${Math.floor(Math.abs(n) / 100)}\\.${String(Math.abs(n) % 100).padStart(2, '0')}(?!\\d|\\s?%)`).test(plain))
}

const MONTH_WORD = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?$/i
const NOT_AMOUNT = /^(check|chk|ck|no\.?|num(ber)?|#|unit|suite|ste\.?|invoice|inv\.?|acc(oun)?t\.?|ref|line|page|year|fy|through|ending|ended|building|bldg)[#:.]?$/i
/**
 * Bare numbers in the amount columns: the run of numbers that ends the quote, "6100 Repairs 450 5,400". A number
 * at the front, or right after a word such as CHECK, UNIT or January, is a label. Only for papers that say they print this way.
 */
function columnCents(quote: string): Set<number> {
  const tokens = quote.trim().split(/[\s|]+/)
  const out = new Set<number>()
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]
    if (/^\(?-?\d[\d,.]*%\)?$/.test(t) || /^[-–—$]$/.test(t)) continue
    const m = /^[-($]*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?[)-]*$/.exec(t)
    if (!m) break
    const before = tokens[i - 1]
    if ((i === 0 && tokens.length > 1) || (before && (MONTH_WORD.test(before) || NOT_AMOUNT.test(before)))) break
    out.add(Number(m[1].replace(/,/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0')))
  }
  return out
}

export const isControl = (p: Pick<Paper, 'use'>) => p.use === 'control'
/** How far each amount on this paper can be from the real one. Zero for papers that print cents. */
export const roundingOf = (p: Pick<Paper, 'amounts' | 'rounding_cents'>) => (p.amounts === 'whole_dollars' ? p.rounding_cents ?? 50 : 0)
/**
 * What rounding alone can add up to over these printed amounts. Different amounts do not all lean one way, so many of
 * them allow less than each could be off: 100 different amounts allow $15, not $50. The same amount printed again,
 * such as a rent, is off by the same cents every time, so repeats add up in full. A report that cuts cents off is
 * always short, by half a dollar on average: that half adds up in full too, and only the rest varies.
 */
export function roundingAllowance(printed: readonly number[], each: number): number {
  if (!each) return 0
  if (each > 50) return Math.min(printed.length * each, printed.length * (each - 50) + roundingAllowance(printed, 50))
  const times = new Map<number, number>()
  for (const n of printed) times.set(Math.abs(n), (times.get(Math.abs(n)) ?? 0) + 1)
  return Math.floor(Math.min(printed.length, 3 * Math.sqrt([...times.values()].reduce((s, n) => s + n * n, 0))) * each)
}
/** Where on the paper, in words. */
export const placeOf = (s: { page?: number; section?: string }) => (s.page ? `page ${s.page}` : `at "${s.section ?? ''}"`)
/** What makes two files the same file. */
export const identityOf = (p: Pick<Paper, 'sha256' | 'source_uri'>) => p.sha256 ?? p.source_uri ?? ''

/** Accounts that exist to hide what nobody explained. The engine never posts to one. */
export const PLUG_ACCOUNT = /suspense|ask my (accountant|cpa)|uncategori[sz]ed|unexplained|reconciliation discrepanc|opening balance equity|miscellaneous adjust|\bplug\b|to be determined|unknown/i

export function amountFields(f: Fact): string[] {
  return Object.keys(f).filter((k) => k.endsWith('_cents'))
}
export function amountOf(f: Fact, field: string): number {
  const v = (f as unknown as Record<string, unknown>)[field]
  if (typeof v !== 'number' || !field.endsWith('_cents')) throw new Error(`fact ${f.id} has no amount named ${field}`)
  return v
}

/** Problems that stop a setup from being used. */
export function checkSetup(setup: Setup): string[] {
  const out: string[] = []
  const ids = new Set<string>()
  for (const c of setup.companies) {
    const say = (m: string) => out.push(`${c.id}: ${m}`)
    if (ids.has(c.id)) say('two companies share this id')
    ids.add(c.id)
    const type = new Map(c.accounts.map((a) => [a.name, a.type]))
    if (type.size !== c.accounts.length) say('an account is listed twice')
    const need = (name: string, what: string, types?: string[]) => {
      if (!type.has(name)) say(`${what} uses "${name}", which is not in the chart`)
      else if (types && !types.includes(type.get(name)!)) say(`${what} uses "${name}", which is ${type.get(name)}; it must be ${types.join(' or ')}`)
      if (PLUG_ACCOUNT.test(name)) say(`${what} uses "${name}"; amounts cannot be sent to an account for unexplained items`)
    }
    const ROLE_TYPE: Record<Role, string[]> = {
      receivable: ['asset'], payable: ['liability'], deposits_held: ['liability'], prepaid: ['asset', 'liability'], loan_interest: ['expense'], loan_fees: ['expense'],
      closing_deposits: ['asset'], depreciation: ['expense'], accumulated_depreciation: ['asset'], amortization: ['expense'], accumulated_amortization: ['asset'],
      distributions: ['equity'], contributions: ['equity'], due_from_affiliates: ['asset', 'liability'], due_to_affiliates: ['asset', 'liability'], retained_earnings: ['equity'], manager_clearing: ['asset'],
    }
    for (const [role, name] of Object.entries(c.roles)) need(name as string, `the ${role} role`, ROLE_TYPE[role as Role])
    if (!c.roles.retained_earnings) say('choose a retained_earnings account')
    for (const [cat, name] of Object.entries(c.categories)) {
      need(name, `category ${cat}`)
      if (name === c.roles.manager_clearing) say(`category ${cat} uses "${name}"; only payments a manager's report states may go there`)
    }
    if (c.leasing_commissions) {
      const x = c.leasing_commissions
      need(x.asset, 'leasing commissions', ['asset'])
      need(x.expense, 'leasing commissions', ['expense'])
      for (const k of x.categories) if (c.categories[k] !== x.asset) say(`category ${k} is a leasing commission, so it must use "${x.asset}"`)
    }
    for (const b of c.bank_accounts) need(b.account, `bank account ${b.key}`, ['asset'])
    for (const m of c.managers) {
      need(m.account, `manager ${m.key}`, ['asset'])
      for (const x of m.properties ?? []) if (!c.properties.some((q) => q.key === x.key)) say(`manager ${m.key} lists property "${x.key}", which is not one of the company's`)
    }
    for (const l of c.loans) { need(l.principal_account, `loan ${l.key}`, ['liability']); if (l.escrow_account) need(l.escrow_account, `loan ${l.key} escrow`, ['asset']) }
    // A rule for every "CHECK" would book lines nobody has looked at.
    for (const r of c.bank_rules) if (namesNobody(r.contains)) say(`the bank rule for "${r.contains}" names nobody; a rule must say whose charge it is`)
    const held = [...[...c.bank_accounts, ...c.managers].map((x) => x.account), ...(c.roles.manager_clearing ? [c.roles.manager_clearing] : [])]
    if (new Set(held).size !== held.length) say('each bank account and manager needs its own ledger account, apart from the one for payments not yet seen at the bank')
    if (new Set(c.properties.map((x) => x.key)).size !== c.properties.length) say('a property is listed twice')
    const keys = [...c.bank_accounts, ...c.managers, ...c.loans].map((x) => x.key)
    if (new Set(keys).size !== keys.length) say('bank account, manager and loan keys must differ from each other')
  }
  return out
}

/** Buildings a manager handles in a month; with no list of its own, every building of the company. */
export function handledBy(c: Company, subject: string | undefined, month: string): string[] {
  const m = c.managers.find((x) => x.key === subject)
  const on = (x: { from?: string; to?: string | null }) => (!x.from || x.from <= month) && (!x.to || month <= x.to)
  return c.properties.filter((x) => on(x) && (!m?.properties || m.properties.some((q) => q.key === x.key && on(q)))).map((x) => x.key)
}

/** Problems that stop a paper from being used: wrong place, wrong hash, or an amount not in its quote. */
export function checkPaper(p: Paper, setup: Setup): string[] {
  const out: string[] = []
  const c = setup.companies.find((x) => x.id === p.company)
  if (!c) return [`company "${p.company}" is not in the setup file`]
  if (p.period_end < p.period_start) out.push('the period ends before it starts')
  const keys = p.kind === 'bank_statement' ? c.bank_accounts : p.kind === 'manager_statement' ? c.managers : p.kind === 'loan_statement' || p.kind === 'amortization_schedule' ? c.loans : null
  if (keys && !keys.some((k) => k.key === p.subject)) out.push(`subject "${p.subject ?? ''}" is not one of this company's ${p.kind.replace(/_statement|amortization_schedule/, '') || 'loan'} keys`)
  if (!p.sha256 && !p.source_uri) out.push('it has neither a hash nor a permanent address, so nobody can find the file again')
  const chart = new Map(c.accounts.map((a) => [a.name, a.type]))
  const known = new Set(c.properties.map((x) => x.key))
  for (const x of p.properties ?? []) if (!known.has(x)) out.push(`property "${x}" is not in this company's setup`)
  const manager = p.kind === 'manager_statement' ? c.managers.find((x) => x.key === p.subject) : undefined
  if (manager?.properties) for (const x of new Set([...(p.properties ?? []), ...p.facts.flatMap((f) => (f.property ? [f.property] : []))])) {
    if (known.has(x) && !manager.properties.some((q) => q.key === x && (q.from ?? '') <= p.period_end.slice(0, 7) && (!q.to || p.period_start.slice(0, 7) <= q.to))) out.push(`manager ${manager.key} does not manage property "${x}" in these months; check the paper or the setup`)
  }
  const control = isControl(p)
  if (control && !['manager_statement', 'loan_statement', 'cpa_schedule', 'tax_return'].includes(p.kind)) out.push(`a ${p.kind.replace(/_/g, ' ')} cannot be a control paper`)
  if (p.adds_to && (p.kind !== 'manager_statement' || control)) out.push('only a manager statement that posts can add to another')
  if (p.adds_to === p.id) out.push('it cannot add to itself')
  if (p.prints && (!control || p.kind !== 'manager_statement')) out.push('prints is only for a manager report used as a control paper')
  for (const k of Array.isArray(p.prints) ? p.prints : []) if (!c.categories[k]) out.push(`prints: "${k}" is not one of this company's categories`)
  if (p.rounding_cents && p.amounts !== 'whole_dollars') out.push('rounding_cents is only for a paper in whole dollars')
  if (p.amounts === 'whole_dollars' && p.kind === 'bank_statement') out.push('a bank statement prints cents; cash is never taken from a rounded amount')
  // Whole dollars that are not marked would pass as exact. Leases, bills and records often state one round amount; reports do not.
  if ((p.amounts ?? 'cents') === 'cents' && ['bank_statement', 'manager_statement', 'loan_statement', 'cpa_schedule', 'tax_return', 'opening_balance'].includes(p.kind)
    && p.facts.length >= 3 && p.facts.some((f) => amountFields(f).some((k) => amountOf(f, k) !== 0)) && !p.facts.some((f) => showsCents(f.source.quote, amountFields(f).map((k) => amountOf(f, k))))) out.push('no amount on it shows cents; say amounts: "whole_dollars" if it is rounded, or "spreadsheet" if its amounts are exact')
  if (p.status === 'readable' && !p.facts.length) out.push('nothing was read from it; mark it unreadable or partial and say why')
  if (p.status === 'unreadable' && p.facts.length) out.push('an unreadable paper cannot carry facts; mark it partial')
  const seen = new Set<string>()
  for (const f of p.facts) {
    if (seen.has(f.id)) out.push(`fact ${f.id} appears twice`)
    seen.add(f.id)
    if (!PAPER_FACTS[p.kind].includes(f.type)) out.push(`fact ${f.id}: a ${p.kind} cannot carry a ${f.type}`)
    if (f.source.document !== p.document || f.source.sha256 !== p.sha256 || f.source.source_uri !== p.source_uri) out.push(`fact ${f.id} names a different document or hash than its paper`)
    if (!f.source.page && !f.source.section) out.push(`fact ${f.id}: say which page, section or line it is on`)
    if (f.property && !known.has(f.property)) out.push(`fact ${f.id}: property "${f.property}" is not in this company's setup`)
    else if (f.property && p.properties && !p.properties.includes(f.property)) out.push(`fact ${f.id}: the paper does not cover property "${f.property}"`)
    if ('period' in f && f.period) {
      if (f.period.to < f.period.from) out.push(`fact ${f.id}: its period ends before it starts`)
      if (f.date !== f.period.to) out.push(`fact ${f.id}: give a date or a period, not both`)
      if (f.period.from < p.period_start || f.period.to > p.period_end) out.push(`fact ${f.id}: its period is outside the paper's period`)
      // Three months of rent posted in one month would be wrong in all three.
      if (!control && f.period.from.slice(0, 7) !== f.period.to.slice(0, 7)) out.push(`fact ${f.id}: it covers more than one month, so it cannot be posted; mark the paper use: "control"`)
    }
    if (f.type === 'control_total' && !control) out.push(`fact ${f.id}: only a control paper can carry a total`)
    if (control && !['control_total', 'account_balance', 'manager_charge', 'manager_receipt', 'manager_payment', 'manager_remittance', 'manager_balance'].includes(f.type)) out.push(`fact ${f.id}: a control paper cannot carry a ${f.type}`)
    for (const a of f.type === 'account_balance' ? f.accounts : f.type === 'control_total' ? [f.account] : []) if (!chart.has(a)) out.push(`fact ${f.id}: "${a}" is not in the chart`)
    if (f.type === 'account_balance') {
      if (f.accounts.some((a) => ['income', 'expense'].includes(chart.get(a) ?? ''))) out.push(`fact ${f.id}: income and expense have totals for a period, not balances; use control_total`)
      if (new Set(f.accounts).size !== f.accounts.length) out.push(`fact ${f.id}: an account is listed twice`)
    }
    if (p.amounts === 'whole_dollars' && amountFields(f).some((k) => amountOf(f, k) % 100 !== 0)) out.push(`fact ${f.id}: it carries cents, but the paper is marked as whole dollars`)
    // A misread year or month puts a line in the wrong books, so statement lines must fall inside the statement.
    if ((p.kind === 'bank_statement' || p.kind === 'manager_statement') && 'date' in f && f.type !== 'account_balance') {
      const opening = 'when' in f && f.when === 'opening'
      const first = opening ? new Date(Date.parse(`${p.period_start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : p.period_start
      if (f.date < first || f.date > p.period_end) out.push(`fact ${f.id} is dated ${f.date}, outside the statement period`)
    }
    const printed = new Set([...quotedCents(f.source.quote), ...(p.amounts && p.amounts !== 'cents' ? columnCents(f.source.quote) : [])])
    for (const field of amountFields(f)) {
      const v = Math.abs(amountOf(f, field))
      if (v !== 0 && !printed.has(v)) out.push(`fact ${f.id}: ${field} ${(v / 100).toFixed(2)} is not printed in its quoted text`)
    }
    if (f.type === 'loan_payment' && f.principal_cents + f.interest_cents + f.escrow_cents + f.fees_cents !== f.total_cents) out.push(`fact ${f.id}: principal, interest, escrow and fees do not add up to the payment`)
    if (f.type === 'scheduled_payment' && f.principal_cents + f.interest_cents !== f.total_cents) out.push(`fact ${f.id}: principal and interest do not add up to the scheduled payment`)
    if (f.type === 'bill' && (!f.service_from !== !f.service_to || (f.service_from && f.service_to! < f.service_from))) out.push(`fact ${f.id}: give both service dates, in order`)
    if (f.type === 'depreciation' && (!f.monthly_from !== !f.monthly_to || (f.monthly_from && f.monthly_to! < f.monthly_from))) out.push(`fact ${f.id}: give both monthly_from and monthly_to, in order`)
    if (f.type === 'loan_balance' && f.principal_cents === undefined && f.escrow_cents === undefined) out.push(`fact ${f.id}: give the principal, the escrow balance, or both`)
    if (f.type === 'closing_line') for (const x of f.shared_with ?? []) if (x === p.company || !setup.companies.some((o) => o.id === x)) out.push(`fact ${f.id}: shared_with "${x}" is not another company in the setup file`)
    if (f.type === 'lease_term' && f.to < f.from) out.push(`fact ${f.id}: the lease ends before it starts`)
    if (f.type === 'lease_charge' && f.to < f.from) out.push(`fact ${f.id}: the charge ends before it starts`)
  }
  return out
}
