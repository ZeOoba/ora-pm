// Lease extension planner (docs/plans/2026-12-22-lease-extension-plan.md). PURE: no I/O.
//
// Turns "the lease now runs to X at these rents" into the exact schedule rows to retire and add, which
// extend_lease() (migration 0042) applies in one transaction. The billing engine is run over every affected
// month first: an extension that could not bill is refused here, before anything is written.
import { GAP_CURRENT_MONTH_FROM_DAY } from './billing-gaps'
import { endText, isOpenEnd } from './open-end'
import { addMonthsIso, computeScheduledLines, hasSchedule, isoDayNumber, type ConcessionRow, type LeaseSchedule, type RecurringChargeRow, type RentScheduleRow } from './rent-schedule'

export interface ExtensionInput {
  /** The end date the person was looking at; a different one now means the lease changed underneath them. */
  expected_end_date: string
  new_end_date: string
  /** Each rent runs until the day before the next one; the last runs to the new end date. */
  rent_steps: { effective_start: string; base_rent_monthly: number }[]
  /** CAM per month from the first new rent date; null/undefined leaves CAM as it is. */
  cam_estimate_monthly?: number | null
  /** When that CAM starts, if later than the first new rent. */
  cam_start?: string | null
  option_notice_date?: string | null
  option_notice_description?: string | null
}

export interface CpiRule { first_adjustment_date: string; cadence_months: number; applies_until: string | null; entered: string }
type StoredRent = RentScheduleRow & { id: string }

export interface ExtensionState {
  lease: { id: string; status: string; start_date: string; end_date: string; base_rent_monthly: number; cam_estimate_monthly: number }
  /** Every row, superseded or not: any row at all puts the lease on schedule billing. */
  rent: StoredRent[]
  recurring: RecurringChargeRow[]
  concessions: ConcessionRow[]
  /** Active and pending leases on the same suite, this one excluded. */
  others: { tenant: string; status: string; start_date: string; end_date: string }[]
  /** Option and termination notice dates still ahead. */
  openNotices: string[]
  /** Active CPI rules. entered: the day the rule was recorded (US Eastern); applies_until null: no end of its own. */
  cpiRules: CpiRule[]
}

/** copy_of: the retired row this one continues (keeps its source, type, description and charge code). */
export interface RentInsert { copy_of: string | null; effective_start: string; effective_end: string; base_rent_monthly: number }
export interface RecurringInsert { copy_of: string | null; effective_start: string; effective_end: string; amount_monthly: number }
export interface ExtensionPlan {
  supersede_rent: string[]
  insert_rent: RentInsert[]
  supersede_recurring: string[]
  insert_recurring: RecurringInsert[]
  /** What the lease record should show as of today; billing reads the schedule. */
  base_rent_today: number
  cam_today: number
}
export interface MonthTotal { period: string; total: number }
export interface ExtensionPreview {
  rent: { effective_start: string; effective_end: string; base_rent_monthly: number }[]
  /** Months in the added term whose billing run is over: nothing posts them automatically. */
  past_months: MonthTotal[]
  /** This month, while its billing run can still post it (days 1-3); posting it by hand too would bill twice. */
  open_month: MonthTotal | null
  next_month: MonthTotal | null
  cam_change: { effective_start: string; amount_monthly: number } | null
  warnings: string[]
}
export type ExtensionResult =
  | { problem: string }
  | { plan: ExtensionPlan; preview: ExtensionPreview; after: LeaseSchedule; legacyCam: number }

const DAY_MS = 86_400_000
const isoOf = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10)
const day = (iso: string) => isoDayNumber(iso) as number
export const addDays = (iso: string, n: number) => isoOf(day(iso) + n)
export const isActive = (r: { superseded_at?: string | null }) => r.superseded_at === null || r.superseded_at === undefined
export const cents = (n: number) => Math.round(n * 100)
export const monthIndex = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1
export const periodOf = (m: number) => `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}`
export const covering = <T extends { effective_start: string; effective_end: string }>(rows: T[], d: string) => rows.find((r) => r.effective_start <= d && d <= r.effective_end)
const MAX_YEARS = 30
/** 2027-03-01 -> Mar 1, 2027: these messages are read by a person. */
export const say = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** One charge across its rows: 0020 and 0035 allow one active 'other' row per day for a code and for a description. */
const sameCharge = (a: RecurringChargeRow, b: RecurringChargeRow) => a.type === b.type
  && (a.type !== 'other' || (a.charge_code !== null && a.charge_code === b.charge_code) || a.description.trim().toLowerCase() === b.description.trim().toLowerCase())

/**
 * CPI reminders this extension would switch off. The critical_dates view (0041) drops an adjustment once a rent row
 * starts from 31 days before it until the next one is due, and cannot tell an extension's row from the adjustment.
 * Counted from the rule, not read from the view, which lists only the next 90 days.
 */
export function clearedCpiDates(rules: CpiRule[], before: { effective_start: string }[], after: { effective_start: string }[], newEnd: string, today: string): string[] {
  const out = new Set<string>()
  for (const r of rules) {
    const until = r.applies_until !== null && r.applies_until < newEnd ? r.applies_until : newEnd
    for (let n = 0; ; n++) {
      const due = addMonthsIso(r.first_adjustment_date, n * r.cadence_months)
      if (due > until) break
      const next = addMonthsIso(due, r.cadence_months)
      if (due < r.entered || next <= today) continue
      const entered = (rows: { effective_start: string }[]) => rows.some((x) => x.effective_start >= addDays(due, -31) && x.effective_start < next)
      if (!entered(before) && entered(after)) out.add(due)
    }
  }
  return [...out].sort()
}

export function planLeaseExtension(s: ExtensionState, inp: ExtensionInput, today: string): ExtensionResult {
  const no = (problem: string): ExtensionResult => ({ problem })
  const { lease } = s
  const steps = inp.rent_steps

  if (lease.end_date !== inp.expected_end_date) return no(`This lease was changed since you opened it: it now ends ${lease.end_date}. Reload and check it.`)
  if (lease.status !== 'active') return no(`Only an active lease can be extended; this one is ${lease.status}.`)
  if ([inp.new_end_date, ...steps.map((r) => r.effective_start)].some((d) => isoDayNumber(d) === null)) return no('One of the dates is not a real calendar date.')
  if (isOpenEnd(lease.end_date)) return no('This lease is month to month. Set an end date on it first, then extend it.')
  if (inp.new_end_date <= lease.end_date) return no(`The new end date must be after the current one (${lease.end_date}).`)
  if (monthIndex(inp.new_end_date) - monthIndex(lease.end_date) > MAX_YEARS * 12) return no(`The new end date is more than ${MAX_YEARS} years out. Check the year.`)
  if (steps.length === 0) return no('Enter the rent for the extension.')
  const from = steps[0].effective_start
  const latestStart = addDays(lease.end_date, 1)
  if (from <= lease.start_date) return no(`The first new rent must start after the lease start (${lease.start_date}).`)
  if (from > latestStart) return no(`The first new rent must start by ${latestStart}, the day after the current end date, or the days between would not bill.`)
  if (steps.some((r, i) => i > 0 && r.effective_start <= steps[i - 1].effective_start)) return no('Put the rent steps in date order, one per date.')
  if (steps.some((r) => r.effective_start > inp.new_end_date)) return no(`Every rent step must start on or before the new end date (${inp.new_end_date}).`)
  if (steps.some((r) => !Number.isFinite(r.base_rent_monthly) || r.base_rent_monthly < 0)) return no('Every rent step needs an amount.')
  if (inp.option_notice_date) {
    if (isoDayNumber(inp.option_notice_date) === null) return no('The option notice date is not a real calendar date.')
    if (inp.option_notice_date > inp.new_end_date) return no('The option notice date must be on or before the new end date.')
  }
  const camFrom = inp.cam_start ?? from
  if (inp.cam_start) {
    if ((inp.cam_estimate_monthly ?? null) === null) return no('Enter the new CAM amount, or clear its start date.')
    if (isoDayNumber(camFrom) === null || camFrom < from || camFrom > latestStart) return no(`The new CAM must start between ${say(from)} and ${say(latestStart)}.`)
  }
  const clash = s.others.find((o) => o.start_date <= inp.new_end_date && o.end_date >= lease.start_date)
  if (clash) return no(`${clash.tenant} has a ${clash.status} lease on this suite from ${clash.start_date} to ${endText(clash.end_date)}, which overlaps this one.`)

  const before = addDays(from, -1)
  const plan: ExtensionPlan = { supersede_rent: [], insert_rent: [], supersede_recurring: [], insert_recurring: [], base_rent_today: lease.base_rent_monthly, cam_today: lease.cam_estimate_monthly }

  // Rent: keep what ends before the first new rent, cut the row it falls in, retire the rest.
  const scheduled = hasSchedule({ rent: s.rent, recurring: s.recurring, concessions: s.concessions })
  const activeRent = s.rent.filter(isActive)
  if (scheduled && activeRent.length === 0) return no('This lease has a rent schedule with no active rent in it, so it cannot bill. Fix the schedule first.')
  if (!scheduled) {
    plan.insert_rent.push({ copy_of: null, effective_start: lease.start_date, effective_end: before, base_rent_monthly: lease.base_rent_monthly })
  }
  const cut = <T extends { id: string; effective_start: string; effective_end: string }>(rows: T[], at: string, retire: string[], keep: (r: T) => void) => {
    for (const r of rows) {
      if (r.effective_end < at) continue
      retire.push(r.id)
      if (r.effective_start < at) keep(r)
    }
  }
  cut(activeRent, from, plan.supersede_rent, (r) => plan.insert_rent.push({ copy_of: r.id, effective_start: r.effective_start, effective_end: before, base_rent_monthly: r.base_rent_monthly }))
  steps.forEach((r, i) => plan.insert_rent.push({
    copy_of: null, effective_start: r.effective_start,
    effective_end: i + 1 < steps.length ? addDays(steps[i + 1].effective_start, -1) : inp.new_end_date, base_rent_monthly: r.base_rent_monthly,
  }))

  // CAM: either the lease's flat amount or cam_estimate rows govern every month, never both (rent-schedule.ts).
  const activeRec = s.recurring.filter(isActive)
  const camRows = activeRec.filter((r) => r.type === 'cam_estimate')
  const newCam = inp.cam_estimate_monthly ?? null
  const camChanges = newCam !== null && (camRows.length > 0 || cents(newCam) !== cents(lease.cam_estimate_monthly))
  if (camChanges) {
    if (camRows.length === 0 && lease.cam_estimate_monthly > 0) {
      plan.insert_recurring.push({ copy_of: null, effective_start: lease.start_date, effective_end: addDays(camFrom, -1), amount_monthly: lease.cam_estimate_monthly })
    }
    cut(camRows, camFrom, plan.supersede_recurring, (r) => plan.insert_recurring.push({ copy_of: r.id, effective_start: r.effective_start, effective_end: addDays(camFrom, -1), amount_monthly: r.amount_monthly }))
    if (newCam > 0) plan.insert_recurring.push({ copy_of: null, effective_start: camFrom, effective_end: inp.new_end_date, amount_monthly: newCam })
  }
  // Everything else that ran to the old end keeps running. A row that ended earlier was ended on purpose.
  const uncovered: string[] = []
  for (const r of activeRec) {
    if (camChanges && r.type === 'cam_estimate') continue
    if (r.effective_end < lease.end_date || r.effective_end >= inp.new_end_date) continue
    // The same charge may already have a later row; running this one over it would bill two at once.
    const next = activeRec.filter((o) => sameCharge(o, r) && o.effective_start > r.effective_end).map((o) => o.effective_start).sort()[0]
    if (next) {
      if (next > addDays(r.effective_end, 1)) uncovered.push(`${r.description} has no amount from ${say(addDays(r.effective_end, 1))} to ${say(addDays(next, -1))}, so it will not bill then.`)
      continue
    }
    plan.supersede_recurring.push(r.id)
    plan.insert_recurring.push({ copy_of: r.id, effective_start: r.effective_start, effective_end: inp.new_end_date, amount_monthly: r.amount_monthly })
  }

  const byId = new Map(activeRec.map((r) => [r.id, r]))
  const after: LeaseSchedule = {
    rent: [...activeRent.filter((r) => !plan.supersede_rent.includes(r.id)), ...plan.insert_rent],
    recurring: [
      ...activeRec.filter((r) => !plan.supersede_recurring.includes(r.id)),
      ...plan.insert_recurring.map((r, i) => {
        const src = r.copy_of ? byId.get(r.copy_of)! : { type: 'cam_estimate' as const, charge_code: null, description: 'CAM Estimate' }
        return { id: `new-${i}`, type: src.type, charge_code: src.charge_code, description: src.description, amount_monthly: r.amount_monthly, effective_start: r.effective_start, effective_end: r.effective_end }
      }),
    ],
    concessions: s.concessions.filter(isActive),
  }

  plan.base_rent_today = covering(after.rent, today)?.base_rent_monthly ?? lease.base_rent_monthly
  const camAfter = after.recurring.filter((r) => r.type === 'cam_estimate')
  if (camAfter.length > 0) plan.cam_today = covering(camAfter, today)?.amount_monthly ?? 0
  else if (camChanges) plan.cam_today = newCam

  // The same engine that posts charges, over the month before the change through the new end.
  const totals = new Map<string, number>()
  // A lease loaded after its term ended carries one rent row, for its last day only, so that no past month can bill
  // (company-data/lease-rent.ts neverBills). That month is not the extension's to bill either.
  const lastOld = monthIndex(before)
  const [one] = activeRent
  const lastDayOnly = activeRent.length === 1 && one.effective_start === lease.end_date && one.effective_end === lease.end_date && lastOld < monthIndex(from)
  for (let m = lastDayOnly ? lastOld + 1 : lastOld; m <= monthIndex(inp.new_end_date); m++) {
    const out = computeScheduledLines({ schedule: after, leaseStartDate: lease.start_date, leaseEndDate: inp.new_end_date,
      legacyCamMonthly: plan.cam_today, periodYear: Math.floor(m / 12), periodMonth: (m % 12) + 1 })
    if ('exception' in out) return no(`The rent schedule would not bill for ${periodOf(m)}: ${out.exception.detail}.`)
    totals.set(periodOf(m), out.lines.reduce((n, l) => n + cents(l.amount), 0) / 100)
  }
  const month = (m: number): MonthTotal => ({ period: periodOf(m), total: totals.get(periodOf(m)) ?? 0 })
  const thisMonth = monthIndex(today)
  const past: MonthTotal[] = []
  // A month the old term ended inside may already be billed in part; it gets its own warning below.
  const splitMonth = monthIndex(latestStart) === monthIndex(lease.end_date) && monthIndex(lease.end_date) <= thisMonth
  for (let m = monthIndex(latestStart) + (splitMonth ? 1 : 0); m <= Math.min(thisMonth, monthIndex(inp.new_end_date)); m++) past.push(month(m))
  const runOpen = Number(today.slice(8)) < GAP_CURRENT_MONTH_FROM_DAY
  const openMonth = runOpen && past.at(-1)?.period === periodOf(thisMonth) ? past.pop()! : null

  const warnings: string[] = [...uncovered]
  if (splitMonth) {
    warnings.push(`The old term ${lease.end_date < today ? 'ended' : 'ends'} ${say(lease.end_date)}, partway through a month. If that month was already billed, its remaining days will not bill by themselves.`
      + (runOpen && monthIndex(lease.end_date) === thisMonth ? ' If it was not, it may still bill in full in the next few days, so do not post any of it by hand before the 4th.' : ''))
  }
  if (from <= lease.end_date && monthIndex(from) <= thisMonth) {
    warnings.push(`The new rent starts ${say(from)}, inside the current term. Months already billed keep the amount that was billed.`)
  }
  for (const c of after.concessions) {
    if (c.period_end >= from) warnings.push(`A concession still applies from ${say(c.period_start)} to ${say(c.period_end)}: ${c.reason}.`)
  }
  const cleared = clearedCpiDates(s.cpiRules, activeRent, after.rent, inp.new_end_date, today).filter((d) => !steps.some((r) => r.effective_start === d))
  if (cleared.length > 0) {
    warnings.push(`Saving switches off the CPI increase reminder for ${cleared.map(say).join('; ')}, because the new rents count as those increases. If one is owed on top, go back and add its rent starting that day, or note the date yourself.`)
  }
  for (const r of s.cpiRules) {
    if (r.applies_until === null || r.applies_until >= inp.new_end_date) warnings.push('This lease has a CPI increase that continues in the new term. The rents above are fixed amounts, so enter each CPI increase when it is known.')
    else warnings.push(`This lease has a CPI increase that stops ${say(r.applies_until)}. If it continues, enter each new rent when it is known.`)
  }
  if (s.openNotices.length > 0) warnings.push(`Notice dates from the old term stay on file: ${s.openNotices.map(say).join('; ')}.`)

  return {
    plan, after, legacyCam: plan.cam_today,
    preview: {
      rent: after.rent.filter((r) => r.effective_end >= from).map(({ effective_start, effective_end, base_rent_monthly }) => ({ effective_start, effective_end, base_rent_monthly }))
        .sort((a, b) => a.effective_start.localeCompare(b.effective_start)),
      past_months: past,
      open_month: openMonth,
      next_month: thisMonth + 1 <= monthIndex(inp.new_end_date) && totals.has(periodOf(thisMonth + 1)) ? month(thisMonth + 1) : null,
      cam_change: camChanges ? { effective_start: camFrom, amount_monthly: newCam } : null,
      warnings,
    },
  }
}
