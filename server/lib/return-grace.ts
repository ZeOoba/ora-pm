// What a returned payment put back, and how much of it is still inside the late-fee grace window.
// FINANCIAL-DECISION CODE (refute-gated): the delinquency check charges no late fee on this amount.
//
// Owner decisions (2026-12-22): when the bank returns a payment, the tenant gets the normal grace window again,
// counted from the date of the return, not from the rent's original due date. Once: bouncing the same rent again
// does not restart it. For a check, wire or other manual payment that is payments.returned_on (0052); for an
// online (ACH) payment, see achState.
//
// The window belongs to each cent of rent, so this follows the charges, day by day:
//   - A payment pays rent whose payment bounced first (earliest first return first), then the oldest due (OI-234),
//     and stays with what it paid. Money no rent was left for is a credit; it pays the next rent due or put back.
//   - A return puts back the rent its payment had paid. Rent never put back before is dated by this return; rent
//     put back before keeps its first date. So a window cannot be restarted by another check, a larger one, several
//     at once, or one handed in before the last one bounced: each cent of rent has one window, ever.
//   - A returned credit had paid nothing, so it starts nothing: rent billed later still has its own window.
//   - Next month's check, received while this month's bounced rent is unpaid, pays this month's rent and keeps
//     that date if it bounces. Next month's rent keeps its own window.
//   - Once the tenant pays again nothing is left to protect, so a return cannot hide other overdue rent. A return
//     recorded by mistake is corrected with the same payment entered again on the return date (0052 P1).
//     The rent's window has then started all the same: a mistake entered again and a new check handed in that
//     day look alike here, and the second must not get another window.
//   - An online payment protects only what its status history (0032) shows had cleared. A row can read
//     'returned', 'failed' or 'disputed' without ever having been in the tenant's balance.
//
// Never a fee on protected rent: the job charges when balance - charges due after the cutoff - this amount > 0. The
// balance is unpaid rent less credits, so that is at most the unpaid rent that is overdue and outside its window.
// "Its window" is by the charges as they stand today, each from its due date. So a charge entered late with an old
// due date can take the date of a payment that came back before it was entered, and voiding a charge moves its
// payment, and that payment's return date, to other rent. A fee can then come before 30 days have passed since the
// return a person would name; the charge was past due by its own date either way.
import { centralDate, exactCents, paymentCounts, returnDate, type PaymentState } from './gl-ar-posting'

export type GracePayment = PaymentState & { id: string; lease_id: string; payment_date: string; amount: number | string }
/** What the lease was charged: every charge not voided, and a positive balance forward (0030) on its date. */
export type GraceCharge = { lease_id: string; due_date: string; amount: number | string }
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

/** Cents per lease that are due on or before `cutoff`, unpaid, and first put back by a return dated after it. Pass
 *  EVERY payment and charge of each lease, and every status change of the payments for which isAchOut is true.
 *  Throws on an amount, a return date or a history it cannot read. */
export function returnedInGrace(payments: GracePayment[], charges: GraceCharge[], cutoff: string, changes: StatusChange[] = []): Map<string, number> {
  type Event = { lease: string; on: string; rank: number; payment: string | null; back: boolean; cents: number }
  const events: Event[] = []
  const history = new Map<string, StatusChange[]>()
  for (const h of changes) history.set(h.payment_id, [...(history.get(h.payment_id) ?? []), h])
  for (const c of charges) {
    const cents = exactCents(c.amount)
    if (cents === null) throw new Error(`malformed amount on a charge of lease ${c.lease_id}`)
    events.push({ lease: c.lease_id, on: c.due_date, rank: 0, payment: null, back: false, cents })
  }
  for (const p of payments) {
    const ach = isAchOut(p) ? achState(p, history.get(p.id)) : null
    const back = ach ? ach.back : returnDate(p)
    if (!back && !(ach ? ach.paid : paymentCounts(p))) continue // never collected
    const cents = exactCents(p.amount)
    if (cents === null) throw new Error(`malformed amount on payment ${p.id}`)
    // Within one day: charges, returns of earlier payments, then payments returned the same day and their
    // returns, then the rest, so that a replacement received that day counts as received after the return.
    // (An online payment's date can be a day ahead of the Central day it came back.)
    const sameDay = back !== null && back <= p.payment_date
    events.push({ lease: p.lease_id, on: sameDay ? back : p.payment_date, rank: sameDay ? 2 : 4, payment: p.id, back: false, cents })
    if (back) events.push({ lease: p.lease_id, on: back, rank: sameDay ? 3 : 1, payment: p.id, back: true, cents })
  }
  events.sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.rank - b.rank))

  /** A piece of one charge: the payment that paid it, and the first return that put it back. */
  type Piece = { due: string; cents: number; payer: string | null; back: string | null }
  const leases = new Map<string, { pieces: Piece[]; credits: Map<string, number> }>()
  for (const e of events) {
    const lease = leases.get(e.lease) ?? { pieces: [], credits: new Map<string, number>() }
    leases.set(e.lease, lease)
    const { pieces, credits } = lease
    if (e.payment === null) pieces.push({ due: e.on, cents: e.cents, payer: null, back: null })
    else if (!e.back) credits.set(e.payment, e.cents)
    else {
      credits.delete(e.payment)
      for (const p of pieces) if (p.payer === e.payment) { p.payer = null; p.back ??= e.on }
    }
    // Whatever money is free pays whatever rent is open.
    if (!credits.size) continue
    const key = (p: Piece) => `${p.back ?? '9999-99-99'} ${p.due}`
    const unpaid = pieces.filter((p) => p.payer === null).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
    for (const piece of unpaid) {
      while (piece.cents > 0 && credits.size) {
        const [payment, free] = credits.entries().next().value!
        const cents = Math.min(free, piece.cents)
        pieces.push({ ...piece, cents, payer: payment })
        piece.cents -= cents
        if (cents === free) credits.delete(payment)
        else credits.set(payment, free - cents)
      }
      if (!credits.size) break
    }
    lease.pieces = pieces.filter((p) => p.cents > 0)
  }
  const result = new Map<string, number>()
  for (const [lease, { pieces }] of leases) {
    const cents = pieces.reduce((sum, p) => sum + (p.payer === null && p.due <= cutoff && p.back !== null && p.back > cutoff ? p.cents : 0), 0)
    if (cents > 0) result.set(lease, cents)
  }
  return result
}
