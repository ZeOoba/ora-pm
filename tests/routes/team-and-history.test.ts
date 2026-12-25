// Roles, the team and the change history (0059), through the real app on the real migrated schema.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMigrations, startPgliteSupabase, TEST_ADMIN, type PgliteSupabase } from '../fixtures/pglite-supabase'

const OTHER = { id: 'b0000000-0000-4000-8000-000000000001', email: 'other@example.com' }
const THIRD = { id: 'b0000000-0000-4000-8000-000000000002', email: 'third@example.com' }
let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ ADMIN_EMAILS: `${TEST_ADMIN.email}, Other@Example.com, third@example.com` }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); delete sb.env.ADMIN_ROLES_ENFORCED })

type Change = { actor: string | null; table_name: string; action: string; label: string; record_id: string; changes: Record<string, { from: unknown; to: unknown }> }
const json = async <T>(res: Promise<Response> | Response) => (await res).json() as Promise<T>
const history = async (q = '') => (await json<{ data: Change[] }>(sb.request(`/api/history${q}`))).data
const setRole = (email: string, role: string, admin = TEST_ADMIN) => sb.request('/api/team', { method: 'PUT', body: { email, role }, admin })
const seedRoles = (rows: [string, string][]) => sb.pg.exec(rows.map(([e, r]) => `INSERT INTO admin_users (email, role) VALUES ('${e}', '${r}');`).join(''))
const newProperty = (name = 'Sample Park', admin = TEST_ADMIN) => sb.request('/api/properties', { body: { name, address: '1 Main St', city: 'Sampletown', state: 'OH', zip: '43000', property_type: 'industrial', total_sf: 1000, entity_llc: 'Sample Holdings LLC' }, admin })
const idOf = async (table: string) => ((await sb.client.from(table).select('id').single()).data as { id: string }).id

describe('change history', () => {
  it('records who added, changed and deleted a record, with the values before and after', async () => {
    expect((await newProperty()).status).toBe(201)
    const id = await idOf('properties')
    expect((await sb.request(`/api/properties/${id}`, { method: 'PUT', body: { city: 'Newtown' }, admin: OTHER })).status).toBe(200)
    expect((await sb.request(`/api/properties/${id}`, { method: 'PUT', body: { city: 'Newtown' }, admin: OTHER })).status).toBe(200) // no change, no row
    expect((await sb.request(`/api/properties/${id}`, { method: 'DELETE' })).status).toBeLessThan(300)
    const [gone, edit, add, ...rest] = await history(`?record_id=${id}`)
    expect(rest).toEqual([])
    expect(add).toMatchObject({ actor: TEST_ADMIN.email, action: 'insert', table_name: 'properties', label: 'Sample Park' })
    expect(add.changes.city).toEqual({ from: null, to: 'Sampletown' })
    expect(edit).toMatchObject({ actor: OTHER.email, action: 'update', changes: { city: { from: 'Sampletown', to: 'Newtown' } } })
    expect(Object.keys(edit.changes).sort()).toEqual(['city', 'version'])
    expect(gone).toMatchObject({ actor: TEST_ADMIN.email, action: 'delete', label: 'Sample Park' })
    expect(gone.changes.city).toEqual({ from: 'Newtown', to: null })
  })

  it('never puts one admin\'s name on another\'s change when they save at the same moment', async () => {
    const people = [TEST_ADMIN, OTHER, THIRD]
    await Promise.all(Array.from({ length: 24 }, (_, i) => newProperty(`${people[i % 3].email} ${i}`, people[i % 3])))
    const rows = await history()
    expect(rows).toHaveLength(24)
    for (const r of rows) expect(r.label.split(' ')[0]).toBe(r.actor)
  })

  it('shows a lease\'s rent steps and charges with the lease, a unit with its property, and no name for work in the database', async () => {
    await sb.pg.exec(`
      WITH p AS (INSERT INTO properties (name, address, city, state) VALUES ('Sample Park', '1 Main St', 'Sampletown', 'OH') RETURNING id),
      t AS (INSERT INTO tenants (name) VALUES ('Acme Sample') RETURNING id),
      u AS (INSERT INTO units (property_id, suite, sf, status) SELECT id, 'A', 1000, 'vacant' FROM p RETURNING id)
      INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly) SELECT t.id, u.id, '2025-01-01', '2030-12-31', 1000 FROM t, u;
      INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) SELECT id, '2025-01-01', '2030-12-31', 1000, 'manual' FROM leases;
      DELETE FROM lease_rent_schedule;`)
    const lease = await history(`?record_id=${await idOf('leases')}`)
    expect(lease.map((r) => `${r.table_name} ${r.action} ${r.label}`)).toEqual([
      'lease_rent_schedule delete Acme Sample, suite A', 'lease_rent_schedule insert Acme Sample, suite A', 'leases insert Acme Sample, suite A'])
    expect(lease.every((r) => r.actor === null)).toBe(true)
    expect((await history(`?record_id=${await idOf('properties')}`)).map((r) => r.table_name)).toEqual(['units', 'properties'])
    expect((await history('?table=units&action=insert')).map((r) => r.label)).toEqual(['Sample Park, suite A'])
  })

  it('cannot be written, changed or removed, not even by the app\'s own key', async () => {
    await newProperty()
    const { client: db } = sb
    expect((await db.from('record_changes').insert({ table_name: 'x', record_id: TEST_ADMIN.id, action: 'insert', label: 'x', changes: {} })).error).not.toBeNull()
    expect((await db.from('record_changes').update({ actor: 'someone' }).gt('id', 0)).error).not.toBeNull()
    expect((await db.from('record_changes').delete().gt('id', 0)).error).not.toBeNull()
    await expect(sb.pg.exec('DELETE FROM record_changes')).rejects.toThrow()
    await expect(sb.pg.exec('TRUNCATE record_changes')).rejects.toThrow()
    expect(await history()).toHaveLength(1)
  })

  it('never refuses a change because the request headers cannot be read', async () => {
    for (const [i, v] of ['', '[]', 'not json', '{"a":"\\u0000"}', '{"x-ora-actor":" "}'].entries()) {
      await sb.pg.transaction(async (tx) => {
        await tx.query(`SELECT set_config('request.headers', $1, true)`, [v])
        await tx.exec(`INSERT INTO tenants (name) VALUES ('Sample ${i}')`)
      })
    }
    expect((await history()).map((r) => r.actor)).toEqual([null, null, null, null, null])
  })

  it('refuses a malformed filter and pages past the end with an empty page', async () => {
    await newProperty()
    for (const q of ['?record_id=x', '?table=charges', '?action=drop']) expect((await sb.request(`/api/history${q}`)).status).toBe(422)
    expect(await json(sb.request('/api/history?offset=50'))).toEqual({ data: [], total: 1 })
  })
})

describe('team', () => {
  it('starts with an owner; from then on only owners change it', async () => {
    expect((await setRole(OTHER.email, 'manager')).status).toBe(403)
    expect((await setRole(TEST_ADMIN.email, 'owner')).status).toBe(200)
    expect((await setRole(' Other@Example.com ', 'manager')).status).toBe(200)
    expect((await setRole(OTHER.email, 'owner', OTHER)).status).toBe(403)
    expect((await setRole('stranger@example.com', 'viewer')).status).toBe(422)
    expect((await setRole(OTHER.email, 'king')).status).toBe(422)
    const { data } = await json<{ data: { enforced: boolean; me: string; people: unknown[] } }>(sb.request('/api/team'))
    expect(data).toEqual({ enforced: false, me: TEST_ADMIN.email, people: [
      { email: TEST_ADMIN.email, role: 'owner', can_sign_in: true }, { email: OTHER.email, role: 'manager', can_sign_in: true }, { email: THIRD.email, role: null, can_sign_in: true }] })
    expect((await history('?table=admin_users')).map((r) => `${r.actor} ${r.label} ${r.changes.role.to}`)).toEqual([
      `${TEST_ADMIN.email} ${OTHER.email} manager`, `${TEST_ADMIN.email} ${TEST_ADMIN.email} owner`])
  })

  it('always keeps an owner who can sign in', async () => {
    await seedRoles([[TEST_ADMIN.email, 'owner'], ['left@example.com', 'owner']])
    expect((await setRole(TEST_ADMIN.email, 'viewer')).status).toBe(403)
    expect((await sb.request(`/api/team/${TEST_ADMIN.email}`, { method: 'DELETE' })).status).toBe(403)
    expect((await sb.request('/api/team/left%40example.com', { method: 'DELETE' })).status).toBe(200)
    // The database holds the line too.
    await expect(sb.pg.exec(`UPDATE admin_users SET role = 'viewer'`)).rejects.toThrow('at least one owner')
    await expect(sb.pg.exec('DELETE FROM admin_users')).rejects.toThrow('at least one owner')
    expect((await setRole(OTHER.email, 'owner')).status).toBe(200)
    expect((await sb.request(`/api/team/${TEST_ADMIN.email}`, { method: 'DELETE' })).status).toBe(200)
  })
})

describe('an owner who cannot really manage the team does not count', () => {
  it('one limited to some companies', async () => {
    await seedRoles([[TEST_ADMIN.email, 'owner'], [OTHER.email, 'owner']])
    await sb.pg.exec(`UPDATE admin_users SET entity_scope = ARRAY['${OTHER.id}']::uuid[] WHERE email = '${OTHER.email}'`)
    expect((await setRole(TEST_ADMIN.email, 'viewer')).status).toBe(403)
  })

  it('two owners who remove each other at the same moment do not leave only someone who has left', async () => {
    await seedRoles([[TEST_ADMIN.email, 'owner'], [OTHER.email, 'owner'], ['left@example.com', 'owner']])
    await Promise.all([setRole(OTHER.email, 'viewer', TEST_ADMIN), setRole(TEST_ADMIN.email, 'viewer', OTHER)])
    const { data } = await sb.client.from('admin_users').select('email').eq('role', 'owner').neq('email', 'left@example.com')
    expect(data!.length).toBeGreaterThan(0)
  })
})

describe('a role change that lands late', () => {
  // Another owner's changes arrive between this request's check and its write.
  const late = async (between: string, after: () => Response | null = () => null) => {
    await seedRoles([[TEST_ADMIN.email, 'owner'], [OTHER.email, 'manager'], ['left@example.com', 'owner']])
    const real = globalThis.fetch
    let wrote = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const team = String(input instanceof Request ? input.url : input).includes('/admin_users')
      if (team && init?.method === 'POST' && !wrote) { wrote = true; await sb.pg.exec(between) }
      else if (team && wrote) { const r = after(); if (r) return r }
      return real(input, init)
    }) as typeof fetch
    try { return await setRole(OTHER.email, 'viewer') } finally { globalThis.fetch = real }
  }
  const roles = async () => Object.fromEntries(((await sb.client.from('admin_users').select('email, role')).data as { email: string; role: string }[]).map((r) => [r.email, r.role]))
  const SWAP = `UPDATE admin_users SET role = 'owner' WHERE email = '${OTHER.email}'; UPDATE admin_users SET role = 'viewer' WHERE email = '${TEST_ADMIN.email}'`

  it('gives ownership back to the owner who asked, not to the person being changed', async () => {
    expect((await late(SWAP)).status).toBe(409)
    expect(await roles()).toMatchObject({ [TEST_ADMIN.email]: 'owner', [OTHER.email]: 'viewer' })
  })

  it('says so when it could not check', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try { expect((await late('SELECT 1', () => Response.json({ message: 'down' }, { status: 500 }))).status).toBe(503) } finally { log.mockRestore() }
    expect(await roles()).toMatchObject({ [TEST_ADMIN.email]: 'owner', [OTHER.email]: 'viewer' })
  })
})

describe('roles', () => {
  const on = () => { sb.env.ADMIN_ROLES_ENFORCED = 'true' }

  it('change nothing while the switch is off', async () => {
    await seedRoles([[OTHER.email, 'viewer']])
    expect((await newProperty('Sample Park', OTHER)).status).toBe(201)
    expect((await newProperty('Sample Yard', THIRD)).status).toBe(201)
  })

  it('hold each person to their role once it is on, and refuse someone with none', async () => {
    await seedRoles([[TEST_ADMIN.email, 'owner'], [OTHER.email, 'viewer']])
    on()
    expect((await newProperty()).status).toBe(201)
    const no = await newProperty('X', OTHER)
    expect(no.status).toBe(403)
    expect(await no.json()).toEqual({ error: 'Your role (viewer) cannot do this. It is for owners and managers.', code: 'role_forbidden' })
    expect((await sb.request('/api/properties', { admin: OTHER })).status).toBe(200)
    expect((await sb.request('/api/team', { admin: OTHER })).status).toBe(403)
    expect((await sb.request('/api/properties', { admin: THIRD })).status).toBe(403)
    expect((await sb.request(`/api/admin/tenants/${TEST_ADMIN.id}/invite`, { method: 'POST', admin: OTHER })).status).toBe(403)
    const all = await json<{ data: Change[] }>(sb.request('/api/history', { admin: OTHER }))
    expect(all.data.map((r) => r.table_name)).toEqual(['properties'])
  })

  it('refuse a role limited to some companies, and answer 503 when the role cannot be read', async () => {
    await seedRoles([[TEST_ADMIN.email, 'owner']])
    await sb.pg.exec(`UPDATE admin_users SET entity_scope = ARRAY['${OTHER.id}']::uuid[]`)
    on()
    expect((await sb.request('/api/properties')).status).toBe(403)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const real = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => String(input instanceof Request ? input.url : input).includes('/admin_users')
      ? Response.json({ message: 'down' }, { status: 500 }) : real(input, init)) as typeof fetch
    try { expect((await sb.request('/api/properties')).status).toBe(503) } finally { globalThis.fetch = real; log.mockRestore() }
  })
})

describe('migration 0059', () => {
  it('gives the history no policy and no grant to the browser roles', async () => {
    const { rows } = await sb.pg.query(`SELECT relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policies WHERE tablename = 'record_changes') AS policies,
      has_table_privilege('anon', 'record_changes', 'SELECT') OR has_table_privilege('authenticated', 'record_changes', 'SELECT') AS browser,
      has_table_privilege('service_role', 'record_changes', 'INSERT, UPDATE, DELETE, TRUNCATE') AS writes FROM pg_class WHERE relname = 'record_changes'`)
    expect(rows).toEqual([{ rls: true, policies: 0, browser: false, writes: false }])
  })

  it('can be applied again without losing history', async () => {
    await newProperty()
    await sb.pg.exec(readMigrations().find((m) => m.name.startsWith('0059_'))!.sql)
    expect(await history()).toHaveLength(1)
    await newProperty('Sample Yard')
    expect(await history()).toHaveLength(2)
  })
})
