import type { CompareRow } from '../../../server/lib/compare'

export type EntityStatus = { id: string; name: string; accounting_basis: string; months: { month: string; unexplained_cents: number | null }[] }
export type Explanation = { id: string; account_id: string; amount_cents: number; document_name: string; document_page: number | null; reason: string; created_by: string; created_at: string }
export type MonthData = {
  entity: { id: string; name: string; accounting_basis: string }
  month: string
  trial_balance: { id: string; file_name: string; imported_by: string; imported_at: string } | null
  rows: CompareRow[]
  unexplained_cents: number
  accounts_open: number
  tied: boolean
  explanations: Explanation[]
}
export type ImportPlan = { lines: unknown[]; debit_cents: number; credit_cents: number; errors: string[]; warnings: string[]; plan_hash: string; applied: boolean }
export type CarryPlan = { explanations: Omit<Explanation, 'id' | 'created_by' | 'created_at'>[]; plan_hash: string }

/** YYYY-MM from the address bar, or the last month that has ended. */
export function pickMonth(raw: string | null, today = new Date()): string {
  if (raw && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return raw
  return new Date(Date.UTC(today.getFullYear(), today.getMonth() - 1, 1)).toISOString().slice(0, 7)
}

export function monthName(ym: string): string {
  return new Date(`${ym}-15T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

/** Exact signed dollars for the API, e.g. -120.05. */
export function centsText(c: number): string {
  const a = Math.abs(c)
  return `${c < 0 ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`
}

/** Months from January of a year, up to and including `last` (YYYY-MM). */
export function monthsOfYear(year: string, last: string): string[] {
  return Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`).filter((m) => m <= last)
}

/** The rows a bookkeeper has to look at: any difference, or an explanation with nothing left to explain. */
export const needsAttention = (r: CompareRow) => r.difference_cents !== 0 || r.explained_cents !== 0

/** One mistake is off in two accounts, so a total of the dollars would count it twice; the month shows each account's own amount. */
export function statusText(cents: number | null): string {
  return cents === null ? 'Not imported' : cents === 0 ? 'Tied' : 'Not tied'
}

const dollars = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)

/** Which accounts are off and by how much, largest first: "2 accounts are off: Repairs by $20.00, Rent by -$5.00." */
export function offText(rows: Pick<CompareRow, 'qb_name' | 'unexplained_cents'>[], show = 3): string {
  const off = rows.filter((r) => r.unexplained_cents !== 0).sort((a, b) => Math.abs(b.unexplained_cents) - Math.abs(a.unexplained_cents))
  const more = off.length - show
  return `${off.length} account${off.length === 1 ? ' is' : 's are'} off: ${off.slice(0, show).map((r) => `${r.qb_name} by ${dollars(r.unexplained_cents)}`).join(', ')}${more > 0 ? `, and ${more} more below` : ''}.`
}

/** The account's entries for the month, in Financials. */
export function entriesLink(entityId: string, accountId: string, month: string): string {
  const [y, m] = month.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
  return `/books/financials?${new URLSearchParams({ report: 'account', companies: entityId, account: accountId, range: 'custom', from: `${month}-01`, to: last })}`
}
