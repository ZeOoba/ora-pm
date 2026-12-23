// A lease's rent and extra charges from the first month this load may change, worked out from the files and from the
// app. PURE. Nothing here reaches back: `cut` is always the first day of next month, and every row that would bill is
// dated on or after it, so a repeated or catch-up billing run finds nothing new in an earlier month.
import { computeScheduledLines, isoDayNumber, type LeaseSchedule } from '../rent-schedule'
import { MAX_PAYMENT_CENTS } from '../schemas'
import type { AppState, Lease, RecurringRow, RentRow } from './state'
import type { Writer } from './writer'

export type Seg = { from: string; to: string; cents: number }
const DAY = 86_400_000
export const addDays = (iso: string, n: number) => new Date((isoDayNumber(iso)! + n) * DAY).toISOString().slice(0, 10)
export const maxDate = (...d: string[]) => d.reduce((a, b) => (a > b ? a : b))
export const minDate = (...d: string[]) => d.reduce((a, b) => (a < b ? a : b))
export const toCents = (v: number | string | null | undefined) => (v === null || v === undefined ? 0 : Math.round(Number(v) * 100))
const DOLLARS = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const DAYS = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
export const usd = (cents: number) => `$${DOLLARS.format(cents / 100)}`
export const say = (iso: string) => DAYS.format(new Date(`${iso}T00:00:00Z`))
const active = (r: { superseded_at: string | null }) => r.superseded_at === null

export function clip(segs: Seg[], from: string, to: string): Seg[] {
  const out: Seg[] = []
  for (const s of [...segs].sort((a, b) => a.from.localeCompare(b.from))) {
    const [f, t] = [maxDate(s.from, from), minDate(s.to, to)]
    if (f > t) continue
    const last = out[out.length - 1]
    if (last && last.cents === s.cents && addDays(last.to, 1) === f) last.to = t
    else out.push({ from: f, to: t, cents: s.cents })
  }
  return out
}
export const sameSegs = (a: Seg[], b: Seg[]) => a.length === b.length && a.every((s, i) => s.from === b[i].from && s.to === b[i].to && s.cents === b[i].cents)
export const saySegs = (s: Seg[]) => s.map((x, i) => (i === 0 ? `${usd(x.cents)} a month` : `${usd(x.cents)} from ${say(x.from)}`)).join(', then ')

export type FileStep = { from: string; to: string | null; cents: number }
/**
 * The files' rent from `start` to `end`. The rent stated for today runs until the first listed step; any other day
 * without a rent is a problem, never filled in.
 */
export function rentFromFiles(steps: FileStep[], base: number | null, start: string, end: string, today: string): { segs: Seg[]; notes: string[] } | { problem: string } {
  const notes: string[] = []
  if (steps.length === 0) return base === null ? { problem: 'No monthly rent in the files.' } : { segs: start <= end ? [{ from: start, to: end, cents: base }] : [], notes }
  const list: Seg[] = []
  const sorted = [...steps].sort((a, b) => a.from.localeCompare(b.from))
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]
    if (i > 0 && s.from === sorted[i - 1].from && s.to === sorted[i - 1].to && s.cents === sorted[i - 1].cents) continue
    const to = s.to ?? (i + 1 < sorted.length ? addDays(sorted[i + 1].from, -1) : end)
    if (to < s.from) return { problem: `A rent step ends before it starts (${say(s.from)}).` }
    if (s.cents > MAX_PAYMENT_CENTS) return { problem: `The rent step from ${say(s.from)} is over the app's limit of ${usd(MAX_PAYMENT_CENTS)} a month.` }
    const last = list[list.length - 1]
    if (last && s.from <= last.to) return { problem: `Two rent steps cover ${say(s.from)}.` }
    list.push({ from: s.from, to, cents: s.cents })
  }
  if (list[0].from > start && base !== null) {
    if (list[0].from > today) notes.push(`Rent stays at ${usd(base)} until the first listed step on ${say(list[0].from)}.`)
    else return { problem: `The rent steps start ${say(list[0].from)}, after the rent has to start (${say(start)}).` }
    list.unshift({ from: start, to: addDays(list[0].from, -1), cents: base })
  }
  const segs = clip(list, start, end)
  let day = start
  for (const s of segs) {
    if (s.from > day) return { problem: `The rent steps leave ${say(day)} to ${say(addDays(s.from, -1))} without a rent.` }
    day = addDays(s.to, 1)
  }
  if (day <= end) return { problem: `The rent steps stop ${say(addDays(day, -1))}, but the lease runs to ${say(end)}.` }
  return { segs, notes }
}

export type Extra = { type: 'cam_estimate' | 'other'; description: string; cents: number }
const EXTRA_WORDS: [string, Extra['type'], string][] = [
  ['cam_monthly', 'cam_estimate', 'CAM Estimate'], ['tax_monthly', 'other', 'Property tax'], ['insurance_monthly', 'other', 'Insurance'], ['other_monthly', 'other', 'Other monthly charge'],
]
export const EXTRA_COLUMNS = EXTRA_WORDS.map((e) => e[0])
export function extrasFromFiles(cells: Record<string, unknown>): Extra[] | null {
  if (EXTRA_COLUMNS.every((c) => cells[c] === null || cells[c] === undefined)) return null
  return EXTRA_WORDS.filter(([c]) => typeof cells[c] === 'number' && (cells[c] as number) > 0).map(([c, type, description]) => ({ type, description, cents: cells[c] as number }))
}
export const totalOf = (x: Extra[]) => x.reduce((n, e) => n + e.cents, 0)
export const sayExtras = (x: Extra[]) => (x.length === 0 ? 'none' : `${usd(totalOf(x))} a month${x.length > 1 || x[0].type !== 'cam_estimate' ? ` (${x.map((e) => `${e.type === 'cam_estimate' ? 'CAM' : e.description.toLowerCase()} ${usd(e.cents)}`).join(', ')})` : ' CAM'}`)

/** What the app bills now for one lease, from `from` on. */
export function appTerms(s: AppState, l: Lease, from: string) {
  const rent = s.rent.filter((r) => r.lease_id === l.id)
  const recurring = s.recurring.filter((r) => r.lease_id === l.id)
  const scheduled = rent.length > 0 || recurring.length > 0 || s.concessions.some((c) => c.lease_id === l.id)
  const live = rent.filter(active)
  const segs = clip(scheduled ? live.map((r) => ({ from: r.effective_start, to: r.effective_end, cents: toCents(r.base_rent_monthly) })) : [{ from: l.start_date, to: l.end_date, cents: toCents(l.base_rent_monthly) }], maxDate(from, l.start_date), l.end_date)
  const rec = recurring.filter(active)
  const cam = rec.filter((r) => r.type === 'cam_estimate')
  const at = maxDate(from, l.start_date)
  const covers = (r: RecurringRow) => r.effective_start <= at && at <= r.effective_end
  const extras: Extra[] = []
  if (cam.length === 0) { if (toCents(l.cam_estimate_monthly) > 0) extras.push({ type: 'cam_estimate', description: 'CAM Estimate', cents: toCents(l.cam_estimate_monthly) }) }
  for (const r of rec) if ((r.type === 'cam_estimate' || r.type === 'other') && covers(r)) extras.push({ type: r.type, description: r.description, cents: toCents(r.amount_monthly) })
  const later = rec.some((r) => (r.type === 'cam_estimate' || r.type === 'other') && r.effective_start > at)
  return { scheduled, live, rec, cam, segs, extras, later, utilities: rec.filter((r) => r.type.startsWith('utility_')) }
}

const dollars = (c: number) => c / 100
const insertRent = (w: Writer, leaseId: string, s: Seg, note: string): string => w.insert('lease_rent_schedule', { lease_id: leaseId, effective_start: s.from, effective_end: s.to, base_rent_monthly: dollars(s.cents), source: 'manual', note })

export function insertNewLeaseCharges(w: Writer, leaseId: string, segs: Seg[], extras: Extra[], from: string, end: string): void {
  for (const s of segs) insertRent(w, leaseId, s, 'Loaded from company data')
  // CAM stays on the lease itself; the engine bills it from there when no CAM row exists.
  for (const e of extras) if (e.type === 'other') w.insert('lease_recurring_charges', { lease_id: leaseId, type: 'other', description: e.description, amount_monthly: dollars(e.cents), effective_start: from, effective_end: end, source: 'manual' })
}

/**
 * A lease that ends before the first bill a load may change. With no schedule at all, a repeated or catch-up run for a
 * month it still covers would bill it from the rent on the lease. One row for its last day leaves the rest of that month
 * without a rent, which billing refuses, and leaves the lease able to be extended. A last day on the 1st is a whole
 * month's worth by itself, so that row is retired at once: a schedule with no live rent bills nothing either.
 */
export function neverBills(w: Writer, leaseId: string, end: string, cents: number): void {
  const id = insertRent(w, leaseId, { from: end, to: end, cents }, 'Rent at the end of the term. Billed before this lease was loaded, not here.')
  if (end.endsWith('-01')) w.update('lease_rent_schedule', id, { superseded_at: 'now' })
}

/** Changes what an existing lease bills from `cut` on. `was` is the term the app had: a day before `cut` that only the new
 * term covers gets no rent, so no earlier month can bill because of it. Rows that billed before then are kept as they are, or cut short and continued. */
export function changeLeaseCharges(w: Writer, before: AppState, l: Lease, cut: string, end: string, was: { start: string; end: string }, change: { rent: Seg[] | null; extension: Seg[]; extras: Extra[] | null }): void {
  const app = appTerms(before, l, cut)
  const from = maxDate(cut, l.start_date)
  const stop = addDays(cut, -1)
  const keepPast = (r: RecurringRow) => {
    if (r.effective_end < cut) return
    w.update('lease_recurring_charges', r.id, { superseded_at: 'now' })
    if (r.effective_start >= cut) return
    const { id: _id, superseded_at: _s, ...rest } = r
    w.insert('lease_recurring_charges', { ...rest, effective_end: stop })
  }
  // A rent row's days before `cut`, less those that only the new term would bill.
  const billedPast = (r: RentRow) => clip([{ from: r.effective_start, to: r.effective_end, cents: 0 }], l.start_date < was.start ? was.start : r.effective_start, end > was.end ? minDate(stop, was.end) : stop)[0]
  const retire = (r: RentRow, future: boolean) => {
    const past = billedPast(r)
    const later = future ? clip([{ from: r.effective_start, to: r.effective_end, cents: 0 }], cut, r.effective_end)[0] : undefined
    w.update('lease_rent_schedule', r.id, { superseded_at: 'now' })
    const { id: _id, superseded_at: _s, ...rest } = r
    for (const p of [past, later]) if (p) w.insert('lease_rent_schedule', { ...rest, effective_start: p.from, effective_end: p.to })
  }
  const reachesBack = (r: RentRow) => { const p = billedPast(r); return r.effective_start < cut && (!p || p.from !== r.effective_start || p.to !== minDate(stop, r.effective_end)) }
  if (!app.scheduled) {
    const past = minDate(stop, was.end)
    if (was.start <= past) insertRent(w, l.id, { from: was.start, to: past, cents: toCents(l.base_rent_monthly) }, 'Rent before the company data load')
    for (const s of clip([...(change.rent ?? app.segs), ...(change.rent ? [] : change.extension)], from, end)) insertRent(w, l.id, s, change.rent ? 'Loaded from company data' : 'Rent when company data was loaded')
  } else if (change.rent) {
    for (const r of app.live) if (r.effective_end >= cut || reachesBack(r)) retire(r, false)
    for (const s of clip(change.rent, from, end)) insertRent(w, l.id, s, 'Loaded from company data')
  } else {
    for (const r of app.live) if (reachesBack(r)) retire(r, true)
    for (const s of change.extension) insertRent(w, l.id, s, 'Loaded from company data')
  }

  if (change.extras) {
    for (const r of app.rec) if (r.type === 'cam_estimate' || r.type === 'other') keepPast(r)
    const cam = change.extras.find((e) => e.type === 'cam_estimate')?.cents ?? 0
    const flat = toCents(l.cam_estimate_monthly)
    if (app.cam.length === 0 && (l.start_date >= cut || cam === flat)) {
      // Nothing billed yet, or no change: the amount on the lease is enough.
      if (cam !== flat) w.update('leases', l.id, { cam_estimate_monthly: dollars(cam) })
    } else {
      if (app.cam.length === 0 && flat > 0) w.insert('lease_recurring_charges', { lease_id: l.id, type: 'cam_estimate', description: 'CAM Estimate', amount_monthly: dollars(flat), effective_start: l.start_date, effective_end: minDate(stop, maxDate(l.end_date, l.start_date)), source: 'manual' })
      if (cam > 0) w.insert('lease_recurring_charges', { lease_id: l.id, type: 'cam_estimate', description: 'CAM Estimate', amount_monthly: dollars(cam), effective_start: from, effective_end: end, source: 'manual' })
    }
    for (const e of change.extras) if (e.type === 'other') w.insert('lease_recurring_charges', { lease_id: l.id, type: 'other', description: e.description, amount_monthly: dollars(e.cents), effective_start: from, effective_end: end, source: 'manual' })
  }
  // Whatever else ran to the old end keeps running to the new one.
  if (end > l.end_date) {
    for (const r of app.rec) {
      if (change.extras && !r.type.startsWith('utility_')) continue
      if (r.effective_end < l.end_date || r.effective_end >= end) continue
      const { id: _id, superseded_at: _s, ...rest } = r
      w.insert('lease_recurring_charges', { ...rest, effective_start: maxDate(from, addDays(r.effective_end, 1)), effective_end: end })
    }
  }
}

/** The first month from `cut` to the lease's end that the billing engine cannot bill, or null. */
export function unbillableMonth(s: AppState, leaseId: string, cut: string): string | null {
  const l = s.leases.find((x) => x.id === leaseId)!
  const pick = <T extends { lease_id: string }>(rows: T[]) => rows.filter((r) => r.lease_id === leaseId)
  const schedule = {
    rent: pick(s.rent).map((r) => ({ ...r, base_rent_monthly: Number(r.base_rent_monthly) })),
    recurring: pick(s.recurring).map((r) => ({ ...r, amount_monthly: Number(r.amount_monthly) })),
    concessions: pick(s.concessions).map((r) => ({ ...r, value: r.value === null ? null : Number(r.value) })),
  } as unknown as LeaseSchedule
  if (!schedule.rent.length && !schedule.recurring.length && !schedule.concessions.length) return null
  // Rates change only where a row starts or ends, so those months, the first and the last are the ones to try.
  const from = maxDate(cut, l.start_date)
  if (from > l.end_date) return null
  const months = new Set([from.slice(0, 7), l.end_date.slice(0, 7)])
  for (const [a, b] of [...schedule.rent.map((r) => [r.effective_start, r.effective_end]), ...schedule.recurring.map((r) => [r.effective_start, r.effective_end]), ...schedule.concessions.map((r) => [r.period_start, r.period_end])]) {
    for (const d of [a, b, addDays(b, 1)]) if (d >= from && d <= l.end_date) months.add(d.slice(0, 7))
  }
  for (const m of [...months].sort()) {
    const r = computeScheduledLines({ schedule, leaseStartDate: l.start_date, leaseEndDate: l.end_date, legacyCamMonthly: Number(l.cam_estimate_monthly ?? 0), periodYear: Number(m.slice(0, 4)), periodMonth: Number(m.slice(5, 7)) })
    // The month billing already closed keeps whatever it has; only from `cut` on does this load answer for it.
    if ('exception' in r) return `${m}: ${r.exception.detail}`
  }
  return null
}
