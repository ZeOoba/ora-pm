// What a returned payment put back, and how much of it is still inside the late-fee grace window.
// FINANCIAL-DECISION CODE (refute-gated): the delinquency check charges no late fee on this amount.
//
// Owner decisions (2026-12-22): when the bank returns a payment, the tenant gets the normal grace window again,
// counted from the date of the return, not from the rent's original due date. Once: bouncing the same rent again
// does not restart it. For a check, wire or other manual
// payment that is payments.returned_on (0052); for an online (ACH) payment, see achState.
//
// Rules:
//   - A return puts its whole amount back. Leaving that amount out makes the lease look, for the length of the
//     window, as if the payment had never been returned: anything that was overdue anyway still is.
//   - Money received on or after the return pays the bounced rent first, earliest return first, because it is
//     the oldest debt (payments apply oldest-first, OI-234). So once the tenant pays again, nothing is left to
//     protect, and the return cannot hide other overdue rent. A return recorded by mistake is corrected with the
//     same payment entered again on the return date (0052 P1), which clears it in the same way.
//   - The window belongs to the debt, not to the latest payment. When a payment received since then is itself
//     returned, what it had paid of earlier bounces goes back under THEIR dates, each part under its own; a
//     chain of any length, by check or online, keeps the first date. Only the rest, which had paid something
//     that had not bounced, starts a window from its own return. The amounts are never added up.
//   - So next month's check, received while this month's bounced rent is still unpaid, pays this month's rent
//     first (oldest-first) and keeps that date if it bounces. Received after this month's was paid for good,
//     it has its own window.
//   - "Since then" is by date received. A payment received before a return is not known to have paid that debt
//     (this file sees payments, not charges), so if it bounces too it has its own window from its own return.
//   - An online payment protects only what its status history (0032) shows had cleared. A row can read
//     'returned', 'failed' or 'disputed' without ever having been in the tenant's balance.
import { centralDate, exactCents, paymentCounts, returnDate, type PaymentState } from './gl-ar-posting'

export type GracePayment = PaymentState & { id: string; lease_id: string; payment_date: string; amount: number | string }
/** A row of payment_status_history: one per status the payment has had, written by a trigger (0032). */
export type StatusChange = { id: number; payment_id: string; stripe_status: string | null; changed_at: string }

/** Statuses in which an online payment is out of the balance and may have been in it before. */
export const ACH_OUT_STATUSES = ['returned', 'failed', 'disputed', 'canceled']
export const isAchOut = (p: PaymentState) => p.method === 'ach_stripe' && ACH_OUT_STATUSES.includes(p.stripe_status ?? '')

/** An online payment that is out of the balance: the Central day its money left, or null if it never cleared.
 *  'paid' when the history, read after the payment, already shows the money back (a dispute won meanwhile).
 *  The day is that of the first change after it last read 'succeeded': a dispute takes the money out, and losing
 *  the dispute later is not a second return. A dispute that was won left nothing out, so it is passed over.
 *  A payment older than the history has one copied row ("backfilled") with its status at that time. If that row
 *  reads succeeded, it had cleared. If it already reads returned, failed or disputed, nothing shows that the
 *  money ever counted, so there is no window. */
function achState(p: GracePayment, history: StatusChange[] | undefined): { paid: boolean; back: string | null } {
  if (!history?.length) throw new Error(`no status history for payment ${p.id}`)
  // By id, the order of writing: two changes can carry the same time.
  const rows = [...history].sort((a, b) => a.id - b.id)
  const cleared = rows.map((h) => h.stripe_status).lastIndexOf('succeeded')
  if (cleared === rows.length - 1) return { paid: true, back: null }
  return { paid: false, back: cleared < 0 ? null : centralDate(rows[cleared + 1].changed_at) }
}

/** Cents per lease put back by returns dated after `cutoff` and not paid again since. Pass EVERY payment of each
 *  lease, and every status change of those for which isAchOut is true. Throws on an amount, a return date or a
 *  history it cannot read. */
export function returnedInGrace(payments: GracePayment[], cutoff: string, changes: StatusChange[] = []): Map<string, number> {
  type Event = { lease: string; on: string; rank: number; payment: string; back: boolean; cents: number }
  const events: Event[] = []
  const history = new Map<string, StatusChange[]>()
  for (const h of changes) history.set(h.payment_id, [...(history.get(h.payment_id) ?? []), h])
  for (const p of payments) {
    const ach = isAchOut(p) ? achState(p, history.get(p.id)) : null
    const back = ach ? ach.back : returnDate(p)
    if (!back && !(ach ? ach.paid : paymentCounts(p))) continue // never collected
    const cents = exactCents(p.amount)
    if (cents === null) throw new Error(`malformed amount on payment ${p.id}`)
    // Within one day: returns of earlier payments, then payments returned the same day and their returns, then
    // the rest, so that a replacement received that day counts as received after the return.
    // (An online payment's date can be a day ahead of the Central day it came back.)
    const sameDay = back !== null && back <= p.payment_date
    events.push({ lease: p.lease_id, on: sameDay ? back : p.payment_date, rank: sameDay ? 1 : 3, payment: p.id, back: false, cents })
    if (back) events.push({ lease: p.lease_id, on: back, rank: sameDay ? 2 : 0, payment: p.id, back: true, cents })
  }
  events.sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.rank - b.rank))

  // Bounced debt still open, per lease, earliest first; and the bounced debt each payment paid.
  type Debt = { on: string; cents: number }
  const open = new Map<string, Debt[]>()
  const paidBy = new Map<string, Debt[]>()
  for (const e of events) {
    const debts = open.get(e.lease) ?? []
    open.set(e.lease, debts)
    if (e.back) {
      // What this payment had paid of earlier bounces goes back under their dates; only the rest is new.
      const old = paidBy.get(e.payment) ?? []
      debts.push(...old, { on: e.on, cents: e.cents - old.reduce((sum, d) => sum + d.cents, 0) })
      debts.sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : 0))
      continue
    }
    let left = e.cents
    const paid: Debt[] = []
    for (const d of debts) {
      const cents = Math.min(left, d.cents)
      if (cents === 0) continue
      d.cents -= cents
      left -= cents
      paid.push({ on: d.on, cents })
    }
    paidBy.set(e.payment, paid)
  }
  const result = new Map<string, number>()
  for (const [lease, debts] of open) {
    const cents = debts.reduce((sum, d) => sum + (d.on > cutoff ? d.cents : 0), 0)
    if (cents > 0) result.set(lease, cents)
  }
  return result
}
