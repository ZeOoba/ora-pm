// Books to be examined: the app's own ledger, a rebuilt ledger, or an imported QuickBooks journal.
import { parseCsv, parseTbAmount, splitQbAccountLabel } from '../gl-opening-balance'
import type { AccountType } from '../gl'
import type { Company } from './facts'

export type BookLine = { account: string; debit_cents: number; credit_cents: number; memo?: string }
export type BookEntry = {
  id: string; company: string; date: string; type?: string; num?: string; name?: string; memo: string; lines: BookLine[]
  /** Who it is with, when the books know it for certain (a vendor or lease record). Beats comparing names. */
  party?: string
  /** The other company of a transfer, when the books know it. */
  counterparty?: string
  /** Made from a bill or tenant record: those records, not this entry, answer "entered twice?" and "a month missing?". */
  fromBills?: boolean
  /** Made from an imported bank line. */
  fromBank?: boolean
}
export type BookCompany = {
  id: string; name: string; aliases: string[]; basis: 'accrual' | 'cash'
  /** First and last month the books cover, YYYY-MM. */
  from: string; through: string
  accounts: { name: string; type: AccountType; number?: string }[]
  capitalize_over_cents: number
}
export type Books = {
  companies: BookCompany[]; entries: BookEntry[]
  // Only the app has these; imported and rebuilt books leave them out.
  /** Entries voided or reversed, with the entries that did it. */
  undone?: string[]
  /** Costs by the date they belong to, for monthly items. */
  items?: { company: string; party: string; name: string; account: string; date: string; cents: number }[]
  /** Days a party is under contract; no monthly item is expected outside them. */
  active?: Map<string, { from: string; to: string }>
  /** "company|YYYY-MM" of months whose bank lines are in. */
  banked?: Set<string>
  /** Bank lines waiting to be entered. */
  waiting?: { company: string; date: string; cents: number; text: string }[]
}

export const bookCompany = (c: Company, through: string): BookCompany =>
  ({ id: c.id, name: c.name, aliases: c.aliases, basis: c.basis, from: c.books_from, through, accounts: c.accounts, capitalize_over_cents: c.capitalize_over_cents })

function isoDate(s: string): string | null {
  const t = s.trim()
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(t)
  const iso = us ? `${us[3].length === 2 ? `20${us[3]}` : us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}` : t
  const d = new Date(`${iso}T00:00:00Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(iso) ? iso : null
}

/**
 * QuickBooks Desktop's Journal report as CSV: Trans #, Type, Date, Num, Name, Memo, Account, Debit,
 * Credit. The first line of a transaction carries its number and date; QuickBooks leaves them blank
 * on the rest. Any problem is an error: books with a missing line are not examined.
 */
export function parseQbJournal(csv: string, company: { id: string; accounts: { name: string; number?: string }[] }): { entries: BookEntry[]; errors: string[] } {
  const errors: string[] = []
  const rows = parseCsv(csv)
  const norm = (s: string) => s.trim().toLowerCase()
  const hi = rows.findIndex((r) => ['date', 'account', 'debit', 'credit'].every((h) => r.some((c) => norm(c) === h)))
  if (hi < 0) return { entries: [], errors: ['no header row with Date, Account, Debit and Credit'] }
  const header = rows[hi].map(norm)
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h))
  const ci = { trans: col('trans #', 'trans#', 'trans no'), type: col('type'), date: col('date'), num: col('num'), name: col('name'), memo: col('memo', 'memo/description'), account: col('account'), debit: col('debit'), credit: col('credit') }
  if (ci.trans < 0) return { entries: [], errors: ['no "Trans #" column; add it to the Journal report'] }
  const byName = new Map(company.accounts.map((a) => [a.name, a.name]))
  const byNumber = new Map(company.accounts.filter((a) => a.number).map((a) => [a.number!, a.name]))
  const entries: BookEntry[] = []
  const seen = new Set<string>()
  let cur: BookEntry | null = null
  let curTrans = ''
  const close = () => {
    if (!cur) return
    const net = cur.lines.reduce((s, l) => s + l.debit_cents - l.credit_cents, 0)
    if (net !== 0 || cur.lines.length < 2) errors.push(`transaction ${cur.id} does not balance; a line may be missing`)
    entries.push(cur)
    cur = null
  }
  for (let i = hi + 1; i < rows.length && errors.length < 50; i++) {
    const cell = (k: number) => (k < 0 ? '' : (rows[i][k] ?? '').trim())
    const label = cell(ci.account)
    // Rows with no account are QuickBooks' per-transaction subtotals, the grand total and blank lines.
    if (!label || /^total$/i.test(label)) continue
    const trans = cell(ci.trans)
    if (trans && !(cur && trans === curTrans)) {
      close()
      const date = isoDate(cell(ci.date))
      if (!date) { errors.push(`row ${i + 1}: "${cell(ci.date)}" is not a date`); continue }
      if (seen.has(trans)) errors.push(`row ${i + 1}: transaction ${trans} appears in two places`)
      seen.add(trans)
      curTrans = trans
      cur = { id: `${company.id}#${trans}`, company: company.id, date, type: cell(ci.type), num: cell(ci.num), name: cell(ci.name), memo: cell(ci.memo), lines: [] }
    }
    if (!cur) { errors.push(`row ${i + 1}: a line before the first transaction`); continue }
    const { name, number } = splitQbAccountLabel(label)
    const account = (number && byNumber.get(number)) || byName.get(name)
    const [dr, cr] = [parseTbAmount(cell(ci.debit)), parseTbAmount(cell(ci.credit))]
    if (!account) errors.push(`row ${i + 1}: "${label}" is not in this company's chart`)
    else if (dr === null || cr === null || (dr > 0 && cr > 0)) errors.push(`row ${i + 1}: the amounts cannot be read`)
    else if (dr || cr) cur.lines.push({ account, debit_cents: dr, credit_cents: cr, memo: cell(ci.memo) })
    if (cur && !cur.name) cur.name = cell(ci.name)
  }
  close()
  return { entries, errors }
}
