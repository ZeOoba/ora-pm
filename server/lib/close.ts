// Month-end close: request schemas, the response shapes and the recurring-entry plan hash.
// FINANCIAL-DECISION CODE (refute-gated). The database decides everything that matters: migration
// 0049 runs the checks, refuses a sign-off while one fails, and locks the month in the same transaction.
import { z } from 'zod'
import { isRealIsoDate, isUuid, ledgerToday, parseCents } from './gl'

export type CheckStatus = 'passed' | 'not_applicable' | 'acknowledged' | 'needs_reason' | 'failed'
export type CloseCheck = {
  key: string
  label: string
  severity: 'blocking' | 'warning'
  ok: boolean | null
  difference_cents: number | null
  detail: string
  items: unknown
  fingerprint: string
  acknowledged: { reason: string; by: string; at: string } | null
  status: CheckStatus
}
export type CloseStatus = 'not_started' | 'open' | 'blocked' | 'ready' | 'closed' | 'locked'
export type CloseRow = {
  entity: { id: string; name: string; accounting_basis: 'accrual' | 'cash'; ledger_start_date: string | null }
  month: string
  month_end: string
  status: CloseStatus
  /** From this month on, only a signed close can lock a month. */
  adopted_from: string | null
  undeposited_days: number
  signed_by: string | null
  signed_at: string | null
  /** Days after month end: signed on the 2nd = 2. */
  days_to_close: number | null
  checks: CloseCheck[]
  notes: { note: string; by: string; at: string }[]
  state_hash: string | null
}
export type CloseTrialBalance = {
  as_of: string
  debit_cents: number
  credit_cents: number
  rows: { account_id: string; number: string | null; qb_name: string; account_type: string; debit_cents: number; credit_cents: number; net_cents: number }[]
}
/** What the statements page prints: check results, trial balance and notes for one company and month. */
export type ClosePackage = CloseRow & { trial_balance: CloseTrialBalance | null }
/** A property with tenant activity in the month that belongs to no company. */
export type UnassignedProperty = { id: string; name: string }
export type HistoryItem = { entity_id: string; month: string; how: 'closed' | 'locked'; closed_on: string; days_to_close: number }
export type RecurringDue = {
  template_id: string; entity_id: string; entity_name: string; name: string; entry_date: string; amount_cents: number
  total_cap_cents: number; posted_cents: number; debit_account: string; credit_account: string; problem: string | null
}

/** The measured target: every company closed by the second day of the new month. */
export const CLOSE_TARGET_DAYS = 2

const uuid = z.string().refine(isUuid, 'Must be a uuid')
/** YYYY-MM, returned as the first of the month. */
export const MonthSchema = z.string().refine((s) => /^\d{4}-\d{2}$/.test(s) && isRealIsoDate(`${s}-01`), 'Must be a month (YYYY-MM)').transform((s) => `${s}-01`)
const dollars = z.string().max(20).transform((s, ctx) => {
  const cents = parseCents(s)
  if (cents === null || cents === 0) {
    ctx.addIssue({ code: 'custom', message: 'Enter an amount above zero with at most two decimals' })
    return z.NEVER
  }
  return cents
})
const reason = z.string().trim().min(3, 'Write a short reason').max(1000)

export const AcknowledgeSchema = z.object({ check: z.string().regex(/^[a-z_]{1,40}$/), fingerprint: z.string().regex(/^[0-9a-f]{32}$/), reason }).strict()
export const NoteSchema = z.object({ note: z.string().trim().min(1).max(4000) }).strict()
export const SignSchema = z.object({ state_hash: z.string().regex(/^[0-9a-f]{32}$/) }).strict()
export const AdoptSchema = z.object({ entity_ids: z.array(uuid).min(1).max(500), month: MonthSchema }).strict()
export const SettingsSchema = z.object({ undeposited_days: z.number().int().min(0).max(60) }).strict()
export const ContraSchema = z.object({ account_id: uuid, reason }).strict()
export const ReasonSchema = z.object({ reason }).strict()
export const RecurringTemplateSchema = z.object({
  entity_id: uuid,
  name: z.string().trim().min(1).max(200),
  debit_account_id: uuid,
  credit_account_id: uuid,
  monthly: dollars,
  total_cap: dollars,
  start_month: MonthSchema,
  end_month: MonthSchema,
}).strict()
  .refine((t) => t.debit_account_id !== t.credit_account_id, { message: 'Choose two different accounts', path: ['credit_account_id'] })
  .refine((t) => t.end_month >= t.start_month, { message: 'The last month must be on or after the first', path: ['end_month'] })
export const RecurringRunSchema = z.object({
  month: MonthSchema,
  entity_ids: z.array(uuid).min(1).max(500).optional(),
  apply: z.boolean().optional(),
  expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()

/** The month a bookkeeper is closing by default: the one before today's (US Central). */
export function previousMonth(today: string = ledgerToday()): string {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7))
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

/** `count` months ending with `month` (YYYY-MM-01), as the first month. */
export function monthsBack(month: string, count: number): string {
  const n = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - count
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}-01`
}

/** Exactly what a recurring run would post: month, templates and cents. */
export async function recurringPlanHash(month: string, items: Pick<RecurringDue, 'template_id' | 'amount_cents'>[]): Promise<string> {
  const canonical = JSON.stringify([month, items.map((i) => [i.template_id, i.amount_cents]).sort((a, b) => (a[0] < b[0] ? -1 : 1))])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
