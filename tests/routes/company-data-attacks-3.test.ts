// A second reading of the attack fixes: answers in words over a blank figure, units named by another word, questions
// asked again in other words, one paper under two properties, dates in paper names, and roofs or signs of 0 SF. Invented data.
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
const confirmAll = async () => { for (const q of await rows<{ id: string }>('SELECT id FROM record_questions WHERE confirmed_at IS NULL')) expect((await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: {} })).status).toBe(200) }

describe('the names of papers', () => {
  it.each(['Bank account statement 2025-12-31.pdf', 'Escrow_account_2025_12_31.pdf', 'Savings 12-31-2025.pdf', 'EIN letter 2019-05-01.pdf'])('%s: a date is not an account number', async (name) => {
    const f = only(5)
    f.leases[0].source_name = name
    expect(lease(await preview(f), 5).sources[0].name).toBe(name)
  })
  it.each(['W9%20SSN%20123456789.pdf', 'W9%20123%2045%206789.pdf', 'acct%5F00123456.pdf'])('a web address with %s: the number is left out', async (name) => {
    const f = only(5)
    f.leases[0].source_uri = `https://example.com/${name}`
    expect(lease(await preview(f), 5).sources[0].uri).toBe('[number left out]')
  })
  it.each(['zzyzx%20quarry', 'Zzyzx%2DQuarry', 'zzyzx%2520quarry'])('a confidential name written %s in a web address still stops the load', async (name) => {
    const f = only(5)
    f.leases[0].source_uri = `https://example.com/${name}/lease.pdf`
    expect((await preview(f)).blocking).toHaveLength(1)
  })
})

