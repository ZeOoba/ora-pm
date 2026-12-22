import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type FunctionComponent } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ReactQuery from '@tanstack/react-query'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }))
vi.mock('../../src/portal/lib/supabase-portal', () => ({ portalSupabase: { auth: { getSession: vi.fn() } } }))
const results = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', async (orig) => ({
  ...(await orig<typeof ReactQuery>()),
  useQuery: (opts: { queryKey: unknown[] }) => results.current[opts.queryKey.slice(0, 2).join(':')] ?? { isPending: true, isLoading: true, isError: false, error: null, data: undefined, refetch: vi.fn() },
}))

import { WorkOrdersPage } from '../../src/pages/work-orders/WorkOrdersPage'
import { centsInput, describeEvent, needsReason, photoMeta, type WoEvent } from '../../src/pages/work-orders/labels'
import { PortalRequests } from '../../src/portal/pages/PortalRequests'

const ok = (data: unknown) => ({ isPending: false, isLoading: false, isError: false, error: null, data: { data }, refetch: vi.fn() })
const render = (page: FunctionComponent, path: string) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, { initialEntries: [path] }, createElement(page))))
const order = {
  id: 'w1', number: 7, title: 'Leaking sink', description: 'Water', category: 'plumbing', urgency: 'urgent', status: 'done', complete_by: '2026-12-20T00:00:00Z', respond_by: null, created_at: '2026-12-01T00:00:00Z',
  cost_cents: 12345, assignee: null, response_overdue: false, completion_overdue: false, approval_needed_cents: 12345, vendor_warnings: [], properties: { name: 'Sample Park' }, units: { suite: '100' },
  tenants: { name: 'Tenant One' }, vendors: { name: 'Sample Plumbing' }, access_notes: null, opened_by_kind: 'tenant', opened_by: 'Tenant One', tenant_id: 't', lease_id: 'l', tenant_visible: true, vendor_id: 'v',
  scheduled_start: null, estimate_cents: null, approved_cents: null, approved_by: null, payer: 'tenant', payer_reason: null, version: 3, responded_late: false, completed_late: false,
}
const detail = {
  work_order: order, allowed_moves: ['in_progress', 'closed'], approval_limit_cents: 10000, events: [], photos: [], costs: [], charges: [], next_charge_attempt: 1, charge_exceeds_cost: false,
  leases: [{ id: 'l', status: 'active', end_date: '2030-12-31', tenants: { name: 'Tenant One' }, units: { suite: '100' } }], payer_suggestion: { suggestion: 'ask', reason: '', clauses: [] }, drafts: { vendor: 'V', tenant: 'T' },
}

describe('Work orders pages', () => {
  it('shows the next steps, the approval button and a charge prefilled with the cost', () => {
    results.current = { 'work-orders:detail': ok(detail) }
    const html = render(WorkOrdersPage, '/work-orders?id=w1')
    for (const s of ['7. Leaking sink', 'Reopen', 'Approve $123.45', 'value="123.45"', 'Charge the tenant', 'Nothing is sent from here']) expect(html).toContain(s)
  })
  it('charges the request\'s own lease by default when the tenant has several', () => {
    const l = detail.leases[0]
    results.current = { 'work-orders:detail': ok({ ...detail, leases: [{ ...l, id: 'longer', end_date: '2040-12-31' }, l] }) }
    expect(render(WorkOrdersPage, '/work-orders?id=w1')).toMatch(/<option value="l" selected/)
    results.current = { 'work-orders:detail': ok({ ...detail, work_order: { ...order, lease_id: null, tenant_id: null }, leases: [{ ...l, id: 'x' }, { ...l, id: 'y' }] }) }
    expect(render(WorkOrdersPage, '/work-orders?id=w1')).toMatch(/<option value="" selected/)
  })
  it('hides the charge form until the tenant is set to pay', () => {
    results.current = { 'work-orders:detail': ok({ ...detail, work_order: { ...order, payer: 'landlord' } }) }
    const html = render(WorkOrdersPage, '/work-orders?id=w1')
    expect(html).toContain('Set who pays'); expect(html).not.toContain('id="wh-amount"')
  })
  it('renders each view while loading', () => {
    results.current = {}
    for (const v of ['', '?view=new', '?view=schedules', '?view=settings']) expect(render(WorkOrdersPage, `/work-orders${v}`)).toContain('ork order')
  })
  it('tells the tenant what to do with an empty list', () => {
    results.current = { 'portal-requests:': ok([]), 'portal-requests': ok([]) }
    expect(render(PortalRequests, '/portal/requests')).toContain('You have no requests')
  })
})

describe('labels', () => {
  const e = (x: Partial<WoEvent>): WoEvent => ({ id: '1', at: '', actor: 'a', actor_kind: 'admin', kind: 'note', from_status: null, to_status: null, note: null, details: null, visible_to_tenant: false, ...x })
  it('describes history in words', () => {
    expect(describeEvent(e({ kind: 'status', to_status: 'new' }))).toBe('Request opened')
    expect(describeEvent(e({ kind: 'approval', details: { to_cents: 50001 } }))).toBe('Approved up to $500.01')
    expect(describeEvent(e({ kind: 'assigned', details: { vendor: 'Sample Plumbing' } }))).toBe('Given to Sample Plumbing')
  })
  it('writes cents exactly and asks for a reason on cancel and reopen', () => {
    expect([centsInput(1), centsInput(12345), centsInput(100)]).toEqual(['0.01', '123.45', '1.00'])
    expect([needsReason('new', 'cancelled'), needsReason('closed', 'in_progress'), needsReason('done', 'closed')]).toEqual([true, true, false])
  })
  it('keeps only image files', () => {
    expect(photoMeta([{ name: 'a.JPG', size: 3 }, { name: 'b.pdf', size: 3 }])).toEqual([{ file_name: 'a.JPG', content_type: 'image/jpeg', size_bytes: 3 }])
  })
})
