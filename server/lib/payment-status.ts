// The questions every reader of tenant payments asks, in one place (the SQL twins are in migration 0051).
// FINANCIAL-DECISION CODE (refute-gated).
//
// A check, wire or other manual payment has no status until the bank returns it: then stripe_status is
// 'returned' and returned_on is the bank's date. It counted until that day, so earlier months do not change.
// An online (ACH) payment counts only while it reads 'succeeded', as always.
export type PaymentState = { method: string; stripe_status: string | null; returned_on?: string | null }

const MANUAL = new Set(['check', 'wire', 'other'])
export const isManualPayment = (p: { method: string }) => MANUAL.has(p.method)

/** A manual payment the bank sent back. Never true for ACH. */
export const isReturnedManual = (p: PaymentState) => isManualPayment(p) && p.stripe_status === 'returned'

/** Counts as paid today: ar_ledger's rule. */
export const paymentCounts = (p: PaymentState) => (p.method === 'ach_stripe' ? p.stripe_status === 'succeeded' : isManualPayment(p) && p.stripe_status !== 'returned')

/** Counted at the end of a day (gl_payment_counts_on): a returned manual payment counts until its return. */
export const paymentCountsOn = (p: PaymentState, asOf: string) => paymentCounts(p) || (isReturnedManual(p) && !!p.returned_on && p.returned_on > asOf)

/** The date of a returned manual payment, or an error: without it nothing can say which month changes. */
export function returnDate(p: PaymentState & { id: string }): string | null {
  if (!isReturnedManual(p)) return null
  if (!p.returned_on) throw new Error(`malformed returned_on date on payment ${p.id}`)
  return p.returned_on
}

/** PostgREST filter for "counts today" (ar_ledger's rule), for queries that only need to know one exists. */
export const COUNTS_FILTER = 'and(method.in.(check,wire,other),or(stripe_status.is.null,stripe_status.neq.returned)),and(method.eq.ach_stripe,stripe_status.eq.succeeded)'
