// Property facts, loans, the owner's insurance policies and property tax bills (0056). Records to read and edit:
// nothing here posts to the books or bills a tenant. Admin only (/api/property-records is not in ADMIN_EXEMPT).
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { isRealIsoDate, isUuid } from '../lib/gl'
import { forbiddenNumber } from '../lib/company-data/files'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
export const propertyRecordsRouter = new Hono<{ Bindings: Env }>()

const date = z.string().refine((s) => isRealIsoDate(s) && s >= '1900-01-01' && s <= '2199-12-31', 'Not a real date').nullish()
const cents = z.number().int('Use dollars and cents').min(0, 'Cannot be below zero').max(100_000_000_000_000).nullish()
const text = (max: number) => z.string().trim().max(max).nullish().superRefine((s, ctx) => {
  const why = s ? forbiddenNumber(s, 'text') : null
  if (why) ctx.addIssue({ code: 'custom', message: `This looks like ${why}. Keep only the last four digits.` })
})
const parcel = z.string().trim().max(200).nullish().superRefine((s, ctx) => { const why = s ? forbiddenNumber(s, 'parcel') : null; if (why) ctx.addIssue({ code: 'custom', message: `This looks like ${why}.` }) })
const required = (max: number) => text(max).refine((s) => !!s && s !== '', 'Required')

const Facts = z.object({ year_built: z.number().int().min(1700).max(2200).nullish(), parcel, manager: text(200), bought_on: date, sold_on: date, holding: z.enum(['owned', 'managed', 'sold']).nullish() }).strict()
const Company = z.object({ state: text(50), company_type: text(100), members_note: text(2000), is_active: z.boolean().nullish() }).strict()
const Loan = z.object({
  lender: required(200), kind: text(200), original_cents: cents, rate_pct: z.number().min(0).max(100).nullish(), start_date: date, maturity_date: date, payment_cents: cents, prepayment: text(2000), balance_cents: cents, balance_on: date,
  paid_off_on: date, notes: text(2000),
}).strict()
const Policy = z.object({
  carrier: required(200), kind: text(200), policy_last4: z.string().trim().regex(/^[0-9A-Za-z]{1,4}$/, 'The last four characters only').nullish(), starts_on: date, ends_on: date, premium_cents: cents, limits_note: text(2000), deductible_note: text(2000), notes: text(2000),
}).strict()
const TaxBill = z.object({ parcel, tax_year: z.number().int().min(1950).max(2100), assessed_cents: cents, tax_cents: cents, due_on: date, paid_on: date, notes: text(2000) }).strict()

const LISTS = { loans: { table: 'property_loans', schema: Loan }, policies: { table: 'property_insurance_policies', schema: Policy }, 'tax-bills': { table: 'property_tax_bills', schema: TaxBill } } as const
const listOf = (s: string) => (s in LISTS ? LISTS[s as keyof typeof LISTS] : null)
const blanks = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === '' ? null : v]))
const saveError = (c: Ctx, error: { message: string; code?: string }) =>
  error.code === '23514' && /dates_valid/.test(error.message) ? c.json({ error: 'The end date is before the start date.' }, 422)
    : error.code === '23503' ? c.json({ error: 'Property not found' }, 404) : dbError(c, error, 'Failed to save')

/** With the names of the properties a shared record covers. */
const WITH_COVERS = '*, property_record_links(properties(name))'
const covers = (list: unknown) => ((list ?? []) as (Record<string, unknown> & { property_record_links: { properties: { name: string } | null }[] })[])
  .map(({ property_record_links: l, ...row }) => ({ ...row, covers: l.map((x) => x.properties?.name ?? '').filter(Boolean).sort() }))

propertyRecordsRouter.get('/:propertyId', async (c) => {
  const id = c.req.param('propertyId')
  if (!isUuid(id)) return c.json({ error: 'Property not found' }, 404)
  const db = getDb(c.env)
  const p = await db.from('properties').select('id, gl_entity_id').eq('id', id).maybeSingle()
  if (p.error) return dbError(c, p.error, 'Failed to load the property')
  if (!p.data) return c.json({ error: 'Property not found' }, 404)
  const co = p.data.gl_entity_id as string | null
  // A company's loan or blanket policy that names no property is shown on each of its properties.
  const held = co ? `property_id.eq.${id},and(property_id.is.null,covers_several.is.false,entity_id.eq.${co})` : `property_id.eq.${id}`
  const links = await db.from('property_record_links').select('policy_id, loan_id, tax_bill_id').eq('property_id', id).limit(1000)
  if (links.error) return dbError(c, links.error, 'Failed to load the property’s records')
  const shared = (k: 'policy_id' | 'loan_id' | 'tax_bill_id') => { const ids = (links.data ?? []).map((l) => l[k]).filter(Boolean); return ids.length ? `,id.in.(${ids.join(',')})` : '' }
  const [facts, company, details, loans, policies, taxes] = await Promise.all([
    db.from('property_facts').select('*').eq('property_id', id).maybeSingle(),
    co ? db.from('gl_entities').select('id, name').eq('id', co).maybeSingle() : { data: null, error: null },
    co ? db.from('company_details').select('*').eq('entity_id', co).maybeSingle() : { data: null, error: null },
    db.from('property_loans').select(WITH_COVERS).or(held + shared('loan_id')).order('maturity_date', { ascending: false }).order('id').limit(500),
    db.from('property_insurance_policies').select(WITH_COVERS).or(held + shared('policy_id')).order('ends_on', { ascending: false }).order('id').limit(500),
    db.from('property_tax_bills').select(WITH_COVERS).or(`property_id.eq.${id}${shared('tax_bill_id')}`).order('tax_year', { ascending: false }).order('due_on').order('id').limit(500),
  ])
  const failed = [facts, company, details, loans, policies, taxes].find((r) => r.error)
  if (failed?.error) return dbError(c, failed.error, 'Failed to load the property’s records')
  return c.json({ data: { facts: facts.data, company: company.data ? { ...company.data, details: details.data } : null, loans: covers(loans.data), policies: covers(policies.data), tax_bills: covers(taxes.data) } })
})

propertyRecordsRouter.put('/:propertyId/facts', async (c) => {
  const id = c.req.param('propertyId')
  if (!isUuid(id)) return c.json({ error: 'Property not found' }, 404)
  const parsed = Facts.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await getDb(c.env).from('property_facts').upsert({ ...blanks(parsed.data), property_id: id, updated_at: new Date().toISOString() }, { onConflict: 'property_id' }).select().single()
  return error ? saveError(c, error) : c.json({ data })
})

propertyRecordsRouter.put('/company/:entityId', async (c) => {
  const id = c.req.param('entityId')
  if (!isUuid(id)) return c.json({ error: 'Company not found' }, 404)
  const parsed = Company.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await getDb(c.env).from('company_details').upsert({ ...blanks(parsed.data), entity_id: id, updated_at: new Date().toISOString() }, { onConflict: 'entity_id' }).select().single()
  return error ? saveError(c, error) : c.json({ data })
})

propertyRecordsRouter.post('/:propertyId/:list', async (c) => {
  const { propertyId, list } = c.req.param()
  const kind = listOf(list)
  if (!kind || !isUuid(propertyId)) return c.json({ error: 'Not found' }, 404)
  const parsed = kind.schema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await getDb(c.env).from(kind.table).insert({ ...blanks(parsed.data), property_id: propertyId }).select().single()
  return error ? saveError(c, error) : c.json({ data }, 201)
})

propertyRecordsRouter.put('/:list/:id', async (c) => {
  const { list, id } = c.req.param()
  const kind = listOf(list)
  if (!kind || !isUuid(id)) return c.json({ error: 'Not found' }, 404)
  const parsed = kind.schema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await getDb(c.env).from(kind.table).update({ ...blanks(parsed.data), updated_at: new Date().toISOString() }).eq('id', id).select().maybeSingle()
  if (error) return saveError(c, error)
  return data ? c.json({ data }) : c.json({ error: 'Not found' }, 404)
})
