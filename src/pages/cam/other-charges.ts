import { ApiError } from '../../lib/api-error'

/** A charge of type 'other' or utility_* as POST /cam/:id/approve lists it (OtherCharge in server/lib/cam.ts). */
export type OtherCharge = {
  id: string; type: string; charge_date: string; period_start: string; period_end: string; amount: number; description: string | null
}
/** poolExpenses: what this lease is billed a share of, in words ("taxes or insurance"). */
export type OtherChargesToReview = { charges: OtherCharge[]; poolExpenses: string }

/** The charges to show when approval was refused because nobody has reviewed them, or null for any other error. */
export function otherChargesToReview(err: unknown): OtherChargesToReview | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null
  const body = err.body as { code?: unknown; other_charges?: unknown; pool_expenses?: unknown } | null
  if (body?.code !== 'other_charges_unreviewed' || typeof body.pool_expenses !== 'string') return null
  if (!Array.isArray(body.other_charges) || body.other_charges.length === 0) return null
  return { charges: body.other_charges as OtherCharge[], poolExpenses: body.pool_expenses }
}
