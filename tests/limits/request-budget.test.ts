/// <reference types="node" />
// Cloudflare's Free plan lets one request make 50 outgoing calls. This runs the app's heaviest requests on the books
// of a real-sized owner and counts them. With LIMITS_OUT=<folder> it also saves every call and reply, for
// scripts/limits/cpu.mjs, and LIMITS_SIZE=double runs it on twice of everything.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPgliteSupabase, TEST_ADMIN, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { createApp, type Env } from '../../server/index'
import { localToken } from '../../demo/adapter/supabase'
import { DOUBLE, OWNER, seedOwner } from './seed'
import { scenarios, type Call, type Scenario } from './scenarios'

export const FREE_PLAN_CALLS = 50
const double = process.env.LIMITS_SIZE === 'double'
const out = process.env.LIMITS_OUT
const only = process.env.LIMITS_ONLY
// Over even so: these need the database to do the reading (a migration), not fewer round trips.
const KNOWN_OVER = ['Possible errors, 12 months']
const KNOWN_OVER_DOUBLE = ['Possible errors, one month', 'Possible errors, 12 months', 'Tenant statements, all, a month', 'Tenant statement emails, all, a month']

type Exchange = { method: string; url: string; status: number; headers: [string, string][]; body: string }
let sb: PgliteSupabase
let list: Scenario[]
let log: Exchange[] = []
let local: typeof fetch

const outside = (url: string, n: number): Response | null => {
  if (url.startsWith('https://api.stripe.com/')) return Response.json({ id: `pi_sample${n}`, object: 'payment_intent', status: 'processing' })
  if (url.startsWith('https://api.anthropic.com/')) return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] })
  return null
}

beforeAll(async () => {
  sb = await startPgliteSupabase()
  const size = double ? DOUBLE : OWNER
  const seeded = await seedOwner(sb.pg, size)
  list = await scenarios(sb, seeded, size, new Date().toISOString().slice(0, 10))
  local = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const slot: Exchange = { method, url, status: 0, headers: [], body: '' }
    log.push(slot)
    const res = outside(url, log.length) ?? await local(input, init)
    slot.status = res.status
    slot.headers = [...res.headers]
    slot.body = await res.clone().text()
    return res
  }) as typeof fetch
}, 900_000)
afterAll(async () => { globalThis.fetch = local; await sb.stop() })

describe('outgoing calls of the heaviest requests', () => {
  it('stay inside the Free plan', async () => {
    const app = createApp()
    const over: string[] = []
    const wrong: string[] = []
    const table: { name: string; group: string; status: number; calls: number; in_bytes: number; out_bytes: number }[] = []
    let previous = { data: {} as Record<string, unknown> }
    for (const [i, s] of list.entries()) {
      if (only && !s.name.includes(only)) continue
      if (s.before) await sb.pg.exec(s.before)
      const call: Call = typeof s.call === 'function' ? s.call(previous) : s.call
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${call.cron ? 'local-cron-secret' : localToken({ id: TEST_ADMIN.id.slice(0, -4) + String(1000 + i), email: TEST_ADMIN.email })}` }
      const request = { method: call.body === undefined ? 'GET' : 'POST', headers, body: call.body === undefined ? undefined : JSON.stringify(call.body) }
      const env = { ...sb.env, ...call.env } as Env
      log = []
      const res = await app.request(call.path, request, env)
      const text = await res.arrayBuffer()
      const reply = new TextDecoder().decode(text)
      if (s.status !== 0 && res.status !== (s.status ?? 200)) wrong.push(`${s.name}: ${res.status} ${/"errors?":(\[[^\]]*\]|"[^"]*")/.exec(reply)?.[0] ?? reply.slice(0, 600)}`)
      const json = (res.headers.get('content-type') ?? '').includes('json') ? JSON.parse(reply) as typeof previous : null
      if (json) previous = json
      await s.check?.(json)
      table.push({ name: s.name, group: s.group, status: res.status, calls: log.length, in_bytes: log.reduce((n, x) => n + x.body.length, 0), out_bytes: text.byteLength })
      if (log.length > FREE_PLAN_CALLS) over.push(s.name)
      if (out) {
        mkdirSync(out, { recursive: true })
        writeFileSync(join(out, `${String(i).padStart(2, '0')}.json`), JSON.stringify({ name: s.name, group: s.group, path: call.path, request, env, exchanges: log, status: res.status, out_bytes: text.byteLength, reply }))
      }
    }
    if (out) writeFileSync(join(out, 'table.json'), JSON.stringify(table, null, 1))
    expect(wrong).toEqual([])
    if (!only) expect(over).toEqual(double ? KNOWN_OVER_DOUBLE : KNOWN_OVER)
  }, 1_800_000)
})
