// The sample company data. To add a module's part: write demo/seed/<module>.ts exporting a SeedModule and put it
// in SEED_MODULES before `lock`. It can use everything earlier modules left on the context.
import type { SupabaseClient } from '@supabase/supabase-js'
import { localToken } from '../adapter/supabase'
import { addMonths, SAMPLE_ADMIN, type SeedContext, type SeedModule } from './context'
import { companies } from './companies'
import { leasing } from './leasing'
import { vendors } from './vendors'
import { opening } from './opening'
import { rent } from './rent'
import { bills } from './bills'
import { workOrders } from './work-orders'
import { tenantPosting } from './tenant-posting'
import { deposits } from './deposits'
import { ownerFunds } from './owner-funds'
import { recurring } from './recurring'
import { monthEnds } from './month-ends'

// Work orders charge a tenant and create bills, so they come after bills and before tenant activity is posted.
export const SEED_MODULES: SeedModule[] = [
  companies, leasing, vendors, opening, rent, bills, workOrders, tenantPosting, deposits, ownerFunds, recurring, monthEnds,
]

type App = { request: (path: string, init: RequestInit, env: object) => Response | Promise<Response> }

export async function seed(app: App, env: { CRON_SECRET: string }, db: SupabaseClient, log: (line: string) => void = () => {}): Promise<SeedContext> {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  // The sample year is entered on the days it happened: a stand-in Date that `ctx.at` sets. Postgres in WebAssembly
  // reads the same clock. It also moves on a minute every 100 calls, because server/lib/rate-limit.ts allows one
  // admin 120 changes a minute and this enters a year in seconds.
  const RealDate = Date
  let calls = 0
  let offset = 0
  const clock = () => RealDate.now() + offset + Math.floor(calls / 100) * 60_000
  class SampleDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length) super(...(args as [number]))
      else super(clock())
    }
    static now() { return clock() }
  }
  const send = async <T>(path: string, init: RequestInit): Promise<T> => {
    const res = await app.request(path, init, env)
    const text = await res.text()
    if (!res.ok) throw new Error(`${init.method} ${path} answered ${res.status}: ${text.slice(0, 600)}\nbody: ${String(init.body).slice(0, 400)}`)
    return JSON.parse(text) as T
  }
  let state = 20260101
  const ctx: SeedContext = {
    db, today, companies: [], leases: [], vendors: {}, files: [],
    at: async (date, work) => {
      const before = offset
      offset = date >= today ? 0 : RealDate.parse(`${date}T15:00:00Z`) - RealDate.now()
      try { return await work() } finally { offset = before }
    },
    bill: () => { throw new Error('the bills module has not run yet') },
    payBill: () => { throw new Error('the bills module has not run yet') },
    months: Array.from({ length: 12 }, (_, i) => addMonths(today.slice(0, 7), i - 12)),
    random: () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 },
    api: (method, path, body) => {
      calls++
      return send(path, {
        method, headers: { Authorization: `Bearer ${localToken(SAMPLE_ADMIN)}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    },
    cron: (path) => send(path, { method: 'POST', headers: { Authorization: `Bearer ${env.CRON_SECRET}` } }),
  }
  globalThis.Date = SampleDate as DateConstructor
  // Postgres sets timers from the clock, so a jump back in time asks for one months long; Node only warns about it.
  const realTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((work: () => void, ms?: number, ...rest: unknown[]) => realTimeout(work, Math.min(ms ?? 0, 2 ** 31 - 1), ...(rest as []))) as typeof setTimeout
  try {
    for (const m of SEED_MODULES) {
      const t = RealDate.now()
      await m.run(ctx)
      log(`seeded ${m.name} (${((RealDate.now() - t) / 1000).toFixed(1)} s)`)
    }
  } finally {
    globalThis.Date = RealDate
    globalThis.setTimeout = realTimeout
  }
  return ctx
}
