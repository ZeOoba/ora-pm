// Two people editing one record, and who may approve a bill (0060), through the real app on the real schema.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { readMigrations, startPgliteSupabase, TEST_ADMIN, type PgliteSupabase } from '../fixtures/pglite-supabase'

const person = (n: number, name: string) => ({ id: `b0000000-0000-4000-8000-00000000000${n}`, email: `${name}@example.com` })
const [MANAGER, MANAGER_2, BOOKKEEPER] = [person(1, 'manager'), person(2, 'manager2'), person(3, 'bookkeeper')]
let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ ADMIN_EMAILS: [TEST_ADMIN, MANAGER, MANAGER_2, BOOKKEEPER].map((p) => p.email).join(',') }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); delete sb.env.ADMIN_ROLES_ENFORCED })

const one = async (table: string) => (await sb.client.from(table).select('*').single()).data as Record<string, unknown> & { id: string; version: number }
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error
const seed = () => sb.pg.exec(`
  WITH p AS (INSERT INTO properties (name, address, city, state) VALUES ('Sample Park', '1 Main St', 'Sampletown', 'OH') RETURNING id),
  t AS (INSERT INTO tenants (name) VALUES ('Acme Sample') RETURNING id),
  u AS (INSERT INTO units (property_id, suite, sf, status) SELECT id, 'A', 1000, 'vacant' FROM p RETURNING id)
  INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly) SELECT t.id, u.id, '2025-01-01', '2030-12-31', 1000 FROM t, u`)

describe('two people editing one record', () => {
  beforeEach(seed)

  it.each([
    ['properties', { notes: 'first' }, { city: 'Newtown' }], ['units', { status: 'occupied' }, { suite: 'B' }],
    ['tenants', { contact_name: 'Robin' }, { notes: 'second' }], ['leases', { rent_type: 'gross' }, { cam_annual_cap: 500 }],
  ])('%s: the second save is refused and changes nothing', async (table, first, second) => {
    const { id, version } = await one(table)
    const put = (body: object, admin = TEST_ADMIN) => sb.request(`/api/${table}/${id}`, { method: 'PUT', body, admin })
    expect((await put({ ...first, version }, MANAGER)).status).toBe(200)
    const after = await one(table)
    expect(after).toMatchObject({ ...first, version: version + 1 })
    const late = await put({ ...second, version })
    expect(late.status).toBe(409)
    expect(await errorOf(late)).toBe('manager@example.com changed this record after you opened it, so nothing was saved. Reload the page to see it as it is now, then make your change again.')
    expect(await one(table)).toEqual(after)
    expect((await put({ ...second, version: version + 1 })).status).toBe(200)
  })

  it('at the same moment: exactly one is saved', async () => {
    const { id, version } = await one('tenants')
    const all = await Promise.all(['a', 'b', 'c', 'd'].map((notes) => sb.request(`/api/tenants/${id}`, { method: 'PUT', body: { notes, version } })))
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409])
  })

  it('a change made by the system counts too, and one that changes nothing does not', async () => {
    const { id, version } = await one('leases')
    await sb.pg.exec(`UPDATE leases SET status = status`)
    expect((await one('leases')).version).toBe(version)
    await sb.pg.exec(`UPDATE leases SET autopay_enabled = NOT autopay_enabled, version = 99`)
    expect((await one('leases')).version).toBe(version + 1)
    const res = await sb.request(`/api/leases/${id}`, { method: 'PUT', body: { rent_type: 'gross', version } })
    expect([res.status, await errorOf(res)]).toEqual([409, expect.stringMatching(/^This record was changed after/)])
  })

  it('refuses a malformed version, and a missing record is not a conflict', async () => {
    const { id } = await one('tenants')
    for (const version of [0, 1.5, '1', null]) expect((await sb.request(`/api/tenants/${id}`, { method: 'PUT', body: { notes: 'x', version } })).status).toBe(422)
    expect((await sb.request(`/api/tenants/${TEST_ADMIN.id}`, { method: 'PUT', body: { notes: 'x', version: 1 } })).status).not.toBe(409)
  })
})

describe('approving a bill', () => {
  let ids: { entity: string; ap: string; repairs: string; vendor: string }
  beforeEach(async () => {
    await sb.pg.exec(`INSERT INTO admin_users (email, role) VALUES ('${TEST_ADMIN.email}', 'owner'), ('${MANAGER.email}', 'manager'), ('${MANAGER_2.email}', 'manager'), ('${BOOKKEEPER.email}', 'bookkeeper')`)
    const make = async (path: string, body: object) => ((await (await sb.request(path, { body })).json()) as { data: { id: string } }).data.id
    const entity = await make('/api/gl/entities', { name: 'Elm LLC', accounting_basis: 'accrual' })
    await sb.pg.query(`UPDATE gl_entities SET ledger_start_date = '2026-01-01' WHERE id = $1`, [entity])
    const { data } = await sb.client.from('gl_accounts').insert([
      { entity_id: entity, qb_name: 'Accounts Payable', account_type: 'liability', qb_account_type: 'AP' }, { entity_id: entity, qb_name: 'Repairs', account_type: 'expense', qb_account_type: 'EXP' }]).select()
    const acct = (n: string) => data!.find((a) => a.qb_name === n)!.id as string
    ids = { entity, ap: acct('Accounts Payable'), repairs: acct('Repairs'), vendor: await make('/api/vendors', { name: 'Northside Paving', tin_last4: '', tax_classification: 'individual' }) }
    await sb.request(`/api/ap/payable-accounts/${entity}`, { method: 'PUT', body: { account_id: ids.ap } })
    sb.env.ADMIN_ROLES_ENFORCED = 'true'
  })
  type Bill = { id: string; version: number; approval_block: string | null; edited_by: string[] }
  const save = async (admin: typeof MANAGER, amount: string, edit?: Bill) => {
    const res = await sb.request('/api/ap/bills', { admin, body: {
      ...(edit ? { id: edit.id, version: edit.version } : {}), entity_id: ids.entity, vendor_id: ids.vendor, bill_number: 'INV-1', bill_date: '2026-03-10', due_date: '2026-04-09',
      lines: [{ account_id: ids.repairs, amount, property_id: null, category: null, recoverable: false, tax_box: 'nec' }] } })
    expect(res.status).toBe(edit ? 200 : 201)
    return ((await res.json()) as { data: Bill }).data
  }
  const approve = (b: Bill, admin: typeof MANAGER) => sb.request(`/api/ap/bills/${b.id}/approve`, { admin, body: { version: b.version, acknowledge_warnings: true } })
  const seenBy = async (b: Bill, admin: typeof MANAGER) => ((await (await sb.request(`/api/ap/bills/${b.id}`, { admin })).json()) as { data: Bill }).data.approval_block

  it('up to $5,000: a manager, but not a bookkeeper', async () => {
    const b = await save(BOOKKEEPER, '5000.00')
    expect(b.approval_block).toMatch(/owner or a manager/)
    expect((await approve(b, BOOKKEEPER)).status).toBe(403)
    expect(await seenBy(b, MANAGER)).toBeNull()
    expect((await approve(b, MANAGER)).status).toBe(200)
  })

  it('a cent more: only an owner, even one who entered it', async () => {
    const b = await save(TEST_ADMIN, '5000.01')
    const no = await approve(b, MANAGER)
    expect([no.status, await errorOf(no)]).toEqual([403, 'Above $5,000, an owner has to approve.'])
    expect(await seenBy(b, MANAGER)).toBe('Above $5,000, an owner has to approve.')
    expect((await approve(b, TEST_ADMIN)).status).toBe(200)
  })

  it('a manager cannot approve a bill they entered, or one they changed', async () => {
    const own = await save(MANAGER, '100.00')
    expect((await approve(own, MANAGER)).status).toBe(403)
    const changed = await save(MANAGER_2, '200.00', own)
    expect(changed.edited_by).toEqual([MANAGER_2.email])
    for (const m of [MANAGER, MANAGER_2]) expect((await approve(changed, m)).status).toBe(403)
    expect((await approve(changed, TEST_ADMIN)).status).toBe(200)
  })

  it('judges the bill at the version being approved', async () => {
    const b = await save(BOOKKEEPER, '100.00')
    const raised = await save(BOOKKEEPER, '9000.00', b)
    expect((await approve(b, MANAGER)).status).toBe(409)
    expect((await approve(raised, MANAGER)).status).toBe(403)
  })

  it('changes nothing while roles are off', async () => {
    delete sb.env.ADMIN_ROLES_ENFORCED
    const b = await save(MANAGER, '9000.00')
    expect(b.approval_block).toBeNull()
    expect((await approve(b, MANAGER)).status).toBe(200)
  })
})

it('0060 can be applied again', async () => {
  await seed()
  await sb.pg.exec(`UPDATE tenants SET notes = 'x'`)
  await sb.pg.exec(readMigrations().find((m) => m.name.startsWith('0060_'))!.sql)
  expect((await one('tenants')).version).toBe(2)
})
