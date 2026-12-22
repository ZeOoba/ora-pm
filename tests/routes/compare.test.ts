// QuickBooks comparison over the real schema (every migration on PGlite), through the real app.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())
beforeEach(() => sb.reset())

const E = 'e4800000-0000-4000-8000-000000000001'
const O = 'e4800000-0000-4000-8000-000000000002'
const acct = (n: number) => `a4800000-0000-4000-8000-${String(n).padStart(12, '0')}`
const CHART = [['Checking', 'asset'], ['Building', 'asset'], ['Mortgage', 'liability'], ['Retained Earnings', 'equity'], ['Capital', 'equity'], ['Rent', 'income'], ['Repairs', 'expense'], ['Utilities', 'expense']] as const
const cents = (n: number) => (n / 100).toFixed(2)

async function setup(role = true) {
  await sb.pg.query(`INSERT INTO gl_entities (id, name, accounting_basis) VALUES ($1, 'Plum Yard LLC', 'accrual'), ($2, 'Quartz Yard LLC', 'cash')`, [E, O])
  for (const [i, [name, type]] of CHART.entries()) await sb.pg.query('INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ($1, $2, $3, $4)', [acct(i + 1), E, name, type])
  await sb.pg.query(`INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ($1, $2, 'Checking', 'asset')`, [acct(99), O])
  if (role) await sb.pg.query(`INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ($1, 'retained_earnings', $2, 'x')`, [E, acct(4)])
}
const post = async (date: string, dr: number, cr: number, c: number, memo = 'entry') => sb.pg.query('SELECT gl_post_entry($1, $2, $3, $4, $5, $6)',
  [E, date, memo, 'manual', 'x', JSON.stringify([{ account_id: acct(dr), debit_cents: c }, { account_id: acct(cr), credit_cents: c }])])
function csv(net: Record<string, number>, asOf = 'January 31, 2025') {
  const rows = Object.entries(net).filter(([, n]) => n)
  const total = cents(rows.reduce((s, [, n]) => s + Math.max(n, 0), 0))
  return ['Plum Yard LLC,,', 'Trial Balance,,', `"As of ${asOf}",,`, 'Accrual Basis,,', 'Account,Debit,Credit', ...rows.map(([a, n]) => `${a},${n > 0 ? cents(n) : ''},${n < 0 ? cents(-n) : ''}`), `TOTAL,${total},${total}`].join('\n')
}
const json = async (r: Response) => (await r.json()) as { data: Record<string, unknown> & { plan_hash: string; errors: string[] }; error?: unknown }
async function importTb(month: string, text: string) {
  const preview = await sb.request(`/api/compare/${E}/trial-balance`, { body: { month, csv: text, file_name: 'tb.csv' } })
  const p = await json(preview)
  if (preview.status !== 200) return { status: preview.status, body: p }
  const res = await sb.request(`/api/compare/${E}/trial-balance`, { body: { month, csv: text, file_name: 'tb.csv', apply: true, expected_plan_hash: p.data.plan_hash } })
  return { status: res.status, body: await json(res) }
}
const month = async (m: string) => (await json(await sb.request(`/api/compare/${E}?month=${m}`))).data as unknown as { rows: { account_id: string | null; qb_name: string; difference_cents: number; unexplained_cents: number }[]; unexplained_cents: number; accounts_open: number; tied: boolean; trial_balance: unknown; explanations: { id: string }[] }
const why = { document_name: 'Invoice 88.pdf', document_page: 2, reason: 'QuickBooks left out the trip charge' }

describe('compare with QuickBooks', () => {
  it('imports, explains to the cent, and only then counts as tied', async () => {
    await setup()
    await post('2024-06-01', 1, 6, 100_000)
    await post('2025-01-05', 1, 6, 50_000)
    await post('2025-01-20', 7, 1, 12_000)
    expect((await month('2025-01-01')).tied).toBe(false) // nothing imported is not tied

    expect((await importTb('2025-01-01', csv({ Checking: 140_000, Repairs: 10_000, Rent: -50_000, 'Retained Earnings': -100_000 }))).status).toBe(201)
    let m = await month('2025-01-01')
    expect(m.unexplained_cents).toBe(4_000)
    expect(m.rows.filter((r) => r.difference_cents).map((r) => [r.qb_name, r.difference_cents]).sort()).toEqual([['Checking', -2_000], ['Repairs', 2_000]])

    const before = (await sb.pg.query('SELECT count(*)::int AS n FROM gl_journal_lines')).rows
    const ok = await sb.request(`/api/compare/${E}/explanations`, { body: { month: '2025-01-01', ...why, lines: [{ account_id: acct(1), amount: '-20.00' }, { account_id: acct(7), amount: '19.99' }] } })
    expect(ok.status).toBe(201)
    m = await month('2025-01-01')
    expect([m.unexplained_cents, m.tied, m.accounts_open]).toEqual([1, false, 1])
    await sb.request(`/api/compare/${E}/explanations`, { body: { month: '2025-01-01', ...why, lines: [{ account_id: acct(7), amount: '0.01' }] } })
    m = await month('2025-01-01')
    expect(m.tied).toBe(true)
    expect((await sb.pg.query('SELECT count(*)::int AS n FROM gl_journal_lines')).rows).toEqual(before)

    const status = await json(await sb.request('/api/compare/status?from=2025-01-01&to=2025-02-01'))
    expect((status.data as unknown as { id: string; months: unknown[] }[]).find((e) => e.id === E)!.months).toEqual([{ month: '2025-01-01', unexplained_cents: 0 }, { month: '2025-02-01', unexplained_cents: null }])

    const w = await sb.request(`/api/compare/explanations/${m.explanations[0].id}/withdraw`, { body: {} })
    expect(w.status).toBe(200)
    expect((await month('2025-01-01')).tied).toBe(false)
    const again = await sb.request(`/api/compare/explanations/${m.explanations[0].id}/withdraw`, { body: {} })
    expect([again.status, (await again.json() as { error: string }).error]).toEqual([422, 'this explanation was already withdrawn'])
  })

  it('refuses a file for another month, a lost row, an unknown account and an unended month', async () => {
    await setup()
    const bad = async (m: string, t: string) => { const r = await importTb(m, t); return [r.status, JSON.stringify(r.body.data?.errors ?? r.body.error)] }
    expect(await bad('2025-02-01', csv({ Checking: 5, Rent: -5 }))).toEqual([422, expect.stringContaining('but the month being compared ends 2025-02-28')])
    expect(await bad('2025-01-01', csv({ Checking: 5, Rent: -5 }).replace('TOTAL,0.05,0.05', 'TOTAL,9.00,9.00'))).toEqual([422, expect.stringContaining('a row may be missing')])
    expect(await bad('2025-01-01', csv({ Mystery: 5, Rent: -5 }))).toEqual([422, expect.stringContaining("not in this LLC's chart")])
    expect(await bad('2099-01-01', csv({ Checking: 5, Rent: -5 }, 'January 31, 2099'))).toEqual([422, expect.stringContaining('has not ended yet')])
  })

  it('refuses one file for two months, which a file without its title rows would otherwise allow', async () => {
    await setup()
    await post('2025-01-05', 1, 6, 500)
    const bare = csv({ Checking: 500, Rent: -500 }).split('\n').slice(4).join('\n')
    expect((await importTb('2025-01-01', bare)).status).toBe(201)
    expect((await importTb('2025-01-01', bare)).status).toBe(201) // the same month again is fine
    const r = await importTb('2025-02-01', bare)
    expect([r.status, r.body.data.errors[0]]).toEqual([422, 'this same file was already imported for 2025-01; export the trial balance as of 2025-02-28'])
    // February's file was put in January by mistake. Once January has its own file, February can have this one.
    expect((await importTb('2025-01-01', csv({ Checking: 400, Rent: -400 }))).status).toBe(201)
    expect((await importTb('2025-02-01', bare)).status).toBe(201)
  })

  it('finds the month that uses a file behind any number of replaced imports of it', async () => {
    await setup()
    const bare = csv({ Checking: 500, Rent: -500 }).split('\n').slice(4).join('\n')
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bare)))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const past = (month: string, sha: string) => `SELECT qb_import_trial_balance('${E}', '${month}', 'a.csv', '${sha}', 't', '[{"account_id":"${acct(1)}","debit_cents":500},{"account_id":"${acct(6)}","credit_cents":500}]')`
    await sb.pg.exec([...Array.from({ length: 24 }, () => past('2025-01-01', hash)), past('2025-01-01', 'f'.repeat(64)), past('2025-03-01', hash)].join(';\n'))
    const r = await importTb('2025-02-01', bare)
    expect([r.status, r.body.data.errors[0]]).toEqual([422, expect.stringContaining('already imported for 2025-03')])
  })

  it('needs a preview hash, a document, a reason and an account of this company', async () => {
    await setup()
    const text = csv({ Checking: 500, Rent: -500 })
    const send = (body: unknown, path = 'trial-balance') => sb.request(`/api/compare/${E}/${path}`, { body })
    expect((await send({ month: '2025-01-01', csv: text, file_name: 'x', apply: true })).status).toBe(422)
    expect((await send({ month: '2025-01-01', csv: text, file_name: 'x', apply: true, expected_plan_hash: 'a'.repeat(64) })).status).toBe(409)
    const line = { account_id: acct(1), amount: '5.00' }
    expect((await send({ month: '2025-01-01', ...why, lines: [line] }, 'explanations')).status).toBe(422) // nothing imported
    expect((await importTb('2025-01-01', text)).status).toBe(201)
    for (const body of [{ ...why, document_name: ' ' }, { ...why, reason: 'because' }, { ...why, extra: 1 }]) expect((await send({ month: '2025-01-01', ...body, lines: [line] }, 'explanations')).status).toBe(422)
    expect((await send({ month: '2025-01-01', ...why, lines: [{ ...line, amount: '0.00' }] }, 'explanations')).status).toBe(422)
    const other = await send({ month: '2025-01-01', ...why, lines: [line, { ...line, account_id: acct(99) }] }, 'explanations')
    expect(other.status).toBe(422)
    expect((await month('2025-01-01')).explanations).toHaveLength(0) // all or none
    expect((await send({ month: '2025-01-01', ...why, lines: [line] }, 'explanations')).status).toBe(201)
  })

  it('shows earlier years as unexplained until a retained earnings account is chosen', async () => {
    await setup(false)
    await post('2024-06-01', 1, 6, 100_000)
    await importTb('2025-01-01', csv({ Checking: 100_000, 'Retained Earnings': -100_000 }))
    const m = await month('2025-01-01')
    expect(m.unexplained_cents).toBe(200_000)
    expect(m.rows.some((r) => r.account_id === null && /choose this company's retained earnings/.test(r.qb_name))).toBe(true)
  })

  it('repeats last month\'s explanations only where the same difference is still there', async () => {
    await setup()
    await post('2025-01-05', 2, 5, 70_000)
    await importTb('2025-01-01', csv({ Building: 60_000, Capital: -60_000 }))
    await sb.request(`/api/compare/${E}/explanations`, { body: { month: '2025-01-01', ...why, lines: [{ account_id: acct(2), amount: '100.00' }, { account_id: acct(5), amount: '-100.00' }] } })
    await post('2025-02-05', 2, 1, 500)
    await importTb('2025-02-01', csv({ Building: 60_000, Capital: -60_000 }, 'February 28, 2025'))
    const p = await json(await sb.request(`/api/compare/${E}/carry-forward`, { body: { month: '2025-02-01' } }))
    expect((p.data.explanations as { account_id: string }[]).map((x) => x.account_id)).toEqual([acct(5)]) // Building now differs by more
    expect((await sb.request(`/api/compare/${E}/carry-forward`, { body: { month: '2025-02-01', apply: true, expected_plan_hash: p.data.plan_hash } })).status).toBe(201)
    expect((await month('2025-02-01')).unexplained_cents).toBe(10_000 + 500 + 500)
  })

  it('agrees with a simple running total on random books', async () => {
    let s = 7
    const rnd = (n: number) => (s = (s * 1103515245 + 12345) % 2147483648) % n
    await setup()
    const entries: { date: string; dr: number; cr: number; c: number }[] = []
    for (let i = 0; i < 60; i++) {
      const [dr, x] = [1 + rnd(8), 1 + rnd(7)]
      const e = { date: `202${3 + rnd(3)}-${String(1 + rnd(12)).padStart(2, '0')}-${String(1 + rnd(28)).padStart(2, '0')}`, dr, cr: x >= dr ? x + 1 : x, c: 1 + rnd(900_000) }
      entries.push(e)
      await post(e.date, e.dr, e.cr, e.c)
    }
    for (const m of ['2023-12', '2024-01', '2024-07', '2025-12']) {
      const end = `${m}-31`
      const want = new Map<number, number>()
      for (const e of entries.filter((x) => x.date <= end)) for (const [a, v] of [[e.dr, e.c], [e.cr, -e.c]]) { const at = a >= 6 && e.date.slice(0, 4) < m.slice(0, 4) ? 4 : a; want.set(at, (want.get(at) ?? 0) + v) }
      const shift = 1 + rnd(5_000)
      const qb = new Map(want); qb.set(1, (qb.get(1) ?? 0) + shift); qb.set(2, (qb.get(2) ?? 0) - shift)
      const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).getUTCDate()
      const label = new Date(`${m}-15T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
      const r = await importTb(`${m}-01`, csv(Object.fromEntries([...qb].map(([a, v]) => [CHART[a - 1][0], v])), `${label} ${last}, ${m.slice(0, 4)}`))
      expect(r.status).toBe(201)
      expect((await month(`${m}-01`)).unexplained_cents).toBe(2 * shift)
    }
  }, 60_000)

  it('asks about errors in the ledger without posting anything', async () => {
    await setup()
    await post('2025-01-10', 7, 1, 2_500_000, 'Owner distribution')
    await post('2025-01-12', 7, 1, 20_000, 'Repair distribution panel')
    const r = await json(await sb.request('/api/compare/findings?from=2025-01-01&to=2025-03-01'))
    const f = r.data as unknown as { detector: string; amount_cents: number; entries: { memo: string }[] }[]
    expect(f.map((x) => [x.detector, x.amount_cents, x.entries[0].memo])).toEqual([['distribution_as_expense', 2_500_000, 'Owner distribution']])
    expect((await sb.request('/api/compare/findings?from=2024-01-01&to=2025-03-01')).status).toBe(422)
  })

  it('finds a bill entered twice from the bills themselves, and forgets it once one is voided', async () => {
    await setup()
    const send = async (path: string, body: unknown, method = 'POST') => { const r = await sb.request(`/api${path}`, { method, body }); const b = await r.json() as { data: { id: string; version: number } }; expect([path, r.status < 300, r.status < 300 ? '' : JSON.stringify(b)]).toEqual([path, true, '']); return b.data }
    const ap = 'a4800000-0000-4000-8000-000000000050'
    await sb.pg.query(`INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES ($1, $2, 'Accounts Payable', 'liability', 'AP')`, [ap, E])
    await sb.pg.query(`UPDATE gl_entities SET ledger_start_date = '2024-01-01' WHERE id = $1`, [E])
    await send(`/ap/payable-accounts/${E}`, { account_id: ap }, 'PUT')
    const vendor = (await send('/vendors', { name: 'Sample City Utilities', tin_last4: '', tax_classification: 'c_corp' })).id
    const enter = async (number: string, date: string, amount: string) => {
      const b = await send('/ap/bills', { entity_id: E, vendor_id: vendor, bill_number: number, bill_date: date, due_date: null, lines: [{ account_id: acct(8), amount, tax_box: 'none' }] })
      await send(`/ap/bills/${b.id}/approve`, { version: b.version, acknowledge_warnings: true })
      return b.id
    }
    for (const [m, amount] of [['01', '401.10'], ['02', '398.44'], ['03', '412.02'], ['04', '433.06']]) await enter(`UTL-2025${m}`, `2025-${m}-14`, amount)
    const ask = async () => (await json(await sb.request('/api/compare/findings?from=2025-04-01&to=2025-04-01'))).data as unknown as { detector: string; amount_cents: number; entries: { memo: string }[] }[]
    expect(await ask()).toEqual([])
    const again = await enter('Statement 4/14', '2025-04-14', '433.06')
    const f = await ask()
    expect(f.map((x) => [x.detector, x.amount_cents, x.entries.length])).toEqual([['duplicate_bill', 43_306, 2]])
    expect(f[0].entries.every((x) => x.memo.includes('Sample City Utilities'))).toBe(true)
    await send(`/ap/bills/${again}/void`, { date: '2025-04-20', reason: 'Entered twice' })
    expect(await ask()).toEqual([])
  })

  it('is closed to anyone but an admin', async () => {
    expect((await sb.request('/api/compare/status?from=2025-01-01&to=2025-01-01', { admin: null })).status).toBe(401)
  })
})
