import type { CAMReconciliation } from '../../types'

// 0040: CAM estimates billed outside the app. The server decides (server/lib/cam.ts resolvePriorEstimates
// and the approve gate); this only says what the CAM page should ask for.
export type PriorEstimatesState = 'not_needed' | 'needed' | 'answered'

type Row = Pick<CAMReconciliation,
  'estimate_months_unbilled' | 'prior_system_estimates' | 'prior_system_estimate_months' | 'recovery_basis' | 'estimated_cam_paid'>

const key = (months: readonly number[]) => [...months].sort((a, b) => a - b).join()

export function priorEstimatesState(row: Row): PriorEstimatesState {
  const unbilled = row.estimate_months_unbilled ?? []
  const answered = row.prior_system_estimates != null
  if (answered) return key(unbilled) === key(row.prior_system_estimate_months ?? []) ? 'answered' : 'needed'
  if (unbilled.length === 0) return 'not_needed'
  return row.recovery_basis === 'none_gross' && Number(row.estimated_cam_paid) === 0 ? 'not_needed' : 'needed'
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const monthList = (months: readonly number[]) => months.map((m) => MONTHS[m - 1]).join(', ')

/** Dollars typed by a person, or null when it is not a plain non-negative amount in dollars and cents. */
export function parseDollars(text: string): number | null {
  const t = text.trim().replace(/^\$/, '')
  return /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(t) ? Number(t.replace(/,/g, '')) : null
}
