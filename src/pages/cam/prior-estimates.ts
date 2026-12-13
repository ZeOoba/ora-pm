import type { CAMReconciliation } from '../../types'

// 0040: CAM estimates billed outside the app. The server decides and saves its decision on the draft
// (prior_estimates_needed); this only turns it into what the CAM page shows.
//   recalculate  no current decision: calculated before 0040, or its last recalculation was refused
export type PriorEstimatesState = 'not_needed' | 'needed' | 'answered' | 'recalculate'

type Row = Pick<CAMReconciliation, 'share_basis' | 'prior_estimates_needed' | 'prior_system_estimates'>

export function priorEstimatesState(row: Row): PriorEstimatesState {
  if (row.prior_estimates_needed == null || row.share_basis === null) return 'recalculate'
  if (row.prior_estimates_needed) return 'needed'
  return row.prior_system_estimates == null ? 'not_needed' : 'answered'
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const monthList = (months: readonly number[]) => months.map((m) => MONTHS[m - 1]).join(', ')

const CATEGORIES = ['taxes', 'insurance', 'maintenance', 'utilities', 'management', 'capital', 'other']
/** The expenses a draft bills a share of, in words: "taxes and insurance". null = every category. */
export function recoveredExpenses(categories: readonly string[] | null | undefined): string {
  const names = CATEGORIES.filter((c) => !categories || categories.includes(c)).map((c) => (c === 'other' ? 'other recoverable expenses' : c))
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join()
}

/** Dollars typed by a person, or null when it is not a plain non-negative amount in dollars and cents. */
export function parseDollars(text: string): number | null {
  const t = text.trim().replace(/^\$/, '')
  return /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(t) ? Number(t.replace(/,/g, '')) : null
}
