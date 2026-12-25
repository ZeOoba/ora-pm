// Bills, vendor credits, payments and aged payables (admin-only). FINANCIAL-DECISION CODE. Every write is one
// 0045 function, so the document and its posting land in one transaction. No route moves money: a payment is a
// record of what a person already did at the bank.
import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { apConstraintMessage, BillApproveSchema, BillSaveSchema, buildAging, PayableAccountSchema, PaymentSchema, VoidSchema, type AgingRaw } from '../lib/ap'
import { approvalProblem, type BillToApprove } from '../lib/bill-approval'
import { switchedOn } from '../lib/admin-env'
import { glRuleMessage, isRealIsoDate, isUuid, ledgerToday } from '../lib/gl'
import { voidDates } from '../lib/void-dates'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string; ADMIN_ROLES_ENFORCED?: string }
type Ctx = Context<{ Bindings: Env }>

export const apRouter = new Hono<{ Bindings: Env }>()

const body = (c: Ctx): Promise<unknown> => c.req.json().catch(() => undefined)
const NO_ADMIN = { error: 'This needs an identified admin' }

function writeError(c: Ctx, err: { message: string; code?: string }, publicMsg: string) {
  const rule = apConstraintMessage(err) ?? glRuleMessage(err)
  if (!rule) return dbError(c, err, publicMsg)
  return c.json({ error: rule }, err.code === 'P0002' ? 404 : err.code === '23505' ? 409 : 422)
}

/** Why this admin cannot approve this bill, or null. Always null while roles are off. */
const blockFor = (c: Ctx, bill: BillToApprove) =>
  switchedOn(c.env.ADMIN_ROLES_ENFORCED) ? approvalProblem({ role: c.get('adminRole'), email: c.get('adminEmail') ?? '' }, bill) : null

/** Optional uuid query value: null = not given, undefined = malformed. */
function uuidQuery(c: Ctx, name: string): string | null | undefined {
  const v = c.req.query(name)
  return !v ? null : isUuid(v) ? v : undefined
}
const intQuery = (c: Ctx, name: string, fallback: number) => {
  const v = Number(c.req.query(name) ?? fallback)
  return Number.isInteger(v) && v >= 0 ? v : fallback
}

// ── Bills ──────────────────────────────────────────────────────────────────────────────────────
const VIEWS = ['all', 'draft', 'open', 'paid', 'void']

apRouter.get('/bills', async (c) => {
  const entity = uuidQuery(c, 'entity_id')
  const vendor = uuidQuery(c, 'vendor_id')
  const view = c.req.query('view') || 'all'
  if (entity === undefined || vendor === undefined || !VIEWS.includes(view)) return c.json({ error: 'Unknown filter' }, 422)
  const { data, error } = await getDb(c.env).rpc('ap_bill_list', {
    p_entity_id: entity, p_vendor_id: vendor, p_view: view, p_search: (c.req.query('q') ?? '').trim().slice(0, 100), p_limit: intQuery(c, 'limit', 50), p_offset: intQuery(c, 'offset', 0),
  })
  if (error) return dbError(c, error, 'Failed to load bills')
  const list = data as { rows: unknown[]; total: number; open_cents: number }
  return c.json({ data: list.rows, total: list.total, open_cents: list.open_cents })
})

apRouter.get('/bills/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const { data, error } = await getDb(c.env).rpc('ap_bill_detail', { p_bill_id: id })
  if (error) return dbError(c, error, 'Failed to load the bill')
  if (!data) return c.json({ error: 'Bill not found' }, 404)
  return c.json({ data: { ...(data as BillToApprove), approval_block: blockFor(c, data as BillToApprove) } })
})

/** Creates a draft, or replaces one (id + version). Returns the draft with its warnings. */
apRouter.post('/bills', async (c) => {
  const parsed = BillSaveSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json(NO_ADMIN, 403)
  const { lines, ...head } = parsed.data
  const db = getDb(c.env)
  const saved = await db.rpc('ap_save_bill', { p_bill: { ...head, lines: lines.map(({ amount, ...l }) => ({ ...l, amount_cents: amount })) }, p_by: by })
  if (saved.error) return writeError(c, saved.error, 'Failed to save the bill')
  const detail = await db.rpc('ap_bill_detail', { p_bill_id: saved.data })
  if (detail.error) return dbError(c, detail.error, 'The bill was saved, but could not be loaded')
  return c.json({ data: { ...(detail.data as BillToApprove), approval_block: blockFor(c, detail.data as BillToApprove) } }, parsed.data.id ? 200 : 201)
})

apRouter.delete('/bills/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  if (!c.get('adminEmail')) return c.json(NO_ADMIN, 403)
  const { error } = await getDb(c.env).rpc('ap_delete_bill', { p_bill_id: id })
  if (error) return writeError(c, error, 'Failed to delete the draft')
  return c.json({ data: { id } })
})

apRouter.post('/bills/:id/approve', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = BillApproveSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json(NO_ADMIN, 403)
  const db = getDb(c.env)
  if (switchedOn(c.env.ADMIN_ROLES_ENFORCED) && c.get('adminRole') !== 'owner') {
    const bill = await db.from('bills').select('version, total_cents, created_by, edited_by').eq('id', id).maybeSingle()
    if (bill.error) return dbError(c, bill.error, 'Failed to load the bill')
    if (!bill.data) return c.json({ error: 'Bill not found' }, 404)
    // Judged at the version being approved: ap_approve_bill refuses any other, so an edit in between changes nothing.
    if (bill.data.version !== parsed.data.version) return c.json({ error: 'Someone changed this bill since you opened it; open it again' }, 409)
    const block = blockFor(c, bill.data as BillToApprove)
    if (block) return c.json({ error: block }, 403)
  }
  const { error } = await db.rpc('ap_approve_bill', { p_bill_id: id, p_version: parsed.data.version, p_acknowledged: parsed.data.acknowledge_warnings, p_by: by })
  if (error) return writeError(c, error, 'Failed to approve the bill')
  return c.json({ data: { id } })
})

async function voidDocument(c: Ctx, fn: 'ap_void_bill' | 'ap_void_payment', key: string, publicMsg: string) {
  const id = c.req.param('id') ?? ''
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = VoidSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json(NO_ADMIN, 403)
  const { data, error } = await getDb(c.env).rpc(fn, { [key]: id, p_date: parsed.data.date ?? null, p_reason: parsed.data.reason, p_by: by })
  if (error) return writeError(c, error, publicMsg)
  return c.json({ data: { id, void_date: data } })
}
apRouter.post('/bills/:id/void', (c) => voidDocument(c, 'ap_void_bill', 'p_bill_id', 'Failed to void the bill'))
apRouter.post('/payments/:id/void', (c) => voidDocument(c, 'ap_void_payment', 'p_payment_id', 'Failed to void the payment'))

/** The dates a void may take: from the posting date, or from the void of the bill's last payment. */
apRouter.get('/bills/:id/void-dates', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const [bill, paid] = await Promise.all([
    db.from('bills').select('entity_id, bill_date, posting_date').eq('id', id).maybeSingle(),
    db.from('bill_payment_applications').select('payment_id').eq('bill_id', id).limit(500),
  ])
  if (bill.error ?? paid.error) return dbError(c, (bill.error ?? paid.error)!, 'Failed to load the bill')
  if (!bill.data) return c.json({ error: 'Bill not found' }, 404)
  const last = await db.from('bill_payments').select('void_date').in('id', (paid.data ?? []).map((p) => p.payment_id as string)).not('void_date', 'is', null).order('void_date', { ascending: false }).limit(1)
  if (last.error) return dbError(c, last.error, 'Failed to load the payments')
  const from = [bill.data.posting_date ?? bill.data.bill_date, last.data[0]?.void_date].filter(Boolean).sort().at(-1) as string
  return voidDates(c, db, [bill.data.entity_id], from)
})
apRouter.get('/payments/:id/void-dates', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const { data, error } = await db.from('bill_payments').select('entity_id, payer_entity_id, posting_date').eq('id', id).maybeSingle()
  if (error) return dbError(c, error, 'Failed to load the payment')
  if (!data) return c.json({ error: 'Payment not found' }, 404)
  return voidDates(c, db, [data.entity_id, data.payer_entity_id], data.posting_date)
})

/** How this vendor's last bill at this company was coded, to prefill the next one. */
apRouter.get('/last-coding', async (c) => {
  const entity = uuidQuery(c, 'entity_id')
  const vendor = uuidQuery(c, 'vendor_id')
  if (!entity || !vendor) return c.json({ error: 'entity_id and vendor_id are required' }, 422)
  const db = getDb(c.env)
  const last = await db.from('bills').select('id').eq('entity_id', entity).eq('vendor_id', vendor).eq('kind', 'bill').in('status', ['draft', 'approved'])
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (last.error) return dbError(c, last.error, 'Failed to load the last bill')
  if (!last.data) return c.json({ data: [] })
  const lines = await db.from('bill_lines').select('account_id, memo, property_id, category, recoverable, tax_box').eq('bill_id', last.data.id).order('line_no').limit(200)
  if (lines.error) return dbError(c, lines.error, 'Failed to load the last bill')
  return c.json({ data: lines.data })
})

/** Work order costs that this bill may be for: linked, look-alike, or marked as different work (0052). */
apRouter.get('/bills/:id/work-orders', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const { data, error } = await getDb(c.env).rpc('wo_bill_match_list', { p_work_order_id: null, p_bill_id: id })
  if (error) return dbError(c, error, 'Failed to load work orders')
  return c.json({ data })
})

// ── Payments ───────────────────────────────────────────────────────────────────────────────────
apRouter.get('/payments', async (c) => {
  const entity = uuidQuery(c, 'entity_id')
  const vendor = uuidQuery(c, 'vendor_id')
  if (entity === undefined || vendor === undefined) return c.json({ error: 'Unknown filter' }, 422)
  const { data, error } = await getDb(c.env).rpc('ap_payment_list', { p_entity_id: entity, p_vendor_id: vendor, p_limit: intQuery(c, 'limit', 50), p_offset: intQuery(c, 'offset', 0) })
  if (error) return dbError(c, error, 'Failed to load payments')
  const list = data as { rows: unknown[]; total: number }
  return c.json({ data: list.rows, total: list.total })
})

apRouter.post('/payments', async (c) => {
  const parsed = PaymentSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json(NO_ADMIN, 403)
  const { amount, applications, ...head } = parsed.data
  const { data, error } = await getDb(c.env).rpc('ap_record_payment', {
    p: { ...head, amount_cents: amount, applications: applications.map((a) => ({ bill_id: a.bill_id, amount_cents: a.amount })) }, p_by: by,
  })
  if (error) return writeError(c, error, 'Failed to record the payment')
  return c.json({ data: { id: data } }, 201)
})

// ── Aged payables ──────────────────────────────────────────────────────────────────────────────
/** One company (entity_id) or every company, as of a date (default today). */
apRouter.get('/aging', async (c) => {
  const entity = uuidQuery(c, 'entity_id')
  const asOf = c.req.query('as_of') || ledgerToday()
  if (entity === undefined || !isRealIsoDate(asOf)) return c.json({ error: 'Choose a company and a real date' }, 422)
  const db = getDb(c.env)
  let q = db.from('gl_entities').select('id')
  if (entity) q = q.eq('id', entity)
  const entities = await q.order('name').limit(500)
  if (entities.error) return dbError(c, entities.error, 'Failed to load companies')
  if (entity && !entities.data.length) return c.json({ error: 'Company not found' }, 404)
  const out = []
  for (let i = 0; i < entities.data.length; i += 5) {
    const got = await Promise.all(entities.data.slice(i, i + 5).map((e) => db.rpc('ap_aging', { p_entity_id: e.id, p_as_of: asOf })))
    for (const r of got) {
      if (r.error) return dbError(c, r.error, 'Failed to load aged payables')
      out.push(buildAging(r.data as AgingRaw))
    }
  }
  return c.json({ data: out, as_of: asOf })
})

// ── The accounts payable account of each company ───────────────────────────────────────────────
apRouter.get('/payable-accounts', async (c) => {
  const { data, error } = await getDb(c.env).from('gl_account_roles').select('entity_id, account_id').eq('role', 'accounts_payable').limit(1000)
  if (error) return dbError(c, error, 'Failed to load the accounts payable accounts')
  return c.json({ data })
})

apRouter.put('/payable-accounts/:entityId', async (c) => {
  const id = c.req.param('entityId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = PayableAccountSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json(NO_ADMIN, 403)
  const { error } = await getDb(c.env).from('gl_account_roles')
    .upsert({ entity_id: id, role: 'accounts_payable', account_id: parsed.data.account_id, updated_by: by }, { onConflict: 'entity_id,role' })
  if (error) return writeError(c, error, 'Failed to save the accounts payable account')
  return c.json({ data: { entity_id: id, account_id: parsed.data.account_id } })
})
