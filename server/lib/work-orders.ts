// Work orders: request schemas, the status map, overdue flags, vendor paperwork warnings, who-pays
// suggestions, schedule dates and message drafts. The database (0046) enforces every rule; what is
// mirrored here only lets the page explain a refusal before it happens.
import { z } from 'zod'
import { isRealIsoDate, parseCents } from './gl'

export const STATUSES = ['new', 'triaged', 'assigned', 'scheduled', 'in_progress', 'done', 'closed', 'cancelled'] as const
export type WoStatus = (typeof STATUSES)[number]
export const URGENCIES = ['emergency', 'urgent', 'routine', 'low'] as const
export type Urgency = (typeof URGENCIES)[number]
export const CATEGORIES = ['hvac', 'plumbing', 'electrical', 'roof', 'doors_docks', 'structure', 'parking_grounds', 'life_safety', 'pest', 'cleaning', 'other'] as const
export type WoCategory = (typeof CATEGORIES)[number]
export const PAYERS = ['undecided', 'landlord', 'tenant', 'shared'] as const
export type Payer = (typeof PAYERS)[number]

/** Mirror of wo_can_move() in 0046; tests/routes/work-orders.test.ts compares the two.
 * The usual next step comes first; the page highlights it. */
export const TRANSITIONS: Record<WoStatus, readonly WoStatus[]> = {
  new: ['triaged', 'assigned', 'cancelled'],
  triaged: ['assigned', 'cancelled'],
  assigned: ['scheduled', 'in_progress', 'done', 'triaged', 'cancelled'],
  scheduled: ['in_progress', 'done', 'assigned', 'cancelled'],
  in_progress: ['done', 'scheduled', 'cancelled'],
  done: ['closed', 'in_progress'],
  closed: ['in_progress'],
  cancelled: ['triaged'],
}

// ── Request bodies ─────────────────────────────────────────────────────────────────────────────
const uuid = z.string().uuid('Must be a uuid')
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD').refine(isRealIsoDate, 'Must be a real date')
const instant = z.string().datetime({ offset: true })
const text = (max: number) => z.string().trim().min(1, 'Required').max(max)
/** Largest amount on a work order: $10 million, the database's ceiling. */
export const MAX_WO_CENTS = 1_000_000_000
/** Dollars as typed ("450" or "450.00") to integer cents. */
const dollars = z.string().max(20).transform((s, ctx) => {
  const cents = parseCents(s)
  if (cents === null || cents < 1 || cents > MAX_WO_CENTS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter an amount above zero with at most two decimals' })
    return z.NEVER
  }
  return cents
})

const Photo = z.object({
  file_name: text(200),
  content_type: z.enum(['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp']),
  size_bytes: z.number().int().positive().max(100_000_000),
  caption: z.string().trim().max(300).nullish(),
}).strict()
const photos = z.array(Photo).max(10).optional()

export const WoCreateSchema = z.object({
  request_id: uuid,
  property_id: uuid,
  unit_id: uuid.nullish(),
  lease_id: uuid.nullish(),
  title: text(150),
  description: text(4000),
  access_notes: z.string().trim().max(1000).nullish(),
  category: z.enum(CATEGORIES),
  urgency: z.enum(URGENCIES),
  share_with_tenant: z.boolean().default(false),
  photos,
}).strict().refine((b) => !b.share_with_tenant || !!b.lease_id, { message: 'Choose the tenant to share this with', path: ['share_with_tenant'] })

/** What a tenant may send. No property, tenant, vendor, cost or status: those are decided on the server. */
export const PortalRequestSchema = z.object({
  request_id: uuid,
  lease_id: uuid,
  where: z.enum(['my_unit', 'shared_area']),
  title: text(150),
  description: text(4000),
  access_notes: z.string().trim().max(1000).nullish(),
  category: z.enum(CATEGORIES),
  urgency: z.enum(URGENCIES),
  photos,
}).strict()
export const PortalNoteSchema = z.object({ note: text(4000), photos }).strict()
export const PortalCancelSchema = z.object({ note: z.string().trim().max(4000).nullish() }).strict()

export const WoUpdateSchema = z.object({
  version: z.number().int().positive(),
  status: z.enum(STATUSES).optional(),
  urgency: z.enum(URGENCIES).optional(),
  category: z.enum(CATEGORIES).optional(),
  vendor_id: uuid.nullable().optional(),
  assignee: text(200).nullable().optional(),
  scheduled_start: instant.nullable().optional(),
  scheduled_end: instant.nullable().optional(),
  estimate: dollars.nullable().optional(),
  payer: z.enum(PAYERS).optional(),
  payer_reason: z.string().trim().max(1000).nullable().optional(),
  share_with_tenant: z.boolean().optional(),
  note: z.string().trim().max(4000).nullish(),
  note_visible_to_tenant: z.boolean().default(false),
  acknowledge_warnings: z.boolean().default(false),
}).strict()
export type WoUpdate = z.infer<typeof WoUpdateSchema>

/** The database columns an update changes; undefined keys are left alone. */
export function updatePatch(b: WoUpdate): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    status: b.status, urgency: b.urgency, category: b.category, vendor_id: b.vendor_id, assignee: b.assignee,
    scheduled_start: b.scheduled_start, scheduled_end: b.scheduled_end, estimate_cents: b.estimate,
    payer: b.payer, payer_reason: b.payer_reason, tenant_visible: b.share_with_tenant,
  }
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
}

export const WoApproveSchema = z.object({ version: z.number().int().positive(), amount_cents: z.number().int().positive().max(1e12), note: z.string().trim().max(4000).nullish() }).strict()
export const WoNoteSchema = z.object({ note: text(4000), visible_to_tenant: z.boolean().default(false), photos }).strict()
export const WoCostSchema = z.object({
  request_id: uuid,
  vendor_id: uuid.nullish(),
  cost_date: isoDate,
  amount: dollars,
  invoice_number: z.string().trim().max(100).nullish(),
  description: text(500),
}).strict()
export const WoVoidSchema = z.object({ reason: text(500) }).strict()
/** Puts a cost on the bill that pays it; null takes it off. */
export const WoLinkBillSchema = z.object({ bill_id: uuid.nullable() }).strict()
/** Says a bill that looks like this work is for something else, and how. */
export const WoDifferentSchema = z.object({ bill_id: uuid, reason: text(500) }).strict()
export const WoChargeSchema = z.object({
  attempt: z.number().int().positive(),
  lease_id: uuid,
  amount: dollars,
  due_date: isoDate,
  description: text(300),
  over_cost_reason: z.string().trim().max(500).nullish(),
}).strict()

const hours = z.number().int().min(1).max(8760)
export const WoSettingsSchema = z.object({
  approval_limit: z.string().max(20).transform((s, ctx) => {
    const cents = parseCents(s)
    if (cents === null || cents > MAX_WO_CENTS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a dollar amount' })
      return z.NEVER
    }
    return cents
  }),
  emergency_respond_hours: hours, emergency_complete_hours: hours,
  urgent_respond_hours: hours, urgent_complete_hours: hours,
  routine_respond_hours: hours, routine_complete_hours: hours,
  low_respond_hours: hours, low_complete_hours: hours,
}).strict().superRefine((s, ctx) => {
  for (const u of URGENCIES) {
    if (s[`${u}_complete_hours`] < s[`${u}_respond_hours`]) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion cannot come before the response', path: [`${u}_complete_hours`] })
    }
  }
})

const scheduleFields = {
  title: text(150),
  description: text(4000),
  category: z.enum(CATEGORIES),
  urgency: z.enum(URGENCIES).default('routine'),
  vendor_id: uuid.nullish(),
  estimate: dollars.nullish(),
  lead_days: z.number().int().min(0).max(90).default(14),
  ends_on: isoDate.nullish(),
}
export const ScheduleCreateSchema = z.object({
  request_id: uuid,
  property_id: uuid,
  unit_id: uuid.nullish(),
  every_n: z.number().int().min(1).max(60),
  every_unit: z.enum(['week', 'month', 'year']),
  first_due_on: isoDate.refine((d) => d >= '2000-01-01', 'Must be 2000 or later'),
  ...scheduleFields,
}).strict().refine((s) => !s.ends_on || s.ends_on >= s.first_due_on, { message: 'Must be on or after the first date', path: ['ends_on'] })
export const ScheduleUpdateSchema = z.object({ ...scheduleFields, is_active: z.boolean() }).strict()
export const ScheduleRunSchema = z.object({ apply: z.boolean().default(false), expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict()
  .refine((b) => !b.apply || !!b.expected_plan_hash, { message: 'Preview first', path: ['expected_plan_hash'] })

// ── Overdue and approval ───────────────────────────────────────────────────────────────────────
export type Timing = {
  status: WoStatus
  respond_by: string | null
  complete_by: string
  responded_at: string | null
  completed_at: string | null
}
export type Flags = { response_overdue: boolean; completion_overdue: boolean; responded_late: boolean; completed_late: boolean }

/** Overdue = still waiting past the target. Late = it happened, but after the target. */
export function timingFlags(w: Timing, now: Date = new Date()): Flags {
  const t = (s: string) => new Date(s).getTime()
  const cancelled = w.status === 'cancelled'
  const finished = w.status === 'done' || w.status === 'closed'
  return {
    response_overdue: w.status === 'new' && w.respond_by !== null && now.getTime() > t(w.respond_by),
    completion_overdue: !cancelled && !finished && now.getTime() > t(w.complete_by),
    responded_late: w.respond_by !== null && w.responded_at !== null && t(w.responded_at) > t(w.respond_by),
    completed_late: finished && w.completed_at !== null && t(w.completed_at) > t(w.complete_by),
  }
}

export type Money = { estimate_cents: number | null; cost_cents: number; approved_cents: number | null }
/** The amount that needs approval now, or null. No limit chosen yet means every amount needs it. */
export function approvalNeeded(m: Money, limitCents: number | null): number | null {
  const need = Math.max(m.estimate_cents ?? 0, m.cost_cents)
  return need > (limitCents ?? 0) && (m.approved_cents ?? 0) < need ? need : null
}

// ── Vendor paperwork ───────────────────────────────────────────────────────────────────────────
export type VendorPapers = { name: string; coi_expires_on: string | null; w9_received_on: string | null }
/** Problems with a vendor's insurance certificate and W-9, as of `today` and of the visit when one is set. */
export function vendorWarnings(v: VendorPapers, today: string, visitOn: string | null = null): string[] {
  const out: string[] = []
  if (!v.coi_expires_on) out.push(`No insurance certificate is on file for ${v.name}.`)
  else if (v.coi_expires_on < today) out.push(`The insurance certificate for ${v.name} expired on ${v.coi_expires_on}.`)
  else if (visitOn && v.coi_expires_on < visitOn) out.push(`The insurance certificate for ${v.name} expires on ${v.coi_expires_on}, before the visit on ${visitOn}.`)
  if (!v.w9_received_on) out.push(`No W-9 is on file for ${v.name}.`)
  return out
}

// ── Who pays ───────────────────────────────────────────────────────────────────────────────────
export type Provision = { category: string; summary: string; clause_ref: string | null; page_ref: number | null }
export type PayerSuggestion = { suggestion: 'tenant' | 'landlord' | 'ask'; reason: string; clauses: Provision[] }

const CATEGORY_WORDS: Record<WoCategory, RegExp | null> = {
  hvac: /\b(hvac|heating|air.?condition\w*|cooling|furnace\w*)\b/i,
  plumbing: /\b(plumbing|pipes?|drains?|water heaters?)\b/i,
  electrical: /\b(electric\w*|wiring|lighting)\b/i,
  roof: /\broof\w*\b/i,
  doors_docks: /\b(doors?|docks?|levelers?)\b/i,
  structure: /\b(structur\w*|foundation\w*|exterior walls?)\b/i,
  parking_grounds: /\b(parking|paving|landscap\w*|snow|grounds)\b/i,
  life_safety: /\b(sprinklers?|fire|alarms?|life safety)\b/i,
  pest: /\b(pests?|extermin\w*|rodents?)\b/i,
  cleaning: /\b(janitor\w*|cleaning|trash)\b/i,
  other: null,
}
const DUTY = '\\b[^.;]*\\b(maintains?|maintenance|repairs?|replaces?|replacement|responsib\\w*|pays?|services?)\\b'
const TENANT_DUTY = new RegExp(`\\b(tenant|lessee)${DUTY}`, 'i')
const LANDLORD_DUTY = new RegExp(`\\b(landlord|lessor|owner)${DUTY}`, 'i')
const TENANT = /\b(tenant|lessee)\b/i
const LANDLORD = /\b(landlord|lessor|owner)\b/i
const CONDITION = /\b(not|no|except\w*|unless|other than|exclud\w*|up to|exceed\w*|over|above|below|limit\w*|cap\w*|shares?|shared|split|first|amortiz\w*|warrant\w*|if|only|provided)\b|\$|%/i

/**
 * Suggests who pays from the lease's repair clauses (lease_provisions: 'hvac', 'maintenance_split').
 * The clauses are free text, so this answers only when one party alone is named, the clause covers this
 * kind of work, and it carries no limit or exception. Everything else is "ask", with the clause shown.
 * It is never applied by itself: a person sets the payer.
 */
export function suggestPayer(category: WoCategory, provisions: Provision[]): PayerSuggestion {
  const relevant = provisions.filter((p) => p.category === 'maintenance_split' || (category === 'hvac' && p.category === 'hvac'))
  if (relevant.length === 0) return { suggestion: 'ask', reason: 'No repair clause from the lease is on file. Check the lease and choose who pays.', clauses: [] }
  const word = CATEGORY_WORDS[category]
  const covering = relevant.filter((p) => (category === 'hvac' && p.category === 'hvac') || (word?.test(p.summary) ?? false))
  const verdicts = new Set(covering.map((p) => {
    if (CONDITION.test(p.summary)) return 'ask'
    if (TENANT_DUTY.test(p.summary) && !LANDLORD.test(p.summary)) return 'tenant'
    if (LANDLORD_DUTY.test(p.summary) && !TENANT.test(p.summary)) return 'landlord'
    return 'ask'
  }))
  const only = verdicts.size === 1 ? [...verdicts][0] : 'ask'
  if (only === 'tenant' || only === 'landlord') return { suggestion: only, reason: `The lease clause below puts this on the ${only}.`, clauses: covering }
  return { suggestion: 'ask', reason: 'The lease does not settle this clearly. Read the clause and choose who pays.', clauses: covering.length ? covering : relevant }
}

// ── Schedules ──────────────────────────────────────────────────────────────────────────────────
export type Cadence = { first_due_on: string; every_n: number; every_unit: 'week' | 'month' | 'year' }
/** The k-th due date counted from the first one. Mirror of wo_occurrence() in 0046. */
export function occurrence(c: Cadence, k: number): string {
  const [y, m, d] = c.first_due_on.split('-').map(Number)
  if (c.every_unit === 'week') return new Date(Date.UTC(y, m - 1, d + 7 * c.every_n * k)).toISOString().slice(0, 10)
  const months = c.every_n * k * (c.every_unit === 'year' ? 12 : 1)
  const lastDay = new Date(Date.UTC(y, m + months, 0)).getUTCDate()
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10)
}
/** The first due date on or after `from`, or null once the schedule has ended. */
export function nextOccurrence(c: Cadence & { ends_on: string | null }, from: string): string | null {
  for (let k = 0; ; k++) {
    const d = occurrence(c, k)
    if (c.ends_on && d > c.ends_on) return null
    if (d >= from) return d
  }
}

export async function schedulePlanHash(rows: { schedule_id: string; due_on: string }[]): Promise<string> {
  const body = rows.map((r) => `${r.schedule_id}|${r.due_on}`).sort().join('\n')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ── Drafts (text to copy; nothing is sent) ─────────────────────────────────────────────────────
export type DraftInput = {
  number: number
  title: string
  description: string
  access_notes: string | null
  urgency: Urgency
  status: WoStatus
  scheduled_start: string | null
  scheduled_end: string | null
  complete_by: string
  property: { name: string; address: string | null; city: string | null; state: string | null }
  suite: string | null
  tenant: string | null
  vendor: string | null
}
const when = (iso: string) => new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
}).format(new Date(iso))
const place = (w: DraftInput) => [w.property.name, w.suite ? `Suite ${w.suite}` : null].filter(Boolean).join(', ')
const visit = (w: DraftInput) => (w.scheduled_start ? `${when(w.scheduled_start)}${w.scheduled_end ? ` to ${when(w.scheduled_end)}` : ''}` : null)

/** For the vendor: the job and the place. Never the approval limit, who pays or internal notes. */
export function draftVendorMessage(w: DraftInput): string {
  const address = [w.property.address, w.property.city, w.property.state].filter(Boolean).join(', ')
  const at = visit(w)
  return [
    `Subject: Work order ${w.number}: ${w.title}`, '',
    `Hello${w.vendor ? ` ${w.vendor}` : ''},`, '',
    `Please help with the following at ${place(w)}${address ? ` (${address})` : ''}:`, '',
    w.description, '',
    ...(w.access_notes ? [`Access: ${w.access_notes}`] : []),
    ...(w.tenant ? [`Tenant on site: ${w.tenant}`] : []),
    `Priority: ${w.urgency}`,
    at ? `Visit: ${at}` : `Please tell us when you can come. We need this done by ${when(w.complete_by)}.`, '',
    `Please send an estimate before starting any work beyond what is described here, and put work order ${w.number} on your invoice.`, '',
    'Thank you,',
  ].join('\n')
}

const TENANT_LINE: Record<WoStatus, string> = {
  new: 'We have received your request and will review it shortly.',
  triaged: 'We have reviewed your request and are arranging the work.',
  assigned: 'We have assigned someone to this and will confirm the visit time.',
  scheduled: 'The visit is scheduled.',
  in_progress: 'The work is under way.',
  done: 'The work is finished. Please tell us if anything is still not right.',
  closed: 'The work is finished and this request is closed.',
  cancelled: 'This request has been cancelled. Please tell us if you still need help.',
}
/** For the tenant: status and visit only. Never costs, the vendor's name, who pays or internal notes. */
export function draftTenantMessage(w: DraftInput): string {
  const at = w.status === 'scheduled' ? visit(w) : null
  return [
    `Subject: Your request ${w.number}: ${w.title}`, '',
    `Hello${w.tenant ? ` ${w.tenant}` : ''},`, '',
    `This is an update on your request for ${place(w)}.`, '',
    TENANT_LINE[w.status],
    ...(at ? [`Visit: ${at}`, 'Please make sure we can reach the area.'] : []), '',
    'Thank you,',
  ].join('\n')
}

