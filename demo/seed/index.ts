// The sample company data. To add a module's part: write demo/seed/<module>.ts exporting a SeedModule and put it
// in SEED_MODULES before `lock`. It can use everything earlier modules left on the context.
import type { SupabaseClient } from '@supabase/supabase-js'
import { localToken } from '../adapter/supabase'
import { addMonths, SAMPLE_ADMIN, type SeedContext, type SeedModule } from './context'
import { companies } from './companies'
import { leasing } from './leasing'
import { vendors } from './vendors'
import { opening } from './opening'
import { receivables } from './receivables'
import { expenses } from './expenses'
import { lock } from './lock'

export const SEED_MODULES: SeedModule[] = [companies, leasing, vendors, opening, receivables, expenses, lock]

type App = { request: (path: string, init: RequestInit, env: object) => Response | Promise<Response> }

export async function seed(app: App, env: { CRON_SECRET: string }, db: SupabaseClient, log: (line: string) => void = () => {}): Promise<SeedContext> {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  // server/lib/rate-limit.ts allows 120 changes a minute and 10 cron calls an hour, which a year of entries in a few
  // seconds passes at once. The limits stay on; the clock they read (Date.now) moves on as if the year took its time.
  // Dates in the data come from `new Date()` and Postgres, which are left alone.
  const realNow = Date.now
  let calls = 0
  let crons = 0
  Date.now = () => realNow() + Math.floor(calls / 100) * 60_000 + Math.floor(crons / 9) * 3_600_000
  const send = async <T>(path: string, init: RequestInit): Promise<T> => {
    const res = await app.request(path, init, env)
    const text = await res.text()
    if (!res.ok) throw new Error(`${init.method} ${path} answered ${res.status}: ${text.slice(0, 600)}\nbody: ${String(init.body).slice(0, 400)}`)
    return JSON.parse(text) as T
  }
  let state = 20260101
  const ctx: SeedContext = {
    db, today, companies: [], leases: [], vendors: {},
    months: Array.from({ length: 12 }, (_, i) => addMonths(today.slice(0, 7), i - 12)),
    random: () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 },
    api: (method, path, body) => {
      calls++
      return send(path, {
        method, headers: { Authorization: `Bearer ${localToken(SAMPLE_ADMIN)}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    },
    cron: (path) => {
      crons++
      return send(path, { method: 'POST', headers: { Authorization: `Bearer ${env.CRON_SECRET}` } })
    },
  }
  try {
    for (const m of SEED_MODULES) {
      const t = realNow()
      await m.run(ctx)
      log(`seeded ${m.name} (${((realNow() - t) / 1000).toFixed(1)} s)`)
    }
  } finally {
    Date.now = realNow
  }
  return ctx
}
