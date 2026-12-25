// Change terms end to end: preview, save through change_lease_terms() (0061), then the real monthly billing run.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMigrations, startPgliteSupabase, TEST_ADMIN, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(async () => { vi.useRealTimers(); await sb.stop() })
const at = (iso: string) => vi.setSystemTime(new Date(iso))

let id: string
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2027-03-10T15:00:00Z')
  await sb.reset()
  delete sb.env.ADMIN_ROLES_ENFORCED
  await sb.pg.exec(`
    WITH p AS (INSERT INTO properties (name, address, city, state) VALUES ('Sample Park', '1 Main St', 'Sampletown', 'OH') RETURNING id),
    t AS (INSERT INTO tenants (name) VALUES ('Acme Sample') RETURNING id),
    u AS (INSERT INTO units (property_id, suite, sf, status) SELECT id, 'A', 1000, 'occupied' FROM p RETURNING id)
    INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly, cam_estimate_monthly) SELECT t.id, u.id, '2027-01-01', '2029-12-31', 1000, 100 FROM t, u;
    INSERT INTO renewals (lease_id, expiration_date, status, notes) SELECT id, end_date, 'negotiating', 'keep me' FROM leases`)
  id = (await q<{ id: string }>('SELECT id FROM leases'))[0].id
})
const q = async <T>(sql: string) => (await sb.pg.query<T>(sql)).rows
type Preview = { review_id: string; upcoming: { period: string; before: number; after: number }[]; billed: unknown[]; warnings: string[]; end_date: string }
const version = async () => (await q<{ version: number }>('SELECT version FROM leases'))[0].version
const send = (path: string, body: object, admin = TEST_ADMIN) => sb.request(`/api/leases/${id}/${path}`, { body, admin })
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error
async function preview(body: object): Promise<Preview> {
  const r = await send('terms/preview', body)
  const json = await r.json() as { data: Preview; error?: string }
  expect({ status: r.status, error: json.error }).toEqual({ status: 200, error: undefined })
  return json.data
}
async function change(fields: object) {
  const body = { version: await version(), kind: 'amendment', ...fields }
  const p = await preview(body)
  const r = await send('terms', { ...body, review_id: p.review_id })
  expect({ status: r.status, body: r.status === 200 ? null : await r.json() }).toEqual({ status: 200, body: null })
  return p
}
/** Runs billing for a month, on its 1st, and returns everything ever billed for that month. */
async function bill(month: string) {
  at(`${month}-01T15:00:00Z`)
  const r = await sb.request(`/api/cron/monthly-billing?year=${month.slice(0, 4)}&month=${Number(month.slice(5))}`, { method: 'POST', body: {}, admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}` } })
  expect(r.status).toBe(200)
  return Object.fromEntries((await q<{ type: string; amount: string }>(`SELECT type, sum(amount) AS amount FROM charges WHERE period_start = '${month}-01' AND voided_at IS NULL GROUP BY type`)).map((c) => [c.type, Number(c.amount)]))
}

describe('what was previewed is what bills', () => {
  it('new rent and CAM from a date, then an earlier end', async () => {
    const p = await change({ rent_steps: [{ effective_start: '2027-05-01', base_rent_monthly: 1500 }, { effective_start: '2028-01-01', base_rent_monthly: 1600 }], cam: { effective_start: '2027-05-01', amount_monthly: 120 } })
    expect(p.upcoming).toEqual([{ period: '2027-04', before: 1100, after: 1100 }, { period: '2027-05', before: 1100, after: 1620 }, { period: '2027-06', before: 1100, after: 1620 }, { period: '2028-01', before: 1100, after: 1720 }])
    expect(await bill('2027-04')).toEqual({ rent: 1000, cam_estimate: 100 })
    expect(await bill('2027-05')).toEqual({ rent: 1500, cam_estimate: 120 })
    const e = await change({ new_end_date: '2027-06-15' })
    expect(e.upcoming).toEqual([{ period: '2027-06', before: 1620, after: 810 }, { period: '2027-07', before: 1620, after: 0 }])
    expect(await bill('2027-06')).toEqual({ rent: 750, cam_estimate: 60 })
    expect(await bill('2027-07')).toEqual({})
  })

  it('a backdated change lists what was billed, and neither it nor a second run touches those charges', async () => {
    for (const m of ['2027-01', '2027-02', '2027-03']) await bill(m)
    at('2027-03-10T15:00:00Z')
    const was = await q('SELECT * FROM charges ORDER BY id')
    const p = await change({ kind: 'correction', rent_steps: [{ effective_start: '2027-02-01', base_rent_monthly: 1200 }] })
    expect(p.billed).toEqual([{ period: '2027-02', billed: 1100, now: 1300 }, { period: '2027-03', billed: 1100, now: 1300 }])
    await bill('2027-03')
    expect(await q('SELECT * FROM charges ORDER BY id')).toEqual(was)
    expect(await bill('2027-04')).toEqual({ rent: 1200, cam_estimate: 100 })
  })
})

describe('the record around it', () => {
  it('an amendment is on file without its terms in the text tenants see; a correction is not an amendment', async () => {
    await change({ rent_steps: [{ effective_start: '2027-05-01', base_rent_monthly: 1500 }] })
    const [a] = await q<{ description: string; changes: { what_changed: string } }>('SELECT description, changes FROM lease_amendments')
    expect(a.description).toBe('Lease amended, effective May 1, 2027')
    expect(a.changes.what_changed).toBe('Rent $1,500.00/mo from May 1, 2027')
    expect(await q(`SELECT critical_date::text AS d FROM lease_critical_dates WHERE kind = 'rent_step'`)).toEqual([{ d: '2027-05-01' }])
    await change({ kind: 'correction', rent_steps: [{ effective_start: '2027-05-01', base_rent_monthly: 1400 }] })
    expect(await q('SELECT id FROM lease_amendments')).toHaveLength(1)
    expect(await q(`SELECT actor FROM record_changes WHERE table_name = 'lease_rent_schedule' AND actor IS DISTINCT FROM '${TEST_ADMIN.email}'`)).toEqual([])
  })
  it('an earlier end moves the renewal and the expiration, and keeps the renewal notes', async () => {
    await change({ new_end_date: '2028-06-30' })
    expect(await q('SELECT expiration_date::text AS d, status, notes FROM renewals')).toEqual([{ d: '2028-06-30', status: 'negotiating', notes: 'keep me' }])
    expect(await q(`SELECT critical_date::text AS d FROM lease_critical_dates WHERE kind = 'expiration'`)).toEqual([{ d: '2028-06-30' }])
    expect(await q('SELECT id FROM lease_rent_schedule')).toEqual([])
  })
})

describe('nothing is saved', () => {
  const rent = { rent_steps: [{ effective_start: '2027-05-01', base_rent_monthly: 1500 }] }
  const untouched = async () => expect(await q('SELECT id FROM lease_rent_schedule')).toEqual([])

  it('without a review, or for different terms than were reviewed', async () => {
    const body = { version: 1, kind: 'amendment', ...rent }
    expect((await send('terms', body)).status).toBe(422)
    const { review_id } = await preview(body)
    expect((await send('terms', { ...body, cam: { effective_start: '2027-05-01', amount_monthly: 1 }, review_id })).status).toBe(409)
    await untouched()
  })
  it('when the lease, or what was billed, changed in between', async () => {
    const body = { version: 1, kind: 'amendment', rent_steps: [{ effective_start: '2027-02-01', base_rent_monthly: 1500 }] }
    const first = await preview(body)
    await bill('2027-03')
    at('2027-03-10T15:00:00Z')
    expect(await errorOf(await send('terms', { ...body, review_id: first.review_id }))).toMatch(/after you reviewed it/)
    const second = await preview(body)
    await sb.pg.exec(`UPDATE leases SET notes = 'someone else'`)
    expect(await errorOf(await send('terms', { ...body, review_id: second.review_id }))).toMatch(/changed since you opened/)
    await untouched()
  })
  it('twice: of two identical saves at once, one wins', async () => {
    const body = { version: 1, kind: 'amendment', ...rent }
    const { review_id } = await preview(body)
    const both = await Promise.all([1, 2].map(() => send('terms', { ...body, review_id })))
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await q('SELECT id FROM lease_rent_schedule WHERE superseded_at IS NULL')).toHaveLength(2)
  })
  it('the database refuses a stale or incomplete plan by itself', async () => {
    const call = (over: object) => sb.client.rpc('change_lease_terms', { p: { lease_id: id, expected_version: 1, expected_rent_ids: [], expected_recurring_ids: [], effective_date: '2027-05-01', end_date: '2029-12-31', supersede_rent: [], supersede_recurring: [],
      insert_rent: [], insert_recurring: [], base_rent_today: 1, cam_today: 1, kind: 'amendment', what_changed: 'x', ...over } })
    expect((await call({ expected_version: 9 })).data).toEqual({ outcome: 'stale' })
    expect((await call({ expected_rent_ids: [TEST_ADMIN.id] })).data).toEqual({ outcome: 'stale' })
    expect((await call({ insert_rent: [{ copy_of: null, effective_start: '2027-06-01', effective_end: '2029-12-31', base_rent_monthly: 5 }] })).error?.message).toMatch(/days without rent/)
    expect((await call({ end_date: '2030-12-31' })).error?.message).toMatch(/out of range/)
    expect((await call({ kind: 'other' })).error?.message).toMatch(/required field/)
    await untouched()
  })
  it('for a bookkeeper once roles are on', async () => {
    const keeper = { id: 'b0000000-0000-4000-8000-000000000009', email: 'keeper@example.com' }
    sb.env.ADMIN_EMAILS = `${TEST_ADMIN.email},${keeper.email}`
    await sb.pg.exec(`INSERT INTO admin_users (email, role) VALUES ('${TEST_ADMIN.email}', 'owner'), ('${keeper.email}', 'bookkeeper')`)
    sb.env.ADMIN_ROLES_ENFORCED = 'true'
    expect((await send('terms/preview', { version: 1, kind: 'amendment', ...rent }, keeper)).status).toBe(403)
    expect((await send('terms', { version: 1, kind: 'amendment', ...rent }, keeper)).status).toBe(403)
  })
})

it('0061 can be applied again', async () => {
  await sb.pg.exec(readMigrations().find((m) => m.name.startsWith('0061_'))!.sql)
})
