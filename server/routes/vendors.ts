// Vendors, shared by bills, 1099 data and work orders. Admin-only (/api/vendors is not in ADMIN_EXEMPT).
// Only the last four digits of a taxpayer id are ever stored.
import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { apConstraintMessage, blankToNull, VendorSchema, VendorUpdateSchema } from '../lib/ap'
import { isUuid } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const vendorsRouter = new Hono<{ Bindings: Env }>()

const saveError = (c: Context<{ Bindings: Env }>, error: { message: string; code?: string }) => {
  const words = apConstraintMessage(error)
  return words ? c.json({ error: words }, error.code === '23505' ? 409 : 422) : dbError(c, error, 'Failed to save the vendor')
}

vendorsRouter.get('/', async (c) => {
  const db = getDb(c.env)
  const { data, error } = await fetchAllPages<{ id: string; name: string }>((after) => {
    let q = db.from('vendors').select('*')
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (v) => v.id)
  if (error) return dbError(c, error, 'Failed to load vendors')
  return c.json({ data: data.sort((a, b) => a.name.localeCompare(b.name)) })
})

vendorsRouter.post('/', async (c) => {
  const parsed = VendorSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await getDb(c.env).from('vendors').insert(blankToNull(parsed.data)).select().single()
  if (error) return saveError(c, error)
  return c.json({ data }, 201)
})

vendorsRouter.put('/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = VendorUpdateSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  if (!Object.keys(parsed.data).length) return c.json({ error: 'Nothing to change' }, 422)
  const { data, error } = await getDb(c.env).from('vendors').update(blankToNull(parsed.data)).eq('id', id).select().maybeSingle()
  if (error) return saveError(c, error)
  if (!data) return c.json({ error: 'Vendor not found' }, 404)
  return c.json({ data })
})
