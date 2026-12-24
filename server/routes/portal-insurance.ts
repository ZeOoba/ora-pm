import { Hono } from 'hono'
import { getDb } from '../db/client'
import { tenantAuthMiddleware } from '../middleware/tenant-auth'
import type { Env } from '../index'
import { dbError } from '../lib/api-error'
import { PortalInsuranceInsertSchema } from '../lib/schemas'
import { isSafeCoiFileName, toSafeCoiFileName } from '../lib/coi-file-name'
import { checkRateLimit } from '../lib/rate-limit'

export const portalInsuranceRouter = new Hono<{ Bindings: Env }>()
portalInsuranceRouter.use('/*', tenantAuthMiddleware)

// OI-083: certificates are stored at insurance-certs/<tenants.id>/<file name>, by POST /file below.
// A storage_path is accepted only in exactly that shape for the CALLER's own
// tenant id: one folder, one file-name segment, no traversal, no leading slash,
// no bucket or URL prefix. The file-name rule lives in ../lib/coi-file-name.ts,
// which POST /file also uses to name the upload, so the two cannot disagree.
function isOwnCoiPath(storagePath: string, tenantId: string): boolean {
  const prefix = `${tenantId}/`
  if (!storagePath.startsWith(prefix)) return false
  return isSafeCoiFileName(storagePath.slice(prefix.length))
}

const MAX_COI_BYTES = 10 * 1024 * 1024
const TOO_BIG = 'The file is larger than 10 MB. Please send a smaller one.'

/** The type the bytes say, never the one the browser claims: it is stored, and later served to an admin. */
function coiContentType(b: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((v, i) => b[i] === v)
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'application/pdf'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  return null
}

// POST /api/portal/insurance/file — store the certificate itself (multipart, field `file`).
// The browser used to write to Storage with the tenant's own token. tenant_upload_insurance (0008) checks
// the folder against `tenants`, which a tenant cannot read (RLS on, no policy: 0013), so every upload was
// refused. A read policy on tenants would switch on other dormant policies (migrations/README.md), so the API does it:
// the folder is the caller's own tenant id, and the size and type are checked here.
portalInsuranceRouter.post('/file', async (c) => {
  const db = getDb(c.env)
  const { data: tenant } = await db.from('tenants').select('id').eq('auth_user_id', c.get('tenantUserId')).single()
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)

  const { allowed } = await checkRateLimit(c.env.RATE_LIMIT_KV, c.get('tenantUserId'), { scope: 'portal-coi-file', maxCalls: 20, windowMs: 3_600_000 })
  if (!allowed) return c.json({ error: 'Too many files in the last hour. Please try again later.' }, 429)

  // Before the body is read; the multipart wrapper gets a little room. The exact check is below.
  if (Number(c.req.header('Content-Length') ?? 0) > MAX_COI_BYTES + 64 * 1024) return c.json({ error: TOO_BIG }, 413)
  let file: unknown
  try { file = (await c.req.formData()).get('file') } catch { file = null }
  if (!(file instanceof File)) return c.json({ error: 'Please choose a file.' }, 400)
  if (file.size > MAX_COI_BYTES) return c.json({ error: TOO_BIG }, 413)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const contentType = coiContentType(bytes)
  if (!contentType) return c.json({ error: 'Please send a PDF, JPG or PNG file.' }, 415)

  // A new name every time, so next year's coi.pdf never replaces the file an earlier certificate points to.
  // No space at the end: Storage would drop it from the address, and the path saved here would not match.
  const storagePath = `${tenant.id}/${toSafeCoiFileName(`${crypto.randomUUID().slice(0, 8)}-${file.name}`)}`.trimEnd()
  const { error } = await db.storage.from('insurance-certs').upload(storagePath, bytes, { contentType, upsert: false })
  if (error) return dbError(c, error, 'Failed to store the file. Nothing was submitted; please try again.')
  return c.json({ storage_path: storagePath }, 201)
})

// POST /api/portal/insurance — save COI metadata after POST /file has stored the file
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
