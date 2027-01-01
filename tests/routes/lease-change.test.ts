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
const concessionIds = async () => (await q<{ id: string }>('SELECT id FROM lease_concessions WHERE superseded_at IS NULL')).map((r) => r.id)
const send = (path: string, body: object, admin = TEST_ADMIN) => sb.request(`/api/leases/${id}/${path}`, { body, admin })
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error
async function preview(body: object): Promise<Preview> {
  const r = await send('terms/preview', body)
  const json = await r.json() as { data: Preview; error?: string }
  expect({ status: r.status, error: json.error }).toEqual({ status: 200, error: undefined })
  return json.data
}
async function change(fields: object) {
  const body = { version: await version(), kind: 'amendment', concession_ids: await concessionIds(), ...fields }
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

describe('free rent', () => {
  const free = (period_start: string, period_end: string) => ({ free_rent: { add: [{ period_start, period_end }], remove: [] } })
  const active = () => q<{ id: string; period_start: string }>(`SELECT id, charge_type, period_start::text, period_end::text, kind, value, source FROM lease_concessions WHERE superseded_at IS NULL ORDER BY period_start`)
  it('bills CAM and no rent for the free month, the full amount after it, and the lease page shows it', async () => {
    const p = await change(free('2027-05-01', '2027-05-31'))
    expect(p.upcoming).toEqual([{ period: '2027-04', before: 1100, after: 1100 }, { period: '2027-05', before: 1100, after: 100 }, { period: '2027-06', before: 1100, after: 1100 }])
    expect([await bill('2027-04'), await bill('2027-05'), await bill('2027-06')]).toEqual([{ rent: 1000, cam_estimate: 100 }, { cam_estimate: 100 }, { rent: 1000, cam_estimate: 100 }])
    expect(await active()).toMatchObject([{ charge_type: 'rent', period_start: '2027-05-01', period_end: '2027-05-31', kind: 'full_waiver', value: null, source: 'manual' }])
    const lease = await (await sb.request(`/api/leases/${id}`, { admin: TEST_ADMIN })).json() as { data: { lease_concessions: unknown[] } }
    expect(lease.data.lease_concessions).toHaveLength(1)
  })
  it('can be undone, keeps its dates in step, and leaves a history with a name on it', async () => {
    await change(free('2027-05-01', '2027-05-31'))
    await change(free('2028-05-01', '2028-05-31'))
    const ends = () => q(`SELECT critical_date::text AS d, description FROM lease_critical_dates WHERE kind = 'concession_end' ORDER BY 1`)
    expect(await ends()).toEqual([{ d: '2027-05-31', description: 'Concession ends: Free rent' }, { d: '2028-05-31', description: 'Concession ends: Free rent' }])
    await change({ kind: 'correction', free_rent: { add: [], remove: [(await active())[0].id] } })
    expect(await ends()).toEqual([{ d: '2028-05-31', description: 'Concession ends: Free rent' }])
    expect(await bill('2027-05')).toEqual({ rent: 1000, cam_estimate: 100 })
    expect(await q('SELECT id FROM lease_concessions')).toHaveLength(2)
    expect(await q(`SELECT action, actor, label, parent_id::text AS parent FROM record_changes WHERE table_name = 'lease_concessions' ORDER BY id`)).toEqual(
      ['insert', 'insert', 'update'].map((action) => ({ action, actor: TEST_ADMIN.email, label: 'Acme Sample, suite A', parent: id })))
    const [a] = await q<{ changes: { what_changed: string; free_rent: unknown } }>('SELECT changes FROM lease_amendments ORDER BY effective_date')
    expect(a.changes).toMatchObject({ what_changed: 'Base rent free from May 1, 2027 to May 31, 2027', free_rent: { added: [{ period_start: '2027-05-01', period_end: '2027-05-31' }], removed: [] } })
  })
  it('a form opened before someone else saved a later rent is refused, though the lease version is the same', async () => {
    const opened = { version: await version(), rent_ids: [] }
    await change({ rent_steps: [{ effective_start: '2028-01-01', base_rent_monthly: 1500 }] })
    expect(await version()).toBe(opened.version)
    const late = { ...opened, kind: 'amendment', rent_steps: [{ effective_start: '2027-06-01', base_rent_monthly: 1100 }] }
    expect(await errorOf(await send('terms/preview', late))).toMatch(/rent schedule changed/)
  })
  it('of two identical saves at once, one wins', async () => {
    await change({ rent_steps: [{ effective_start: '2027-05-01', base_rent_monthly: 1500 }] })
    const body = { version: await version(), kind: 'amendment', concession_ids: [], ...free('2027-06-01', '2027-06-30') }
    const { review_id } = await preview(body)
    const both = await Promise.all([1, 2].map(() => send('terms', { ...body, review_id })))
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await active()).toHaveLength(1)
  })
  it('a form opened before someone else saved free rent is refused, though the lease version is the same', async () => {
    const opened = { version: await version(), concession_ids: await concessionIds() }
    await change(free('2027-06-01', '2027-06-30'))
    const late = { ...opened, kind: 'amendment', ...free('2027-07-01', '2027-07-31') }
    expect(await errorOf(await send('terms/preview', late))).toMatch(/free rent on this lease changed/)
    expect(await errorOf(await send('terms/preview', { ...late, concession_ids: undefined }))).toMatch(/free rent on this lease changed/)
    expect(await active()).toHaveLength(1)
  })
  it('the database refuses a stale or unsafe plan by itself', async () => {
    await change(free('2027-05-01', '2027-05-31'))
    await sb.pg.exec(`INSERT INTO lease_concessions (lease_id, charge_type, period_start, period_end, kind, value, reason, source) SELECT id, 'all', '2027-08-01', '2027-08-31', 'pct', 0.5, 'Sample', 'manual' FROM leases`)
    const [mine, half] = (await active()).map((r) => r.id)
    const rents = (await q<{ id: string }>('SELECT id FROM lease_rent_schedule WHERE superseded_at IS NULL')).map((r) => r.id)
    const v = await version()
    const call = async (over: object) => {
      const r = await sb.client.rpc('change_lease_terms', { p: { lease_id: id, expected_version: v, expected_rent_ids: rents, expected_recurring_ids: [], expected_concession_ids: [half, mine], effective_date: '2027-04-01', end_date: '2029-12-31', supersede_rent: [], supersede_recurring: [],
        insert_rent: [], insert_recurring: [], supersede_concessions: [], insert_concessions: [], base_rent_today: 1000, cam_today: 100, kind: 'correction', what_changed: 'x', ...over } })
      return r.error?.message ?? (r.data as { outcome: string }).outcome
    }
    const add = (period_start: string, period_end: string) => ({ insert_concessions: [{ period_start, period_end }] })
    expect(await call({ expected_concession_ids: [mine] })).toBe('stale')
    expect(await call({ expected_concession_ids: null, ...add('2027-07-01', '2027-07-31') })).toMatch(/required field/)
    expect(await call({ supersede_concessions: [half] })).toMatch(/not active free rent/)
    expect(await call({ supersede_concessions: [TEST_ADMIN.id] })).toMatch(/not active free rent/)
    expect(await call(add('2027-08-15', '2027-09-14'))).toMatch(/already free or reduced/)
    expect(await call(add('2027-05-31', '2027-06-30'))).toMatch(/already free or reduced/)
    expect(await call(add('2029-12-01', '2030-01-31'))).toMatch(/out of range/)
    expect(await call(add('2027-03-01', '2027-03-31'))).toMatch(/out of range/)
    expect(await call({ insert_concessions: {} })).toMatch(/required field/)
    expect(await active()).toHaveLength(2)
    // The code before this migration sends none of the three keys.
    expect(await call({ expected_concession_ids: undefined, supersede_concessions: undefined, insert_concessions: undefined })).toBe('changed_terms')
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

it('0062 can be applied again, and replaying 0059 to 0062 leaves it in force', async () => {
  const sql = (n: string) => readMigrations().find((m) => m.name.startsWith(`${n}_`))!.sql
  await sb.pg.exec(sql('0062'))
  for (const n of ['0059', '0060', '0061', '0062']) await sb.pg.exec(sql(n))
  await change({ free_rent: { add: [{ period_start: '2027-05-01', period_end: '2027-05-31' }], remove: [] } })
  expect(await q(`SELECT label FROM record_changes WHERE table_name = 'lease_concessions'`)).toEqual([{ label: 'Acme Sample, suite A' }])
})
