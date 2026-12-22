// Source-paper rebuild: the normalized format for facts read from papers, and its checks.
// FINANCIAL-DECISION CODE. The format is documented for the people and agents who extract facts in
// docs/rebuild.md; keep the two in step.
//
// Every fact carries its document, the document's hash, the page and the quoted text, and every
// amount in a fact must be printed in that quote. An amount nobody can point to cannot enter.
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

const source = z.object({ document: text, sha256, page: z.number().int().positive(), quote: z.string().trim().min(1).max(4000) }).strict()
const base = { id: key, source }

export const FactSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('bank_balance'), when, date, amount_cents: cents }).strict(),
  z.object({ ...base, type: z.literal('bank_transaction'), date, amount_cents: nonzero, description: text }).strict(),
  z.object({ ...base, type: z.literal('manager_balance'), when, date, amount_cents: cents }).strict(),
  z.object({ ...base, type: z.literal('manager_charge'), date, category: key, amount_cents: nonzero, tenant: text.optional() }).strict(),
  z.object({ ...base, type: z.literal('manager_receipt'), date, category: key, amount_cents: nonzero, tenant: text.optional() }).strict(),
  z.object({ ...base, type: z.literal('manager_payment'), date, category: key, amount_cents: nonzero, vendor: text, invoice_no: text.optional() }).strict(),
  /** Positive: paid to the owner. Negative: the owner funded the manager. */
  z.object({ ...base, type: z.literal('manager_remittance'), date, amount_cents: nonzero }).strict(),
  z.object({ ...base, type: z.literal('loan_payment'), date, total_cents: positive, principal_cents: notNegative, interest_cents: notNegative, escrow_cents: notNegative, fees_cents: notNegative }).strict(),
  z.object({ ...base, type: z.literal('loan_balance'), date, principal_cents: notNegative, escrow_cents: cents.optional() }).strict(),
  z.object({ ...base, type: z.literal('escrow_payment'), date, payee: text, category: key, amount_cents: positive }).strict(),
  /** One line of a closing statement, as this company's debit or credit. category 'cash' = money wired. */
  z.object({ ...base, type: z.literal('closing_line'), entry: key, date, category: key, side, amount_cents: positive, description: text }).strict(),
  z.object({ ...base, type: z.literal('bill'), vendor: text, invoice_no: text.optional(), date, amount_cents: positive, category: key, description: text, service_from: date.optional(), service_to: date.optional() }).strict(),
  /** Billed on the 1st of every month whose 1st falls in from..to. A partial month is its own fact. */
  z.object({ ...base, type: z.literal('lease_charge'), tenant: text, category: key, from: date, to: date, monthly_cents: positive }).strict(),
  z.object({ ...base, type: z.literal('lease_deposit'), tenant: text, date, amount_cents: positive }).strict(),
  /** One check or payment inside a bank deposit; items with the same batch add up to the deposit. */
  z.object({ ...base, type: z.literal('deposit_item'), batch: key, date, tenant: text, category: key, amount_cents: positive }).strict(),
  z.object({ ...base, type: z.literal('owner_record'), date, kind: z.enum(['distribution', 'contribution']), amount_cents: positive, description: text }).strict(),
  z.object({ ...base, type: z.literal('depreciation'), kind: z.enum(['depreciation', 'amortization']), date, amount_cents: positive, monthly_from: month.optional(), monthly_to: month.optional() }).strict(),
  /** One line of a CPA adjusting or year-end reclassification entry, or of the opening balances. */
  z.object({ ...base, type: z.literal('cpa_line'), entry: key, date, account: text, side, amount_cents: positive, description: text }).strict(),
  z.object({ ...base, type: z.literal('opening_line'), date, account: text, side, amount_cents: positive }).strict(),
])
export type Fact = z.infer<typeof FactSchema>
export type FactOf<T extends Fact['type']> = Extract<Fact, { type: T }>

export const PAPER_FACTS: Record<string, readonly Fact['type'][]> = {
  bank_statement: ['bank_balance', 'bank_transaction'],
  manager_statement: ['manager_balance', 'manager_charge', 'manager_receipt', 'manager_payment', 'manager_remittance'],
  loan_statement: ['loan_payment', 'loan_balance', 'escrow_payment'],
  closing_statement: ['closing_line'],
  tax_bill: ['bill'],
  insurance_bill: ['bill'],
  invoice: ['bill'],
  lease: ['lease_charge', 'lease_deposit'],
  deposit_detail: ['deposit_item'],
  owner_record: ['owner_record'],
  cpa_schedule: ['depreciation', 'cpa_line'],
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
  sha256,
  period_start: date,
  period_end: date,
  status: z.enum(['readable', 'partial', 'unreadable']),
  note: z.string().max(2000).optional(),
  facts: z.array(FactSchema).max(5000),
}).strict()
export type Paper = z.infer<typeof PaperSchema>

/** Accounts the engine itself needs. Categories (rent, repairs, ...) are named per company. */
export const ROLES = ['receivable', 'payable', 'deposits_held', 'prepaid', 'loan_interest', 'loan_fees', 'closing_deposits',
  'depreciation', 'accumulated_depreciation', 'amortization', 'accumulated_amortization', 'distributions', 'contributions',
  'due_from_affiliates', 'due_to_affiliates', 'retained_earnings'] as const
export type Role = (typeof ROLES)[number]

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
  managers: z.array(z.object({ key, name: text, account: text, ...span }).strict()).default([]),
  loans: z.array(z.object({ key, lender: text, principal_account: text, escrow_account: text.optional(), ...span }).strict()).default([]),
  /** Categories whose bills are spread evenly over their service months (accrual companies only). */
  spread_categories: z.array(key).default([]),
  /** Bank lines that need no paper of their own (bank fees, interest). Each rule names its support. */
  bank_rules: z.array(z.object({ contains: z.string().trim().min(3).max(200), category: key, document: text, reason: text }).strict()).default([]),
  /** Papers expected besides the monthly bank, manager and loan statements. */
  expects: z.array(z.object({ kind: z.enum(PAPER_KINDS), subject: key.optional(), every: z.enum(['year', 'once']), month: z.number().int().min(1).max(12).default(12) }).strict()).default([]),
  capitalize_over_cents: positive.default(500_000),
}).strict()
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
      distributions: ['equity'], contributions: ['equity'], due_from_affiliates: ['asset', 'liability'], due_to_affiliates: ['asset', 'liability'], retained_earnings: ['equity'],
    }
    for (const [role, name] of Object.entries(c.roles)) need(name as string, `the ${role} role`, ROLE_TYPE[role as Role])
    if (!c.roles.retained_earnings) say('choose a retained_earnings account')
    for (const [cat, name] of Object.entries(c.categories)) need(name, `category ${cat}`)
    for (const b of c.bank_accounts) need(b.account, `bank account ${b.key}`, ['asset'])
    for (const m of c.managers) need(m.account, `manager ${m.key}`, ['asset'])
    for (const l of c.loans) { need(l.principal_account, `loan ${l.key}`, ['liability']); if (l.escrow_account) need(l.escrow_account, `loan ${l.key} escrow`, ['asset']) }
    // A rule for every "CHECK" would book lines nobody has looked at.
    for (const r of c.bank_rules) if (namesNobody(r.contains)) say(`the bank rule for "${r.contains}" names nobody; a rule must say whose charge it is`)
    const held = [...c.bank_accounts, ...c.managers].map((x) => x.account)
    if (new Set(held).size !== held.length) say('each bank account and manager needs its own ledger account')
    const keys = [...c.bank_accounts, ...c.managers, ...c.loans].map((x) => x.key)
    if (new Set(keys).size !== keys.length) say('bank account, manager and loan keys must differ from each other')
  }
  return out
}

/** Problems that stop a paper from being used: wrong place, wrong hash, or an amount not in its quote. */
export function checkPaper(p: Paper, setup: Setup): string[] {
  const out: string[] = []
  const c = setup.companies.find((x) => x.id === p.company)
  if (!c) return [`company "${p.company}" is not in the setup file`]
  if (p.period_end < p.period_start) out.push('the period ends before it starts')
  const keys = p.kind === 'bank_statement' ? c.bank_accounts : p.kind === 'manager_statement' ? c.managers : p.kind === 'loan_statement' ? c.loans : null
  if (keys && !keys.some((k) => k.key === p.subject)) out.push(`subject "${p.subject ?? ''}" is not one of this company's ${p.kind.replace('_statement', '')} keys`)
  if (p.status === 'readable' && !p.facts.length) out.push('nothing was read from it; mark it unreadable or partial and say why')
  if (p.status === 'unreadable' && p.facts.length) out.push('an unreadable paper cannot carry facts; mark it partial')
  const seen = new Set<string>()
  for (const f of p.facts) {
    if (seen.has(f.id)) out.push(`fact ${f.id} appears twice`)
    seen.add(f.id)
    if (!PAPER_FACTS[p.kind].includes(f.type)) out.push(`fact ${f.id}: a ${p.kind} cannot carry a ${f.type}`)
    if (f.source.document !== p.document || f.source.sha256 !== p.sha256) out.push(`fact ${f.id} names a different document or hash than its paper`)
    // A misread year or month puts a line in the wrong books, so statement lines must fall inside the statement.
    if ((p.kind === 'bank_statement' || p.kind === 'manager_statement') && 'date' in f) {
      const opening = 'when' in f && f.when === 'opening'
      const first = opening ? new Date(Date.parse(`${p.period_start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : p.period_start
      if (f.date < first || f.date > p.period_end) out.push(`fact ${f.id} is dated ${f.date}, outside the statement period`)
    }
    const printed = quotedCents(f.source.quote)
    for (const field of amountFields(f)) {
      const v = Math.abs(amountOf(f, field))
      if (v !== 0 && !printed.has(v)) out.push(`fact ${f.id}: ${field} ${(v / 100).toFixed(2)} is not printed in its quoted text`)
    }
    if (f.type === 'loan_payment' && f.principal_cents + f.interest_cents + f.escrow_cents + f.fees_cents !== f.total_cents) out.push(`fact ${f.id}: principal, interest, escrow and fees do not add up to the payment`)
    if (f.type === 'bill' && (!f.service_from !== !f.service_to || (f.service_from && f.service_to! < f.service_from))) out.push(`fact ${f.id}: give both service dates, in order`)
    if (f.type === 'depreciation' && (!f.monthly_from !== !f.monthly_to || (f.monthly_from && f.monthly_to! < f.monthly_from))) out.push(`fact ${f.id}: give both monthly_from and monthly_to, in order`)
    if (f.type === 'lease_charge' && f.to < f.from) out.push(`fact ${f.id}: the charge ends before it starts`)
  }
  return out
}
