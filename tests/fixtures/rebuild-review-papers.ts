// Papers for one invented company, written by the second reviewer from docs/rebuild.md before reading the engine or
// the generator. Two properties, a manager who reports in whole dollars, a bank and a loan in cents, a year report and
// a year-end balance sheet. `truth` is worked out here in exact cents and never from the engine.
import { PaperSchema, SetupSchema, coverage, gaps, ledgerLines, rebuild, trialBalanceAt, type CompanyInput, type Paper, type Resolution } from '../../server/lib/rebuild'

type F = { type: string } & Record<string, unknown>
const money = (n: number, whole: boolean) => (Math.abs(n) / 100).toLocaleString('en-US', whole ? {} : { minimumFractionDigits: 2 })
const hex = (s: string) => Buffer.from(s).toString('hex').padEnd(64, '0').slice(-64)
export const lastDay = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).toISOString().slice(0, 10)
export const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)

/** One paper. The quote prints a label and every amount, the way the paper says it prints. */
export function doc(id: string, kind: string, from: string, to: string, facts: F[], over: Record<string, unknown> = {}): Paper {
  const whole = over.amounts === 'whole_dollars' || over.amounts === 'spreadsheet'
  const who = over.source_uri ? { source_uri: over.source_uri } : { sha256: over.sha256 ?? hex(id) }
  return PaperSchema.parse({
    format: 'rebuild-facts/1', id, kind, company: 'kestrel', document: `${id}.pdf`, ...who, period_start: from, period_end: to, status: 'readable', ...over,
    facts: facts.map((f, i) => ({
      id: `r${i + 1}`, ...f,
      source: { document: over.document ?? `${id}.pdf`, ...who, page: 1, quote: `${String(f.description ?? f.category ?? f.type)} printed ${Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([, v]) => money(v as number, whole)).join(' ')}` },
    })),
  })
}

export const kestrel = (over: Partial<CompanyInput> = {}): CompanyInput => ({
  id: 'kestrel', name: 'Kestrel Yard LLC', basis: 'cash', books_from: '2023-01',
  accounts: ([['Checking', 'asset'], ['Held by Marlin', 'asset'], ['Escrow', 'asset'], ['AR', 'asset'], ['AP', 'liability'], ['Deposits', 'liability'], ['Mortgage', 'liability'], ['Capital', 'equity'], ['Draws', 'equity'], ['RE', 'equity'],
    ['Rent', 'income'], ['Late fees', 'income'], ['Repairs', 'expense'], ['Fee', 'expense'], ['Water', 'expense'], ['Interest', 'expense'], ['Depr', 'expense'], ['Accum', 'asset']] as const).map(([name, type]) => ({ name, type })),
  roles: { receivable: 'AR', payable: 'AP', deposits_held: 'Deposits', loan_interest: 'Interest', distributions: 'Draws', contributions: 'Capital', retained_earnings: 'RE', depreciation: 'Depr', accumulated_depreciation: 'Accum' },
  categories: { rent: 'Rent', late: 'Late fees', repairs: 'Repairs', fee: 'Fee', water: 'Water' },
  bank_accounts: [{ key: 'chk', account: 'Checking', from: '2023-01' }],
  managers: [{ key: 'marlin', name: 'Marlin Realty Mgmt', account: 'Held by Marlin', from: '2023-01' }],
  ...over,
})
export const twoYards = [{ key: 'north', name: 'North yard', from: '2023-01' }, { key: 'south', name: 'South yard', from: '2023-01' }]

export type Row = [category: string, cents: number]
const income = (c: string) => c === 'rent' || c === 'late'
export const rows = (m: string, list: Row[]): F[] => list.map(([category, amount_cents]) => ({ type: income(category) ? 'manager_receipt' : 'manager_payment', category, amount_cents, period: { from: `${m}-01`, to: lastDay(m) } }))
export const held = (m: string, cents: number, when = 'closing'): F => ({ type: 'manager_balance', when, date: when === 'closing' ? lastDay(m) : dayBefore(`${m}-01`), amount_cents: cents })
export const pl = (m: string, list: Row[], over: Record<string, unknown> = {}, more: F[] = []): Paper =>
  doc(String(over.id ?? `marlin-${m}`), 'manager_statement', `${m}-01`, lastDay(m), [...rows(m, list), ...more], { subject: 'marlin', ...over })
export const bank = (m: string, open: number, lines: [string, number, string][], over: Record<string, unknown> = {}): Paper =>
  doc(String(over.id ?? `chk-${m}`), 'bank_statement', `${m}-01`, lastDay(m), [
    { type: 'bank_balance', when: 'opening', date: dayBefore(`${m}-01`), amount_cents: open },
    ...lines.map(([date, amount_cents, description]) => ({ type: 'bank_transaction', date, amount_cents, description })),
    { type: 'bank_balance', when: 'closing', date: lastDay(m), amount_cents: open + lines.reduce((s, l) => s + l[1], 0) },
  ], { subject: 'chk', ...over })
export const remit = (date: string, cents: number): F => ({ type: 'manager_remittance', date, amount_cents: cents })
/** A year or other long report by the manager: [category, cents]. */
export const longReport = (id: string, from: string, to: string, list: Row[], over: Record<string, unknown> = {}): Paper =>
  doc(id, 'manager_statement', from, to, list.map(([category, amount_cents]) => ({ type: income(category) ? 'manager_receipt' : 'manager_payment', category, amount_cents, period: { from, to } })), { subject: 'marlin', use: 'control', ...over })

export function run(papers: Paper[], over: Partial<CompanyInput> = {}, through = '2023-03', resolutions: Resolution[] = []) {
  const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through, companies: [kestrel(over)] })
  const r = rebuild(setup, papers, resolutions, '2024-12-31')
  const months = coverage(setup, r)
  return {
    ...r, setup, months, at: (m: string) => months.find((x) => x.month === m)!, gapList: gaps(setup, r, months).gaps,
    tb: (m = through) => Object.fromEntries(trialBalanceAt(ledgerLines(r.entries, 'kestrel'), setup.companies[0], m).map((x) => [x.account, x.net_cents])) as Record<string, number>,
  }
}
export const noBank = { bank_accounts: [] }
