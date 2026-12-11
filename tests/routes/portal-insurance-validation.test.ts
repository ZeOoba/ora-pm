// tests/routes/portal-insurance-validation.test.ts
//
// OI-083: POST /api/portal/insurance destructured the raw request body with no
// schema and wrote the client-supplied `storage_path` into
// insurance_certificates.document_path verbatim. Any authenticated tenant could
// (a) smuggle extra keys past the handler's intent and (b) point their COI row
// at another tenant's object (or a traversal path) in the insurance-certs bucket.
//
// The portal uploads COIs to insurance-certs/<tenants.id>/<file name>
// (src/portal/pages/PortalInsurance.tsx; storage RLS tenant_upload_insurance,
// supabase/migrations/0008_storage_rls.sql). The route now requires
// storage_path, when present, to be exactly `<caller's tenants.id>/<file name>`.
//
// All ids below are synthetic.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createApp } from '../../server/index'

vi.mock('../../server/middleware/tenant-auth', () => ({
  tenantAuthMiddleware: vi.fn(async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('tenantUserId', 'user_test')
    await next()
  }),
}))

const mockFrom = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: mockFrom }) }))

const env = {
  SUPABASE_URL: 'http://localhost',
  SUPABASE_SERVICE_ROLE_KEY: 'test',
  CRON_SECRET: 'test',
  STRIPE_SECRET_KEY: 'sk_test_dummy',
  STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
}

const OWN_TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'

const app = createApp()

let insertSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  insertSpy = vi.fn((row: Record<string, unknown>) => ({
    select: vi.fn().mockReturnValue({
      single: vi.fn().mockResolvedValue({ data: { id: 'cert_1', ...row }, error: null }),
    }),
  }))
  mockFrom.mockImplementation((table: string) => {
    if (table === 'tenants') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({ data: { id: OWN_TENANT_ID }, error: null }),
          }),
        }),
      }
    }
    return { insert: insertSpy }
  })
})

const BASE = {
  policy_type: 'general_liability',
  carrier: 'Example Mutual',
  policy_number: 'POL-0001',
  coverage_amount: 1000000,
  effective_date: '2026-01-01',
  expiration_date: '2027-01-01',
}

function post(body: unknown) {
  return app.request('/api/portal/insurance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env)
}

describe('POST /api/portal/insurance — body validation (OI-083)', () => {
  it('inserts a valid body with a storage_path under the caller\'s own tenant folder', async () => {
    const res = await post({ ...BASE, storage_path: `${OWN_TENANT_ID}/coi-2026.pdf` })
    expect(res.status).toBe(201)
    expect(insertSpy).toHaveBeenCalledTimes(1)
    const row = insertSpy.mock.calls[0][0] as Record<string, unknown>
    expect(row.tenant_id).toBe(OWN_TENANT_ID)
    expect(row.document_path).toBe(`${OWN_TENANT_ID}/coi-2026.pdf`)
    expect(row.policy_type).toBe('general_liability')
  })

  it.each([
    'COI 2026 (final).pdf',
    'coi_v2-signed.PDF',
    `${'a'.repeat(251)}.pdf`,
  ])('accepts an ordinary file name %j in the caller\'s own folder', async (name) => {
    const res = await post({ ...BASE, storage_path: `${OWN_TENANT_ID}/${name}` })
    expect(res.status).toBe(201)
  })

  // OI-083 nit: whatever the tenant's file is called, the key the portal uploads under is accepted.
  it.each(['coi?.pdf', 'coi#1.pdf', '100%.pdf', '保险证书.pdf', '..', `${'x'.repeat(400)}.pdf`])(
    'accepts the portal\'s safe upload key for a file named %j', async (name) => {
      const { toSafeCoiFileName } = await import('../../server/lib/coi-file-name')
      const res = await post({ ...BASE, storage_path: `${OWN_TENANT_ID}/${toSafeCoiFileName(name)}` })
      expect(res.status).toBe(201)
    })

  it('inserts a valid body with no file (storage_path null)', async () => {
    const res = await post({ ...BASE, storage_path: null })
    expect(res.status).toBe(201)
    const row = insertSpy.mock.calls[0][0] as Record<string, unknown>
    expect(row.document_path).toBeNull()
  })

  it('accepts the exact body shape the portal form sends (empty-string carrier/policy_number, null coverage)', async () => {
    const res = await post({
      policy_type: 'property', carrier: '', policy_number: '', coverage_amount: null,
      effective_date: '2026-01-01', expiration_date: '2027-01-01', storage_path: null,
    })
    expect(res.status).toBe(201)
  })

  it('rejects unknown keys with 400 and never inserts', async () => {
    const res = await post({ ...BASE, tenant_id: OTHER_TENANT_ID })
    expect(res.status).toBe(400)
    expect(insertSpy).not.toHaveBeenCalled()
    // The portal page renders `error` as text, so it must stay a string.
    const json = await res.json() as { error: unknown }
    expect(typeof json.error).toBe('string')
    expect(json.error).toMatch(/tenant_id/)

    const res2 = await post({ ...BASE, status: 'active' })
    expect(res2.status).toBe(400)
    expect(insertSpy).not.toHaveBeenCalled()
  })

  it('rejects an invalid policy_type / date with 400', async () => {
    expect((await post({ ...BASE, policy_type: 'pet_insurance' })).status).toBe(400)
    expect((await post({ ...BASE, expiration_date: 'next year' })).status).toBe(400)
    expect((await post({ policy_type: 'property' })).status).toBe(400)
    expect(insertSpy).not.toHaveBeenCalled()
  })

  // Post-merge REFUTE of #127 (C4): these reached Postgres (500 from the CHECK / DATE cast) or were stored.
  it.each([
    ['an impossible calendar date', { expiration_date: '2027-02-30' }],
    ['an impossible effective date', { effective_date: '2026-13-01' }],
    ['expiration before effective', { effective_date: '2030-01-01', expiration_date: '2027-01-01' }],
    ['expiration equal to effective', { effective_date: '2027-01-01', expiration_date: '2027-01-01' }],
    ['an over-long carrier', { carrier: 'x'.repeat(201) }],
    ['an over-long policy_number', { policy_number: 'x'.repeat(101) }],
    ['an absurd coverage_amount', { coverage_amount: 1e308 }],
    ['a coverage_amount one cent over the cap', { coverage_amount: 1_000_000_000.01 }],
    ['a sub-cent coverage_amount', { coverage_amount: 1000000.001 }],
  ])('rejects %s with 400 and never inserts', async (_label, patch) => {
    const res = await post({ ...BASE, ...patch })
    expect(res.status).toBe(400)
    expect(insertSpy).not.toHaveBeenCalled()
    const json = await res.json() as { error: unknown }
    expect(typeof json.error).toBe('string')
  })

  it('accepts the field limits exactly', async () => {
    const res = await post({
      ...BASE, carrier: 'x'.repeat(200), policy_number: 'x'.repeat(100), coverage_amount: 1_000_000_000,
      effective_date: '2028-02-28', expiration_date: '2028-02-29',
    })
    expect(res.status).toBe(201)
  })

  // REFUTE of 07f098a (C1): every two-decimal amount up to the cap must pass the whole-cents check.
  it('accepts whole-cent coverage amounts across the whole allowed range', async () => {
    const { PortalInsuranceInsertSchema } = await import('../../server/lib/schemas')
    const rejected: number[] = []
    let seed = 0x2f6b1d3 // deterministic LCG, so a failure reproduces
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
    const fixed = [1, 99, 100, 16_445_085_467, 33_752_168_515, 99_999_999_999, 100_000_000_000]
    for (let i = 0; i < 20_000 + fixed.length; i++) {
      const cents = i < fixed.length ? fixed[i] : ((next() * 2 ** 32 + next()) % 100_000_000_000) + 1 // 1 cent .. $1,000,000,000.00
      const coverage_amount = Number((cents / 100).toFixed(2))
      if (!PortalInsuranceInsertSchema.safeParse({ ...BASE, coverage_amount }).success) rejected.push(coverage_amount)
    }
    expect(rejected).toEqual([])
  })

  it('rejects a storage_path under another tenant\'s folder with 400', async () => {
    const res = await post({ ...BASE, storage_path: `${OTHER_TENANT_ID}/coi.pdf` })
    expect(res.status).toBe(400)
    expect(insertSpy).not.toHaveBeenCalled()
  })

  it.each([
    `${OWN_TENANT_ID}/../${OTHER_TENANT_ID}/coi.pdf`,
    `${OWN_TENANT_ID}/..`,
    `${OWN_TENANT_ID}/./coi.pdf`,
    `../${OWN_TENANT_ID}/coi.pdf`,
    `/${OWN_TENANT_ID}/coi.pdf`,
    `${OWN_TENANT_ID}\\..\\coi.pdf`,
    `${OWN_TENANT_ID}/sub/coi.pdf`,
    `${OWN_TENANT_ID}/`,
    `${OWN_TENANT_ID}`,
    `${OWN_TENANT_ID}x/coi.pdf`,
    `insurance-certs/${OWN_TENANT_ID}/coi.pdf`,
    `https://evil.example/${OWN_TENANT_ID}/coi.pdf`,
    `${OWN_TENANT_ID}/coi\u0000.pdf`,
    `${OWN_TENANT_ID}/.`,
    `${OWN_TENANT_ID}/%2e%2e`,
    `${OWN_TENANT_ID}/..%2F${OTHER_TENANT_ID}%2Fcoi.pdf`,
    `${OWN_TENANT_ID}/coi.pdf?x=1`,
    `${OWN_TENANT_ID}/coi#frag.pdf`,
    `${OWN_TENANT_ID}/coi∕other.pdf`,
    `${OWN_TENANT_ID}/coi／other.pdf`,
    `${OWN_TENANT_ID}/${'a'.repeat(256)}`,
    '',
  ])('rejects traversal / malformed storage_path %j with 400', async (storage_path) => {
    const res = await post({ ...BASE, storage_path })
    expect(res.status).toBe(400)
    expect(insertSpy).not.toHaveBeenCalled()
  })
})
