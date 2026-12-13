import { ApiError } from '../../lib/api-error'

/** A charge of type 'other' as POST /cam/:id/approve lists it (OtherCharge in server/lib/cam.ts). */
export type OtherCharge = {
  id: string; charge_date: string; period_start: string; period_end: string; amount: number; description: string | null
}

/** The charges to show when approval was refused because nobody has reviewed them, or null for any other error. */
export function otherChargesToReview(err: unknown): OtherCharge[] | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null
  const body = err.body as { code?: unknown; other_charges?: unknown } | null
  return body?.code === 'other_charges_unreviewed' && Array.isArray(body.other_charges) && body.other_charges.length > 0
    ? body.other_charges as OtherCharge[]
    : null
}
