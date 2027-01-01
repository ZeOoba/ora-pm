// Who changed what (migration 0059). Read-only: the database writes these rows itself, and nothing can change them.
import { Hono } from 'hono'
import { getDb } from '../db/client'
import { listErrorResponse } from '../lib/list-query'
import { isUuid } from '../lib/gl'
import { switchedOn } from '../lib/admin-env'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string; ADMIN_ROLES_ENFORCED?: string }

export const HISTORY_TABLES = ['properties', 'units', 'tenants', 'leases', 'lease_rent_schedule', 'lease_recurring_charges', 'lease_concessions', 'admin_users'] as const

export const historyRouter = new Hono<{ Bindings: Env }>()

const whole = (v: string | undefined, fallback: number, max: number) => {
  const n = Number(v ?? fallback)
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback
}

/** ?record_id= also returns the units of a property and the rent steps, recurring charges and concessions of a lease. */
historyRouter.get('/', async (c) => {
  const record = c.req.query('record_id')
  const table = c.req.query('table')
  const action = c.req.query('action')
  if (record && !isUuid(record)) return c.json({ error: 'record_id must be a uuid' }, 422)
  if (table && !(HISTORY_TABLES as readonly string[]).includes(table)) return c.json({ error: 'Unknown kind of record' }, 422)
  if (action && !['insert', 'update', 'delete'].includes(action)) return c.json({ error: 'Unknown kind of change' }, 422)
  const limit = Math.max(1, whole(c.req.query('limit'), 50, 200))
  const offset = whole(c.req.query('offset'), 0, 1_000_000)
  // The team is for owners to see (OWNER_READS), here as on its own page.
  const hideTeam = switchedOn(c.env.ADMIN_ROLES_ENFORCED) && c.get('adminRole') !== 'owner'
  const db = getDb(c.env)
  type Filters = { or(f: string): Filters; eq(k: string, v: string): Filters; neq(k: string, v: string): Filters }
  const filtered = <Q>(start: Q): Q => {
    let q = start as unknown as Filters
    if (record) q = q.or(`record_id.eq.${record},parent_id.eq.${record}`)
    if (table) q = q.eq('table_name', table)
    if (action) q = q.eq('action', action)
    return (hideTeam ? q.neq('table_name', 'admin_users') : q) as unknown as Q
  }
  const { data, error, count, status } = await filtered(
    db.from('record_changes').select('id, changed_at, actor, table_name, record_id, action, label, changes', { count: 'exact' }),
  ).order('id', { ascending: false }).range(offset, offset + limit - 1)
  if (error) {
    return listErrorResponse(c, error, status, 'Failed to load the history', () =>
      filtered(db.from('record_changes').select('id', { count: 'exact', head: true })))
  }
  return c.json({ data, total: count ?? 0 })
})
