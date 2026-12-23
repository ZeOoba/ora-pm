/// <reference types="node" />
// The daily GitHub job end to end: the real scripts/maintenance-schedules.sh, over HTTP, against the real app on
// the real schema. What each reply means to the script is tested in scripts/maintenance-schedules.test.sh.
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ledgerToday } from '../../server/lib/gl'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

const ROOT = join(__dirname, '../..')
const P = '61000000-0000-4000-8000-000000000001', V = '62000000-0000-4000-8000-000000000001'
let sb: PgliteSupabase
let server: Server
let path = '' // '' passes the job's own path on; otherwise what an app without the endpoint would be asked

beforeAll(async () => {
  sb = await startPgliteSupabase()
  await sb.pg.exec(`
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('${P}', 'Sample Park', '1 Sample Way', 'Sampleton', 'OH', '43001');
    INSERT INTO vendors (id, name, email) VALUES ('${V}', 'Sample Mechanical', 'vendor@example.com');`)
  server = createServer((req, res) => {
    void Promise.resolve(sb.request(path || req.url!, { method: req.method, admin: null, headers: { Authorization: req.headers.authorization ?? '' } }))
      .then(async (r) => { res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text()) })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
}, 120_000)
afterAll(async () => { await new Promise((done) => server.close(done)); await sb.stop() })

const job = (secret = 'local-cron-secret') => new Promise<{ code: number; log: string }>((done) => {
  execFile('bash', [join(ROOT, 'scripts/maintenance-schedules.sh')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_PROXY: '*', CRON_SECRET: secret, BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } as unknown as NodeJS.ProcessEnv,
  }, (err, stdout, stderr) => done({ code: err ? 1 : 0, log: stdout + stderr }))
})
const orders = async () => (await sb.pg.query<Record<string, unknown>>('SELECT title, status, vendor_id, tenant_id, tenant_visible, schedule_due_on::text AS due FROM work_orders')).rows

describe('the daily maintenance job', () => {
  it('fails, and creates nothing, with the wrong secret', async () => {
    const r = await job('wrong')
    expect(r).toMatchObject({ code: 1, log: expect.stringContaining('ORA_PM_CRON_SECRET differs') })
  })

  it('run twice in one day it creates each due work order once, and contacts nobody', async () => {
    const made = await sb.request('/api/work-orders/schedules', { body: {
      property_id: P, title: 'Replace filters', description: 'Rooftop units', category: 'hvac', urgency: 'routine', vendor_id: V,
      request_id: '65000000-0000-4000-8000-000000000001', every_n: 3, every_unit: 'month', first_due_on: ledgerToday() } })
    expect(made.status, await made.clone().text()).toBe(201)
    const calls: string[] = []
    const real = globalThis.fetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => { calls.push(String(input instanceof Request ? input.url : input)); return real(input, init) }) as typeof fetch
    try {
      expect(await job()).toEqual({ code: 0, log: 'maintenance-schedules: HTTP 200 created=1\n' })
      const first = await orders()
      expect(first).toEqual([{ title: 'Replace filters', status: 'assigned', vendor_id: V, tenant_id: null, tenant_visible: false, due: ledgerToday() }])
      expect(await job()).toEqual({ code: 0, log: 'maintenance-schedules: HTTP 200 created=0\n' })
      expect(await orders()).toEqual(first)
    } finally { globalThis.fetch = real }
    // The only thing the app called, both times, is the database function.
    expect(calls).toEqual(Array(2).fill(`${sb.local.url}/rest/v1/rpc/wo_run_schedules`))
    const { rows } = await sb.pg.query('SELECT (SELECT count(*) FROM sent_notifications)::int AS sent, (SELECT count(*) FROM correspondence_log)::int AS letters')
    expect(rows).toEqual([{ sent: 0, letters: 0 }])
  })

  it('two runs at the same moment create it once', async () => {
    await sb.pg.exec(`SET session_replication_role = replica; DELETE FROM work_order_events; DELETE FROM work_orders; SET session_replication_role = DEFAULT;`)
    const logs = (await Promise.all([job(), job()])).map((r) => r.log.trim().slice(-1)).sort()
    expect(logs).toEqual(['0', '1'])
    expect(await orders()).toHaveLength(1)
  })

  it('fails and says which part is missing: the endpoint, or its migration', async () => {
    path = '/api/cron/not-in-this-version'
    try { expect(await job()).toMatchObject({ code: 1, log: expect.stringContaining('has no maintenance-schedules endpoint') }) } finally { path = '' }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    await sb.pg.exec('ALTER FUNCTION wo_run_schedules(date, integer, text) RENAME TO wo_run_schedules_away')
    try { expect(await job()).toMatchObject({ code: 1, log: expect.stringContaining('apply migration 0048') }) } finally {
      await sb.pg.exec('ALTER FUNCTION wo_run_schedules_away(date, integer, text) RENAME TO wo_run_schedules')
      quiet.mockRestore()
    }
  })
})

describe('its workflow', () => {
  const dir = join(ROOT, '.github/workflows')
  const wf = readFileSync(join(dir, 'maintenance-schedules.yml'), 'utf8')
  const crons = (text: string) => [...text.matchAll(/^\s*- cron: '([^']+)'/gm)].map((m) => m[1])

  it('runs daily, off the hour, in an hour no other workflow uses', () => {
    expect(crons(wf)).toEqual(['25 12 * * *'])
    const others = readdirSync(dir).filter((f) => f !== 'maintenance-schedules.yml').flatMap((f) => crons(readFileSync(join(dir, f), 'utf8')))
    expect(others.length).toBeGreaterThanOrEqual(3)
    expect(others.map((c) => c.split(' ')[1])).not.toContain('12')
  })
  it('tests itself before the call, reads only, and never runs on a push or a pull request', () => {
    expect(wf.indexOf('run: bash scripts/maintenance-schedules.test.sh')).toBeGreaterThan(0)
    expect(wf.indexOf('run: bash scripts/maintenance-schedules.sh')).toBeGreaterThan(wf.indexOf('run: bash scripts/maintenance-schedules.test.sh'))
    expect(wf).toContain('CRON_SECRET: ${{ secrets.ORA_PM_CRON_SECRET }}')
    expect(wf).toMatch(/permissions:\n {2}contents: read\n/)
    expect(wf).not.toMatch(/^ {2}(push|pull_request\w*):/m)
    expect(wf).not.toContain('continue-on-error')
  })
})
