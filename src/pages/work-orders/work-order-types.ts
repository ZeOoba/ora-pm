import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import type { Payer, PayerSuggestion, Urgency, WoCategory, WoStatus } from '../../../server/lib/work-orders'
import type { WoEvent } from './labels'

export type WorkOrderRow = {
  id: string; number: number; title: string; category: WoCategory; urgency: Urgency; status: WoStatus; complete_by: string; created_at: string
  cost_cents: number; assignee: string | null
  response_overdue: boolean; completion_overdue: boolean; approval_needed_cents: number | null; vendor_warnings: string[]
  properties: { name: string } | null; units: { suite: string } | null; tenants: { name: string } | null; vendors: { name: string } | null
}
export type WorkOrder = WorkOrderRow & {
  description: string; access_notes: string | null; opened_by_kind: 'admin' | 'tenant' | 'system'; opened_by: string; tenant_id: string | null; lease_id: string | null
  tenant_visible: boolean; vendor_id: string | null; scheduled_start: string | null; estimate_cents: number | null
  approved_cents: number | null; approved_by: string | null; payer: Payer; payer_reason: string | null; respond_by: string | null; version: number
  responded_late: boolean; completed_late: boolean
}
export type WoCost = {
  id: string; cost_date: string; amount_cents: number; invoice_number: string | null; description: string; bill_id: string | null
  voided_at: string | null; void_reason: string | null; vendors: { name: string } | null
}
export type WoCharge = {
  id: string; charge_id: string; amount_cents: number; created_by: string
  charges: { due_date: string; description: string | null; voided_at: string | null; void_reason: string | null } | null
}
export type WoDetail = {
  work_order: WorkOrder; allowed_moves: WoStatus[]; approval_limit_cents: number | null; events: WoEvent[]
  photos: { id: string; file_name: string; caption: string | null; added_by: string }[]
  costs: WoCost[]; charges: WoCharge[]; next_charge_attempt: number; charge_exceeds_cost: boolean
  leases: { id: string; status: string; end_date: string; tenants: { name: string } | null; units: { suite: string } | null }[]
  payer_suggestion: PayerSuggestion; drafts: { vendor: string; tenant: string | null }
}
export type WoOptions = {
  properties: { id: string; name: string }[]
  units: { id: string; property_id: string; suite: string }[]
  leases: { id: string; unit_id: string; tenant_id: string; tenants: { name: string } | null }[]
  vendors: { id: string; name: string; trade: string | null; warnings: string[] }[]
}
export const useWoOptions = () => useQuery({ queryKey: ['work-orders', 'options'], queryFn: () => api.get<{ data: WoOptions }>('/work-orders/options') })
export const byName = <T extends { name: string }>(rows: T[]) => [...rows].sort((a, b) => a.name.localeCompare(b.name))

export type Schedule = {
  id: string; title: string; description: string; category: WoCategory; urgency: Urgency; vendor_id: string | null; estimate_cents: number | null
  every_n: number; every_unit: 'week' | 'month' | 'year'; first_due_on: string; ends_on: string | null; lead_days: number; is_active: boolean; next_due_on: string | null
  properties: { name: string } | null; units: { suite: string } | null; vendors: { name: string } | null
}
export const cadence = (s: Pick<Schedule, 'every_n' | 'every_unit'>) => (s.every_n === 1 ? `Every ${s.every_unit}` : `Every ${s.every_n} ${s.every_unit}s`)

/** What needs someone's attention on a work order, most pressing first. */
export function rowFlags(w: WorkOrderRow): { label: string; tone: 'danger' | 'warning' }[] {
  const over = ['done', 'closed', 'cancelled'].includes(w.status)
  return [
    ...(w.response_overdue ? [{ label: 'Reply overdue', tone: 'danger' as const }] : []),
    ...(w.completion_overdue ? [{ label: 'Work overdue', tone: 'danger' as const }] : []),
    ...(w.approval_needed_cents !== null && w.status !== 'cancelled' ? [{ label: 'Needs approval', tone: 'warning' as const }] : []),
    ...(w.vendor_warnings.length && !over ? [{ label: 'Vendor papers', tone: 'warning' as const }] : []),
  ]
}
