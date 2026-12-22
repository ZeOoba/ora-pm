// Requests for recording that the bank returned a tenant's payment (0051).
import { z } from 'zod'
import { isoDate, positiveDollars, reason, uuid } from './deposits'

export const PaymentReturnSchema = z.object({
  returned_on: isoDate,
  reason,
  /** The bank's fee, billed to the tenant in the same step. */
  fee: positiveDollars.optional(),
  /** Only when a cash-basis company already refunded this tenant's deposit. */
  owe_back_account_id: uuid.optional(),
}).strict()
export const OweBackSchema = z.object({ account_id: uuid }).strict()
