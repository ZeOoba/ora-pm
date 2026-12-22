// 1099 data for the CPA (admin-only). Read-only apart from correcting a bill line's 1099 box. Nothing is filed.
import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { glRuleMessage, isUuid } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { AffiliateBasisSchema, AffiliateChoiceSchema, build1099, DEFAULT_AFFILIATE_BASIS, csv1099, TaxBoxSetSchema, TaxYearSchema, type AffiliateBasis, type LateVoid, type Tax1099, type TaxEntity, type TaxPaymentRow, type TaxVendor } from '../lib/tax-1099'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type PgErr = { message: string; code?: string }

export const taxFormsRouter = new Hono<{ Bindings: Env }>()

/** The year's saved choice (0050), unless the request names one to look at. */
async function basisFor(c: Ctx, year: number, asked: AffiliateBasis | undefined): Promise<{ data: AffiliateBasis; error: null } | { data: null; error: PgErr }> {
  if (asked) return { data: asked, error: null }
  const { data, error } = await getDb(c.env).from('tax_1099_choices').select('affiliate_basis').eq('year', year).maybeSingle()
  if (error) return { data: null, error }
  return { data: (data?.affiliate_basis as AffiliateBasis | undefined) ?? DEFAULT_AFFILIATE_BASIS, error: null }
}

/** Always reads every company, so a vendor's total across companies is right even when one company is shown. */
async function load(c: Ctx, year: number, entityId: string | undefined, affiliateBasis: AffiliateBasis): Promise<{ data: Tax1099; error: null } | { data: null; error: PgErr }> {
  const db = getDb(c.env)
  const payments = await db.rpc('ap_1099_payments', { p_year: year })
  if (payments.error) return { data: null, error: payments.error }
  const lateVoids = await db.rpc('ap_1099_late_voids', { p_year: year })
  if (lateVoids.error) return { data: null, error: lateVoids.error }
  const vendors = await fetchAllPages<TaxVendor>((after) => {
    let q = db.from('vendors').select('id, name, legal_name, address, tax_classification, is_attorney, tin_last4, w9_received_on')
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (v) => v.id)
  if (vendors.error) return { data: null, error: vendors.error }
  const entities = await fetchAllPages<TaxEntity>((after) => {
    let q = db.from('gl_entities').select('id, name, ledger_start_date')
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (e) => e.id)
  if (entities.error) return { data: null, error: entities.error }
  return { data: build1099(year, payments.data as TaxPaymentRow[], vendors.data, entities.data, { entityId, affiliateBasis, lateVoids: lateVoids.data as LateVoid[] }), error: null }
}

async function report(c: Ctx, csv: boolean) {
  const year = TaxYearSchema.safeParse(c.req.query('year'))
  const entity = c.req.query('entity_id') || undefined
  const basis = AffiliateBasisSchema.optional().safeParse(c.req.query('affiliates') || undefined)
  if (!year.success || !basis.success || (entity && !isUuid(entity))) return c.json({ error: 'Choose a year' }, 422)
  const chosen = await basisFor(c, year.data, basis.data)
  if (chosen.error) return dbError(c, chosen.error, 'Failed to load 1099 data')
  const got = await load(c, year.data, entity, chosen.data)
  if (got.error) return dbError(c, got.error, 'Failed to load 1099 data')
  const t = got.data
  if (!csv) return c.json({ data: t })
  return c.body(`\uFEFF${csv1099(t)}`, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="1099-data-${year.data}.csv"` })
}
taxFormsRouter.get('/1099', (c) => report(c, false))
taxFormsRouter.get('/1099.csv', (c) => report(c, true))

/** The paid bill lines behind one vendor's total at one company, to choose or correct their box. */
taxFormsRouter.get('/1099/lines', async (c) => {
  const year = TaxYearSchema.safeParse(c.req.query('year'))
  const entity = c.req.query('entity_id') ?? ''
  const vendor = c.req.query('vendor_id') ?? ''
  const basis = AffiliateBasisSchema.optional().safeParse(c.req.query('affiliates') || undefined)
  if (!year.success || !basis.success || !isUuid(entity) || !isUuid(vendor)) return c.json({ error: 'Choose a year, company and vendor' }, 422)
  const chosen = await basisFor(c, year.data, basis.data)
  if (chosen.error) return dbError(c, chosen.error, 'Failed to load bill lines')
  const { data, error } = await getDb(c.env).rpc('ap_1099_lines_by', { p_year: year.data, p_entity_id: entity, p_vendor_id: vendor, p_by_payer: chosen.data === 'paid' })
  if (error) return dbError(c, error, 'Failed to load bill lines')
  return c.json({ data })
})

taxFormsRouter.put('/1099/affiliates', async (c) => {
  const parsed = AffiliateChoiceSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { error } = await getDb(c.env).from('tax_1099_choices').upsert({ year: parsed.data.year, affiliate_basis: parsed.data.basis, set_by: by, set_at: new Date().toISOString() })
  if (error) return dbError(c, error, 'Failed to save the choice')
  return c.json({ data: { ok: true } })
})

taxFormsRouter.post('/1099/box', async (c) => {
  const parsed = TaxBoxSetSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).rpc('ap_set_tax_box', { p_line_ids: [...new Set(parsed.data.line_ids)], p_box: parsed.data.box, p_by: by })
  if (error) {
    const rule = glRuleMessage(error)
    return rule ? c.json({ error: rule }, 422) : dbError(c, error, 'Failed to save the 1099 box')
  }
  return c.json({ data: { lines: data } })
})
