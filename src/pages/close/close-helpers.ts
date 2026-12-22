// Response shapes of /api/close (server/lib/close.ts) and what the page derives from them.
import type { Tone } from '../../components/ui/badge-tone'
import { formatCurrency } from '../../lib/format'

export type CheckStatus = 'passed' | 'not_applicable' | 'acknowledged' | 'needs_reason' | 'failed'
export type CloseCheck = {
  key: string; label: string; severity: 'blocking' | 'warning'; ok: boolean | null; difference_cents: number | null
  detail: string; items: unknown; fingerprint: string; acknowledged: { reason: string; by: string; at: string } | null; status: CheckStatus
}
export type CloseStatus = 'not_started' | 'open' | 'blocked' | 'ready' | 'closed' | 'locked'
export type CloseRow = {
  entity: { id: string; name: string; accounting_basis: 'accrual' | 'cash'; ledger_start_date: string | null }
  month: string; month_end: string; status: CloseStatus; adopted_from: string | null; undeposited_days: number
  signed_by: string | null; signed_at: string | null; days_to_close: number | null
  checks: CloseCheck[]; notes: { note: string; by: string; at: string }[]; state_hash: string | null
}
export type TrialBalanceRow = { account_id: string; number: string | null; qb_name: string; account_type: string; debit_cents: number; credit_cents: number; net_cents: number }
export type ClosePackage = CloseRow & {
  trial_balance: { as_of: string; debit_cents: number; credit_cents: number; rows: TrialBalanceRow[] } | null
  previous_reasons: Record<string, string>
  can_sign: boolean
}
export type HistoryItem = { entity_id: string; month: string; how: 'closed' | 'locked'; closed_on: string; days_to_close: number }
export type RecurringDue = {
  template_id: string; entity_id: string; entity_name: string; name: string; entry_date: string; amount_cents: number
  total_cap_cents: number; posted_cents: number; debit_account: string; credit_account: string; problem: string | null
}
export type RecurringRun = { month: string; items: RecurringDue[]; skipped: RecurringDue[]; total_cents: number; plan_hash: string; applied: boolean; posted: number }

export const TARGET_DAYS = 2
export const dollars = (cents: number) => formatCurrency(cents / 100)

export const STATUS_LABEL: Record<CloseStatus, string> = {
  not_started: 'Books not started', open: 'Month not over', blocked: 'Needs work', ready: 'Ready to sign', closed: 'Closed', locked: 'Locked without a close',
}
export const STATUS_TONE: Record<CloseStatus, Tone> = { not_started: 'neutral', open: 'neutral', blocked: 'danger', ready: 'pending', closed: 'active', locked: 'warning' }
export const CHECK_LABEL: Record<CheckStatus, string> = { passed: 'Done', not_applicable: 'Not needed', acknowledged: 'Explained', needs_reason: 'Review', failed: 'Fix' }
export const CHECK_TONE: Record<CheckStatus, Tone> = { passed: 'active', not_applicable: 'neutral', acknowledged: 'active', needs_reason: 'warning', failed: 'danger' }

const FIX_PAGE: Record<string, { to: string; label: string }> = {
  trial_balance: { to: '/books/opening-balances', label: 'Opening balances' },
  tenant_activity: { to: '/books/ar-posting', label: 'AR posting' },
  tenant_balances: { to: '/books/ar-posting', label: 'AR posting' },
  tenant_exceptions: { to: '/books/ar-posting', label: 'AR posting' },
  bills: { to: '/books/bills', label: 'Bills' },
  bank: { to: '/books/banking', label: 'Bank matching' },
  undeposited_funds: { to: '/books/banking', label: 'Bank matching' },
  deposits: { to: '/books/deposits', label: 'Security deposits' },
  affiliates: { to: '/books/owner-funds', label: 'Owner funds' },
  quickbooks: { to: '/books/compare', label: 'QuickBooks compare' },
  usual_accounts: { to: '/books/financials', label: 'Financials' },
  account_signs: { to: '/books/financials', label: 'Financials' },
}

/** The page that fixes a check, with the company and month filled in where the page reads them. */
export function fixLink(check: Pick<CloseCheck, 'key' | 'items'>, entityId: string, month: string): { to: string; label: string } {
  const ym = month.slice(0, 7)
  if (check.key === 'recurring_entries') return { to: `/books/close?month=${ym}&view=recurring`, label: 'Recurring entries' }
  if (check.key === 'previous_locked') {
    const first = (check.items as { months?: string[] } | null)?.months?.[0]?.slice(0, 7) ?? ym
    return { to: `/books/close?month=${first}&company=${entityId}`, label: monthLabel(first) }
  }
  const page = FIX_PAGE[check.key] ?? { to: '/books/close', label: 'Month-end close' }
  return { to: `${page.to}?entity=${entityId}&month=${ym}`, label: page.label }
}

export function monthLabel(month: string): string {
  return new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

/** The month being closed by default: the one before today's (the ledger runs on US Central time). */
export function lastMonth(now: Date = new Date()): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit' }).format(now)
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7))
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

/** Open months before the company's first required close: history from the old books, oldest first. */
export function historyMonths(row: Pick<CloseRow, 'checks' | 'adopted_from'>): string[] {
  const items = row.checks.find((k) => k.key === 'previous_locked')?.items as { months?: string[] } | null | undefined
  return (items?.months ?? []).filter((m) => row.adopted_from !== null && m < row.adopted_from).sort()
}

/** The next company ready to sign after this one, in board order, starting over at the top. */
export function nextReady(rows: CloseRow[], current: string): CloseRow | null {
  const at = rows.findIndex((r) => r.entity.id === current)
  return [...rows.slice(at + 1), ...rows.slice(0, Math.max(at, 0))].find((r) => r.status === 'ready') ?? null
}

/** What still needs a person: failed checks first, then warnings without a reason. */
export function openChecks(row: Pick<CloseRow, 'checks'>): CloseCheck[] {
  return [...row.checks.filter((k) => k.status === 'failed'), ...row.checks.filter((k) => k.status === 'needs_reason')]
}

/** Warnings that often clear by themselves once another check is finished: no reason is asked until then. */
const WAITS_ON: Record<string, string[]> = { undeposited_funds: ['bank'], usual_accounts: ['bank', 'recurring_entries', 'tenant_activity'] }

/** The failed check to finish before this warning means anything, or null. */
export function waitsFor(check: Pick<CloseCheck, 'key' | 'status'>, checks: CloseCheck[]): CloseCheck | null {
  if (check.status !== 'needs_reason') return null
  const first = WAITS_ON[check.key] ?? []
  return checks.find((k) => k.status === 'failed' && first.includes(k.key)) ?? null
}

/** "closed Nov 2, day 2" style summary; null while open. */
export function closedText(row: Pick<CloseRow, 'days_to_close'>): string | null {
  return row.days_to_close === null ? null : row.days_to_close === 1 ? '1 day' : `${row.days_to_close} days`
}

/** Names inside a check's items, for the list under its explanation. */
export function itemLines(items: unknown): string[] {
  if (!Array.isArray(items)) return []
  return (items as Record<string, unknown>[]).map((i) => {
    const cents = [i.net_cents, i.cents, i.last_cents].find((v): v is number => typeof v === 'number')
    const name = typeof i.account === 'string' ? i.account : typeof i.name === 'string' ? i.name : `${String(i.kind ?? 'item').replace(/_/g, ' ')} ${String(i.date ?? '')}`.trim()
    return [name, cents === undefined ? '' : `${typeof i.last_cents === 'number' ? 'last ' : ''}${dollars(cents)}`, typeof i.why === 'string' ? i.why : ''].filter(Boolean).join(' · ')
  })
}
