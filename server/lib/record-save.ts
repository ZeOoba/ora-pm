// Saves an edit to a property, unit, tenant or lease without undoing someone else's (migration 0060).
import type { Context } from 'hono'
import type { SupabaseClient } from '@supabase/supabase-js'

type Row = Record<string, unknown>
type DbErr = { message: string; code?: string }

/** Splits the version the form opened with from the fields to save. A bad version is null; none at all is undefined. */
export function takeVersion(raw: unknown): { version: number | undefined | null; fields: unknown } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !('version' in raw)) return { version: undefined, fields: raw }
  const { version, ...fields } = raw as Row
  return { version: Number.isInteger(version) && (version as number) > 0 ? (version as number) : null, fields }
}
export const BAD_VERSION = { error: { version: ['Reload the page and try again'] } }

/**
 * Updates the row only while it is still at `version`; the check and the write are one statement. `conflict` says who
 * got there first. Without a version it updates whatever is there.
 */
export async function saveRecord(
  c: Context, db: SupabaseClient, table: 'properties' | 'units' | 'tenants' | 'leases', id: string, fields: Row, version: number | undefined,
): Promise<{ data: Row; error: null; conflict: null } | { data: null; error: DbErr; conflict: null } | { data: null; error: null; conflict: string }> {
  // PostgREST answers an update of no columns as if no row matched.
  if (version !== undefined && Object.keys(fields).length === 0) return { data: null, error: { message: 'nothing to save' }, conflict: null }
  let q = db.from(table).update(fields).eq('id', id)
  if (version !== undefined) q = q.eq('version', version)
  const { data, error } = await q.select().single()
  if (!error) return { data: data as Row, error: null, conflict: null }
  if (version === undefined || error.code !== 'PGRST116') return { data: null, error, conflict: null }
  const now = await db.from(table).select('id').eq('id', id).maybeSingle()
  if (now.error ?? !now.data) return { data: null, error: now.error ?? error, conflict: null }
  const last = await db.from('record_changes').select('actor').eq('record_id', id).order('id', { ascending: false }).limit(1).maybeSingle()
  const actor = (last.data as { actor: string | null } | null)?.actor
  const who = !actor ? 'This record was changed' : actor === (c.get('adminEmail') ?? '').toLowerCase() ? 'You changed this record somewhere else' : `${actor} changed this record`
  return { data: null, error: null, conflict: `${who} after you opened it, so nothing was saved. Reload the page to see it as it is now, then make your change again.` }
}
