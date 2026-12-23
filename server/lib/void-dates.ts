// Which dates a void may take, for the form that asks. Read only: the database checks the date again when it voids.
import type { Context } from 'hono'
import type { getDb } from '../db/client'
import { dbError } from './api-error'
import { ledgerToday } from './gl'

/** `from`: the first day a void may carry. `locked`: months from then on (YYYY-MM) that are closed in any company it touches. */
export type VoidDates = { from: string; today: string; locked: string[] }

export async function voidDates(c: Context, db: ReturnType<typeof getDb>, companies: (string | null)[], from: string) {
  const { data, error } = await db.from('gl_periods').select('period_start').in('entity_id', companies.filter((x) => x !== null))
    .eq('status', 'locked').gte('period_start', `${from.slice(0, 7)}-01`).order('period_start')
  if (error) return dbError(c, error, 'Failed to load the closed months')
  const locked = [...new Set((data as { period_start: string }[]).map((p) => p.period_start.slice(0, 7)))]
  return c.json({ data: { from, today: ledgerToday(), locked } satisfies VoidDates })
}
