// Papers in the shapes managers, lenders and preparers really send, written by hand: profit-and-loss reports in whole
// dollars with no payee, date or page, known by an address, one per property, repeated by a year report; an
// amortization schedule; a tax return; a closing with a line nobody can read. Everything is invented.
import { PaperSchema, SetupSchema, coverage, gaps, ledgerLines, rebuild, trialBalanceAt, type CompanyInput, type Paper, type Resolution } from '../../server/lib/rebuild'

export type F = { type: string } & Record<string, unknown>
const text = (n: number, whole: boolean) => { const s = (Math.abs(n) / 100).toLocaleString('en-US', whole ? {} : { minimumFractionDigits: 2 }); return n < 0 ? `(${s})` : s }

/** quote: what the page prints. By default a label and the amounts, as the paper prints them. */
export function sheet(id: string, kind: string, span: [string, string], facts: F[], over: Record<string, unknown> = {}): Paper {
  const whole = over.amounts === 'whole_dollars' || over.amounts === 'spreadsheet'
  const identity = over.source_uri ? { source_uri: over.source_uri } : { sha256: Buffer.from(id).toString('hex').padEnd(64, '0').slice(0, 64) }
  const document = `${id}.txt`
  return PaperSchema.parse({
    format: 'rebuild-facts/1', id, kind, company: 'willow', document, ...identity, period_start: span[0], period_end: span[1], status: 'readable', ...over,
    facts: facts.map(({ quote, ...f }, i) => ({
      id: `f${i + 1}`, ...f,
      source: { document, ...identity, section: `line ${i + 1}`, quote: quote ?? `${String(f.category ?? f.type)} amount ${Object.entries(f).filter(([k]) => k.endsWith('_cents')).map(([, v]) => text(v as number, whole)).join(' ')}` },
    })),
  })
}

export const willow = (over: Partial<CompanyInput> = {}): CompanyInput => ({
  id: 'willow', name: 'Willow Bend Storage LLC', basis: 'cash', books_from: '2023-01',
  accounts: ([['Bank', 'asset'], ['Held by Pinecrest', 'asset'], ['AR', 'asset'], ['Building', 'asset'], ['Improvements', 'asset'], ['Accum', 'asset'], ['Closing', 'asset'], ['AP', 'liability'], ['Deposits', 'liability'], ['Note', 'liability'],
    ['Capital', 'equity'], ['Draws', 'equity'], ['RE', 'equity'], ['Rent', 'income'], ['Repairs', 'expense'], ['Utilities', 'expense'], ['PM Fee', 'expense'], ['Interest', 'expense'], ['Depr', 'expense']] as const).map(([name, type]) => ({ name, type })),
  roles: { receivable: 'AR', payable: 'AP', deposits_held: 'Deposits', loan_interest: 'Interest', closing_deposits: 'Closing', depreciation: 'Depr', accumulated_depreciation: 'Accum', distributions: 'Draws', contributions: 'Capital', retained_earnings: 'RE' },
  categories: { rent: 'Rent', repairs: 'Repairs', utilities: 'Utilities', fee: 'PM Fee', building: 'Building' },
  managers: [{ key: 'pine', name: 'Pinecrest Mgmt', account: 'Held by Pinecrest', from: '2023-01' }], ...over,
})
export const twoSites = { properties: [{ key: 'east', name: 'East lot', from: '2023-01' }, { key: 'west', name: 'West lot', from: '2023-01' }] }

export const month = (m: string): [string, string] => [`2023-${m}-01`, `2023-${m}-${m === '02' ? '28' : ['04', '06', '09', '11'].includes(m) ? '30' : '31'}`]
/** A month's profit and loss: [category, whole dollars]. Income is a receipt, the rest are costs. */
export function report(m: string, lines: [string, number][], over: Record<string, unknown> = {}, more: F[] = []): Paper {
  const span = month(m)
  const id = String(over.id ?? `pine-${m}`)
  return sheet(id, 'manager_statement', span, [...lines.map(([category, dollars]) => ({ type: category === 'rent' ? 'manager_receipt' : 'manager_payment', category, amount_cents: dollars * 100, period: { from: span[0], to: span[1] } })), ...more],
    { subject: 'pine', amounts: 'whole_dollars', source_uri: `https://files.example.test/${id}`, ...over, id })
}
export const closingCash = (m: string, dollars: number): F => ({ type: 'manager_balance', when: 'closing', date: month(m)[1], amount_cents: dollars * 100 })

export function books(papers: Paper[], over: Partial<CompanyInput> = {}, resolutions: Resolution[] = [], through = '2023-03') {
  const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through, companies: [willow(over)] })
  const r = rebuild(setup, papers, resolutions, '2024-06-30')
  const months = coverage(setup, r)
  const at = (m: string) => months.find((x) => x.month === `2023-${m}`)!
  return {
    ...r, setup, months, at, gapList: gaps(setup, r, months).gaps,
    tb: (m = through.slice(5)) => Object.fromEntries(trialBalanceAt(ledgerLines(r.entries, 'willow'), setup.companies[0], `2023-${m}`).map((x) => [x.account, x.net_cents])),
    proof: (m: string, account: string) => at(m).accounts.find((x) => x.account === account),
  }
}
