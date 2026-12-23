import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createApp } from '../../server/index'

// The API layer over a small in-memory ledger: gl_account_totals is computed from the same lines
// the detail route reads, and responses are cut at 1,000 rows as PostgREST does.
vi.mock('../../server/middleware/admin-auth', () => ({
  adminAuthMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
}))
const mockFrom = vi.hoisted(() => vi.fn())
const mockRpc = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: mockFrom, rpc: mockRpc }) }))

const env = { SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: 'test', CRON_SECRET: 'x', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }
const app = createApp()
const get = (path: string) => app.request(`/api/gl-reports${path}`, {}, env)
const uid = (p: string, n: number) => `${p}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const E1 = uid('e', 1)
const E2 = uid('e', 2)
const [CASH, RENT, REPAIRS, RE, OWNER] = [1, 2, 3, 4, 5].map((n) => uid('a', n))
const CASH2 = uid('b', 1)
const RENT2 = uid('b', 2)

type Row = Record<string, unknown>
const err = { message: 'relation "secret_table" does not exist' }
let db: Record<string, Row[]>
let failing: string | null
let rpcCalls: Row[]

/** Filter, order and limit over rows; `table.column` reads an embedded row. Unknown columns throw. */
function builder(rows: () => Row[], name: string) {
  const at = (r: Row, c: string): unknown => {
    const [t, col] = c.includes('.') ? c.split('.') : [null, c]
    const o = t ? (r[t] as Row) : r
    if (!(col in o)) throw new Error(`stub ${name}: unknown column ${c}`)
    return o[col]
  }
  const ops: ((rs: Row[]) => Row[])[] = []
  const orders: string[] = []
  let limit = 1000
  const b: Row = {}
  const run = () => {
    if (failing === name) return { data: null, error: err }
    const out = ops.reduce((rs, f) => f(rs), rows())
    out.sort((x, y) => orders.map((c) => (String(at(x, c)) < String(at(y, c)) ? -1 : String(at(x, c)) > String(at(y, c)) ? 1 : 0)).find((n) => n) ?? 0)
    return { data: out.slice(0, Math.min(limit, 1000)), error: null }
  }
  const cmp = (f: (a: string, v: string) => boolean) => (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => f(String(at(r, c)), String(v)))); return b }
  Object.assign(b, {
    select: () => b, eq: cmp((a, v) => a === v), gt: cmp((a, v) => a > v), gte: cmp((a, v) => a >= v), lte: cmp((a, v) => a <= v),
    in: (c: string, vs: unknown[]) => { ops.push((rs) => rs.filter((r) => vs.includes(at(r, c)))); return b },
    order: (c: string) => { orders.push(c); return b }, limit: (n: number) => { limit = n; return b },
    maybeSingle: () => Promise.resolve(run()).then((r) => ({ ...r, data: r.data?.[0] ?? null })),
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve().then(run).then(res, rej),
  })
  return b
}
let seq = 0
function post(entity: string, date: string, lines: [string, number][], source = 'manual', reverses: string | null = null): string {
  const id = uid('c', ++seq)
  const entry = { id, entity_id: entity, entry_date: date, memo: `entry ${seq}`, source, reverses_entry_id: reverses, posted_by: 'x', posted_at: `2026-01-01T00:00:${String(seq % 60).padStart(2, '0')}Z` }
  db.gl_journal_entries.push(entry)
  lines.forEach(([account_id, c], i) => db.gl_journal_lines.push({
    id: uid('d', db.gl_journal_lines.length + 1), entry_id: id, entity_id: entity, account_id, line_no: i + 1, debit_cents: Math.max(c, 0), credit_cents: Math.max(-c, 0), memo: null, gl_journal_entries: entry }))
  return id
}
function totals(p: Row): unknown[] {
  const cuts = p.p_cuts as string[]
  const m = new Map<string, [unknown, number, number, number]>()
  for (const l of db.gl_journal_lines) {
    const d = (l.gl_journal_entries as Row).entry_date as string
    if (!(p.p_entity_ids as string[]).includes(l.entity_id as string) || d < cuts[0] || d > (p.p_to as string)) continue
    const seg = cuts.filter((c) => c <= d).length
    const k = `${String(l.account_id)}|${seg}`
    const r = m.get(k) ?? [l.account_id, seg, 0, 0]
    m.set(k, [r[0], seg, r[2] + (l.debit_cents as number), r[3] + (l.credit_cents as number)])
  }
  return [...m.values()]
}
const acct = (id: string, entity_id: string, qb_name: string, account_type: string, qb_account_type: string) => ({ id, entity_id, number: null, qb_name, account_type, qb_account_type })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  seq = 0
  failing = null
  rpcCalls = []
  db = {
    gl_entities: [
      { id: E1, name: 'Alder Flex LLC', accounting_basis: 'accrual', ledger_start_date: '2026-07-01' },
      { id: E2, name: 'Birch Flex LLC', accounting_basis: 'cash', ledger_start_date: null }],
    gl_accounts: [
      acct(CASH, E1, 'Checking', 'asset', 'BANK'), acct(RENT, E1, 'Rental Income', 'income', 'INC'), acct(REPAIRS, E1, 'Repairs:Roof', 'expense', 'EXP'), acct(RE, E1, 'Retained Earnings', 'equity', 'EQUITY'), acct(OWNER, E1, 'Contributions', 'equity', 'EQUITY'),
      acct(CASH2, E2, 'Checking', 'asset', 'BANK'), acct(RENT2, E2, 'Rental Income', 'income', 'INC')],
    gl_account_roles: [], gl_ar_accounts: [], gl_periods: [], gl_document_postings: [], gl_journal_entries: [], gl_journal_lines: [],
  }
  mockFrom.mockImplementation((t: string) => { if (!db[t]) throw new Error(`no table ${t}`); return builder(() => [...db[t]], t) })
  mockRpc.mockImplementation((fn: string, p: Row) => { expect(fn).toBe('gl_account_totals'); rpcCalls.push(p); return Promise.resolve(failing === 'rpc' ? { data: null, error: err } : { data: totals(p), error: null }) })
  // A first opening balance, reversed, then the live one.
  const wrong = post(E1, '2026-06-30', [[CASH, 1], [OWNER, -1]], 'opening_balance')
  post(E1, '2026-06-30', [[CASH, -1], [OWNER, 1]], 'reversal', wrong)
  post(E1, '2026-06-30', [[CASH, 80_000], [OWNER, -50_000], [RENT, -40_000], [REPAIRS, 10_000]], 'opening_balance')
  post(E1, '2026-07-10', [[CASH, 5_000], [RENT, -5_000]])
  post(E1, '2026-07-20', [[CASH, -700], [REPAIRS, 700]])
})
type St = { ok: boolean; rows: { label: string; values: (number | null)[] }[]; problems: string[]; columns: { label: string; status: string }[]; basis: string }
const st = async (res: Response) => { expect(res.status).toBe(200); return (await res.json() as { data: St }).data }
const val = (s: St, label: string) => s.rows.find((r) => r.label === label)?.values

describe('GET /api/gl-reports', () => {
  it('balance sheet mid-month', async () => {
    const s = await st(await get(`/balance-sheet?entity_ids=${E1}&as_of=2026-07-15`))
    expect(s.problems).toEqual([])
    expect(val(s, 'Total assets')).toEqual([85_000])
    expect(val(s, 'Net income')).toEqual([35_000])
  })
  it('income statement splits months at a mid-month start and reads each day once', async () => {
    const s = await st(await get(`/income-statement?entity_ids=${E1}&from=2026-07-15&to=2026-08-10&compare=prior_period`))
    expect(s.ok).toBe(true)
    expect(val(s, 'Net income')![0]).toBe(-700)
    // One read, cut on the first day of each period and the day after it.
    expect(rpcCalls).toEqual([{ p_entity_ids: [E1], p_cuts: ['2026-06-18', '2026-07-15'], p_to: '2026-08-10' }])
  })
  it('by month, cash flow and trial balance', async () => {
    const m = await st(await get(`/income-statement-months?entity_ids=${E1}&through=2026-12-31`))
    expect(val(m, 'Net income')).toEqual([null, null, null, null, null, 30_000, 4_300, 0, 0, 0, 0, 0, 34_300])
    const cf = await st(await get(`/cash-flow?entity_ids=${E1}&from=2026-07-15&to=2026-07-31`))
    expect([val(cf, 'Cash at start'), val(cf, 'Total cash at end')]).toEqual([[85_000], [84_300]])
    expect(val(await st(await get(`/trial-balance?entity_ids=${E1}&as_of=2027-02-01`)), 'Total')).toEqual([84_300, 84_300])
  })
  it('pages past 1,000 rows without losing or doubling an account', async () => {
    for (let i = 0; i < 700; i++) {
      const id = uid('f', i)
      db.gl_accounts.push(acct(id, E1, `Vendor cost ${i}`, 'expense', 'EXP'))
      post(E1, '2026-07-05', [[id, 100 + i], [CASH, -(100 + i)]])
      post(E1, '2026-08-05', [[id, 3], [CASH, -3]])
    }
    const s = await st(await get(`/income-statement?entity_ids=${E1}&from=2026-07-01&to=2026-08-31`))
    expect(s.problems).toEqual([])
    expect(val(s, 'Total operating expenses')).toEqual([700 + 700 * 100 + (700 * 699) / 2 + 2_100])
  })
  it('reads every company in one snapshot, and refuses activity on an account it does not know', async () => {
    post(E2, '2026-07-01', [[CASH2, 900], [RENT2, -900]])
    await st(await get(`/balance-sheet?entity_ids=${E1},${E2}&as_of=2026-07-31`))
    expect(rpcCalls.length).toBe(1)
    db.gl_accounts = db.gl_accounts.filter((a) => a.id !== REPAIRS)
    expect((await get(`/balance-sheet?entity_ids=${E1}&as_of=2026-07-31`)).status).toBe(500)
  })
  it('a ledger that does not balance shows no numbers and exports nothing', async () => {
    db.gl_journal_lines[db.gl_journal_lines.length - 1].debit_cents = 701
    const s = await st(await get(`/balance-sheet?entity_ids=${E1}&as_of=2026-07-31`))
    expect([s.ok, s.rows]).toEqual([false, []])
    const res = await get(`/balance-sheet?entity_ids=${E1}&as_of=2026-07-31&format=csv`)
    expect(res.status).toBe(409)
    expect(JSON.stringify(await res.json())).toMatch(/Nothing was exported/)
  })
  it('several companies on different bases are labelled mixed', async () => {
    post(E2, '2026-07-01', [[CASH2, 900], [RENT2, -900]])
    const s = await st(await get(`/balance-sheet?entity_ids=${E1},${E2}&as_of=2026-07-31`))
    expect(s.basis).toBe('mixed')
    expect(s.columns.map((c) => c.label)).toEqual(['Alder Flex LLC', 'Birch Flex LLC', 'Accrual companies', 'Cash companies', 'Eliminations', 'Combined, mixed basis'])
    expect(val(s, 'Total assets')).toEqual([84_300, 900, 84_300, 900, 0, 85_200])
  })
  it('CSV and Excel downloads', async () => {
    const csv = await get(`/income-statement?entity_ids=${E1}&from=2026-07-01&to=2026-07-31&format=csv`)
    expect(csv.headers.get('Content-Disposition')).toBe('attachment; filename="income-statement-alder-flex-llc-jul-2026.csv"')
    expect(await csv.text()).toContain('Net income,43.00')
    const x = await get(`/income-statement?entity_ids=${E1}&from=2026-07-01&to=2026-07-31&format=xlsx`)
    expect(x.headers.get('Content-Type')).toContain('spreadsheetml')
    expect([...new Uint8Array(await x.arrayBuffer()).slice(0, 2)]).toEqual([0x50, 0x4b])
  })
  it('account detail drills to an entry', async () => {
    const res = await get(`/account-ledger?entity_id=${E1}&account_id=${CASH}&from=2026-07-05&to=2026-07-31`)
    const { data } = await res.json() as { data: { ok: boolean; opening_cents: number; ending_cents: number; rows: { entry_id: string; balance_cents: number }[] } }
    expect([data.ok, data.opening_cents, data.rows.map((r) => r.balance_cents), data.ending_cents]).toEqual([true, 80_000, [85_000, 84_300], 84_300])
    const e = (await (await get(`/entries/${data.rows[0].entry_id}`)).json() as { data: { lines: Row[]; reversed_by: unknown } }).data
    expect(e.lines.map((l) => [l.account, l.debit_cents, l.credit_cents])).toEqual([['Checking', 5_000, 0], ['Rental Income', 0, 5_000]])
    expect(e.reversed_by).toBeNull()
  })
  it('company list says which ones have a ledger', async () => {
    const body = await (await get('/entities')).json() as { data: Row[] }
    expect(body.data.map((e) => [e.name, e.opening_balance_date, e.has_ledger])).toEqual([['Alder Flex LLC', '2026-06-30', true], ['Birch Flex LLC', null, false]])
  })
  it.each([
    ['no company', '/balance-sheet?as_of=2026-07-31', 422],
    ['bad company id', '/balance-sheet?entity_ids=x&as_of=2026-07-31', 422],
    ['impossible date', `/balance-sheet?entity_ids=${E1}&as_of=2026-02-31`, 422],
    ['unknown parameter', `/balance-sheet?entity_ids=${E1}&as_of=2026-07-31&foo=1`, 422],
    ['start after end', `/income-statement?entity_ids=${E1}&from=2026-08-01&to=2026-07-01`, 422],
    ['comparison side by side', `/income-statement?entity_ids=${E1},${E2}&from=2026-07-01&to=2026-07-31&compare=prior_year&view=companies`, 422],
    ['unknown comparison', `/income-statement?entity_ids=${E1}&from=2026-07-01&to=2026-07-31&compare=budget`, 422],
    ['unknown company', `/balance-sheet?entity_ids=${uid('e', 9)}&as_of=2026-07-31`, 404],
    ["another company's account", `/account-ledger?entity_id=${E1}&account_id=${CASH2}&from=2026-07-01&to=2026-07-31`, 404],
    ['unknown entry', `/entries/${uid('c', 999)}`, 404],
  ])('%s', async (_n, path, status) => {
    expect((await get(path)).status).toBe(status)
  })
  it.each(['gl_entities', 'gl_accounts', 'gl_account_roles', 'gl_ar_accounts', 'gl_journal_entries', 'rpc'])('a failed read of %s is a 500 with no database text', async (t) => {
    failing = t
    const res = await get(`/balance-sheet?entity_ids=${E1}&as_of=2026-07-31`)
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('secret_table')
  })
})
