// Attacks on what the loader gained for real papers: disagreements already weighed, questions for the owner, papers over
// several properties, exempt paper names, units with no size, and month-to-month leases elsewhere in the app. Invented data.
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { LEASES, leaseKey, monthEnd, monthStart, paperFiles, PROPERTIES, seedApp, tenantName, uid, upload, type Files } from '../fixtures/company-data'
import type { Preview } from '../../src/pages/company-data/company-data-helpers'
import type { Decisions } from '../../server/lib/company-data/groups'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ CONFIDENTIAL_TERMS: 'zzyzx quarry' }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); await seedApp(sb) })

const send = async (path: string, body: object) => { const r = await sb.request(`/api/company-data/${path}`, { body }); return { status: r.status, body: await r.json() as { data: Preview; error?: string } } }
const preview = async (files: Files, decisions: Decisions = {}) => { const r = await send('preview', { files: upload(files), decisions }); expect(r.body.error).toBeUndefined(); return r.body.data }
const load = async (files: Files, decisions: Decisions = {}) => { const p = await preview(files, decisions); const r = await send('load', { files: upload(files), decisions, plan_hash: p.plan_hash }); expect([r.status, r.body.error]).toEqual([200, undefined]); return r.body.data }
const rows = async <T = Record<string, unknown>>(sql: string) => (await sb.pg.query<T>(sql)).rows
const find = (p: Preview, kind: string, title: string) => { const r = p.records.find((x) => x.kind === kind && x.title.includes(title)); if (!r) throw new Error(`no ${kind} ${title}`); return r }
const lease = (p: Preview, n: number) => find(p, 'lease', tenantName(n))
const only = (...keep: number[]): Files => {
  const f = paperFiles()
  const props = new Set(keep.map((n) => PROPERTIES[LEASES[n].property].paper))
  return { ...f, companies: [], properties: f.properties.filter((p) => props.has(p.property as string)), units: f.units.filter((_, i) => keep.includes(i)), tenants: f.tenants.filter((_, i) => keep.includes(i)), leases: f.leases.filter((_, i) => keep.includes(i)), vendors: [], loans: [], insurance: [], property_tax: [] }
}
const conflict = (n: number, over: Record<string, string>) => ({
  record: leaseKey(n), field: 'base_rent_monthly', value_a: '1685.00', source_a: 'Lease', value_b: '1700.00', source_b: 'Rent roll', note: '', value_used: '1685.00', why_used: '', money_at_stake: '', key_date: '', owner_must_answer: 'no', question: '',
  property: '', unit: '', tenant: '', id: '', ...over,
})
const questions = () => rows('SELECT field, value_used, confirmed_by FROM record_questions ORDER BY question')

describe('the names of papers', () => {
  it.each(['W9_SSN_123456789.pdf', 'W9_EIN_123456789.pdf', '123_45_6789.pdf', 'EIN 12-3456789', 'scan 12-3456789.pdf', 'Statement account 123456789012.pdf', 'acct_00123456.pdf'])('%s: the number is left out, the row stays', async (name) => {
    const f = only(5)
    f.leases[0].source_name = name
    const p = await preview(f)
    expect(p.refused).toEqual([])
    expect(lease(p, 5).sources[0].name).toBe('[number left out]')
  })
  it('a confidential name in one still stops the load', async () => {
    const f = only(5)
    f.leases[0].source_uri = 'https://example.com/zzyzx_quarry/lease.pdf'
    expect((await preview(f)).blocking).toHaveLength(1)
  })
})
