// What crosses the line between the tenant portal and the admin side, on the real schema:
//   1. payments and charges reach the tenant as a fixed list of fields, never the admin's notes;
//   2. revoking access works against the real tenants.auth_user_id foreign key;
//   3. an insurance certificate goes in through the API, into the caller's own folder.
// Supabase Auth's user delete and Storage's upload are the only stand-ins. The delete runs on the real table.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { localToken } from '../../demo/adapter/supabase'
import { createApp } from '../../server/index'
import { isSafeCoiFileName } from '../../server/lib/coi-file-name'

const USER = { id: 'c0000000-0000-4000-8000-000000000001', email: 'tenant@example.com' }
const T = 'd0000000-0000-4000-8000-000000000001', L = 'd0000000-0000-4000-8000-000000000002'
const asTenant = { Authorization: `Bearer ${localToken(USER)}` }
const NOTE = 'Internal: agreed to waive nothing, counsel involved'

let sb: PgliteSupabase
let deleteFails = false
let storageFails = false
let stored: { path: string; type: string | null; upsert: string | null; bytes: number }[] = []
const app = createApp()

beforeAll(async () => {
  sb = await startPgliteSupabase()
  const toDatabase = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const user = url.pathname.match(/^\/auth\/v1\/admin\/users\/([0-9a-f-]+)$/)
    if (user && init?.method === 'DELETE') {
      if (deleteFails) return Response.json({ msg: 'auth.users row locked' }, { status: 500 })
      try {
        await sb.pg.query('DELETE FROM auth.users WHERE id = $1', [user[1]])
        return Response.json({})
      } catch (e) {
        return Response.json({ msg: (e as Error).message }, { status: 500 })
      }
    }
    const object = url.pathname.match(/^\/storage\/v1\/object\/insurance-certs\/(.+)$/)
    if (object) {
      if (storageFails) return Response.json({ message: 'bucket policy detail' }, { status: 500 })
      const req = new Request(url, { ...init, duplex: 'half' } as RequestInit)
      const headers = new Headers(init?.headers)
      stored.push({ path: decodeURIComponent(object[1]), type: headers.get('content-type'), upsert: headers.get('x-upsert'), bytes: (await req.arrayBuffer()).byteLength })
      return Response.json({ Key: `insurance-certs/${object[1]}`, Id: 'o1' })
    }
    return toDatabase(input, init)
  }) as typeof fetch
}, 120_000)
afterAll(() => sb.stop())

beforeEach(async () => {
  await sb.reset()
  deleteFails = false; storageFails = false; stored = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await sb.pg.exec(`
    INSERT INTO auth.users (id, email) VALUES ('${USER.id}', '${USER.email}');
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('f0000000-0000-4000-8000-000000000001', 'Sample Park', '1 Sample Way', 'Sampleton', 'OH', '43001');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('f0000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000001', 'A', 1000);
    INSERT INTO tenants (id, name, auth_user_id, contact_email) VALUES ('${T}', 'Harbor Tile', '${USER.id}', '${USER.email}');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly) VALUES ('${L}', 'f0000000-0000-4000-8000-000000000002', '${T}', 'active', '2020-01-01', '2035-12-31', 1000);
    INSERT INTO charges (id, lease_id, type, amount, charge_date, due_date, period_start, period_end, source, idempotency_key, description) VALUES
      ('e0000000-0000-4000-8000-000000000001', '${L}', 'rent', 1000, '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-31', 'manual', 'internal-key', 'January rent');
    INSERT INTO payments (lease_id, amount, payment_date, method, check_number, notes, idempotency_key) VALUES ('${L}', 400, '2026-01-05', 'check', '1042', '${NOTE}', 'pay-key');`)
})

describe('what a tenant is sent about payments and charges', () => {
  it('payments: only the fields the portal shows, and never the notes', async () => {
    const res = await sb.request('/api/portal/payments', { admin: null, headers: asTenant })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(NOTE)
    const [row] = (JSON.parse(text) as { data: Record<string, unknown>[] }).data
    expect(Object.keys(row).sort()).toEqual(['amount', 'id', 'lease_id', 'payment_date', 'returned_on', 'stripe_status'])
    expect(Number(row.amount)).toBe(400)
  })
  it('charges: only the fields the portal shows', async () => {
    const res = await sb.request('/api/portal/charges', { admin: null, headers: asTenant })
    expect(res.status).toBe(200)
    const [row] = (await res.json() as { data: Record<string, unknown>[] }).data
    expect(Object.keys(row).sort()).toEqual(['amount', 'description', 'due_date', 'id', 'lease_id', 'leases', 'type'])
    expect(row.leases).toEqual({ units: { properties: { name: 'Sample Park', address: '1 Sample Way' } } })
  })
  it('the admin still sees the notes on the payment itself', async () => {
    expect(await (await sb.request(`/api/payments?lease_id=${L}`)).text()).toContain(NOTE)
  })
})

describe('revoking portal access', () => {
  const revoke = () => sb.request(`/api/admin/tenants/${T}/revoke-access`, { method: 'DELETE' })
  const link = async () => (await sb.pg.query<{ u: string | null }>(`SELECT auth_user_id AS u FROM tenants WHERE id = '${T}'`)).rows[0].u
  const logins = async () => (await sb.pg.query('SELECT 1 FROM auth.users')).rows.length

  it('removes the login and the link, with the real foreign key in place', async () => {
    const res = await revoke()
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { revoked: true, login_deleted: true } })
    expect([await link(), await logins()]).toEqual([null, 0])
  })
  it('if the login cannot be deleted, access still ends, and the admin is told', async () => {
    deleteFails = true
    const res = await revoke()
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { revoked: true, login_deleted: false } })
    expect([await link(), await logins()]).toEqual([null, 1])
    for (const path of ['/me', '/payments', '/charges', '/lease']) {
      expect((await sb.request(`/api/portal${path}`, { admin: null, headers: asTenant })).status, path).not.toBe(200)
    }
  })
})

describe('sending an insurance certificate', () => {
  const PDF = '%PDF-1.7\nsample'
  const send = (content: BlobPart | null, name = 'coi.pdf', headers: Record<string, string> = asTenant) => {
    const form = new FormData()
    if (content !== null) form.append('file', new File([content], name, { type: 'text/html' }))
    return app.request('/api/portal/insurance/file', { method: 'POST', headers, body: form }, sb.env)
  }

  it('stores it in the tenant\'s own folder, and the certificate can then be saved with that path', async () => {
    const res = await send(PDF)
    expect(res.status).toBe(201)
    const { storage_path } = await res.json() as { storage_path: string }
    expect(storage_path.startsWith(`${T}/`)).toBe(true)
    expect(isSafeCoiFileName(storage_path.slice(T.length + 1))).toBe(true)
    expect(stored).toEqual([{ path: storage_path, type: 'application/pdf', upsert: 'false', bytes: PDF.length }])
    const saved = await sb.request('/api/portal/insurance', { admin: null, headers: asTenant, body: { policy_type: 'property', effective_date: '2026-01-01', expiration_date: '2027-01-01', storage_path } })
    expect(saved.status).toBe(201)
    expect((await sb.pg.query(`SELECT tenant_id, document_path FROM insurance_certificates`)).rows).toEqual([{ tenant_id: T, document_path: storage_path }])
  })
  it('next year\'s file with the same name does not replace this year\'s', async () => {
    await send(PDF)
    await send(PDF)
    expect(new Set(stored.map((s) => s.path)).size).toBe(2)
  })
  it('a hostile or very long name stays one safe name in the folder', async () => {
    for (const name of ['../../other/coi.pdf', `${'a'.repeat(400)}.pdf`, 'coi?#%.pdf']) expect((await send(PDF, name)).status, name).toBe(201)
    expect(stored).toHaveLength(3)
    for (const s of stored) expect(isSafeCoiFileName(s.path.slice(T.length + 1)), s.path).toBe(true)
  })
  it('a name that ends in a space, as sent or once cut to length, is stored under the path that is returned', async () => {
    for (const name of ['coi.pdf ', `${'a'.repeat(245)} ${'b'.repeat(40)}`]) {
      const { storage_path } = await (await send(PDF, name)).json() as { storage_path: string }
      expect(storage_path).toBe(storage_path.trimEnd())
      expect(stored.at(-1)?.path).toBe(storage_path)
    }
  })
  it('refuses a file that is not a PDF, JPG or PNG, whatever its name says', async () => {
    expect((await send('<script>1</script>')).status).toBe(415)
    expect((await send('')).status).toBe(415)
    expect((await send(null)).status).toBe(400)
    expect(stored).toEqual([])
  })
  it('refuses a file over 10 MB', async () => {
    const big = new Uint8Array(10 * 1024 * 1024 + 1); big.set(new TextEncoder().encode('%PDF-'))
    expect((await send(big)).status).toBe(413)
    expect(stored).toEqual([])
  })
  it('refuses anyone who is not a tenant, and hides storage errors', async () => {
    expect((await send(PDF, 'coi.pdf', {})).status).toBe(401)
    expect((await send(PDF, 'coi.pdf', { Authorization: `Bearer ${localToken({ id: 'c0000000-0000-4000-8000-000000000009', email: 'x@example.com' })}` })).status).toBe(404)
    expect(stored).toEqual([])
    storageFails = true
    const res = await send(PDF)
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('bucket policy detail')
  })
})
