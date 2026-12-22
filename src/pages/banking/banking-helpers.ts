import { formatCurrency } from '../../lib/format'
import { decodeIif } from '../books/iif-file'

export type BankAccount = { id: string; entity_id: string; account_id: string; name: string; last4: string; opening_date: string; opening_balance_cents: number; is_active: boolean }
export type OpenItem = { id: string; source: 'ledger' | 'opening' | 'undeposited'; date: string; amount_cents: number; description: string; party: string | null; method: string | null; check_number: string | null; can_split: boolean }
export type BankLine = { id: string; posted_date: string; amount_cents: number; description: string; check_number: string | null }
export type Suggestion = { transaction_ids: string[]; item_ids: string[]; kind: 'match' | 'deposit'; confidence: number; certain: boolean; reason: string; rivals: number }
export type RuleSuggestion = { rule_id: string; name: string; memo?: string; lines?: { account_id: string; net_cents: number; memo: string | null }[]; problem?: string }
export type WorkLine = BankLine & { suggestion: Suggestion | null; hint: string | null; rule: RuleSuggestion | null }
export type WorkList = { lines: WorkLine[]; open_items: OpenItem[]; certain_count: number; /** Months (YYYY-MM) with any bank line, matched or not. */ months: string[] }
export type LedgerAccount = { id: string; qb_name: string; number: string | null; account_type: string; is_active: boolean }
export type RuleLine =
  | { method: 'fixed'; account_id: string; cents: number }
  | { method: 'remainder'; account_id: string }
  | { method: 'interest'; account_id: string; annual_rate_ppm: number; day_count: '30/360' | 'actual/360' | 'actual/365'; loan_account_id: string }

/** `|| 0` keeps a negated zero from showing as -$0.00. */
export const dollars = (cents: number) => formatCurrency((cents || 0) / 100)
/** Cents to the plain text the API reads back exactly. */
export function centsText(cents: number): string {
  const a = Math.abs(cents)
  return `${cents < 0 ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`
}
/** What a person typed, in cents; null when it is not an amount. */
export function typedCents(text: string): number | null {
  const m = /^(-?)\$?(\d{1,3}(?:,\d{3})+|\d{1,12})?(?:\.(\d{1,2}))?$/.exec(text.trim())
  if (!m || (m[2] === undefined && m[3] === undefined)) return null
  const n = Number((m[2] ?? '0').replace(/,/g, '')) * 100 + Number((m[3] ?? '').padEnd(2, '0'))
  return n === 0 ? 0 : m[1] ? -n : n
}
export const errorText = (e: unknown) => {
  const body = (e as { body?: { error?: unknown } } | null)?.body
  return typeof body?.error === 'string' ? body.error : e instanceof Error ? e.message : 'Something went wrong'
}
/** The lines to settle one by one. Settling one of two equal lines makes the other certain; a line someone was already
 *  shown (`seen`) stays in this list then, or it would seem to vanish. `together`: some certain match is only in the card above. */
export function toSettle(lines: WorkLine[], seen: ReadonlySet<string>): { waiting: WorkLine[]; together: boolean } {
  return { waiting: lines.filter((l) => !l.suggestion?.certain || seen.has(l.id)), together: lines.some((l) => l.suggestion?.certain && !seen.has(l.id)) }
}
export const itemLabel = (i: OpenItem) => (i.party ? `${i.party}${i.check_number ? `, check ${i.check_number}` : ''}` : i.description)
export const accountLabel = (a: LedgerAccount) => `${a.number ? `${a.number} ` : ''}${a.qb_name}`

export function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}
/** The month to work on: the one in the link, else last month (its statement is the newest whole one). */
export function startMonth(param: string | null, today: Date): string {
  if (param && /^\d{4}-(0[1-9]|1[0-2])$/.test(param)) return param
  return new Date(Date.UTC(today.getFullYear(), today.getMonth() - 1, 1)).toISOString().slice(0, 7)
}
/** Words of the bank's text that stay the same next month: no dates or reference numbers. */
export const ruleText = (description: string) => description.split(/\s+/).filter((w) => !/\d/.test(w)).join(' ').slice(0, 100).trim()

export type SplitRow = { account_id: string; amount: string; method: RuleLine['method']; rate: string; day_count: '30/360' | 'actual/360' | 'actual/365' }
/** The saved form of a split, or why it cannot be saved. */
export function toRuleLines(rows: SplitRow[], loanAccountId: string | null): RuleLine[] | string {
  if (rows.filter((r) => r.method === 'remainder').length !== 1) return 'Choose one account that takes whatever is left next month'
  const out: RuleLine[] = []
  for (const r of rows) {
    if (r.method === 'remainder') out.push({ method: 'remainder', account_id: r.account_id })
    else if (r.method === 'fixed') {
      const cents = typedCents(r.amount)
      if (cents === null || cents <= 0) return 'An amount that stays the same must be above zero'
      out.push({ method: 'fixed', account_id: r.account_id, cents })
    } else {
      const rate = /^\d{1,2}(\.\d{1,4})?$/.test(r.rate.trim()) ? Math.round(Number(r.rate) * 10_000) : 0
      if (rate <= 0) return 'Enter the yearly interest rate, for example 6.25'
      if (!loanAccountId) return 'Interest needs the loan account on one of the other lines'
      out.push({ method: 'interest', account_id: r.account_id, annual_rate_ppm: rate, day_count: r.day_count, loan_account_id: loanAccountId })
    }
  }
  return out
}
export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const fileProblem = (f: { name: string; size: number }) =>
  !/\.(csv|txt|ofx|qfx)$/i.test(f.name) ? 'Choose a CSV, OFX or QFX file from the bank.' : f.size > MAX_FILE_BYTES ? 'That file is larger than 5 MB; export a shorter period.' : null

/** Bank files are UTF-8, Windows text or, from some portals, UTF-16 with or without its byte order mark. */
export function decodeStatement(bytes: ArrayBuffer): string {
  const b = new Uint8Array(bytes)
  const utf16 = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be'
    : b.length > 3 && b[0] !== 0 && b[1] === 0 && b[3] === 0 ? 'utf-16le' : b.length > 3 && b[0] === 0 && b[1] !== 0 && b[2] === 0 ? 'utf-16be' : null
  return utf16 ? new TextDecoder(utf16).decode(bytes) : decodeIif(bytes)
}
