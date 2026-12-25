// Changing a lease's rent, CAM estimate or (to an earlier date) its end. PURE: no I/O.
//
// Like the extension planner next door, it works out the exact schedule rows to retire and add, and runs the billing
// engine over the result before anything is written: a change that could not bill is refused here.
// change_lease_terms() (migration 0061) saves the plan in one transaction. A posted charge is never changed: where the
// new terms reach back over months already billed, the preview lists what was billed next to what they would bill.
import { buildMonthlyCharges, type AutoCharge } from './billing'
import { GAP_CURRENT_MONTH_FROM_DAY } from './billing-gaps'
import { addDays, cents, clearedCpiDates, covering, isActive, monthIndex, periodOf, say, type ExtensionState, type MonthTotal, type RecurringInsert, type RentInsert } from './lease-extension'
import { endText, isOpenEnd } from './open-end'
import { hasSchedule, isoDayNumber, type LeaseSchedule } from './rent-schedule'

export interface ChangeInput {
  /** The lease version the person was looking at. */
  version: number
  /** amendment: signed, and shown to the tenant as an amendment. correction: the app had it wrong. */
  kind: 'amendment' | 'correction'
  /** From the first date to the lease end, the rent is exactly these steps. Null leaves the rent alone. */
  rent_steps?: { effective_start: string; base_rent_monthly: number }[] | null
  /** One CAM estimate from this date to the lease end. Null leaves CAM alone. */
  cam?: { effective_start: string; amount_monthly: number } | null
  /** Earlier than the current end; extend_lease() moves it later. */
  new_end_date?: string | null
}
export interface PostedCharge { type: string; amount: number; idempotency_key: string | null; period_start: string; voided_at: string | null }
export interface ChangeState extends Pick<ExtensionState, 'rent' | 'recurring' | 'concessions' | 'cpiRules'> {
  lease: ExtensionState['lease'] & { version: number; autopay_enabled: boolean }
  posted: PostedCharge[]
  /** Months starting on or before it are QuickBooks' figure (balance_forwards.as_of). */
  cutoff: string | null
}
export interface ChangePlan {
  /** The first day anything is different. */
  effective_date: string
  supersede_rent: string[]
  insert_rent: RentInsert[]
  supersede_recurring: string[]
  insert_recurring: RecurringInsert[]
  base_rent_today: number
  cam_today: number
  /** What changed, in words, for the lease's own record. */
  what_changed: string
}
export interface ChangePreview {
  end_date: string
  rent: { effective_start: string; effective_end: string; base_rent_monthly: number }[]
  /** Automatic billing for months still to come, before and after. null: that month cannot bill. */
  upcoming: { period: string; before: number | null; after: number | null }[]
  /** Months already billed at a different amount. Saving does not change those charges. */
  billed: { period: string; billed: number; now: number }[]
  /** This month, while its billing run can still post some of it (days 1-3). */
  open_month: MonthTotal | null
  /** Months the change covers that this app never billed. */
  not_billed: string[]
  warnings: string[]
}
export type ChangeResult = { problem: string } | { plan: ChangePlan; preview: ChangePreview; after: LeaseSchedule }

interface Piece { copy_of: string | null; from: string; to: string; amount: number }
interface Stored { id: string; effective_start: string; effective_end: string }

/** What the stored rows become: rows already right stay, the rest are retired and the missing pieces added. */
function diff<T extends Stored>(rows: T[], amount: (r: T) => number, pieces: Piece[]) {
  const kept = new Set<string>()
  const add = pieces.filter((p) => {
    const same = rows.find((r) => !kept.has(r.id) && (p.copy_of === null || p.copy_of === r.id)
      && r.effective_start === p.from && r.effective_end === p.to && cents(amount(r)) === cents(p.amount))
    if (same) kept.add(same.id)
    return !same
  })
  return { keep: rows.filter((r) => kept.has(r.id)), retire: rows.filter((r) => !kept.has(r.id)).map((r) => r.id), add }
}
/** A new piece at the amount already in force carries the row before it on, unless the lease already has it as a row. */
function join<T extends Stored>(rows: T[], amount: (r: T) => number, pieces: Piece[]): Piece[] {
  const out: Piece[] = []
  for (const p of pieces) {
    const last = out.at(-1)
    const stored = rows.some((r) => r.effective_start === p.from && r.effective_end === p.to && cents(amount(r)) === cents(p.amount))
    if (p.copy_of === null && !stored && last && cents(last.amount) === cents(p.amount) && addDays(last.to, 1) === p.from) out[out.length - 1] = { ...last, to: p.to }
    else out.push(p)
  }
  return out
}
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function planLeaseChange(s: ChangeState, inp: ChangeInput, today: string): ChangeResult {
  const no = (problem: string): ChangeResult => ({ problem })
  const { lease } = s
  if (lease.version !== inp.version) return no('This lease was changed since you opened it. Reload and check it.')
  if (lease.status !== 'active' && lease.status !== 'pending') return no(`Only an active or pending lease can be changed; this one is ${lease.status}.`)

  const end = inp.new_end_date ?? lease.end_date
  if (inp.new_end_date) {
    if (isoDayNumber(end) === null) return no('The end date is not a real calendar date.')
    if (end > lease.end_date) return no('To move the end date later, use Extend lease.')
    if (end < lease.start_date) return no(`The end date cannot be before the lease starts (${say(lease.start_date)}).`)
  }
  const outside = (d: string) => d < lease.start_date || d > end
  const term = `between ${say(lease.start_date)} and ${isOpenEnd(end) ? 'the end of the lease' : say(end)}`
  const steps = inp.rent_steps ?? []
  if (steps.some((r) => isoDayNumber(r.effective_start) === null)) return no('One of the rent dates is not a real calendar date.')
  if (steps.some((r, i) => i > 0 && r.effective_start <= steps[i - 1].effective_start)) return no('Put the rents in date order, one per date.')
  if (steps.some((r) => outside(r.effective_start))) return no(`Every rent must start ${term}.`)
  if (steps.some((r) => !Number.isFinite(r.base_rent_monthly) || r.base_rent_monthly < 0)) return no('Every rent needs an amount.')
  const cam = inp.cam ?? null
  if (cam) {
    if (isoDayNumber(cam.effective_start) === null || outside(cam.effective_start)) return no(`The new CAM must start ${term}.`)
    if (!Number.isFinite(cam.amount_monthly) || cam.amount_monthly < 0) return no('The new CAM needs an amount.')
  }

  const before: LeaseSchedule = { rent: s.rent, recurring: s.recurring, concessions: s.concessions }
  const scheduled = hasSchedule(before)
  const activeRent = s.rent.filter(isActive)
  const activeRec = s.recurring.filter(isActive)
  if (scheduled && activeRent.length === 0) return no('This lease has a rent schedule with no active rent in it, so it cannot bill. Fix the schedule first.')
  const camRows = activeRec.filter((r) => r.type === 'cam_estimate')
  const otherRows = activeRec.filter((r) => r.type !== 'cam_estimate')
  const flat = !scheduled
  const rentChanges = steps.length > 0 && !(flat && steps.every((r) => cents(r.base_rent_monthly) === cents(lease.base_rent_monthly)))
  const camChanges = cam !== null && (camRows.length > 0 || cents(cam.amount_monthly) !== cents(lease.cam_estimate_monthly))

  /** Everything before `at` as it is, nothing past the end. */
  const upTo = (rows: Piece[], at: string | null) => rows.map((p) => {
    const last = at !== null && addDays(at, -1) < end ? addDays(at, -1) : end
    return p.to > last ? { ...p, to: last } : p
  }).filter((p) => p.from <= p.to)

  const byStart = (a: Piece, b: Piece) => a.from.localeCompare(b.from)
  const rentNow: Piece[] = activeRent.map((r) => ({ copy_of: r.id, from: r.effective_start, to: r.effective_end, amount: r.base_rent_monthly }))
  // Any schedule row moves the whole lease onto its schedule, so a flat lease gets its present rent written down too.
  if (flat && (rentChanges || camChanges)) rentNow.push({ copy_of: null, from: lease.start_date, to: end, amount: lease.base_rent_monthly })
  const rent = diff(activeRent, (r) => r.base_rent_monthly, join(activeRent, (r) => r.base_rent_monthly, [
    ...upTo(rentNow, rentChanges ? steps[0].effective_start : null),
    ...(rentChanges ? steps.map((r, i) => ({ copy_of: null, from: r.effective_start, to: i + 1 < steps.length ? addDays(steps[i + 1].effective_start, -1) : end, amount: r.base_rent_monthly })) : []),
  ].sort(byStart)))
  const camNow: Piece[] = camRows.map((r) => ({ copy_of: r.id, from: r.effective_start, to: r.effective_end, amount: r.amount_monthly }))
  if (camChanges && camRows.length === 0 && lease.cam_estimate_monthly > 0) camNow.push({ copy_of: null, from: lease.start_date, to: end, amount: lease.cam_estimate_monthly })
  const camPlan = diff(camRows, (r) => r.amount_monthly, join(camRows, (r) => r.amount_monthly, [
    ...upTo(camNow, camChanges ? cam.effective_start : null),
    ...(camChanges && cam.amount_monthly > 0 ? [{ copy_of: null, from: cam.effective_start, to: end, amount: cam.amount_monthly }] : []),
  ].sort(byStart)))
  const otherPlan = diff(otherRows, (r) => r.amount_monthly, upTo(otherRows.map((r) => ({ copy_of: r.id, from: r.effective_start, to: r.effective_end, amount: r.amount_monthly })), null))

  const moved = end !== lease.end_date
  const rowsChange = [rent, camPlan, otherPlan].some((d) => d.retire.length > 0 || d.add.length > 0)
  if (!moved && !rowsChange) return no('This is what the lease already says. Nothing would change.')

  const recAdd = [...camPlan.add, ...otherPlan.add]
  const byId = new Map(activeRec.map((r) => [r.id, r]))
  const after: LeaseSchedule = {
    rent: [...rent.keep, ...rent.add.map((p) => ({ effective_start: p.from, effective_end: p.to, base_rent_monthly: p.amount }))].sort((a, b) => a.effective_start.localeCompare(b.effective_start)),
    recurring: [...camPlan.keep, ...otherPlan.keep, ...recAdd.map((p, i) => {
      const src = p.copy_of ? byId.get(p.copy_of)! : { type: 'cam_estimate' as const, charge_code: null, description: 'CAM Estimate' }
      return { id: `new-${i}`, type: src.type, charge_code: src.charge_code, description: src.description, amount_monthly: p.amount, effective_start: p.from, effective_end: p.to }
    })],
    concessions: s.concessions.filter(isActive),
  }
  const starts = [rentChanges ? steps[0].effective_start : null, camChanges ? cam.effective_start : null, moved ? end : null].filter((d) => d !== null).sort()
  // Rows past the lease end can be trimmed with nothing else asked for; that changes nothing billed.
  const from = starts[0] ?? end

  // What the lease record shows: today's amounts, or the first ones for a lease that has not started.
  const shown = today < lease.start_date ? lease.start_date : today > end ? end : today
  const baseToday = covering(after.rent, shown)?.base_rent_monthly ?? lease.base_rent_monthly
  const camAfter = after.recurring.filter((r) => r.type === 'cam_estimate')
  // With no CAM row left, billing goes back to the flat amount: it has to be 0 if rows are what set CAM until now.
  const camToday = camAfter.length > 0 ? covering(camAfter, shown)?.amount_monthly ?? 0 : camRows.length > 0 ? 0 : camChanges ? cam.amount_monthly : lease.cam_estimate_monthly

  // The billing run's own function, on the lease as it is and as it would be.
  const billFor = (m: number, now: boolean) => buildMonthlyCharges({
    leaseId: lease.id, baseRentMonthly: now ? baseToday : lease.base_rent_monthly, camEstimateMonthly: now ? camToday : lease.cam_estimate_monthly,
    leaseStartDate: lease.start_date, leaseEndDate: now ? end : lease.end_date, periodYear: Math.floor(m / 12), periodMonth: (m % 12) + 1,
    schedule: now ? after : before,
  })
  const sum = (cs: { amount: number }[]) => cs.reduce((n, c) => n + cents(c.amount), 0)
  const first = monthIndex(from)
  // Past the last date anything starts or stops, every month bills alike; a month-to-month lease has 70 years of them.
  const turns = [from, today, ...[...after.rent, ...after.recurring].flatMap((r) => [r.effective_start, r.effective_end]), ...after.concessions.flatMap((c) => [c.period_start, c.period_end])].filter((d) => d < end)
  const lastCheck = Math.min(monthIndex(end), Math.max(...turns.map(monthIndex), first) + 2)
  for (const m of new Set([...Array.from({ length: Math.max(0, lastCheck - first + 1) }, (_, i) => first + i), monthIndex(end)])) {
    const out = billFor(m, true)
    if (out.exception) return no(`The rent schedule would not bill for ${periodOf(m)}: ${out.exception.detail}.`)
  }

  const thisMonth = monthIndex(today)
  const runOpen = Number(today.slice(8)) < GAP_CURRENT_MONTH_FROM_DAY
  const billed: ChangePreview['billed'] = []
  const notBilled: string[] = []
  let openMonth: MonthTotal | null = null
  const isAuto = (c: PostedCharge) => c.idempotency_key?.startsWith('auto:') ?? false
  for (let m = first; m <= thisMonth; m++) {
    const period = periodOf(m)
    if (s.cutoff !== null && `${period}-01` <= s.cutoff) continue
    const charges = s.posted.filter((c) => c.period_start.slice(0, 7) === period)
    const keys = new Set(charges.map((c) => c.idempotency_key))
    const due: AutoCharge[] = billFor(m, true).charges
    // Rent and CAM may have been entered by hand. Any other charge entered by hand is part of the monthly bill only
    // for the exact amount of a line that has no charge of its own, one charge per line (as in billing-gaps.ts).
    const live = charges.filter((c) => c.voided_at === null)
    const counted = new Set(live.filter((c) => isAuto(c) || c.type === 'rent' || c.type === 'cam_estimate'))
    const matched = new Set<string>()
    for (const l of [...billFor(m, false).charges, ...due]) {
      if (keys.has(l.idempotency_key) || matched.has(l.idempotency_key)) continue
      const hand = live.find((c) => !counted.has(c) && c.type === l.type && cents(c.amount) === cents(l.amount))
      if (hand) { counted.add(hand); matched.add(l.idempotency_key) }
    }
    const had = sum([...counted])
    // A pending lease whose end has passed is never activated (0034), so its run posts nothing.
    const toCome = m === thisMonth && runOpen && !(lease.status === 'pending' && end < today) ? sum(due.filter((c) => !keys.has(c.idempotency_key))) : 0
    if (toCome > 0) openMonth = { period, total: toCome / 100 }
    if (had === 0 && !charges.some(isAuto)) {
      if (toCome === 0 && sum(due) > 0) notBilled.push(period)
    } else if (had + toCome !== sum(due)) billed.push({ period, billed: (had + toCome) / 100, now: sum(due) / 100 })
  }

  const upcoming = [...new Set([thisMonth + 1, Math.max(first, thisMonth + 1), Math.max(first + 1, thisMonth + 1), 
    ...[...steps.map((r) => r.effective_start), ...(cam ? [cam.effective_start] : [])].flatMap((d) => (d.endsWith('-01') ? [monthIndex(d)] : [monthIndex(d), monthIndex(d) + 1])), ...(moved ? [monthIndex(end), monthIndex(end) + 1] : [])].filter((m) => m > thisMonth))]
    .sort((a, b) => a - b).filter((m) => m <= monthIndex(lease.end_date))
    .map((m) => {
      const total = (now: boolean) => { const out = billFor(m, now); return out.exception ? null : sum(out.charges) / 100 }
      return { period: periodOf(m), before: total(false), after: total(true) }
    })

  const warnings: string[] = []
  if (rentChanges) {
    for (const r of activeRent) {
      if (r.effective_start > steps[0].effective_start && r.effective_start <= end && !steps.some((x) => x.effective_start === r.effective_start)) {
        warnings.push(`The change to ${money(r.base_rent_monthly)} that was scheduled for ${say(r.effective_start)} is removed.`)
      }
    }
    const cleared = clearedCpiDates(s.cpiRules, activeRent, after.rent, end, today).filter((d) => !steps.some((r) => r.effective_start === d))
    if (cleared.length > 0) warnings.push(`Saving switches off the CPI increase reminder for ${cleared.map(say).join('; ')}, because the new rents count as those increases.`)
  }
  if (camChanges) {
    for (const r of camRows) {
      if (r.effective_start > cam.effective_start && r.effective_start <= end) warnings.push(`The CAM change to ${money(r.amount_monthly)} that was scheduled for ${say(r.effective_start)} is removed.`)
    }
  }
  for (const c of rentChanges || camChanges ? after.concessions : []) {
    if (c.period_end >= from && c.period_start <= end) warnings.push(`A concession still applies from ${say(c.period_start)} to ${say(c.period_end)}: ${c.reason}.`)
  }
  if (moved) {
    warnings.push(end < today && openMonth
      ? 'The lease will have ended already, but its last month has not billed yet. Leave it active until the 4th, then mark it ended under Edit details.'
      : end < today
      ? 'The lease will have ended already, so nothing more bills. Then mark it ended under Edit details.'
      : 'Ending the lease does not change the suite’s status or settle the deposit.')
  }
  if (lease.autopay_enabled && billed.some((b) => b.period === periodOf(thisMonth))) {
    warnings.push('This tenant is on autopay. The next debit may be held for you to confirm, because this month was billed at a different amount.')
  }

  const said = [
    ...(rentChanges ? steps.map((r) => `Rent ${money(r.base_rent_monthly)}/mo from ${say(r.effective_start)}`) : []),
    ...(camChanges ? [`CAM estimate ${money(cam.amount_monthly)}/mo from ${say(cam.effective_start)}`] : []),
    ...(moved ? [`Ends ${say(end)} instead of ${isOpenEnd(lease.end_date) ? endText(lease.end_date) : say(lease.end_date)}`] : []),
  ]
  const recurringRow = (p: Piece): RecurringInsert => ({ copy_of: p.copy_of, effective_start: p.from, effective_end: p.to, amount_monthly: p.amount })
  return {
    after,
    plan: {
      effective_date: from,
      supersede_rent: rent.retire,
      insert_rent: rent.add.map((p) => ({ copy_of: p.copy_of, effective_start: p.from, effective_end: p.to, base_rent_monthly: p.amount })),
      supersede_recurring: [...camPlan.retire, ...otherPlan.retire],
      insert_recurring: recAdd.map(recurringRow),
      base_rent_today: baseToday,
      cam_today: camToday,
      what_changed: said.length > 0 ? said.join('; ') : 'Schedule rows past the lease end were trimmed',
    },
    preview: {
      end_date: end,
      rent: after.rent.filter((r) => r.effective_end >= from).map(({ effective_start, effective_end, base_rent_monthly }) => ({ effective_start, effective_end, base_rent_monthly })),
      upcoming, billed, open_month: openMonth, not_billed: notBilled, warnings,
    },
  }
}
