// A lease the papers call ended: history, not a tenant. Invented data.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { LEASES, leaseKey, monthEnd, monthStart, NEXT, paperFiles, PROPERTIES, seedApp, tenantName, uid, upload, type Files } from '../fixtures/company-data'
import type { Preview } from '../../src/pages/company-data/company-data-helpers'
import type { Decisions } from '../../server/lib/company-data/groups'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ CONFIDENTIAL_TERMS: 'zzyzx quarry' }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); await seedApp(sb) })

const send = async (path: string, body: object) => { const r = await sb.request(`/api/company-data/${path}`, { body }); return { status: r.status, body: await r.json() as { data: Preview; error?: string } } }
const preview = async (files: Files, decisions: Decisions = {}) => { const r = await send('preview', { files: upload(files), decisions }); expect(r.body.error).toBeUndefined(); return r.body.data }
const load = async (files: Files, decisions: Decisions = {}) => { const p = await preview(files, decisions); const r = await send('load', { files: upload(files), decisions, plan_hash: p.plan_hash }); expect([r.status, r.body.error]).toEqual([200, undefined]); return r.body.data }
const rows = async <T = Record<string, unknown>>(sql: string) => (await sb.pg.query<T>(sql)).rows
const find = (p: Preview, kind: string, title: string) => { const r = p.records.find((x) => x.kind === kind && x.title.includes(title)); if (!r) throw new Error(`no ${kind} ${title}`); return r }
const lease = (p: Preview, n: number) => find(p, 'lease', tenantName(n))
const only = (...keep: number[]): Files => {
  const f = paperFiles()
  const props = new Set(keep.map((n) => PROPERTIES[LEASES[n].property].paper))
  return { ...f, companies: [], properties: f.properties.filter((p) => props.has(p.property as string)), units: f.units.filter((_, i) => keep.includes(i)), tenants: f.tenants.filter((_, i) => keep.includes(i)), leases: f.leases.filter((_, i) => keep.includes(i)), vendors: [], loans: [], insurance: [], property_tax: [] }
}

const field = (p: Preview, n: number, name: string) => lease(p, n).fields.find((x) => x.field === name)
const endedFile = (n: number, over: Record<string, string> = {}) => { const f = only(n); Object.assign(f.leases[0], { end: monthEnd(-2), status: 'ended', ...over }); return f }
const FRESH = LEASES.findIndex((l) => l.property >= 14) // a property the app does not have yet
const stored = () => rows<{ id: string; status: string; e: string; unit: string }>(`SELECT l.id, l.status, l.end_date::text e, u.status unit FROM leases l JOIN units u ON u.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id WHERE upper(t.name) LIKE upper('${tenantName(FRESH)}%')`)
const nextBill = async () => {
  vi.useFakeTimers({ now: new Date(`${NEXT}T17:40:00Z`), toFake: ['Date'] })
  const r = await sb.request(`/api/cron/monthly-billing?year=${NEXT.slice(0, 4)}&month=${Number(NEXT.slice(5, 7))}&dryRun=1`, { method: 'POST', admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}` } })
  vi.useRealTimers()
  const b = await r.json() as { leases: { lease_id: string }[] }
  expect(b.leases.length).toBeGreaterThan(10)
  return b.leases.map((l) => l.lease_id)
}

describe('a lease the file calls ended, with an end date in the past', () => {
  it.each(['ended', 'Expired', 'terminated'])('%s: loads as expired, leaves its unit vacant, and bills and reminds nobody', async (status) => {
    const f = endedFile(FRESH, { status })
    f.options = [{ lease_key: leaseKey(FRESH), kind: 'renewal', notice_by: monthStart(1), terms: 'One term of three years' }]
    expect(lease(await preview(f), FRESH)).toMatchObject({ loads: true, ask: false, choices: [], bill: { after: 0 } })
    await load(f)
    const [l] = await stored()
    expect(l).toMatchObject({ status: 'expired', e: monthEnd(-2), unit: 'vacant' })
    expect(await nextBill()).not.toContain(l.id)
    expect(await rows(`SELECT id FROM renewals WHERE lease_id = '${l.id}'`)).toEqual([])
    expect(await rows(`SELECT id FROM lease_critical_dates WHERE lease_id = '${l.id}' AND kind = 'expiration'`)).toEqual([])
    expect(await rows(`SELECT 1 FROM critical_dates WHERE lease_id = '${l.id}'`)).toEqual([])
    expect(await rows(`SELECT event_type, effective_date::text d FROM lease_move_events WHERE lease_id = '${l.id}' ORDER BY 1`)).toEqual([{ event_type: 'move_in', d: LEASES[FRESH].start }, { event_type: 'move_out', d: monthEnd(-2) }])
  })
  it('is the same lease the next time, not one to ask about', async () => {
    await load(endedFile(FRESH))
    const p = await preview(endedFile(FRESH))
    expect(lease(p, FRESH)).toMatchObject({ status: 'same', ask: false })
    expect(p.writes).toBe(0)
  })
  it.each(['before', 'after'])('listed %s the tenant who followed: that tenant is active and holds the unit', async (order) => {
    const f = endedFile(FRESH)
    f.tenants.push({ ...f.tenants[0], tenant: 'Next Door Pottery', email: '' })
    f.leases.push({ ...f.leases[0], lease_key: 'later', tenant: 'Next Door Pottery', start: monthStart(-1), end: monthEnd(30), status: 'active' })
    if (order === 'after') f.leases.reverse()
    await load(f)
    expect((await stored())[0]).toMatchObject({ status: 'expired', unit: 'occupied' })
    expect(await rows(`SELECT l.status FROM leases l JOIN tenants t ON t.id = l.tenant_id WHERE t.name = 'Next Door Pottery'`)).toEqual([{ status: 'active' }])
    expect((await preview(f)).writes).toBe(0)
  })
  it('is added beside the lease the app already has after it, which does not change', async () => {
    const f = only(5)
    f.tenants.push({ ...f.tenants[0], tenant: 'Next Door Pottery', email: '' })
    f.leases.push({ ...f.leases[0], lease_key: 'earlier', tenant: 'Next Door Pottery', start: monthStart(-60), end: monthEnd(-40), status: 'ended' })
    await load(only(5))
    await load(f)
    expect(await rows(`SELECT l.status, u.status unit FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.id = '${uid(3, 5)}' ORDER BY l.start_date`)).toEqual([{ status: 'expired', unit: 'occupied' }, { status: 'active', unit: 'occupied' }])
  })
  it('a holdover is still not one of these', async () => {
    await load(endedFile(FRESH, { status: 'holdover' }))
    expect((await stored())[0]).toMatchObject({ status: 'active', unit: 'occupied' })
  })
  it('called ended with an end date still to come: a person says before it bills', async () => {
    const p = await preview(endedFile(FRESH, { end: monthEnd(20) }))
    expect(lease(p, FRESH)).toMatchObject({ loads: false, ask: true, problems: [expect.stringMatching(/ended.*put the day it ended/i)] })
  })
})

describe('a lease the app has as active and the file calls ended', () => {
  const now = () => rows(`SELECT l.status, l.end_date::text e, u.status unit FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = '${uid(5, 0)}'`)
  it('is a question with its effect, and nothing changes until a person answers', async () => {
    const f = endedFile(0)
    const p = await preview(f)
    expect(field(p, 0, 'status')).toMatchObject({ app: 'Active', file: 'Ended', status: 'different', use: 'keep', blocked: null, note: expect.stringMatching(/billing stops.*vacant/i) })
    expect(lease(p, 0)).toMatchObject({ status: 'different', loads: false, bill: { before: 180000, after: 180000 } })
    await load({ ...f, vendors: [{ vendor: 'Other Roofing', trade: 'Roofing' }] })
    expect(await now()).toEqual([{ status: 'active', e: LEASES[0].end, unit: 'occupied' }])
  })
  it('answered yes: it ends on the file’s day, the unit is vacant, posted charges stay', async () => {
    const f = endedFile(0)
    const d: Decisions = { [lease(await preview(f), 0).key]: { fields: { status: 'file' } } }
    const charges = await rows(`SELECT * FROM charges WHERE lease_id = '${uid(5, 0)}' ORDER BY id`)
    const p = await preview(f, d)
    expect(lease(p, 0)).toMatchObject({ loads: true, bill: { before: 180000, after: 0 } })
    expect([field(p, 0, 'status')!.use, field(p, 0, 'end_date')!.use]).toEqual(['file', 'file'])
    await load(f, d)
    expect(await now()).toEqual([{ status: 'expired', e: monthEnd(-2), unit: 'vacant' }])
    expect(await nextBill()).not.toContain(uid(5, 0))
    expect(await rows(`SELECT * FROM charges WHERE lease_id = '${uid(5, 0)}' ORDER BY id`)).toEqual(charges)
    expect((await preview(f)).writes).toBe(0)
  })
  it('with the next tenant in the same file: both go in at once', async () => {
    const f = endedFile(0)
    f.tenants.push({ ...f.tenants[0], tenant: 'Next Door Pottery', email: '' })
    f.leases.unshift({ ...f.leases[0], lease_key: 'later', tenant: 'Next Door Pottery', start: monthStart(-1), end: monthEnd(30), status: 'active' })
    await load(f, { [lease(await preview(f), 0).key]: { fields: { status: 'file' } } })
    expect(await rows(`SELECT l.status FROM leases l WHERE unit_id = '${uid(3, 0)}' ORDER BY start_date`)).toEqual([{ status: 'expired' }, { status: 'active' }])
    expect(await rows(`SELECT status FROM units WHERE id = '${uid(3, 0)}'`)).toEqual([{ status: 'occupied' }])
  })
  it('a month-to-month lease that ended is not put up for renewal', async () => {
    await sb.pg.exec(`UPDATE leases SET end_date = '2099-12-31' WHERE id = '${uid(5, 0)}'`)
    const f = endedFile(0)
    await load(f, { [lease(await preview(f), 0).key]: { fields: { status: 'file' } } })
    expect(await now()).toEqual([{ status: 'expired', e: monthEnd(-2), unit: 'vacant' }])
    expect(await rows(`SELECT id FROM renewals WHERE lease_id = '${uid(5, 0)}'`)).toEqual([])
    expect(await rows(`SELECT id FROM lease_critical_dates WHERE lease_id = '${uid(5, 0)}'`)).toEqual([])
  })
  it.each(['first', 'last'])('an old term listed %s, ending the day the current one starts: only the current one is the app’s lease', async (order) => {
    await sb.pg.exec(`UPDATE leases SET start_date = '${monthStart(-1)}' WHERE id = '${uid(5, 0)}'`)
    const f = only(0)
    const current = f.leases[0]
    const old = { ...current, lease_key: 'old', end: monthStart(-1), status: 'ended' }
    current.start = monthStart(-1)
    f.leases = order === 'first' ? [old, current] : [current, old]
    const both = (await preview(f)).records.filter((x) => x.kind === 'lease')
    // Asked to end, it would have ended the tenant who is still there.
    expect(both.flatMap((r) => r.fields).filter((x) => x.field === 'status')).toEqual([])
    expect(both.find((r) => r.sources.length && r.fields.some((x) => x.field === 'start_date' && x.status === 'same'))).toMatchObject({ bill: { after: 180000 } })
  })
  it('a term that ended before the app’s lease starts cannot end that lease', async () => {
    await sb.pg.exec(`UPDATE leases SET start_date = '${monthStart(-1)}' WHERE id = '${uid(5, 0)}'`)
    const f = endedFile(0)
    const p = await preview(f, { [lease(await preview(f), 0).key]: { as: uid(5, 0), fields: { status: 'file' } } })
    expect(field(p, 0, 'status')).toMatchObject({ use: 'keep', blocked: 'It would end before it starts.' })
    expect(lease(p, 0).loads).toBe(false)
  })
  it('the database lets a load end a lease only after its last day, and set no other status', async () => {
    const call = async (id: string, row: object) => (await sb.pg.query<{ s: string }>('SELECT company_load_state() s').then(async ({ rows: [{ s }] }) => sb.pg.query('SELECT apply_company_load($1::jsonb)', [JSON.stringify({ state: s, loaded_by: 'x@example.com', plan_hash: 'a'.repeat(64), files: [], items: [], ops: [{ op: 'update', table: 'leases', id, row }] })]).then(() => 'ok', (e: Error) => e.message)))
    expect(await call(uid(5, 0), { status: 'expired' })).toMatch(/may not write leases.status/)
    expect(await call(uid(5, 0), { status: 'expired', end_date: monthEnd(3) })).toMatch(/may not write leases.status/)
    expect(await call(uid(5, 10), { status: 'terminated' })).toMatch(/may not write leases.status/)
    expect(await call(uid(5, 10), { status: 'expired' })).toBe('ok')
    expect(await call(uid(5, 10), { status: 'active' })).toMatch(/may not write leases.status/)
  })
})
