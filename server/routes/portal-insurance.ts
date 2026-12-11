import { Hono } from 'hono'
import { getDb } from '../db/client'
import { tenantAuthMiddleware } from '../middleware/tenant-auth'
import type { Env } from '../index'
import { dbError } from '../lib/api-error'
import { PortalInsuranceInsertSchema } from '../lib/schemas'

export const portalInsuranceRouter = new Hono<{ Bindings: Env }>()
portalInsuranceRouter.use('/*', tenantAuthMiddleware)

// OI-083: the portal uploads COIs to insurance-certs/<tenants.id>/<file name>
// (src/portal/pages/PortalInsurance.tsx; storage RLS tenant_upload_insurance,
// supabase/migrations/0008_storage_rls.sql keys the first folder on tenants.id).
// A storage_path is accepted only in exactly that shape for the CALLER's own
// tenant id: one folder, one file-name segment, no traversal, no leading slash,
// no bucket or URL prefix. The file name is limited to Supabase Storage's own
// object-key alphabet (so any name the upload accepted still passes) minus '?',
// and excludes '%' / '#', so a stored path cannot later decode or parse into a
// different key when it is put into a signed-URL request.
const COI_FILE_NAME = /^[\w!\-.*'() &$@=;:+,]{1,255}$/
function isOwnCoiPath(storagePath: string, tenantId: string): boolean {
  const prefix = `${tenantId}/`
  if (!storagePath.startsWith(prefix)) return false
  const fileName = storagePath.slice(prefix.length)
  if (fileName === '.' || fileName === '..') return false
  return COI_FILE_NAME.test(fileName)
}

// POST /api/portal/insurance — save COI metadata after client uploads file to Supabase Storage
portalInsuranceRouter.post('/', async (c) => {
  const userId = c.get('tenantUserId')

  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const parsed = PortalInsuranceInsertSchema.safeParse(raw)
  if (!parsed.success) {
    // A string, not flatten()'s object: PortalInsurance.tsx renders `error` as message text.
    const { fieldErrors, formErrors } = parsed.error.flatten()
    const fields = Object.keys(fieldErrors)
    const detail = [...formErrors, ...(fields.length ? [`invalid fields: ${fields.join(', ')}`] : [])].join('; ')
    return c.json({ error: `Invalid insurance certificate${detail ? ` (${detail})` : ''}` }, 400)
  }
  const { policy_type, carrier, policy_number, coverage_amount, effective_date, expiration_date, storage_path } = parsed.data

  const db = getDb(c.env)
  const { data: tenant } = await db.from('tenants').select('id').eq('auth_user_id', userId).single()
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)

  if (storage_path != null && !isOwnCoiPath(storage_path, String(tenant.id))) {
    return c.json({ error: 'storage_path must be a file in your own insurance folder' }, 400)
  }

  const expDate = new Date(expiration_date)
  const daysUntil = Math.floor((expDate.getTime() - Date.now()) / 86400000)
  const status = daysUntil < 0 ? 'expired' : daysUntil <= 30 ? 'expiring_soon' : 'active'

  const { data, error } = await db.from('insurance_certificates').insert({
    tenant_id: tenant.id,
    policy_type,
    carrier: carrier ?? null,
    policy_number: policy_number ?? null,
    coverage_amount: coverage_amount ?? null,
    effective_date,
    expiration_date,
    document_path: storage_path ?? null,
    status,
  }).select().single()

  if (error) return dbError(c, error, 'Failed to save insurance certificate')
  return c.json({ data }, 201)
})
