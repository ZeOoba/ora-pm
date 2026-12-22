import { formatCurrency } from '../../lib/format'
import type { Tone } from '../../components/ui/badge-tone'
import type { Payer, Urgency, WoCategory, WoStatus } from '../../../server/lib/work-orders'

export const STATUS_LABEL: Record<WoStatus, string> = {
  new: 'New', triaged: 'Reviewed', assigned: 'Assigned', scheduled: 'Scheduled', in_progress: 'In progress', done: 'Done', closed: 'Closed', cancelled: 'Cancelled',
}
export const STATUS_TONE: Record<WoStatus, Tone> = {
  new: 'warning', triaged: 'pending', assigned: 'info', scheduled: 'info', in_progress: 'info', done: 'active', closed: 'neutral', cancelled: 'neutral',
}
export const URGENCY_LABEL: Record<Urgency, string> = { emergency: 'Emergency', urgent: 'Urgent', routine: 'Routine', low: 'Low' }
export const URGENCY_TONE: Record<Urgency, Tone> = { emergency: 'danger', urgent: 'warning', routine: 'neutral', low: 'neutral' }
export const CATEGORY_LABEL: Record<WoCategory, string> = {
  hvac: 'Heating and cooling', plumbing: 'Plumbing', electrical: 'Electrical', roof: 'Roof', doors_docks: 'Doors and docks', structure: 'Structure',
  parking_grounds: 'Parking and grounds', life_safety: 'Fire and life safety', pest: 'Pests', cleaning: 'Cleaning', other: 'Other',
}
export const PAYER_LABEL: Record<Payer, string> = { undecided: 'Not decided', landlord: 'Landlord', tenant: 'Tenant', shared: 'Shared' }

/** The button that moves a work order from one status to another. */
export function moveLabel(from: WoStatus, to: WoStatus): string {
  if (to === 'cancelled') return 'Cancel work order'
  if (from === 'done' || from === 'closed' || from === 'cancelled') return to === 'closed' ? 'Close' : 'Reopen'
  if (from === 'scheduled' && to === 'assigned') return 'Take visit off the calendar'
  if (from === 'assigned' && to === 'triaged') return 'Back to reviewed'
  if (from === 'in_progress' && to === 'scheduled') return 'Schedule a return visit'
  return { new: 'New', triaged: 'Mark reviewed', assigned: 'Assign', scheduled: 'Schedule a visit', in_progress: 'Start work', done: 'Mark done', closed: 'Close' }[to]
}
/** Cancelling and reopening need a reason (the database insists). */
export const needsReason = (from: WoStatus, to: WoStatus) => to === 'cancelled' || (['done', 'closed', 'cancelled'].includes(from) && to !== 'closed')

export const dollars = (cents: number) => formatCurrency(cents / 100)
/** Cents as the plain "123.45" the money fields take. */
export const centsInput = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
export const moment = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'
/** Today in US Central, the ledger's day, as YYYY-MM-DD. */
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

export type PhotoMeta = { file_name: string; content_type: string; size_bytes: number }
const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp' }
/** What the chosen photos are. The files themselves are not uploaded. */
export function photoMeta(files: { name: string; size: number }[]): PhotoMeta[] {
  return files.flatMap((f) => {
    const type = TYPES[f.name.split('.').pop()?.toLowerCase() ?? '']
    return type && f.size > 0 ? [{ file_name: f.name.slice(-200), content_type: type, size_bytes: f.size }] : []
  }).slice(0, 10)
}

export type WoEvent = {
  id: string; at: string; actor_kind: 'admin' | 'tenant' | 'system'; actor: string; kind: string
  from_status: WoStatus | null; to_status: WoStatus | null; note: string | null; details: Record<string, unknown> | null; visible_to_tenant: boolean
}
/** One line of history in plain words. */
export function describeEvent(e: WoEvent): string {
  const d = e.details ?? {}
  const cents = (k: string) => (typeof d[k] === 'number' ? dollars(d[k] as number) : 'none')
  const str = (k: string) => (typeof d[k] === 'string' && d[k] ? (d[k] as string) : null)
  const who = str('vendor') ?? str('assignee')
  const reason = str('reason')
  switch (e.kind) {
    case 'status': return e.from_status && e.to_status ? `${STATUS_LABEL[e.from_status]} → ${STATUS_LABEL[e.to_status]}` : 'Request opened'
    case 'note': return e.note ?? ''
    case 'assigned': return who ? `Given to ${who}` : 'Nobody assigned'
    case 'scheduled': return str('start') ? `Visit set for ${moment(str('start'))}` : 'Visit removed'
    case 'estimate': return `Estimate changed from ${cents('from_cents')} to ${cents('to_cents')}`
    case 'approval': return d.to_cents == null ? 'Approval removed' : `Approved up to ${cents('to_cents')}`
    case 'urgency': return `Urgency changed from ${URGENCY_LABEL[d.from as Urgency]} to ${URGENCY_LABEL[d.to as Urgency]}`
    case 'category': return `Type changed from ${CATEGORY_LABEL[d.from as WoCategory]} to ${CATEGORY_LABEL[d.to as WoCategory]}`
    case 'payer': return `Who pays: ${PAYER_LABEL[d.to as Payer]}${reason ? ` (${reason})` : ''}`
    case 'sharing': return d.shared_with_tenant ? 'Shared with the tenant' : 'No longer shared with the tenant'
    case 'cost': return `Cost of ${cents('amount_cents')}: ${str('action') ?? 'changed'}${reason ? ` (${reason})` : ''}`
    case 'charge': return d.action === 'voided' ? `Tenant charge voided (${reason ?? ''})` : `Tenant charged ${cents('amount_cents')}`
    default: return e.kind
  }
}
