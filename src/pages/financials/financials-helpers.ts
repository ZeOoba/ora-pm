import { isPreset, resolvePreset, type DatePreset } from '../../lib/date-range'

// Shapes returned by /api/gl-reports (server/lib/gl-statements.ts).
export type Company = { id: string; name: string; accounting_basis: 'accrual' | 'cash'; ledger_start_date: string | null; opening_balance_date: string | null; has_ledger: boolean }
export type Column = { key: string; label: string; sub: string | null; kind: 'money' | 'percent'; status: 'ok' | 'opening' | 'unavailable'; note: string | null; from: string | null; to: string | null; entity_id: string | null }
export type RowKind = 'heading' | 'group' | 'account' | 'subtotal' | 'total' | 'grand'
export type StatementRow = { id: string; kind: RowKind; label: string; depth: number; values: (number | null)[]; accounts: { entity_id: string; account_id: string }[] }
export type Check = { id: string; label: string; ok: boolean; items: { column: string; left_cents: number; right_cents: number }[] }
export type Treatment = { account: string; companies: string[]; shown_as: string; reason: string; review: boolean }
export type Statement = {
  kind: string; title: string; period: string; basis: 'accrual' | 'cash' | 'mixed'; basis_label: string
  companies: { id: string; name: string; basis: string }[]
  ok: boolean; columns: Column[]; rows: StatementRow[]; checks: Check[]; problems: string[]; warnings: string[]; treatments: Treatment[]
}
export type LedgerRow = { id: string; kind: 'entry' | 'year_close'; date: string; entry_id: string | null; source: string | null; memo: string; debit_cents: number; credit_cents: number; balance_cents: number }
export type AccountLedger = {
  account: { id: string; number: string | null; name: string; account_type: string }; company: { id: string; name: string; basis: string }
  from: string; to: string; normal: 'debit' | 'credit'; ok: boolean
  opening_cents: number | null; ending_cents: number | null; debit_cents: number | null; credit_cents: number | null
  rows: LedgerRow[]; checks: Check[]; problems: string[]; warnings: string[]
}
export type JournalEntry = {
  id: string; entry_date: string; memo: string; source: string; posted_by: string; posted_at: string
  document: { doc_type: string; event: string } | null; reversed_by: { id: string; entry_date: string } | null
  lines: { line_no: number; account_id: string; account: string; number: string | null; memo: string | null; debit_cents: number; credit_cents: number }[]
}

export const REPORTS = ['balance-sheet', 'income-statement', 'by-month', 'cash-flow', 'trial-balance', 'account'] as const
export type Report = (typeof REPORTS)[number]
export const REPORT_LABEL: Record<Report, string> = {
  'balance-sheet': 'Balance sheet', 'income-statement': 'Income statement', 'by-month': 'By month', 'cash-flow': 'Cash flow', 'trial-balance': 'Trial balance', account: 'Account detail',
}
/** Reports that show one day (or end on one) rather than a range. */
export const isPointInTime = (r: Report) => r === 'balance-sheet' || r === 'trial-balance' || r === 'by-month'

export type Filters = {
  report: Report
  /** Empty = every company that has a ledger. */
  companies: string[]
  preset: DatePreset | 'custom'
  from: string
  to: string
  compare: string
  combined: boolean
  account: string
}
const ISO = /^\d{4}-\d{2}-\d{2}$/
export function parseFilters(sp: URLSearchParams, today: Date = new Date()): Filters {
  const report = REPORTS.find((r) => r === sp.get('report')) ?? 'balance-sheet'
  const base = {
    report, companies: (sp.get('companies') ?? '').split(',').filter(Boolean), compare: sp.get('compare') ?? '', combined: sp.get('view') === 'total', account: sp.get('account') ?? '',
  }
  const [from, to, raw] = [sp.get('from') ?? '', sp.get('to') ?? '', sp.get('range')]
  if (raw === 'custom' && ISO.test(from) && ISO.test(to) && from <= to) return { ...base, preset: 'custom', from, to }
  const preset: DatePreset = isPreset(raw) ? raw : 'last_month'
  const r = resolvePreset(preset, today)
  return { ...base, preset, from: r.from, to: r.to }
}

const pad = (n: number) => String(n).padStart(2, '0')
export const COMPARE_OPTIONS: Partial<Record<Report, { value: string; label: string }[]>> = {
  'balance-sheet': [{ value: 'month', label: 'End of prior month' }, { value: 'year_end', label: 'End of prior year' }, { value: 'year', label: 'Same day last year' }],
  'income-statement': [{ value: 'prior_period', label: 'Prior period' }, { value: 'prior_year', label: 'Prior year' }, { value: 'prior_period,prior_year', label: 'Prior period and prior year' }],
}
/** The second balance sheet date for a comparison choice. */
export function compareDate(asOf: string, choice: string): string | null {
  const [y, m, d] = asOf.split('-').map(Number)
  if (choice === 'year_end') return `${y - 1}-12-31`
  if (choice === 'month') { const e = new Date(y, m - 1, 0); return `${e.getFullYear()}-${pad(e.getMonth() + 1)}-${pad(e.getDate())}` }
  if (choice === 'year') {
    const last = (yr: number) => new Date(yr, m, 0).getDate()
    return `${y - 1}-${pad(m)}-${pad(d === last(y) ? last(y - 1) : d)}`
  }
  return null
}

/** The API path for the current filters, or null when something still has to be chosen. */
export function reportPath(f: Filters, withLedger: string[]): string | null {
  const ids = f.companies.length ? f.companies : withLedger
  if (!ids.length) return null
  const compare = (COMPARE_OPTIONS[f.report] ?? []).some((o) => o.value === f.compare) ? f.compare : ''
  const q = new URLSearchParams()
  if (f.report === 'account') {
    if (ids.length !== 1 || !f.account) return null
    q.set('entity_id', ids[0]); q.set('account_id', f.account); q.set('from', f.from); q.set('to', f.to)
    return `/gl-reports/account-ledger?${q}`
  }
  q.set('entity_ids', ids.join(','))
  if (f.report === 'by-month') q.set('through', f.to)
  else if (isPointInTime(f.report)) q.set('as_of', f.to)
  else { q.set('from', f.from); q.set('to', f.to) }
  if (compare) {
    if (f.report === 'balance-sheet') q.set('compare_as_of', compareDate(f.to, compare)!)
    else q.set('compare', compare)
  } else if (f.combined && ids.length > 1 && ['balance-sheet', 'income-statement', 'cash-flow'].includes(f.report)) q.set('view', 'total')
  return `/gl-reports/${f.report === 'by-month' ? 'income-statement-months' : f.report}?${q}`
}

/** Search params for the account detail behind one number, or null when the number spans several accounts or companies. */
export function drillParams(col: Column, row: StatementRow): URLSearchParams | null {
  if (row.kind !== 'account' || col.kind !== 'money' || !col.entity_id || !col.to || col.status === 'unavailable') return null
  const mine = row.accounts.filter((a) => a.entity_id === col.entity_id)
  if (mine.length !== 1) return null
  return new URLSearchParams({ report: 'account', companies: col.entity_id, account: mine[0].account_id, range: 'custom', from: col.from ?? `${col.to.slice(0, 4)}-01-01`, to: col.to })
}

/** 1,234.56, with negatives in parentheses; blank for no value. */
export function amount(cents: number | null): string {
  if (cents === null) return ''
  const a = Math.abs(cents)
  const s = `${Math.floor(a / 100).toLocaleString('en-US')}.${pad(a % 100)}`
  return cents < 0 ? `(${s})` : s
}
export const cellText = (col: Column, v: number | null) => (v === null ? '' : col.kind === 'percent' ? `${(v / 100).toFixed(1)}%` : amount(v))

const SOURCE: Record<string, string> = { manual: 'Journal entry', reversal: 'Reversal', opening_balance: 'Opening balance', ar_posting: 'Tenant charge or payment', document: 'Document' }
export function sourceText(source: string | null, docType?: string | null): string {
  if (source === null) return 'Year end'
  if (docType) { const t = docType.replace(/_/g, ' '); return t[0].toUpperCase() + t.slice(1) }
  return SOURCE[source] ?? source
}
