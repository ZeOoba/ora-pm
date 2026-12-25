// GET /api/data-health on the real migrated schema (a wrong column name is an error there), and tenant party fields.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import type { HealthReport } from '../../server/lib/data-health'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())
beforeEach(() => sb.reset())
const report = async () => (await sb.request('/api/data-health')).json() as Promise<HealthReport>

describe('GET /api/data-health', () => {
  it('answers for an empty database, and refuses anyone who is not an admin', async () => {
    const r = await report()
    expect(r.findings).toEqual([])
    expect(r.checks.length).toBeGreaterThan(20)
    expect((await sb.request('/api/data-health', { admin: null })).status).toBe(401)
  })

  it('reads every page: 1,200 tenants without an email are all reported', async () => {
    await sb.pg.exec(`
      WITH p AS (INSERT INTO properties (name, address, city, state) VALUES ('Sample Park', '1 Main St', 'Sampletown', 'OH') RETURNING id),
      t AS (INSERT INTO tenants (name) SELECT 'Sample ' || g FROM generate_series(1, 1200) g RETURNING id, name),
      u AS (INSERT INTO units (property_id, suite, sf, status) SELECT p.id, t.name, 1000, 'occupied' FROM p, t RETURNING id, suite)
      INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly) SELECT t.id, u.id, '2025-01-01', '2030-12-31', 1000 FROM t JOIN u ON u.suite = t.name`)
    const r = await report()
    expect(r.checks.find((c) => c.key === 'tenant_email')).toMatchObject({ examined: 1200, found: 1200 })
    expect(r.checks.find((c) => c.key === 'unit_occupied_no_lease')).toMatchObject({ examined: 0 })
  })

  it('is a 500 that hides the reason, not a clean report, when one table cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const real = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => String(input instanceof Request ? input.url : input).includes('/property_loans')
      ? new Response(JSON.stringify({ message: 'boom secret', code: '42P01' }), { status: 500, headers: { 'Content-Type': 'application/json' } }) : real(input, init)) as typeof fetch
    try {
      const res = await sb.request('/api/data-health')
      expect(res.status).toBe(500)
      expect(await res.text()).not.toContain('secret')
    } finally { globalThis.fetch = real; log.mockRestore() }
  })
})

describe('tenant party fields', () => {
  it('settle the finding on the next check', async () => {
    await sb.pg.exec(`
      WITH p AS (INSERT INTO properties (name, address, city, state) VALUES ('Sample Park', '1 Main St', 'Sampletown', 'OH') RETURNING id),
      t AS (INSERT INTO tenants (name) VALUES ('Acme Sample') RETURNING id),
      u AS (INSERT INTO units (property_id, suite, sf, status) SELECT id, 'A', 1000, 'vacant' FROM p RETURNING id)
      INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly) SELECT t.id, u.id, '2025-01-01', '2030-12-31', 1000 FROM t, u`)
    const open = async () => (await report()).findings.map((f) => f.check)
    expect(await open()).toEqual(expect.arrayContaining(['tenant_legal_name', 'unit_leased_not_occupied', 'lease_cam_terms']))
    const id = async (table: string) => ((await sb.client.from(table).select('id').single()).data as { id: string }).id
    expect((await sb.request(`/api/tenants/${await id('tenants')}`, { method: 'PUT', body: { legal_name: ' Acme Sample LLC ' } })).status).toBe(200)
    expect((await sb.request(`/api/units/${await id('units')}`, { method: 'PUT', body: { status: 'occupied' } })).status).toBe(200)
    expect((await sb.request(`/api/leases/${await id('leases')}`, { method: 'PUT', body: { proportionate_share_pct: 0.5 } })).status).toBe(200)
    const after = await open()
    for (const k of ['tenant_legal_name', 'unit_leased_not_occupied', 'lease_cam_terms']) expect(after).not.toContain(k)
    expect((await sb.client.from('tenants').select('legal_name').single()).data).toEqual({ legal_name: 'Acme Sample LLC' })
  })

  it('are saved, edited and cleared', async () => {
    const made = await (await sb.request('/api/tenants', { body: { name: 'Acme Sample', legal_name: 'Acme Sample LLC', notice_address: '1 Main St' } })).json() as { data: { id: string } }
    const put = (body: unknown) => sb.request(`/api/tenants/${made.data.id}`, { method: 'PUT', body })
    expect((await put({ guarantor_name: 'Pat Example', billing_address: 'PO Box 1', dba: 'Acme' })).status).toBe(200)
    const { data } = await sb.client.from('tenants').select('legal_name, notice_address, guarantor_name, billing_address, dba').eq('id', made.data.id).single()
    expect(data).toEqual({ legal_name: 'Acme Sample LLC', notice_address: '1 Main St', guarantor_name: 'Pat Example', billing_address: 'PO Box 1', dba: 'Acme' })
    expect((await put({ legal_name: null })).status).toBe(200)
    expect((await put({ legal_name: '   ' })).status).toBe(422)
    expect((await put({ notice_address: 'x'.repeat(2000) })).status).toBe(200)
    expect((await put({ notice_address: 'x'.repeat(2001) })).status).toBe(422)
    expect((await put({ auth_user_id: made.data.id })).status).toBe(422)
  })
})
