// Security deposits (0045): request schemas, the opening-list plan and the comparison with each lease's
// stated deposit. FINANCIAL-DECISION CODE (refute-gated). The database decides every balance and posting;
// nothing here relaxes a rule.
import { z } from 'zod'
import { isRealIsoDate, isUuid, parseCents } from './gl'

export const uuid = z.string().refine(isUuid, 'Must be a uuid').transform((s) => s.toLowerCase())
export const isoDate = z.string().refine(isRealIsoDate, 'Must be a real date (YYYY-MM-DD)')
/** Dollars as an exact string ("1250.00") to positive integer cents. */
export const positiveDollars = z.string().max(20).transform((s, ctx) => {
  const cents = parseCents(s)
  if (cents === null || cents === 0) {
    ctx.addIssue({ code: 'custom', message: 'Enter a positive dollar amount with at most two decimals' })
    return z.NEVER
  }
  return cents
})
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null)
export const reason = z.string().trim().min(1, 'Say why').max(500)

const base = { id: uuid, lease_id: uuid, event_date: isoDate, amount: positiveDollars, reference: text(100), memo: text(500) }
/** One schema per kind, so a field that means nothing for a kind is refused rather than ignored. */
export const DepositEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('received'), ...base, account_id: uuid, separate_reason: text(500) }).strict(),
  z.object({ kind: z.literal('interest'), ...base, account_id: uuid }).strict(),
  z.object({ kind: z.literal('refunded'), ...base, account_id: uuid }).strict(),
  z.object({ kind: z.literal('applied_damages'), ...base, account_id: uuid }).strict(),
  z.object({ kind: z.literal('transferred_owner'), ...base, account_id: uuid }).strict(),
  z.object({ kind: z.literal('applied_rent'), ...base }).strict(),
  z.object({ kind: z.literal('transferred_lease'), ...base, to_lease_id: uuid }).strict(),
])
export type DepositEvent = z.infer<typeof DepositEventSchema>

export const VoidSchema = z.object({ void_date: isoDate, reason }).strict()
export const ConfirmSeparateSchema = z.object({ reason }).strict()
export const DepositAccountSchema = z.object({ entity_id: uuid, account_id: uuid }).strict()
export const OpeningVoidSchema = z.object({ entity_id: uuid, reason }).strict()
export const OpeningSchema = z.object({
  entity_id: uuid,
  rows: z.array(z.object({ lease_id: uuid, amount: positiveDollars }).strict()).min(1).max(900),
  apply: z.boolean().optional(),
  expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()

export type LeaseInfo = {
  lease_id: string
  tenant: string
  suite: string
  property: string
  status: string
  stated_cents: number
}

export type OpeningPlan = { rows: (LeaseInfo & { cents: number })[]; total_cents: number; target_cents: number; difference_cents: number; errors: string[]; warnings: string[] }

/**
 * The opening list against the account's opening balance. `alreadyMatchedCents` is what a tied-out
 * cash-basis company's tenant tie-out already attributes to leases (deposits billed and paid in the app).
 */
export function planOpening(
  rows: { lease_id: string; cents: number }[],
  leases: Map<string, LeaseInfo>,
  o: { openingCents: number | null; alreadyMatchedCents: number; exact: boolean; hasList: boolean },
): OpeningPlan {
  const errors: string[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  const out: OpeningPlan['rows'] = []
  for (const r of rows) {
    const l = leases.get(r.lease_id)
    if (!l) { errors.push('A lease on the list does not belong to this company'); continue }
    if (seen.has(r.lease_id)) errors.push(`${l.tenant}, suite ${l.suite} is on the list twice`)
    seen.add(r.lease_id)
    out.push({ ...l, cents: r.cents })
  }
  const total = out.reduce((s, r) => s + r.cents, 0)
  const target = (o.openingCents ?? 0) - o.alreadyMatchedCents
  const difference = target - total
  if (o.openingCents === null) errors.push('Post this company\'s opening balance first (Books, Opening balances)')
  else if (total > target) errors.push('The list is more than the opening balance of the deposits account')
  else if (difference !== 0 && o.exact) errors.push('The list must equal the opening balance of the deposits account to the cent')
  else if (difference !== 0) warnings.push('The rest must be deposits that were billed and paid in the app before the start date. The tenant tie-out checks this to the cent.')
  if (o.hasList) errors.push('This company already has an opening list. Void it before entering a new one')
  return { rows: out, total_cents: total, target_cents: target, difference_cents: difference, errors, warnings }
}

/** SHA-256 over exactly what would be recorded, in a fixed order. */
export async function openingHash(entityId: string, plan: OpeningPlan): Promise<string> {
  const canonical = JSON.stringify([entityId, plan.target_cents, plan.rows.map((r) => [r.lease_id, r.cents]).sort((a, b) => (a[0] < b[0] ? -1 : 1))])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export type LeaseBalance = { lease_id: string; held_cents: number; uncollected_cents: number; available_cents: number }
export type DepositStatus = 'match' | 'short' | 'over' | 'ended_holding' | 'closed'
export type DepositRow = LeaseInfo & LeaseBalance & { difference_cents: number; status: DepositStatus }

const ENDED = new Set(['expired', 'terminated'])

/**
 * Collected money against the deposit the lease states. A lease that ended and holds nothing is closed, not
 * short; one that ended and still holds money is called out whatever it states.
 */
export function compareToLeases(leases: LeaseInfo[], balances: LeaseBalance[]): DepositRow[] {
  const byLease = new Map(balances.map((b) => [b.lease_id, b]))
  const rows: DepositRow[] = []
  for (const l of leases) {
    const b = byLease.get(l.lease_id) ?? { lease_id: l.lease_id, held_cents: 0, uncollected_cents: 0, available_cents: 0 }
    byLease.delete(l.lease_id)
    const collected = b.held_cents - b.uncollected_cents
    const ended = ENDED.has(l.status)
    const difference = collected - (ended ? 0 : l.stated_cents)
    if (l.stated_cents === 0 && b.held_cents === 0) continue
    const status: DepositStatus = ended ? (collected === 0 && b.held_cents === 0 ? 'closed' : 'ended_holding')
      : difference === 0 ? 'match' : difference < 0 ? 'short' : 'over'
    rows.push({ ...l, ...b, difference_cents: difference, status })
  }
  // A balance for a lease that was not read means the read was incomplete: never hide money.
  if (byLease.size) throw new Error(`deposit balance for ${byLease.size} lease(s) that were not loaded`)
  return rows.sort((a, b) => a.property.localeCompare(b.property) || a.suite.localeCompare(b.suite, 'en-US', { numeric: true }) || a.tenant.localeCompare(b.tenant))
}

/** Running balance over a lease's movements, oldest first. */
export function withRunning<T extends { moved_on: string; cents: number }>(movements: T[]): (T & { balance_cents: number })[] {
  let bal = 0
  // Within a day, money in is shown before money out, so the page never shows a negative the ledger does not have.
  return [...movements].sort((a, b) => (a.moved_on < b.moved_on ? -1 : a.moved_on > b.moved_on ? 1 : b.cents - a.cents))
    .map((m) => ({ ...m, balance_cents: (bal += m.cents) }))
}
