import type { Lease } from '../../types'

export type LeaseDetails = Pick<Lease, 'id' | 'version' | 'status' | 'end_date' | 'security_deposit' | 'ti_allowance' | 'notes'>
export interface DetailsForm { deposit: string; ti: string; notes: string; status: string }
export const detailsForm = (l: LeaseDetails): DetailsForm => ({ deposit: String(l.security_deposit ?? 0), ti: l.ti_allowance == null ? '' : String(l.ti_allowance), notes: l.notes ?? '', status: l.status })

/** Past its end, and its last month's billing run (days 1-3) is over: closing it sooner would leave those days unbilled. */
export function canClose(l: Pick<Lease, 'status' | 'end_date'>, today: string): boolean {
  if ((l.status !== 'active' && l.status !== 'pending') || l.end_date >= today) return false
  return l.end_date.slice(0, 7) !== today.slice(0, 7) || Number(today.slice(8)) >= 4
}

/** Only what was changed, or why it cannot be saved. */
export function detailsBody(was: DetailsForm, now: DetailsForm): { fields: Record<string, unknown> } | { error: string } {
  const amount = (s: string) => (s.trim() === '' ? null : Number(s))
  const [deposit, ti] = [amount(now.deposit), amount(now.ti)]
  if (deposit === null || !Number.isFinite(deposit) || deposit < 0) return { error: 'Enter the deposit the lease states, or 0.' }
  if (ti !== null && (!Number.isFinite(ti) || ti < 0)) return { error: 'The TI allowance must be an amount.' }
  const fields: Record<string, unknown> = {}
  if (deposit !== amount(was.deposit)) fields.security_deposit = deposit
  if (ti !== amount(was.ti)) fields.ti_allowance = ti
  if (now.notes.trim() !== was.notes.trim()) fields.notes = now.notes.trim() || null
  if (now.status !== was.status) fields.status = now.status
  return { fields }
}
