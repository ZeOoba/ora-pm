import { formatCurrency, formatDate } from '../../lib/format'
import type { Charge } from '../../types'

export type VoidProblem = { message: string; page?: string }
export type VoidPreviewCharge = {
  id: string; type: string; charge_date: string; due_date: string; period_start: string; period_end: string; description: string | null; source: string
  amount_cents: number; paid_cents: number; late_fee_offered: boolean
  books: 'posted' | 'opening' | 'not_posted' | 'not_started' | 'outside' | 'no_company'; posted_on: string | null; comes_off: string | null; problem: VoidProblem | null
}
/** POST /api/charges/void/preview: what the database says would happen. */
export type VoidPreview = {
  lease_id: string; lease: string; property: string; lease_status: string; today: string
  entity_id: string | null; company: string | null; accounting_basis: 'accrual' | 'cash' | null
  charges: VoidPreviewCharge[]; late_fees: { id: string; charge_date: string; amount_cents: number; ticked: boolean }[]
  problems: VoidProblem[]; notes: string[]
  balance_before_cents: number; balance_after_cents: number; voided_cents: number; paid_cents: number
  can_void: boolean; token: string
}

export const VOID_MAX = 200
export const PAGE_NAMES: Record<string, string> = { '/work-orders': 'Work orders', '/cam': 'CAM', '/books/balance-forward': 'QuickBooks balances', '/payments': 'Payments', '/books/deposits': 'Security deposits' }

const usd = (cents: number) => formatCurrency(cents / 100)
export const balanceWords = (cents: number) => (cents > 0 ? `owes ${usd(cents)}` : cents < 0 ? `has ${usd(-cents)} in credit` : 'owes nothing')

/** How the charges leave the books, one sentence per case. */
export function booksWords(p: VoidPreview): string[] {
  const out: string[] = []
  const some = (n: number) => (p.charges.length === 1 ? 'This charge is' : n === p.charges.length ? 'These charges are' : n === 1 ? 'One of them is' : `${n} of them are`)
  const inBooks = p.charges.filter((c) => c.comes_off)
  if (inBooks.length) {
    const on = [...new Set(inBooks.map((c) => c.comes_off as string))].sort()
    const later = on.some((d) => d > p.today) ? ', the first day that is not in a closed month' : ''
    const it = inBooks.length === 1 ? 'It comes' : 'They come'
    const what = p.accounting_basis === 'cash' ? `What the tenant paid of ${inBooks.length === 1 ? 'it' : 'them'} moves to what else they owe, or to prepaid rent,` : `${it} off`
    if (p.accounting_basis === 'cash' && inBooks.every((c) => c.paid_cents === 0)) out.push(`${some(inBooks.length)} already in the books, but nothing of ${inBooks.length === 1 ? 'it' : 'them'} was paid, so on a cash basis no figure changes there.`)
    else out.push(`${some(inBooks.length)} already in the books. ${what} on ${on.map((d) => formatDate(d)).join(' and ')}${later}, the next time tenant activity is posted. Earlier months do not change.`)
  }
  const waiting = p.charges.filter((c) => c.books === 'not_posted').length
  if (waiting) out.push(`${some(waiting)} not in the books yet. If a month that ended before today is still to be posted, that month shows ${waiting === 1 ? 'it, and it comes' : 'them, and they come'} off on ${formatDate(p.today)}.`)
  const none = p.charges.length - inBooks.length - waiting
  if (none) out.push(`${some(none)} not in the books, so nothing changes there.`)
  return out
}

/** What happens to money that had paid the charges. */
export function paidWords(p: VoidPreview): string {
  const it = p.charges.length === 1 ? 'it' : 'them'
  if (p.paid_cents === 0) return `No payment had gone to ${it}.`
  const credit = Math.max(0, -p.balance_after_cents) - Math.max(0, -p.balance_before_cents)
  const start = `The tenant had paid ${usd(p.paid_cents)} of ${it}. No money moves: `
  if (credit <= 0) return `${start}that amount now pays what else they owe.`
  return credit >= p.paid_cents ? `${start}that amount becomes a credit on their account.` : `${start}${usd(p.paid_cents - credit)} now pays what else they owe and ${usd(credit)} becomes a credit.`
}

/** The day of a void is the ledger's, US Central, not the UTC one in the timestamp. */
export const centralDay = (at: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at))
/** "Rent – November 2026", not "Rent, Rent – November 2026". */
export const chargeWords = (label: string, description: string | null) => (!description?.trim() ? label : description.toLowerCase().startsWith(label.toLowerCase()) ? description : `${label}, ${description}`)

export const canPick = (c: Charge) => c.voided_at === null
/** Live charges dated after a day, for a tenant who has left. */
export const chargedAfter = (rows: Charge[], day: string) => rows.filter((c) => canPick(c) && !!day && c.charge_date > day)
/** charge_voids is one row per charge; PostgREST gives it as an object. */
export const voidedBy = (c: Charge) => (Array.isArray(c.charge_voids) ? c.charge_voids[0] : c.charge_voids)?.voided_by ?? null
/** One correction per voided charge, ever: the database takes each key once, so a second window or a retry cannot bill it twice. */
export const correctionKey = (chargeId: string) => `corrected:${chargeId}`
