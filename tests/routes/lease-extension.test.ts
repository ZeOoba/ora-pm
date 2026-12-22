// POST /api/leases/:id/extension[/preview]: request checks, what reaches extend_lease(), and how refusals read.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createApp } from '../../server/index'

const mockFrom = vi.hoisted(() => vi.fn())
const mockRpc = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: mockFrom, rpc: mockRpc }) }))
vi.mock('../../server/middleware/admin-auth', () => ({
  adminAuthMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
}))
const env = { SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: 'test', CRON_SECRET: 'test', STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'wh' }
const app = createApp()
const ID = '11111111-1111-1111-1111-111111111111'
type Row = Record<string, unknown>
let lease: Row | null
let tables: Record<string, { data: Row[] | null; error: { message: string } | null }>

// Applies the filters, so dropping one in the route changes what the planner sees. A row without the column passes.
function chain(table: string) {
  const tests: ((r: Row) => boolean)[] = []
  const b: Record<string, unknown> = {}
  const on = (name: string, keep: (v: unknown, arg: unknown) => boolean) => {
    b[name] = (col: string, arg: unknown) => { tests.push((r) => !(col in r) || keep(r[col], arg)); return b }
  }
  on('eq', (v, a) => v === a); on('neq', (v, a) => v !== a); on('is', (v, a) => v === a)
  on('in', (v, a) => (a as unknown[]).includes(v)); on('gte', (v, a) => String(v) >= String(a))
  b.select = () => b
  b.order = () => b
  b.maybeSingle = async () => ({ data: lease, error: null })
  b.then = (resolve: (v: unknown) => void) => {
    const t = tables[table] ?? { data: [], error: null }
    resolve({ ...t, data: t.data && t.data.filter((r) => tests.every((f) => f(r))) })
  }
  return b
}
beforeEach(() => {
  vi.clearAllMocks()
  // NUMERIC columns can arrive as strings.
  lease = { id: ID, status: 'active', unit_id: 'u', start_date: '2022-01-01', end_date: '2030-12-31', base_rent_monthly: '1000.00', cam_estimate_monthly: '100.00' }
  tables = {}
  mockFrom.mockImplementation(chain)
  mockRpc.mockResolvedValue({ data: { outcome: 'extended', lease_id: ID }, error: null })
})
const body = { expected_end_date: '2030-12-31', new_end_date: '2032-12-31', rent_steps: [{ effective_start: '2031-01-01', base_rent_monthly: 1100 }] }
const post = (path: string, b: unknown, id = ID) =>
  app.request(`/api/leases/${id}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }, env)
/** Preview, then save exactly what was previewed. */
async function reviewAndSave(b: Row) {
  const { data } = (await (await post('extension/preview', b)).json()) as { data: { review_id: string } }
  return post('extension', { ...b, review_id: data.review_id })
}
const NO_REVIEW = '0'.repeat(64)
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error

describe('lease extension routes', () => {
  it('previews without writing', async () => {
    const r = await post('extension/preview', body)
    expect(r.status).toBe(200)
    expect(((await r.json()) as { data: { rent: unknown[] } }).data.rent).toEqual([{ effective_start: '2031-01-01', effective_end: '2032-12-31', base_rent_monthly: 1100 }])
    expect(mockRpc).not.toHaveBeenCalled()
  })
  it('saves the plan with everything the database needs to detect a change', async () => {
    tables.lease_rent_schedule = { data: [{ id: 'r1', effective_start: '2022-01-01', effective_end: '2030-12-31', base_rent_monthly: '1000.00', superseded_at: null }, { id: 'r0', effective_start: '2022-01-01', effective_end: '2030-12-31', base_rent_monthly: '1.00', superseded_at: '2025-01-01' }], error: null }
    const r = await reviewAndSave(body)
    expect(r.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledTimes(1)
    expect(mockRpc.mock.calls[0][0]).toBe('extend_lease')
    expect(mockRpc.mock.calls[0][1].p).toMatchObject({ lease_id: ID, expected_end_date: '2030-12-31', expected_base_rent: 1000, expected_cam: 100, expected_rent_ids: ['r1'], new_end_date: '2032-12-31', effective_date: '2031-01-01', supersede_rent: [] })
  })
  it('refuses bad input before reading anything', async () => {
    expect((await post('extension', { ...body, rent_steps: [] })).status).toBe(422)
    expect((await post('extension', { ...body, rent_steps: [{ effective_start: '2031-01-01', base_rent_monthly: 60000 }] })).status).toBe(422)
    expect((await post('extension', { ...body, status: 'active' })).status).toBe(422)
    expect((await post('extension', body, 'nope')).status).toBe(404)
    expect(mockFrom).not.toHaveBeenCalled()
  })
  it('passes the planner reason on, and never saves then', async () => {
    const r = await post('extension', { ...body, review_id: NO_REVIEW, new_end_date: '2030-01-01' })
    expect(r.status).toBe(409)
    expect(await errorOf(r)).toMatch(/after the current one/)
    tables.leases = { data: [{ id: 'x', status: 'pending', start_date: '2031-06-01', end_date: '2035-01-01', tenants: { name: 'Next Co' } }], error: null }
    expect(await errorOf(await post('extension/preview', body))).toMatch(/Next Co/)
    expect(mockRpc).not.toHaveBeenCalled()
  })
  it('404s an unknown lease and 500s a failed read', async () => {
    lease = null
    expect((await post('extension/preview', body)).status).toBe(404)
    lease = { id: ID, status: 'active', unit_id: 'u', start_date: '2022-01-01', end_date: '2030-12-31', base_rent_monthly: 1, cam_estimate_monthly: 0 }
    tables.lease_concessions = { data: null, error: { message: 'secret detail' } }
    const r = await post('extension', { ...body, review_id: NO_REVIEW })
    expect(r.status).toBe(500)
    expect(await errorOf(r)).not.toMatch(/secret/)
    expect(mockRpc).not.toHaveBeenCalled()
  })
  it.each([['changed', 409], ['not_active', 409], ['unit_occupied', 409], ['lease_not_found', 404], ['something_new', 500]])('maps %s to %i', async (outcome, status) => {
    mockRpc.mockResolvedValue({ data: { outcome }, error: null })
    expect((await reviewAndSave(body)).status).toBe(status)
  })
  it('refuses to save what was not reviewed', async () => {
    expect((await post('extension', body)).status).toBe(422)
    const { data } = (await (await post('extension/preview', body)).json()) as { data: { review_id: string } }
    lease = { ...lease, cam_estimate_monthly: '300.00' }
    const r = await post('extension', { ...body, review_id: data.review_id })
    expect(r.status).toBe(409)
    expect(await errorOf(r)).toMatch(/review it again/)
    lease = { ...lease, cam_estimate_monthly: '100.00' }
    // A concession added after the review, on a lease that can still bill: only the review check can refuse this.
    tables.lease_rent_schedule = { data: [{ id: 'r1', effective_start: '2022-01-01', effective_end: '2030-12-31', base_rent_monthly: '1000.00', superseded_at: null }], error: null }
    const second = (await (await post('extension/preview', body)).json()) as { data: { review_id: string } }
    tables.lease_concessions = { data: [{ charge_type: 'rent', period_start: '2025-01-01', period_end: '2025-01-31', kind: 'full_waiver', value: null, reason: 'Free', clause_ref: null, superseded_at: null }], error: null }
    expect(await errorOf(await post('extension', { ...body, review_id: second.data.review_id }))).toMatch(/review it again/)
    tables = {}
    const other = { ...body, rent_steps: [{ effective_start: '2031-01-01', base_rent_monthly: 1200 }] }
    expect((await post('extension', { ...other, review_id: data.review_id })).status).toBe(409)
    expect(mockRpc).not.toHaveBeenCalled()
  })
  it('ignores this lease, closed leases and replaced CPI rules, and reports CPI increases never entered', async () => {
    tables.leases = { data: [{ id: ID, status: 'active', start_date: '2022-01-01', end_date: '2030-12-31' }, { id: 'old', status: 'terminated', start_date: '2020-01-01', end_date: '2040-01-01' }], error: null }
    const rule = { kind: 'cpi', first_adjustment_date: '2030-07-01', cadence_months: 12, applies_until: '2030-12-31', superseded_at: null, created_at: '2022-01-01T12:00:00Z' }
    tables.lease_escalation_rules = { data: [rule, { ...rule, first_adjustment_date: '2030-08-01', superseded_at: '2025-01-01' }, { ...rule, first_adjustment_date: '2030-09-01', kind: 'fixed_pct' }], error: null }
    const r = await post('extension/preview', body)
    expect(r.status).toBe(200)
    const { data } = (await r.json()) as { data: { warnings: string[] } }
    expect(data.warnings).toHaveLength(2)
    expect(data.warnings[0]).toMatch(/reminder for Jul 1, 2030,/)
    expect(data.warnings[1]).toMatch(/stops Dec 31, 2030/)
  })
})
