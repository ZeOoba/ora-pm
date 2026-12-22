// QuickBooks comparison: plan a month's trial balance import and shape the comparison.
// FINANCIAL-DECISION CODE (refute-gated). The measure (unexplained cents) is the database's:
// migration 0049's qb_unexplained_cents. compareRows repeats it so the page and the close agree.
import { z } from 'zod'
import { isRealIsoDate, parseCents } from './gl'
import { MAX_TB_CHARS, planOpeningBalance, type ChartAccount, type OpeningPlan } from './gl-opening-balance'

const monthStart = z.string().refine((s) => isRealIsoDate(s) && s.endsWith('-01'), 'Must be the first day of a month (YYYY-MM-01)')
const uuid = z.string().uuid('Must be a uuid')

export const MonthSchema = monthStart
export const TrialBalanceImportSchema = z.object({
  month: monthStart,
  csv: z.string().min(1).max(MAX_TB_CHARS),
  file_name: z.string().trim().min(1).max(300),
  apply: z.boolean().optional(),
  expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()

/** Signed decimal dollars, e.g. "-120.50", as an exact string. */
const signedAmount = z.string().max(24).refine((s) => parseSignedCents(s) !== null, 'Enter an amount other than zero, like 120.50 or -120.50')

export const ExplainSchema = z.object({
  month: monthStart,
  document_name: z.string().trim().min(3, 'Name the document').max(300),
  document_page: z.number().int().positive().max(100_000).nullish(),
  reason: z.string().trim().min(10, 'Say why the books differ (at least 10 characters)').max(2000),
  lines: z.array(z.object({ account_id: uuid, amount: signedAmount }).strict()).min(1).max(200),
}).strict().refine((b) => new Set(b.lines.map((l) => l.account_id)).size === b.lines.length, 'An account is listed twice')

export const CarryForwardSchema = z.object({
  month: monthStart,
  apply: z.boolean().optional(),
  expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()

export function parseSignedCents(s: string): number | null {
  const t = s.trim()
  const cents = parseCents(t.replace(/^-/, ''))
  return cents ? (t.startsWith('-') ? -cents : cents) : null
}

export function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10)
}

/** The opening-balance parser, with its messages reworded for a monthly comparison. */
export function planComparisonImport(csv: string, chart: ChartAccount[], month: string, basis: 'accrual' | 'cash'): OpeningPlan {
  const plan = planOpeningBalance(csv, chart, { asOf: monthEnd(month), basis })
  const say = (m: string) => m
    .replace('but the opening balance is as of', 'but the month being compared ends')
    .replace('the opening balance includes it', 'the comparison includes it')
    .replace(/opening balance/g, 'trial balance')
  return { ...plan, errors: plan.errors.map(say), warnings: plan.warnings.map(say) }
}

export type CompareCents = { account_id: string | null; ledger_cents: number | string; qb_cents: number | string; explained_cents: number | string }
export type CompareRow = {
  account_id: string | null
  number: string | null
  qb_name: string
  account_type: string
  /** All debit-positive. */
  ledger_cents: number
  qb_cents: number
  difference_cents: number
  explained_cents: number
  unexplained_cents: number
}

export const PRIOR_EARNINGS_LABEL = "Earlier years' earnings (choose this company's retained earnings account)"

function int(v: number | string): number {
  const n = Number(v)
  if (!Number.isSafeInteger(n)) throw new Error(`comparison: ${String(v)} is not a whole number of cents`)
  return n
}

export function compareRows(cents: CompareCents[], chart: ChartAccount[]): { rows: CompareRow[]; unexplained_cents: number; accounts_open: number } {
  const byId = new Map(chart.map((a) => [a.id, a]))
  const rows = cents.map((c): CompareRow => {
    const a = c.account_id === null ? null : byId.get(c.account_id)
    if (a === undefined) throw new Error(`comparison: account ${String(c.account_id)} is not in this company's chart`)
    const [ledger, qb, explained] = [int(c.ledger_cents), int(c.qb_cents), int(c.explained_cents)]
    return {
      account_id: c.account_id, number: a?.number ?? null, qb_name: a?.qb_name ?? PRIOR_EARNINGS_LABEL, account_type: a?.account_type ?? 'equity',
      ledger_cents: ledger, qb_cents: qb, difference_cents: ledger - qb, explained_cents: explained, unexplained_cents: ledger - qb - explained,
    }
  }).sort((x, y) => (x.number ?? '\uffff').localeCompare(y.number ?? '\uffff', 'en-US', { numeric: true }) || x.qb_name.localeCompare(y.qb_name))
  return {
    rows,
    unexplained_cents: rows.reduce((s, r) => s + Math.abs(r.unexplained_cents), 0),
    accounts_open: rows.filter((r) => r.unexplained_cents !== 0).length,
  }
}

export type Explanation = { id: string; account_id: string; amount_cents: number; document_name: string; document_page: number | null; reason: string }

/**
 * Last month's explanations that still hold: the account has no explanation this month, last
 * month's difference was fully explained, and this month's difference is the same to the cent.
 */
export function planCarryForward(prevRows: CompareRow[], prevExplanations: Explanation[], rows: CompareRow[]): Omit<Explanation, 'id'>[] {
  const prev = new Map(prevRows.map((r) => [r.account_id, r]))
  const now = new Map(rows.map((r) => [r.account_id, r]))
  return prevExplanations.filter((x) => {
    const p = prev.get(x.account_id)
    const n = now.get(x.account_id)
    return !!p && !!n && p.unexplained_cents === 0 && n.explained_cents === 0 && n.difference_cents !== 0 && n.difference_cents === p.difference_cents
  }).map(({ id: _id, ...x }) => x)
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
