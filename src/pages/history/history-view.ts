import { formatCurrency, formatDate } from '../../lib/format'

export type RecordChange = {
  id: number
  changed_at: string
  /** Null when no signed-in admin made it: a scheduled job, the tenant portal or work in the database. */
  actor: string | null
  table_name: string
  record_id: string
  action: 'insert' | 'update' | 'delete'
  label: string
  changes: Record<string, { from: unknown; to: unknown }>
}

export const KIND: Record<string, string> = {
  properties: 'Property', units: 'Unit', tenants: 'Tenant', leases: 'Lease',
  lease_rent_schedule: 'Rent step', lease_recurring_charges: 'Recurring charge', lease_concessions: 'Concession', admin_users: 'Team role',
}
export const ACTION: Record<RecordChange['action'], string> = { insert: 'Added', update: 'Changed', delete: 'Deleted' }

const LABELS: Record<string, string> = {
  sf: 'Size (SF)', total_sf: 'Total SF', cam_denominator_rsf: 'CAM denominator (SF)', entity_llc: 'Entity LLC', gl_entity_id: 'Company',
  dba: 'Doing business as', auth_user_id: 'Portal access', superseded_at: 'Replaced on', entity_scope: 'Companies', zip: 'ZIP',
}
const MONEY = new Set([
  'base_rent_monthly', 'cam_estimate_monthly', 'security_deposit', 'ti_allowance', 'amount', 'amount_monthly', 'cam_annual_cap', 'base_year_expense_amount',
])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function fieldLabel(column: string): string {
  if (LABELS[column]) return LABELS[column]
  const words = column.replaceAll('_', ' ').replace(/\bcam\b/g, 'CAM').replace(/ id$/, '')
  return words[0].toUpperCase() + words.slice(1)
}

/** Null for a link to another record: its id means nothing to a reader. */
export function fieldValue(column: string, value: unknown): string | null {
  if (value === null || value === undefined || value === '') return 'blank'
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (MONEY.has(column) && Number.isFinite(Number(value))) return formatCurrency(Number(value))
  if (typeof value === 'number') return value.toLocaleString('en-US', { useGrouping: !column.includes('year'), maximumFractionDigits: 6 })
  if (typeof value !== 'string') return JSON.stringify(value)
  if (UUID.test(value)) return null
  return /^\d{4}-\d{2}-\d{2}(T|$)/.test(value) ? formatDate(value) : value
}

/** One line per column, in words. */
export function describeChanges(c: RecordChange): string[] {
  // `version` counts the changes (0060); it says nothing itself.
  return Object.keys(c.changes).filter((k) => k !== 'version').sort().flatMap((column) => {
    const { from, to } = c.changes[column]
    const label = fieldLabel(column)
    const [was, is] = [fieldValue(column, from), fieldValue(column, to)]
    if (c.action === 'update') return was === null || is === null ? [`${label}: ${is === 'blank' ? 'removed' : was === 'blank' ? 'set' : 'changed'}`] : [`${label}: ${was} → ${is}`]
    const only = c.action === 'insert' ? is : was
    return only === null || only === 'blank' ? [] : [`${label}: ${only}`]
  })
}

export const actorName = (c: Pick<RecordChange, 'actor'>) => c.actor ?? 'System or tenant'

const HREF: Record<string, string> = { properties: '/properties/', tenants: '/tenants/', leases: '/leases/' }
/** Only a record with a page of its own, and only while it exists as far as this row knows. */
export const recordHref = (c: RecordChange) => (HREF[c.table_name] && c.action !== 'delete' ? HREF[c.table_name] + c.record_id : null)

export const whenText = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
