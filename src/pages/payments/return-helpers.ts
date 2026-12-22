/** GET /api/payments/:id/return: what the database says before anyone decides. */
export type ReturnPreview = {
  payment_id: string; lease: string; payment_date: string; amount_cents: number; method: string; check_number?: string | null; status: string | null; returned_on: string | null
  entity_id: string | null; company: string | null; accounting_basis: 'accrual' | 'cash' | null; earliest: string; earliest_why: string | null; today: string; problem: string | null
  locked_through: string | null; deposit_paid_out_cents: number; deposit_short_cents: number; deposit_used_cents: number; owed_back_recorded: boolean; owed_back_account_id: string | null
  accounts: { id: string; number: string | null; qb_name: string }[]
}

/** What the books will do with that date, in one sentence. */
export function booksNote(p: Pick<ReturnPreview, 'entity_id' | 'locked_through'>, date: string): string {
  if (!p.entity_id) return ''
  const locked = p.locked_through && date && date.slice(0, 7) <= p.locked_through.slice(0, 7)
  return locked ? 'That month is closed, so the books show it on the first day of the next open month.' : 'The books show it on this day once tenant activity is posted.'
}

/** Already returned, or an online payment that failed: only its refunded deposit is left to decide. */
export const isBack = (p: Pick<ReturnPreview, 'status' | 'method'> | undefined) => p?.status === 'returned' || (p?.method === 'ach_stripe' && p.status === 'failed')
