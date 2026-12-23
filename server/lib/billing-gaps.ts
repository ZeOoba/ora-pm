// Billing gaps: what the leases say should have been billed, minus what was posted (audit 2026-12-21,
// billing-exceptions-not-durable-or-visible + backdated-lease-start-never-billed).
//
// The monthly run reports leases it did not bill only in its HTTP response, and it bills one month, so a lease
// entered after its first month's run is never billed for that month. This works from the OUTCOME: it rebuilds
// each month's charges with the billing run's own buildMonthlyCharges and lists the ones that are not there,
// whatever the reason. Read-only: it never posts, and it does not change what billing does.
import { endText, isOpenEnd } from './open-end'
import { buildMonthlyCharges, leaseTermStatusForPeriod } from './billing'
import { currentEtYearMonth, MAX_BACKFILL_MONTHS } from './billing-period'
import { leaseAmount, priorPeriod } from './billing-run'
import type { LeaseSchedule } from './rent-schedule'

/** Past months checked besides the current one: as far back as billing can still be re-run. */
export const GAP_LOOKBACK_MONTHS = MAX_BACKFILL_MONTHS
/** The run retries on days 1-3 (US Eastern); the current month is checked from the day after. */
export const GAP_CURRENT_MONTH_FROM_DAY = 4

export type GapLease = {
  id: string; status: string; unit_id: string | null; start_date: string | null; end_date: string | null
  /** When the lease was entered in this app. */
  created_at: string | null
  base_rent_monthly: number | string | null; cam_estimate_monthly: number | string | null
  tenants?: { name: string } | null
  units?: { suite: string; properties?: { name: string } | null } | null
}
export type GapCharge = { lease_id: string; type: string; amount: number | string; idempotency_key: string | null; period_start: string; voided_at: string | null }
export type BillingGapReason = 'not_billed' | 'check_amount' | 'entered_later' | 'closed_unbilled' | 'pending_blocked' | 'closed_future_end' | 'past_end_date' | 'invalid_term_dates' | 'schedule_exception'
export type BillingGap = {
  lease_id: string; tenant_name: string; property_name: string; suite: string
  /** YYYY-MM */
  period: string
  reason: BillingGapReason
  /** Dollars the lease provides for that month and nobody posted; null when a person has to check first. */
  amount: number | null
  detail: string
}
export type BillingGapReport = {
  periods_checked: string[]
  /** Months where charges were due and not one automatic charge exists: the run itself is missing. */
  periods_without_run: string[]
  gaps: BillingGap[]
}

const ym = (p: { year: number; month: number }) => `${p.year}-${String(p.month).padStart(2, '0')}`

/** Newest first. The current month is left out until its run window has closed. */
export function gapPeriods(now: Date): { year: number; month: number }[] {
  const cur = currentEtYearMonth(now)
  const day = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', day: 'numeric' }).format(now))
  const out = day >= GAP_CURRENT_MONTH_FROM_DAY ? [cur] : []
  let p = cur
  for (let i = 0; i < GAP_LOOKBACK_MONTHS; i++) {
    const { year, month } = priorPeriod(p.year, p.month)
    p = { year, month }
    out.push(p)
  }
  return out
}

export function findBillingGaps(input: {
  now: Date
  leases: GapLease[]
  schedules: Map<string, LeaseSchedule>
  charges: GapCharge[]
  /** lease id -> QuickBooks cut-off (balance_forwards.as_of): charges dated on or before it are QuickBooks'. */
  cutoffs: Map<string, string>
}): BillingGapReport {
  const { leases, schedules, charges, cutoffs } = input
  const cur = currentEtYearMonth(input.now)
  const etDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })
  const today = etDate.format(input.now)
  // A voided auto charge is a person's decision, not a gap: its key still counts as handled.
  const keys = new Set(charges.map((c) => c.idempotency_key).filter((k): k is string => k !== null))
  // A missed month is put right with a manual charge of the same type, and only for the dollars it carries (in
  // cents here). 'other' covers unrelated lines, so one of those has to be for the exact amount.
  const manual = new Map<string, number[]>()
  for (const c of charges) {
    if (c.voided_at !== null || c.idempotency_key?.startsWith('auto:')) continue
    const k = `${c.lease_id}|${c.type}|${c.period_start.slice(0, 7)}`
    manual.set(k, [...(manual.get(k) ?? []), Math.round(Number(c.amount) * 100)])
  }
  // One statement posts all of a lease's lines for a month, so any automatic charge means the month was billed.
  // If the lease provides more now, its CAM, rent or end date changed since: a question, never a dollar figure.
  const autoBilled = new Set<string>()
  const autoVoided = new Set<string>()
  const postedCents = new Map<string, number>()
  for (const c of charges) {
    const k = `${c.lease_id}|${c.period_start.slice(0, 7)}`
    if (c.idempotency_key?.startsWith('auto:')) autoBilled.add(k)
    if (c.voided_at === null) postedCents.set(k, (postedCents.get(k) ?? 0) + Math.round(Number(c.amount) * 100))
    else if (c.idempotency_key?.startsWith('auto:')) autoVoided.add(k)
  }
  const autoMonths = new Set(charges.filter((c) => c.idempotency_key?.startsWith('auto:')).map((c) => c.period_start.slice(0, 7)))
  // Months before this app's first billing run were billed elsewhere.
  const first = [...autoMonths].sort()[0]
  const periods = gapPeriods(input.now).filter((p, i) => (first === undefined ? i === 0 : ym(p) >= first))
  // Same rule as the billing run: a pending lease never bills while another lease holds its unit.
  const open = leases.filter((l) => l.status === 'active' || l.status === 'pending')
  const overlapping = (l: GapLease) => open.find((o) => l.unit_id !== null && o.id !== l.id && o.unit_id === l.unit_id
    && o.start_date !== null && o.end_date !== null && o.start_date <= l.end_date! && o.end_date >= l.start_date!)

  const gaps: BillingGap[] = []
  const without = new Set<string>()
  const row = (l: GapLease, period: string, reason: BillingGapReason, amount: number | null, detail: string): BillingGap => ({
    lease_id: l.id, tenant_name: l.tenants?.name ?? 'Unknown tenant', property_name: l.units?.properties?.name ?? '',
    suite: l.units?.suite ?? '', period, reason, amount, detail,
  })

  for (const l of leases) {
    const nowStatus = leaseTermStatusForPeriod(l.start_date ?? '', l.end_date ?? '', cur.year, cur.month)
    if (nowStatus === 'invalid') {
      gaps.push(row(l, ym(cur), 'invalid_term_dates', null, 'Start or end date is missing or invalid, so billing skips this lease'))
      continue
    }
    if (nowStatus === 'ended' && l.status === 'active') {
      gaps.push(row(l, ym(cur), 'past_end_date', null, `Lease ended ${l.end_date} but is still active: nothing is being billed`))
    }
    const closed = l.status !== 'active' && l.status !== 'pending'
    // Closing a lease early does not move its end date, so nothing here says when rent stopped: never put a dollar figure on it.
    if (closed && l.end_date! > today) {
      gaps.push(row(l, ym(cur), 'closed_future_end', null, `Lease is ${l.status} but still ${isOpenEnd(l.end_date) ? 'has no end date' : `ends ${l.end_date}`}: correct the end date, then check its last month`))
      continue
    }
    const entered = l.created_at ? etDate.format(new Date(l.created_at)).slice(0, 7) : ''
    const span = (m: string[]) => (m.length === 1 ? m[0] : `${m[m.length - 1]} to ${m[0]}`)
    const toCheck: string[] = []
    const changed: string[] = []
    for (const p of periods) {
      const period = ym(p)
      if (leaseTermStatusForPeriod(l.start_date!, l.end_date!, p.year, p.month) !== 'in_term') continue
      const cut = cutoffs.get(l.id)
      if (cut !== undefined && `${period}-01` <= cut) continue
      const billed = autoBilled.has(`${l.id}|${period}`)
      // The month of entry too, when the lease is older: a prior owner may have collected it.
      const unsure = closed || period < entered || (period === entered && l.start_date! < `${period}-01`)
      const out = buildMonthlyCharges({
        leaseId: l.id, baseRentMonthly: leaseAmount(l.base_rent_monthly), camEstimateMonthly: leaseAmount(l.cam_estimate_monthly),
        leaseStartDate: l.start_date!, leaseEndDate: l.end_date!, periodYear: p.year, periodMonth: p.month, schedule: schedules.get(l.id),
      })
      if (billed) {
        const due = out.exception ? 0 : out.charges.reduce((s, c) => s + Math.round(c.amount * 100), 0)
        if (!closed && !autoVoided.has(`${l.id}|${period}`) && due > (postedCents.get(`${l.id}|${period}`) ?? 0)) changed.push(period)
        continue
      }
      if (out.exception) {
        if (unsure) { toCheck.push(period); continue }
        gaps.push(row(l, period, 'schedule_exception', null, `Rent schedule cannot be billed: ${out.exception.detail}`))
        continue
      }
      const missing: { description: string; cents: number }[] = []
      let partly = false
      for (const c of out.charges.filter((x) => !keys.has(x.idempotency_key))) {
        const due = Math.round(c.amount * 100)
        const k = `${l.id}|${c.type}|${period}`
        const posted = manual.get(k) ?? []
        if (c.type === 'other') {
          const at = posted.indexOf(due)
          if (at >= 0) { manual.set(k, posted.filter((_, i) => i !== at)); partly = true }
          else missing.push({ description: c.description, cents: due })
          continue
        }
        const have = Math.max(0, posted.reduce((s, x) => s + x, 0))
        const used = Math.min(have, due)
        manual.set(k, [have - used])
        partly ||= used > 0
        if (used < due) missing.push({ description: used > 0 ? `${c.description} (${(used / 100).toFixed(2)} of ${(due / 100).toFixed(2)} posted)` : c.description, cents: due - used })
      }
      if (missing.length === 0) continue
      if (unsure) { toCheck.push(period); continue }
      if (l.status === 'pending') {
        const clash = overlapping(l)
        // Without an overlap the run bills it, or activates it if it started by the 1st and has not ended (0034).
        if (clash || (l.end_date! < today && l.start_date! <= `${period}-01`)) {
          gaps.push(row(l, period, 'pending_blocked', null, clash
            ? `Not billed: this pending lease overlaps ${clash.tenants?.name ?? 'another tenant'}'s ${clash.status} lease on the same unit (${clash.start_date} to ${endText(clash.end_date)})`
            : 'Not billed: the term ended while the lease was still pending'))
          continue
        }
      }
      if (!autoMonths.has(period)) { without.add(period); continue }
      // Part was posted by hand: the rent may have been different then, so do not call the rest owed.
      if (partly) { gaps.push(row(l, period, 'check_amount', null, `Less posted than the lease provides now: ${missing.map((c) => c.description).join(', ')}`)); continue }
      gaps.push(row(l, period, 'not_billed', missing.reduce((s, c) => s + c.cents, 0) / 100,
        `Not posted: ${missing.map((c) => c.description).join(', ')}`))
    }
    // Newest first, one row per lease: none of these can be called owed from here.
    if (changed.length > 0) {
      gaps.push(row(l, changed[0], 'check_amount', null, `The lease now provides more than was billed for ${span(changed)}: check whether the change was meant to apply then`))
    }
    if (toCheck.length > 0) {
      const months = span(toCheck)
      gaps.push(closed
        ? row(l, toCheck[0], 'closed_unbilled', null, `Closed lease (${l.status}), not fully posted for ${months}: check whether it was still occupied, and correct the end date if not`)
        : row(l, toCheck[0], 'entered_later', null, `Entered here ${etDate.format(new Date(l.created_at!))}, not fully posted for ${months}: check who billed them`))
    }
  }
  gaps.sort((a, b) => b.period.localeCompare(a.period) || (b.amount ?? Infinity) - (a.amount ?? Infinity) || a.tenant_name.localeCompare(b.tenant_name))
  return { periods_checked: periods.map(ym), periods_without_run: [...without].sort().reverse(), gaps }
}
