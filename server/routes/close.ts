// Month-end close API (admin-only). FINANCIAL-DECISION CODE (refute-gated). Every rule lives in
// migration 0047; these routes validate input, say who is acting, and allow signing only to
// GL_PERIOD_LOCK_EMAILS, because signing locks the month for good.
import { Hono, type Context } from 'hono'
import type { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { canLockPeriods, glRuleMessage, isUuid } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { voidDates } from '../lib/void-dates'
import {
  AcknowledgeSchema, AdoptSchema, ContraSchema, MonthSchema, NoteSchema, ReasonSchema, RecurringRunSchema, RecurringTemplateSchema, SettingsSchema, SignSchema,
  monthsBack, previousMonth, recurringPlanHash,
  type CloseCheck, type ClosePackage, type CloseRow, type HistoryItem, type RecurringDue, type UnassignedProperty,
} from '../lib/close'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string; GL_PERIOD_LOCK_EMAILS?: string }
type Ctx = Context<{ Bindings: Env }>

export const closeRouter = new Hono<{ Bindings: Env }>()

type Parsed<T> = { ok: true; data: T } | { ok: false; res: Response }

async function parse<S extends z.ZodType>(c: Ctx, schema: S): Promise<Parsed<z.output<S>>> {
  const raw: unknown = await c.req.json().catch(() => undefined)
  const p = schema.safeParse(raw)
  if (p.success) return { ok: true, data: p.data }
  return { ok: false, res: c.json({ error: { ...p.error.flatten().fieldErrors, ...(p.error.issues.some((i) => !i.path.length) ? { request: ['is not in the expected form'] } : {}) } }, 422) }
}

/** The company and month in the path, or an error response. */
function target(c: Ctx): Parsed<{ id: string; month: string }> {
  const id = c.req.param('id') ?? ''
  const month = MonthSchema.safeParse(c.req.param('month'))
  if (!isUuid(id) || !month.success) return { ok: false, res: c.json({ error: 'Use a company id and a month (YYYY-MM)' }, 422) }
  return { ok: true, data: { id, month: month.data } }
}

/** Companies per database call on the board, so no single statement runs long; the calls run side by side. */
const BOARD_GROUP = 5
const NO_ADMIN = 'This requires an identified admin'

/** A rule the database states is the caller's to act on; a conflict (someone else got there first) is 409. */
function writeError(c: Ctx, err: { message: string; code?: string }, publicMsg: string) {
  if (err.code === '55P03') return c.json({ error: 'The books are being updated right now. Try again in a moment.' }, 409)
  if (err.message.includes('gl_recurring_entries_once')) return c.json({ error: 'Some of these were posted meanwhile; preview again' }, 409)
  const rule = glRuleMessage(err)
  if (rule) return c.json({ error: rule }, err.code === '23505' ? 409 : err.code === 'P0002' ? 404 : 422)
  if (err.code === '23503') return c.json({ error: 'Company or account not found' }, 404)
  return dbError(c, err, publicMsg)
}

/** Every company for a month: /api/close?month=2026-11 (default: last month). */
closeRouter.get('/', async (c) => {
  const month = MonthSchema.safeParse(c.req.query('month') ?? previousMonth())
  if (!month.success) return c.json({ error: 'month must be YYYY-MM' }, 422)
  const db = getDb(c.env)
  const entities = await db.from('gl_entities').select('id').order('name').order('id').limit(POSTGREST_MAX_ROWS)
  if (entities.error) return dbError(c, entities.error, 'Failed to load the close')
  const ids = entities.data.map((e) => e.id as string)
  const groups = Array.from({ length: Math.ceil(ids.length / BOARD_GROUP) }, (_, i) => ids.slice(i * BOARD_GROUP, (i + 1) * BOARD_GROUP))
  const [unassigned, ...boards] = await Promise.all([db.rpc('gl_close_unassigned', { p_month: month.data }), ...groups.map((g) => db.rpc('gl_close_board', { p_month: month.data, p_entity_ids: g }))])
  const error = unassigned.error ?? boards.find((b) => b.error)?.error
  if (error) return writeError(c, error, 'Failed to load the close')
  return c.json({ data: { month: month.data, can_sign: canLockPeriods(c.get('adminEmail'), c.env.GL_PERIOD_LOCK_EMAILS), companies: boards.flatMap((b) => b.data as CloseRow[]), unassigned: unassigned.data as UnassignedProperty[] } })
})

/** Days to close per company and month: /api/close/history?through=2026-11&months=12. */
closeRouter.get('/history', async (c) => {
  const through = MonthSchema.safeParse(c.req.query('through') ?? previousMonth())
  const months = Number(c.req.query('months') ?? '12')
  if (!through.success || !Number.isInteger(months) || months < 1 || months > 36) return c.json({ error: 'through must be YYYY-MM and months 1 to 36' }, 422)
  const from = monthsBack(through.data, months)
  const { data, error } = await getDb(c.env).rpc('gl_close_history', { p_from: from, p_to: through.data })
  if (error) return writeError(c, error, 'Failed to load closing times')
  return c.json({ data: { from, through: through.data, items: data as HistoryItem[] } })
})

/** From this month on, these companies' months lock only through a signed close. Cannot be undone. */
closeRouter.post('/adopt', async (c) => {
  const by = c.get('adminEmail')
  if (!by || !canLockPeriods(by, c.env.GL_PERIOD_LOCK_EMAILS)) return c.json({ error: 'Only the designated approver can require the close' }, 403)
  const p = await parse(c, AdoptSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).rpc('gl_close_adopt', { p_entity_ids: p.data.entity_ids, p_month: p.data.month, p_by: by })
  if (error) return writeError(c, error, 'Failed to require the close')
  return c.json({ data: { changed: data as number } })
})

// ── Recurring entries ─────────────────────────────────────────────────────────────────────────
closeRouter.get('/recurring', async (c) => {
  const month = MonthSchema.safeParse(c.req.query('month') ?? previousMonth())
  if (!month.success) return c.json({ error: 'month must be YYYY-MM' }, 422)
  const db = getDb(c.env)
  const [due, templates, entries] = await Promise.all([
    db.rpc('gl_recurring_due', { p_month: month.data }),
    fetchAllPages<{ id: string }>((after) => {
      let q = db.from('gl_recurring_templates').select('id, entity_id, name, debit_account_id, credit_account_id, monthly_cents, total_cap_cents, start_month, end_month, created_by, stopped_at, stopped_by, stop_reason')
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
    fetchAllPages<{ id: string }>((after) => {
      let q = db.from('gl_recurring_entries').select('id, template_id, entity_id, period_start, entry_date, amount_cents, posted_by, void_date, voided_by, void_reason').eq('period_start', month.data)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
  ])
  const error = due.error ?? templates.error ?? entries.error
  if (error) return dbError(c, error, 'Failed to load recurring entries')
  return c.json({ data: { month: month.data, due: due.data as RecurringDue[], templates: templates.data, entries: entries.data } })
})

closeRouter.post('/recurring', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  const p = await parse(c, RecurringTemplateSchema)
  if (!p.ok) return p.res
  const { monthly, total_cap, ...rest } = p.data
  const { data, error } = await getDb(c.env).from('gl_recurring_templates').insert({ ...rest, monthly_cents: monthly, total_cap_cents: total_cap, created_by: by }).select('id').single()
  if (error) return writeError(c, error, 'Failed to save the recurring entry')
  return c.json({ data }, 201)
})

closeRouter.post('/recurring/:id/stop', async (c) => {
  const id = c.req.param('id')
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const p = await parse(c, ReasonSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).from('gl_recurring_templates').update({ stopped_by: by, stop_reason: p.data.reason }).eq('id', id).is('stopped_at', null).select('id')
  if (error) return writeError(c, error, 'Failed to stop the recurring entry')
  if (!data?.length) return c.json({ error: 'That recurring entry does not exist or is already stopped' }, 409)
  return c.json({ data: { id } })
})

/** Preview, then post, what is due for a month: { month, entity_ids?, apply?, expected_plan_hash? }. */
closeRouter.post('/recurring/run', async (c) => {
  const p = await parse(c, RecurringRunSchema)
  if (!p.ok) return p.res
  const { month, entity_ids: only, apply, expected_plan_hash: expected } = p.data
  if (apply && !expected) return c.json({ error: 'Posting requires expected_plan_hash from a preview' }, 422)
  const db = getDb(c.env)
  const due = await db.rpc('gl_recurring_due', { p_month: month })
  if (due.error) return writeError(c, due.error, 'Failed to load recurring entries')
  const scoped = (due.data as RecurringDue[]).filter((d) => !only || only.includes(d.entity_id))
  const items = scoped.filter((d) => !d.problem)
  const result = { month, items, skipped: scoped.filter((d) => d.problem), total_cents: items.reduce((s, i) => s + i.amount_cents, 0), plan_hash: await recurringPlanHash(month, items), applied: false, posted: 0 }
  if (!apply) return c.json({ data: result })
  if (expected !== result.plan_hash) return c.json({ error: 'What is due changed since the preview; preview again', data: result }, 409)
  if (!items.length) return c.json({ data: { ...result, applied: true } })
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  const { data, error } = await db.rpc('gl_post_recurring_entries', { p_month: month, p_items: items.map((i) => ({ template_id: i.template_id, amount_cents: i.amount_cents })), p_posted_by: by })
  if (error) return writeError(c, error, 'Failed to post the recurring entries')
  return c.json({ data: { ...result, applied: true, posted: data as number } }, 201)
})

closeRouter.get('/recurring/entries/:id/void-dates', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const { data, error } = await db.from('gl_recurring_entries').select('entity_id, entry_date').eq('id', id).maybeSingle()
  if (error) return dbError(c, error, 'Failed to load the recurring entry')
  if (!data) return c.json({ error: 'Not found' }, 404)
  return voidDates(c, db, [data.entity_id], data.entry_date)
})
closeRouter.post('/recurring/entries/:id/void', async (c) => {
  const id = c.req.param('id')
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const p = await parse(c, ReasonSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).rpc('gl_void_recurring_entry', { p_id: id, p_reason: p.data.reason, p_voided_by: by })
  if (error) return writeError(c, error, 'Failed to void the recurring entry')
  return c.json({ data: { id, void_date: data as string } })
})

// ── Per company ───────────────────────────────────────────────────────────────────────────────
closeRouter.put('/:id/settings', async (c) => {
  const id = c.req.param('id')
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const p = await parse(c, SettingsSchema)
  if (!p.ok) return p.res
  const { error } = await getDb(c.env).from('gl_close_settings').upsert({ entity_id: id, undeposited_days: p.data.undeposited_days, updated_by: by }, { onConflict: 'entity_id' })
  if (error) return writeError(c, error, 'Failed to save the setting')
  return c.json({ data: { entity_id: id, ...p.data } })
})

/** Records an account that normally runs on the other side, so it is not questioned every month. */
closeRouter.post('/:id/contra-accounts', async (c) => {
  const id = c.req.param('id')
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const p = await parse(c, ContraSchema)
  if (!p.ok) return p.res
  const { error } = await getDb(c.env).from('gl_close_contra_accounts').upsert({ entity_id: id, account_id: p.data.account_id, reason: p.data.reason, set_by: by }, { onConflict: 'entity_id,account_id' })
  if (error) return writeError(c, error, 'Failed to save the account')
  return c.json({ data: { entity_id: id, account_id: p.data.account_id } }, 201)
})

closeRouter.delete('/:id/contra-accounts/:account', async (c) => {
  const { id, account } = c.req.param()
  if (!c.get('adminEmail')) return c.json({ error: NO_ADMIN }, 403)
  if (!isUuid(id) || !isUuid(account)) return c.json({ error: 'ids must be uuids' }, 422)
  const { error } = await getDb(c.env).from('gl_close_contra_accounts').delete().eq('entity_id', id).eq('account_id', account)
  if (error) return writeError(c, error, 'Failed to remove the account')
  return c.json({ data: { entity_id: id, account_id: account } })
})

/** The close package: the stored record once signed, the live state before. previous_reasons: last month's, by check. */
closeRouter.get('/:id/:month', async (c) => {
  const t = target(c)
  if (!t.ok) return t.res
  const db = getDb(c.env)
  const [pkg, prior] = await Promise.all([
    db.rpc('gl_close_package', { p_entity_id: t.data.id, p_month: t.data.month }),
    db.from('gl_close_signoffs').select('checks').eq('entity_id', t.data.id).eq('period_start', monthsBack(t.data.month, 2)).maybeSingle(),
  ])
  if (pkg.error) return writeError(c, pkg.error, 'Failed to load the close')
  if (prior.error) return dbError(c, prior.error, 'Failed to load the close')
  const previous: Record<string, string> = {}
  for (const k of (prior.data?.checks ?? []) as CloseCheck[]) if (k.acknowledged) previous[k.key] = k.acknowledged.reason
  return c.json({ data: { ...(pkg.data as ClosePackage), previous_reasons: previous, can_sign: canLockPeriods(c.get('adminEmail'), c.env.GL_PERIOD_LOCK_EMAILS) } })
})

closeRouter.post('/:id/:month/acknowledge', async (c) => {
  const t = target(c)
  if (!t.ok) return t.res
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  const p = await parse(c, AcknowledgeSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).rpc('gl_close_acknowledge', { p_entity_id: t.data.id, p_month: t.data.month, p_key: p.data.check, p_fingerprint: p.data.fingerprint, p_reason: p.data.reason, p_by: by })
  if (error) return writeError(c, error, 'Failed to save the reason')
  return c.json({ data: { id: data as string } }, 201)
})

closeRouter.post('/:id/:month/notes', async (c) => {
  const t = target(c)
  if (!t.ok) return t.res
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: NO_ADMIN }, 403)
  const p = await parse(c, NoteSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).from('gl_close_notes').insert({ entity_id: t.data.id, period_start: t.data.month, note: p.data.note, created_by: by }).select('id').single()
  if (error) return writeError(c, error, 'Failed to save the note')
  return c.json({ data }, 201)
})

/** Signs the state the signer saw and locks the month. Permanent. */
closeRouter.post('/:id/:month/sign', async (c) => {
  const by = c.get('adminEmail')
  if (!by || !canLockPeriods(by, c.env.GL_PERIOD_LOCK_EMAILS)) return c.json({ error: 'Only the designated approver can sign a close, because it locks the month' }, 403)
  const t = target(c)
  if (!t.ok) return t.res
  const p = await parse(c, SignSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).rpc('gl_close_sign', { p_entity_id: t.data.id, p_month: t.data.month, p_state_hash: p.data.state_hash, p_signed_by: by })
  if (error) return writeError(c, error, 'Failed to close the month')
  return c.json({ data }, 201)
})
