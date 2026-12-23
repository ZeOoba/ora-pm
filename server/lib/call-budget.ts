import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Cloudflare refuses a request's outgoing calls past a limit: 50 on the Workers Free plan, 10,000 on Paid
// (developers.cloudflare.com/workers/platform/limits, read 2026-12-22). Set SUBREQUEST_LIMIT once the account is on Paid.
export const FREE_PLAN_CALLS = 50

/** The limit to plan for. Anything but a whole number of at least 50 counts as unset. */
export function callLimit(value: string | undefined): number {
  const n = Number(value)
  return Number.isInteger(n) && n >= FREE_PLAN_CALLS ? n : FREE_PLAN_CALLS
}

/** A client for one request that counts its calls as they leave, so a read the library retries counts each time. */
export function countedDb(env: { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }): { db: SupabaseClient; used: () => number } {
  let n = 0
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
    global: { fetch: (input, init) => { n++; return fetch(input, init) } },
  })
  return { db, used: () => n }
}
