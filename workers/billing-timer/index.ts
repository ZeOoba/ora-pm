// Cloudflare timer for monthly billing: starts daily (wrangler.toml beside this file) and calls POST
// /api/cron/monthly-billing. A separate Worker, because Cloudflare Pages has no timers. It decides no amount: the app does.
//
// Same rules as scripts/trigger-billing.ps1 and .github/workflows/monthly-billing-backup.yml: call until `remaining`
// is 0, at most 8 times; stop when it does not fall; a reply it cannot read is a failure. Calling again is safe:
// each charge posts once, whoever calls.
//
// BILLING_MODE: 'live' bills on days 1-3 of the month and does nothing on other days. 'practice' asks the app for a dry
// run every day, which writes nothing, so a new deploy proves itself within a day. Anything else refuses.
// Logs carry counts only, never the reply: it holds lease ids, amounts and database messages.

export interface Env { BASE_URL: string; BILLING_MODE: string; CRON_SECRET: string }

const MAX_CALLS = 8
const TIMEOUT_MS = 60_000
const COUNTERS = ['posted', 'skipped', 'chargeErrors', 'autopayErrors', 'remaining'] as const
type Counters = Record<(typeof COUNTERS)[number], number>

/** Today, in the company's time zone. */
export function billingDate(at: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(at)
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  return { year: get('year'), month: get('month'), day: get('day') }
}

async function call(env: Env, query: string): Promise<Record<string, unknown>> {
  let res: Response
  let body: unknown
  try {
    // redirect: 'manual', so the secret is never sent on to another address.
    res = await fetch(`${env.BASE_URL}/api/cron/monthly-billing?${query}`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${env.CRON_SECRET}`, 'Content-Type': 'application/json' },
    })
    body = await res.json().catch(() => null)
  } catch (err) {
    throw new Error(`no reply from the app (${err instanceof Error ? err.name : 'unknown'}): billing may or may not have run`)
  }
  if (res.status === 401) throw new Error('HTTP 401: CRON_SECRET here differs from the app\'s')
  if (!res.ok) throw new Error(`HTTP ${res.status}: see the app's Pages Functions log`)
  if (body === null || typeof body !== 'object') throw new Error('the reply is not a billing reply: do not assume billing ran')
  return body as Record<string, unknown>
}

const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0)

/** One run. Throws when billing did not finish clean, so Cloudflare records the run as failed. */
export async function run(env: Env, at: Date): Promise<string> {
  if (!env.CRON_SECRET) throw new Error('CRON_SECRET is not set')
  if (env.BILLING_MODE !== 'live' && env.BILLING_MODE !== 'practice') throw new Error('BILLING_MODE must be practice or live')
  const { year, month, day } = billingDate(at)
  const period = `year=${year}&month=${month}`

  if (env.BILLING_MODE === 'practice') {
    const reply = await call(env, `${period}&dryRun=1`)
    if (reply.dryRun !== true || !Array.isArray(reply.leases)) throw new Error('the reply is not a practice reply')
    return `practice ${year}-${month}: ${reply.leases.length} lease(s) would bill, ${count(reply.leaseExceptions)} need review, ${count(reply.autopayHeld)} autopay held. Nothing was written.`
  }

  if (day > 3) return `day ${day}: nothing to do until the 1st`

  const total: Counters = { posted: 0, skipped: 0, chargeErrors: 0, autopayErrors: 0, remaining: 0 }
  let calls = 0
  let previous = Infinity
  let review = ''
  do {
    const reply = await call(env, period)
    calls++
    for (const k of COUNTERS) {
      if (!Number.isInteger(reply[k]) || (reply[k] as number) < 0) throw new Error(`the reply has no readable ${k}: do not assume billing ran`)
    }
    const now = reply as Counters
    for (const k of COUNTERS) total[k] = k === 'remaining' ? now[k] : total[k] + now[k]
    if (calls === 1) review = `, ${count(reply.leaseExceptions)} lease(s) need review, ${count(reply.autopayHeld)} autopay held`
    if (total.remaining > 0 && total.remaining >= previous) break
    previous = total.remaining
  } while (total.remaining > 0 && calls < MAX_CALLS)

  const line = `billed ${year}-${month} in ${calls} call(s): ${COUNTERS.map((k) => `${k}=${total[k]}`).join(' ')}${review}`
  if (total.remaining > 0 || total.chargeErrors > 0 || total.autopayErrors > 0) throw new Error(`not finished: ${line}`)
  return line
}

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    try {
      console.log(await run(env, new Date(controller.scheduledTime)))
    } catch (err) {
      console.error(err instanceof Error ? err.message : 'failed')
      throw err
    }
  },
}
