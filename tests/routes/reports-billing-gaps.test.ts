// GET /api/reports/billing-gaps: reads every page of every table, and is a 500 when any read fails.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createApp } from '../../server/index'
import { pgTable, type Row } from '../fixtures/pg-table'

const mockFrom = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: mockFrom }) }))
vi.mock('../../server/middleware/admin-auth', () => ({
  adminAuthMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
}))

const app = createApp()
const TABLES = ['leases', 'lease_rent_schedule', 'lease_recurring_charges', 'lease_concessions', 'charges', 'balance_forwards'] as const
const lease = (id: string, over: Row = {}): Row => ({
  id, status: 'active', unit_id: `u-${id}`, created_at: '2025-01-01T12:00:00Z', start_date: '2025-01-01', end_date: '2028-12-31', base_rent_monthly: 1000, cam_estimate_monthly: 0,
  tenants: { name: id }, units: { suite: '1', properties: { name: 'P' } }, ...over,
})
const charge = (n: number, leaseId: string, month: string): Row =>
  ({ id: `c${String(n).padStart(6, '0')}`, lease_id: leaseId, type: 'rent', amount: 1000, idempotency_key: `auto:${leaseId}:${month}-01:rent`, period_start: `${month}-01`, voided_at: null })
const MONTHS = ['2026-12', '2026-11', '2026-10', '2026-09']

function wire(rows: Partial<Record<(typeof TABLES)[number], Row[]>>, failing?: string) {
  const t = Object.fromEntries(TABLES.map((n) => [n, pgTable(rows[n] ?? [], failing === n ? { error: { message: 'boom secret' } } : {})]))
  mockFrom.mockImplementation((n: string) => t[n])
}
const get = () => app.request('/api/reports/billing-gaps', { headers: { Authorization: 'Bearer t' } }, { SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: 'test' })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T15:00:00Z') })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('GET /api/reports/billing-gaps', () => {
  it('finds the one unbilled month among more charges than one page holds', async () => {
    const ids = Array.from({ length: 300 }, (_, i) => `L${String(i).padStart(4, '0')}`)
    let n = 0
    const charges = ids.flatMap((id) => MONTHS.map((m) => charge(n++, id, m)))
    const missing = charges.pop()! // 1,199 rows: two pages
    wire({ leases: ids.map((id) => lease(id)), charges })
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json() as { gaps: { lease_id: string; period: string }[] }
    expect(body.gaps).toHaveLength(1)
    expect(body.gaps[0]).toMatchObject({ lease_id: missing.lease_id, period: '2026-09', amount: 1000 })
  })

  it('includes a lease closed out inside the window and leaves out one that ended before it', async () => {
    wire({
      leases: [lease('A'), lease('B', { status: 'expired', end_date: '2026-10-31' }), lease('C', { status: 'terminated', end_date: '2026-05-31' })],
      charges: MONTHS.map((m, i) => charge(i, 'A', m)),
    })
    const body = await (await get()).json() as { gaps: { lease_id: string; period: string }[] }
    expect(body.gaps.map((g) => `${g.lease_id}:${g.period}`).sort()).toEqual(['B:2026-10']) // one row for both of its months
  })

  it.each(TABLES)('is a 500, with no partial report, when %s cannot be read', async (table) => {
    wire({ leases: [lease('A')] }, table)
    const res = await get()
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })
})
