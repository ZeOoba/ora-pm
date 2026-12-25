// Who may approve a bill, on top of the role rules (admin-permissions.ts). Like them, only while ADMIN_ROLES_ENFORCED
// is on. Owner's decision, 2026-12-24: a bill or credit above $5,000 needs an owner. A manager cannot approve one they
// entered or changed. An owner may approve their own: the bill shows who entered it and who approved it.
import { headerSafe } from './actor'
import type { AdminRole } from './admin-roles'

export const MANAGER_APPROVAL_LIMIT_CENTS = 500_000

export type BillToApprove = { total_cents: number; created_by: string; edited_by: string[] }

/** Why this person cannot approve this bill, or null. */
export function approvalProblem(who: { role: AdminRole | null | undefined; email: string }, bill: BillToApprove): string | null {
  if (who.role === 'owner') return null
  if (who.role !== 'manager') return 'An owner or a manager has to approve this.'
  if (!(bill.total_cents <= MANAGER_APPROVAL_LIMIT_CENTS)) return `Above $${(MANAGER_APPROVAL_LIMIT_CENTS / 100).toLocaleString('en-US')}, an owner has to approve.`
  // edited_by came through the header. Two emails that look alike there are both refused, which is the safe side.
  const key = (e: string) => headerSafe(e.trim().toLowerCase())
  if ([bill.created_by, ...bill.edited_by].some((e) => key(e) === key(who.email))) return 'You entered or changed this, so someone else has to approve it.'
  return null
}
