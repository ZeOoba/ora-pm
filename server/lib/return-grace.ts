// What a returned payment put back, and how much of it is still inside the late-fee grace window.
// FINANCIAL-DECISION CODE (refute-gated): the delinquency check charges no late fee on this amount.
//
// Owner decision (2026-12-22): when the bank returns a payment, the tenant gets the normal grace window again,
// counted from the date of the return (payments.returned_on, 0052), not from the rent's original due date.
//
// Rules:
//   - A return puts its whole amount back. Leaving that amount out makes the lease look, for the length of the
//     window, as if the payment had never been returned: anything that was overdue anyway still is.
//   - Money received on or after the return pays the bounced rent first, earliest return first, because it is
//     the oldest debt (payments apply oldest-first, OI-234). So once the tenant pays again, nothing is left to
//     protect, and the return cannot hide other overdue rent. A return recorded by mistake is corrected with the
//     same payment entered again on the return date (0052 P1), which clears it in the same way.
//   - A replacement that is itself returned did pay the first one until then. Its own return puts the amount
//     back once, with its own date; the two are never added up.
//   - Checks, wires and other manual payments only. An online (ACH) row reads 'returned' even when it never
//     cleared, so it cannot be shown to have put anything back.
import { exactCents, isReturnedManual, paymentCounts, returnDate, type PaymentState } from './gl-ar-posting'

export type GracePayment = PaymentState & { id: string; lease_id: string; payment_date: string; amount: number | string }

/** Cents per lease put back by returns dated after `cutoff` and not paid again since. Pass EVERY payment of each
 *  lease. Throws on an amount or a return date it cannot read. */
export function returnedInGrace(payments: GracePayment[], cutoff: string): Map<string, number> {
  type Event = { lease: string; on: string; rank: number; back: boolean; cents: number }
  const events: Event[] = []
  for (const p of payments) {
    const back = returnDate(p)
    if (!back && !paymentCounts(p)) continue // never collected: a pending, failed or returned online payment
    const cents = exactCents(p.amount)
    if (cents === null) throw new Error(`malformed amount on payment ${p.id}`)
    // Within one day: returns of earlier payments, then payments returned the same day and their returns, then
    // the rest, so that a replacement received that day counts as received after the return.
    const sameDay = isReturnedManual(p) && back === p.payment_date
    events.push({ lease: p.lease_id, on: p.payment_date, rank: sameDay ? 1 : 3, back: false, cents })
    if (back) events.push({ lease: p.lease_id, on: back, rank: sameDay ? 2 : 0, back: true, cents })
  }
  events.sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.rank - b.rank))

  const open = new Map<string, { on: string; cents: number }[]>()
  for (const e of events) {
    const returns = open.get(e.lease) ?? []
    open.set(e.lease, returns)
    if (e.back) { returns.push({ on: e.on, cents: e.cents }); continue }
    let left = e.cents
    for (const r of returns) {
      const paid = Math.min(left, r.cents)
      r.cents -= paid
      left -= paid
    }
  }
  const result = new Map<string, number>()
  for (const [lease, returns] of open) {
    const cents = returns.reduce((sum, r) => sum + (r.on > cutoff ? r.cents : 0), 0)
    if (cents > 0) result.set(lease, cents)
  }
  return result
}
