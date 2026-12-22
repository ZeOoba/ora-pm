/// <reference types="node" />
// Random dates over several years through the real app and schema: every report must find the period
// boundaries it needs, and its totals must equal sums taken straight from the journal.
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { addDays } from '../../server/lib/gl-statements'

let sb: PgliteSupabase
const E = 'e3000000-0000-4000-8000-000000000001'
const a = (n: number) => `a3000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const [CASH, UF, BUILDING, LOAN, RE, OWNER, RENT, REPAIRS, DEP] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(a)
let seed = 4711
const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n }
type Entry = { date: string; lines: [string, number][] }
const entries: Entry[] = []
const START = '2024-08-01'

beforeAll(async () => {
  sb = await startPgliteSupabase()
  await sb.pg.exec(`INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Fuzz LLC', 'accrual');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES ('${CASH}','${E}','Checking','asset','BANK'),('${UF}','${E}','Undeposited Funds','asset','OCASSET'),('${BUILDING}','${E}','Building','asset','FIXASSET'),
    ('${LOAN}','${E}','Mortgage Payable','liability','LTLIAB'),('${RE}','${E}','Retained Earnings','equity','EQUITY'),('${OWNER}','${E}','Contributions','equity','EQUITY'),('${RENT}','${E}','Rental Income','income','INC'),('${REPAIRS}','${E}','Repairs','expense','EXP'),('${DEP}','${E}','Depreciation','expense','EXP')`)
  const add = async (date: string, lines: [string, number][], fn?: 'ob') => {
    entries.push({ date, lines })
    const p_lines = lines.map(([id, c]) => ({ account_id: id, debit_cents: Math.max(c, 0), credit_cents: Math.max(-c, 0) }))
    const { error } = fn ? await sb.client.rpc('gl_post_opening_balance', { p_entity_id: E, p_start_date: START, p_posted_by: 't', p_lines })
      : await sb.client.rpc('gl_post_entry', { p_entity_id: E, p_entry_date: date, p_memo: 'm', p_source: 'manual', p_posted_by: 't', p_lines })
    if (error) throw new Error(error.message)
  }
  await add('2024-07-31', [[CASH, 900_01], [BUILDING, 5000_00], [LOAN, -3000_00], [RE, -700_00], [OWNER, -1200_01], [RENT, -1400_00], [REPAIRS, 400_00]], 'ob')
  const all = [CASH, UF, BUILDING, LOAN, RE, OWNER, RENT, REPAIRS, DEP]
  for (let i = 0; i < 150; i++) {
    const c = 1 + rnd(90_000)
    const x = rnd(9)
    await add(i < 20 ? ['2024-12-31', '2025-01-01', '2025-12-31', '2026-01-01', '2024-08-01'][i % 5] : addDays(START, rnd(760)), [[all[x], c], [all[(x + 1 + rnd(8)) % 9], -c]])
  }
}, 180_000)
afterAll(() => sb.stop())

const net = (ids: string[], from: string, to: string) => entries.filter((e) => e.date >= from && e.date <= to).flatMap((e) => e.lines).filter((l) => ids.includes(l[0])).reduce((s, l) => s + l[1], 0)
const PL = [RENT, REPAIRS, DEP]
const O = '2000-01-01'
const jan1 = (d: string) => `${d.slice(0, 4)}-01-01`
type R = { ok: boolean; problems: string[]; rows: { label: string; values: (number | null)[] }[]; opening_cents: number; ending_cents: number }
const get = async (path: string) => {
  const res = await sb.request(`/api/gl-reports${path}`)
  const body = await res.json() as { data: R }
  expect(res.status, `${path} ${JSON.stringify(body).slice(0, 300)}`).toBe(200)
  expect(body.data.problems, path).toEqual([])
  return body.data
}
const val = (s: R, label: string) => s.rows.find((r) => r.label === label && r.values.some((v) => v !== null))?.values ?? [0, 0]

it('40 random ranges and dates agree with the journal', async () => {
  for (let i = 0; i < 40; i++) {
    const from = i < 4 ? ['2025-01-01', '2025-12-31', '2026-01-01', '2024-08-01'][i] : addDays(START, rnd(700))
    const to = addDays(from, rnd(500))
    const at = addDays(START, rnd(760))
    const bs = await get(`/balance-sheet?entity_ids=${E}&as_of=${to}&compare_as_of=${at}`)
    expect(val(bs, 'Total assets').slice(0, 2)).toEqual([to, at].map((d) => net([CASH, UF, BUILDING], O, d)))
    expect(val(bs, 'Net income').slice(0, 2)).toEqual([to, at].map((d) => 0 - net(PL, jan1(d), d)))
    expect(val(bs, 'Retained Earnings').slice(0, 2)).toEqual([to, at].map((d) => 0 - net([RE], O, d) - net(PL, O, addDays(jan1(d), -1))))
    expect(val(await get(`/income-statement?entity_ids=${E}&from=${from}&to=${to}&compare=prior_period,prior_year`), 'Net income')[0]).toBe(0 - net(PL, from, to))
    const cf = await get(`/cash-flow?entity_ids=${E}&from=${from}&to=${to}`)
    expect([val(cf, 'Cash at start')[0], val(cf, 'Total cash at end')[0], val(cf, 'Cash from financing activities')[0]]).toEqual([net([CASH, UF], O, addDays(from, -1)), net([CASH, UF], O, to), 0 - net([LOAN, RE, OWNER], from, to)])
    await get(`/trial-balance?entity_ids=${E}&as_of=${to}`)
    for (const id of [CASH, RENT, RE]) {
      const l = await get(`/account-ledger?entity_id=${E}&account_id=${id}&from=${from}&to=${to}`)
      const want = id === CASH ? net([CASH], O, to) : id === RENT ? 0 - net([RENT], jan1(to), to) : 0 - net([RE], O, to) - net(PL, O, addDays(jan1(to), -1))
      expect(l.ending_cents).toBe(want)
    }
  }
}, 180_000)
