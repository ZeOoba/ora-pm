import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import timer, { billingDate, run, type Env } from '../../workers/billing-timer/index'
import { ROOT, runBlocks } from '../unit/log-egress-guard'

const SECRET = 'test-cron-secret'
const env = (over: Partial<Env> = {}): Env => ({ BASE_URL: 'https://app.test', BILLING_MODE: 'live', CRON_SECRET: SECRET, ...over })
const FEB = new Date('2027-02-01T13:10:00Z')
const counters = (over = {}) => ({ posted: 0, skipped: 0, chargeErrors: 0, autopayErrors: 0, remaining: 0, ...over })
function app(...replies: (Response | object | Error)[]) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const r = replies.length > 1 ? replies.shift() : replies[0]
    if (r instanceof Error) throw r
    return r instanceof Response ? r : Response.json(r)
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('billing timer', () => {
  it('asks for the month it is in New York', () => {
    expect(billingDate(new Date('2027-02-01T04:59:00Z'))).toEqual({ year: 2027, month: 1, day: 31 })
    expect(billingDate(new Date('2027-01-01T13:10:00Z'))).toEqual({ year: 2027, month: 1, day: 1 })
    expect(billingDate(new Date('2027-07-01T04:00:00Z'))).toEqual({ year: 2027, month: 7, day: 1 })
  })
  it('live: bills the month and repeats until nothing is left', async () => {
    const f = app(counters({ posted: 9, remaining: 3, leaseExceptions: [{}] }), counters({ skipped: 9 }))
    expect(await run(env(), FEB)).toBe('billed 2027-2 in 2 call(s): posted=9 skipped=9 chargeErrors=0 autopayErrors=0 remaining=0, 1 lease(s) need review, 0 autopay held')
    expect(f).toHaveBeenCalledTimes(2)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://app.test/api/cron/monthly-billing?year=2027&month=2')
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', headers: { Authorization: `Bearer ${SECRET}` } })
  })
  it('practice: only ever asks for a dry run', async () => {
    const f = app({ dryRun: true, leases: [{}, {}], leaseExceptions: [], autopayHeld: [{}] })
    expect(await run(env({ BILLING_MODE: 'practice' }), FEB)).toBe('practice 2027-2: 2 lease(s) would bill, 0 need review, 1 autopay held. Nothing was written.')
    expect(f.mock.calls.map((c) => c[0])).toEqual(['https://app.test/api/cron/monthly-billing?year=2027&month=2&dryRun=1'])
  })
  it('live: bills on days 1-3 only; practice runs any day', async () => {
    const f = app(counters({ skipped: 1 }))
    for (const d of ['04', '15', '28']) expect(await run(env(), new Date(`2027-02-${d}T13:10:00Z`))).toMatch(/nothing to do/)
    expect(f).not.toHaveBeenCalled()
    for (const d of ['01', '02', '03']) await run(env(), new Date(`2027-02-${d}T13:10:00Z`))
    expect(f).toHaveBeenCalledTimes(3)
    app({ dryRun: true, leases: [] })
    expect(await run(env({ BILLING_MODE: 'practice' }), new Date('2027-02-15T13:10:00Z'))).toMatch(/^practice/)
  })
  it.each(['', 'LIVE', 'true'])('mode "%s": refuses without calling the app', async (mode) => {
    const f = app(counters())
    await expect(run(env({ BILLING_MODE: mode }), FEB)).rejects.toThrow(/practice or live/)
    await expect(run(env({ CRON_SECRET: '' }), FEB)).rejects.toThrow(/not set/)
    expect(f).not.toHaveBeenCalled()
  })
  it('stops when what is left does not fall, and after 8 calls', async () => {
    let f = app(counters({ remaining: 5 }))
    await expect(run(env(), FEB)).rejects.toThrow(/not finished.*remaining=5/)
    expect(f).toHaveBeenCalledTimes(2)
    f = app(...Array.from({ length: 9 }, (_, i) => counters({ remaining: 20 - i })))
    await expect(run(env(), FEB)).rejects.toThrow(/8 call/)
    expect(f).toHaveBeenCalledTimes(8)
  })
  it('fails on failed charges or debits', async () => {
    app(counters({ chargeErrors: 1 })); await expect(run(env(), FEB)).rejects.toThrow(/chargeErrors=1/)
    app(counters({ autopayErrors: 1 })); await expect(run(env(), FEB)).rejects.toThrow(/autopayErrors=1/)
  })
  it.each<[string, Response | object | Error]>([
    ['no counters', {}], ['a text counter', counters({ posted: '1' })], ['a negative counter', counters({ remaining: -1 })],
    ['a web page', new Response('<html>', { status: 200 })], ['a dry run reply', { dryRun: true, leases: [] }],
    ['a redirect', new Response(null, { status: 302 })], ['a wrong secret', new Response('{}', { status: 401 })],
    ['a server error', Response.json({ error: 'SECRET-DETAIL' }, { status: 500 })], ['a timeout', new DOMException('SECRET-DETAIL', 'TimeoutError')],
  ])('%s is a failure, never a success', async (_name, reply) => {
    const f = app(reply)
    const err = await run(env(), FEB).then(() => null, (e: Error) => e)
    expect(err?.message).toBeTruthy()
    expect(err?.message).not.toContain('SECRET-DETAIL')
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('logs counts only, and records a failed run as failed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    app(counters({ posted: 1, leaseExceptions: [{ lease_id: 'SECRET-LEASE' }], errorMessages: ['SECRET-MSG'] }))
    await timer.scheduled({ scheduledTime: FEB.getTime(), cron: '', noRetry() {} } as ScheduledController, env())
    app(new Response('{}', { status: 500 }))
    await expect(timer.scheduled({ scheduledTime: FEB.getTime(), cron: '', noRetry() {} } as ScheduledController, env())).rejects.toThrow(/500/)
    expect(log).toHaveBeenCalledTimes(1); expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toMatch(/SECRET|test-cron/)
  })
  it('ships switched off, with no public address', () => {
    const toml = readFileSync(join(ROOT, 'workers/billing-timer/wrangler.toml'), 'utf8')
    expect(toml).toMatch(/^BILLING_MODE = "practice"/m)
    expect(toml).toMatch(/^workers_dev = false$/m); expect(toml).toMatch(/^preview_urls = false$/m)
    expect(toml).toContain('crons = ["10 13 * * *"]')
    const wf = readFileSync(join(ROOT, '.github/workflows/billing-timer.yml'), 'utf8')
    expect(wf).toMatch(/default: practice/); expect(wf).toContain("if: github.ref == 'refs/heads/main'")
    expect(wf).not.toMatch(/^ {2}(push|schedule|pull_request|workflow_run):/m)
  })
})

// The real job script, with curl and date replaced: no network.
describe('GitHub backup', () => {
  const yml = readFileSync(join(ROOT, '.github/workflows/monthly-billing-backup.yml'), 'utf8')
  const code = runBlocks('monthly-billing-backup.yml', yml).runs[0].code
  function backup(event: string, day: number, reply: object) {
    const dir = mkdtempSync(join(tmpdir(), 'billing-backup-'))
    const stub = (name: string, body: string) => { writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(dir, name), 0o755) }
    stub('date', `case "$1" in +%Y) echo 2027;; +%-m) echo 2;; +%-d) echo ${day};; esac`)
    stub('curl', `echo x >> "${dir}/calls"; printf '%s\\n200' '${JSON.stringify(reply)}'`)
    let ok = true, out: string
    try { out = execFileSync('bash', ['-c', code], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CRON_SECRET: 'x', BASE_URL: 'http://app.test', EVENT: event, IN_YEAR: '', IN_MONTH: '', IN_BACKFILL: '' }, encoding: 'utf8' }) }
    catch (e) { ok = false; out = String((e as { stdout: string }).stdout) }
    let calls = 0
    try { calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length } catch { /* never called */ }
    return { ok, out, calls }
  }
  it('runs on the 1st and 2nd', () => expect(yml).toContain("- cron: '40 17 1,2 * *'"))
  it('passes when the main trigger billed first, even if it adds a charge', () => {
    expect(backup('schedule', 1, counters({ skipped: 40 }))).toMatchObject({ ok: true, calls: 1 })
    expect(backup('schedule', 2, counters({ posted: 2, skipped: 40 }))).toMatchObject({ ok: true, calls: 1 })
  })
  it('bills, then fails, when nothing had been billed', () => {
    const r = backup('schedule', 1, counters({ posted: 40 }))
    expect(r).toMatchObject({ ok: false, calls: 1 }); expect(r.out).toMatch(/month is billed, by this backup/)
    expect(backup('workflow_dispatch', 1, counters({ posted: 40 }))).toMatchObject({ ok: true })
    // skipped also counts an autopay lease with nothing to debit, so it is not proof that anything had billed.
    expect(backup('schedule', 1, counters({ posted: 80, skipped: 1 }))).toMatchObject({ ok: false, calls: 1 })
    expect(yml).toMatch(/if: \(failure\(\) \|\| cancelled\(\)\) && github.event_name == 'schedule'/)
  })
  it('bills nothing when GitHub starts it after the 3rd, unless a person did', () => {
    const r = backup('schedule', 4, counters({ posted: 40 }))
    expect(r).toMatchObject({ ok: false, calls: 0 }); expect(r.out).toMatch(/billed nothing/)
    expect(backup('schedule', 3, counters({ skipped: 40 }))).toMatchObject({ ok: true, calls: 1 })
    expect(backup('workflow_dispatch', 9, counters({ posted: 1 }))).toMatchObject({ ok: true, calls: 1 })
  })
})
