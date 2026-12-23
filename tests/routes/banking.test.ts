import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

// The whole path on the real schema: tenant payments posted by the AR run, a statement file, matching,
// posting, reconciling and the close check. The ledger starts 2026-07-01; everything is in July 2026.
let sb: PgliteSupabase
const E = 'e4000000-0000-4000-8000-000000000001'
const acct = (n: number) => `a4000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const [CHECKING, UF, AR, RENT, EQUITY, FEES, LOAN, INTEREST, ESCROW, REPAIRS] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(acct)
let bankId = ''
type Json = { error?: unknown; data: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (path: string, body?: unknown, method?: string) => {
  const res = await sb.request(`/api/banking${path}`, { body, method })
  return { status: res.status, ...((await res.json()) as Json) }
}
const lineId = async (cents: number) => (await sb.pg.query<{ id: string }>(`SELECT id FROM bank_transactions WHERE amount_cents = ${cents} AND removed_at IS NULL ORDER BY id LIMIT 1`)).rows[0].id
const balance = async (a: string) => Number((await sb.pg.query<{ b: string }>(`SELECT gl_account_balance('${E}', '${a}', '2026-07-31') AS b`)).rows[0].b)

const CSV = ['Date,Description,Amount,Balance', '07/06/2026,REMOTE DEPOSIT,"5,601.50","15,601.50"', '07/07/2026,ZELLE FROM MAPLE AUDIO,"1,200.00","16,801.50"', '07/09/2026,CHECK 1002,-450.00,"16,351.50"',
  '07/15/2026,MIDLAND TRUST LOAN PMT,"-7,418.22","8,933.28"', '07/31/2026,SERVICE CHARGE,-15.00,"8,918.28"', '07/31/2026,SERVICE CHARGE,-15.00,"8,903.28"'].join('\n')

beforeAll(async () => {
  sb = await startPgliteSupabase()
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Kestrel Flex LLC', 'accrual');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES
      ('${CHECKING}', '${E}', 'Checking', 'asset', 'BANK'), ('${UF}', '${E}', 'Undeposited Funds', 'asset', 'OCASSET'), ('${AR}', '${E}', 'Accounts Receivable', 'asset', 'AR'),
      ('${RENT}', '${E}', 'Rent', 'income', 'INC'), ('${EQUITY}', '${E}', 'Equity', 'equity', 'EQUITY'), ('${FEES}', '${E}', 'Bank Fees', 'expense', 'EXP'), ('${LOAN}', '${E}', 'Mortgage', 'liability', 'LTLIAB'),
      ('${INTEREST}', '${E}', 'Interest Expense', 'expense', 'EXP'), ('${ESCROW}', '${E}', 'Tax Escrow', 'asset', 'OASSET'), ('${REPAIRS}', '${E}', 'Repairs', 'expense', 'EXP');
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ('${E}', 'undeposited_funds', '${UF}', 't'), ('${E}', 'ar', '${AR}', 't'), ('${E}', 'rent', '${RENT}', 't');
    SELECT gl_post_opening_balance('${E}', '2026-07-01', '[{"account_id":"${CHECKING}","debit_cents":1000000},{"account_id":"${LOAN}","credit_cents":90000000},{"account_id":"${EQUITY}","debit_cents":89000000}]', 't');
    INSERT INTO properties (id, name, address, city, state, zip, gl_entity_id) VALUES ('14000000-0000-4000-8000-000000000001', 'Kestrel Court', '1 Main', 'Columbus', 'OH', '43215', '${E}');
    INSERT INTO units (id, property_id, suite, sf) SELECT ('24000000-0000-4000-8000-00000000000' || n)::uuid, '14000000-0000-4000-8000-000000000001', n::text, 100 FROM generate_series(1, 3) n;
    INSERT INTO tenants (id, name) VALUES ('34000000-0000-4000-8000-000000000001', 'Harbor Tile'), ('34000000-0000-4000-8000-000000000002', 'Elm Coffee'), ('34000000-0000-4000-8000-000000000003', 'Maple Audio');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly)
      SELECT ('44000000-0000-4000-8000-00000000000' || n)::uuid, ('34000000-0000-4000-8000-00000000000' || n)::uuid, ('24000000-0000-4000-8000-00000000000' || n)::uuid, '2026-07-01', '2030-12-31', 1000 FROM generate_series(1, 3) n;
    INSERT INTO payments (id, lease_id, payment_date, amount, method, check_number) VALUES
      ('54000000-0000-4000-8000-000000000001', '44000000-0000-4000-8000-000000000001', '2026-07-02', 2500.00, 'check', '88'),
      ('54000000-0000-4000-8000-000000000002', '44000000-0000-4000-8000-000000000002', '2026-07-03', 3101.50, 'check', '412'),
      ('54000000-0000-4000-8000-000000000003', '44000000-0000-4000-8000-000000000003', '2026-07-06', 1200.00, 'other', NULL);
    SELECT gl_confirm_ar_tieout('${E}', 't');
    SELECT gl_post_ar_batch('${E}', '2026-07-31', '[{"kind":"payment","source_id":"54000000-0000-4000-8000-000000000001"},{"kind":"payment","source_id":"54000000-0000-4000-8000-000000000002"},{"kind":"payment","source_id":"54000000-0000-4000-8000-000000000003"}]', 't');
    SELECT gl_post_entry('${E}', '2026-07-05', 'Check 1002 Greenleaf', 'manual', 't', '[{"account_id":"${REPAIRS}","debit_cents":45000},{"account_id":"${CHECKING}","credit_cents":45000}]');
    SELECT gl_post_entry('${E}', '2026-07-30', 'Check 1003 Volt', 'manual', 't', '[{"account_id":"${REPAIRS}","debit_cents":9900},{"account_id":"${CHECKING}","credit_cents":9900}]');
  `)
}, 120_000)
afterAll(() => sb.stop())

describe('bank matching on the real schema', () => {
  it('registers an account with four digits only', async () => {
    const good = { entity_id: E, account_id: CHECKING, name: 'Operating', last4: '4321', opening_date: '2026-06-30', opening_balance: '10,000.00' }
    expect((await call('/accounts', { ...good, last4: '987654321' })).status).toBe(422)
    expect((await call('/accounts', { ...good, extra: 1 })).status).toBe(422)
    expect(await call('/accounts', { ...good, account_id: UF })).toMatchObject({ status: 422, error: expect.stringContaining('something other than bank money') })
    const r = await call('/accounts', good)
    expect(r.status).toBe(201)
    bankId = r.data.id
    expect(await call('/accounts', good)).toMatchObject({ status: 409, error: 'That ledger account already has a bank account.' })
    expect((await call(`/accounts?entity_id=${E}`)).data).toHaveLength(1)
  })

  it('previews, then imports exactly the preview, once', async () => {
    const p = await call(`/accounts/${bankId}/import`, { text: CSV, file_name: 'export-000987654321.csv' })
    expect(p.data).toMatchObject({ errors: [], questions: [], new_count: 6, money_in_cents: 680150, money_out_cents: -789822, ending_balance_cents: 890328, ending_balance_date: '2026-07-31' })
    expect(await call(`/accounts/${bankId}/import`, { text: CSV, file_name: 'a.csv', apply: true })).toMatchObject({ status: 422 })
    expect(await call(`/accounts/${bankId}/import`, { text: CSV, file_name: 'a.csv', apply: true, expected_plan_hash: 'a'.repeat(64) })).toMatchObject({ status: 409 })
    const done = await call(`/accounts/${bankId}/import`, { text: CSV, file_name: 'export-000987654321.csv', apply: true, expected_plan_hash: p.data.plan_hash })
    expect(done).toMatchObject({ status: 201, data: { applied: true } })
    expect((await sb.pg.query<{ file_name: string }>('SELECT file_name FROM bank_imports')).rows[0].file_name).toBe('export-x4321.csv')
    const again = await call(`/accounts/${bankId}/import`, { text: `${CSV}\n07/31/2026,SERVICE CHARGE,-15.00,"8,888.28"`, file_name: 'b.csv' })
    expect(again.data).toMatchObject({ already_count: 6, new_count: 1 })
    expect(await call(`/accounts/${bankId}/import`, { text: CSV, file_name: 'a.csv', apply: true, expected_plan_hash: again.data.plan_hash })).toMatchObject({ status: 422, error: 'There is nothing new in this file' })
  })

  it('applies the certain matches after a preview; deposits leave Undeposited Funds', async () => {
    const p = await call(`/accounts/${bankId}/matches/auto`, {})
    expect(p.data.matches.map((m: { line: { description: string }; items: unknown[]; posts_deposit: boolean }) => [m.line.description, m.items.length, m.posts_deposit]).sort()).toEqual([['CHECK 1002', 1, false], ['ZELLE FROM MAPLE AUDIO', 1, true]])
    expect(await balance(UF)).toBe(680150)
    expect(await call(`/accounts/${bankId}/matches/auto`, { apply: true, expected_plan_hash: 'b'.repeat(64) })).toMatchObject({ status: 409 })
    expect((await call(`/accounts/${bankId}/matches/auto`, { apply: true, expected_plan_hash: p.data.plan_hash })).status).toBe(201)
    // The two checks behind REMOTE DEPOSIT wait for a person, already picked out.
    expect(await balance(UF)).toBe(560150)
    const s = (await call(`/accounts/${bankId}/suggestions`)).data.lines.find((l: { description: string }) => l.description === 'REMOTE DEPOSIT').suggestion
    expect(s).toMatchObject({ certain: false, confidence: 85, item_ids: expect.arrayContaining([expect.any(String), expect.any(String)]) })
    expect((await call(`/accounts/${bankId}/matches`, { transaction_ids: s.transaction_ids, item_ids: s.item_ids })).status).toBe(201)
    expect(await balance(UF)).toBe(0)
    expect(await call(`/accounts/${bankId}/matches/auto`, { apply: true, expected_plan_hash: p.data.plan_hash })).toMatchObject({ status: 409 })
  })

  it('suggests a saved loan split and posts a line a person approves', async () => {
    const rule = { name: 'Mortgage', match_text: 'midland trust loan', direction: 'out', memo: 'Loan payment', lines: [
      { method: 'interest', account_id: INTEREST, annual_rate_ppm: 62500, day_count: '30/360', loan_account_id: LOAN }, { method: 'fixed', account_id: ESCROW, cents: 100000 }, { method: 'remainder', account_id: LOAN }] }
    expect(await call(`/accounts/${bankId}/rules`, { ...rule, lines: [{ method: 'remainder', account_id: E }] })).toMatchObject({ status: 422 })
    expect((await call(`/accounts/${bankId}/rules`, rule)).status).toBe(201)
    const s = await call(`/accounts/${bankId}/suggestions`)
    const loan = s.data.lines.find((l: { amount_cents: number }) => l.amount_cents === -741822)
    expect(loan.rule.lines.map((l: { net_cents: number }) => l.net_cents)).toEqual([468750, 100000, 173072])
    const post = (amount: string, extra = {}) => ({ transaction_id: loan.id, memo: 'July mortgage', lines: [{ account_id: INTEREST, amount: '4687.50' }, { account_id: ESCROW, amount: '1000.00' }, { account_id: LOAN, amount }], ...extra })
    expect(await call(`/accounts/${bankId}/post`, post('1730.71'))).toMatchObject({ status: 422, error: 'The amounts must add up to the bank line' })
    expect((await call(`/accounts/${bankId}/post`, post('1730.72', { extra: true }))).status).toBe(422)
    expect((await call(`/accounts/${bankId}/post`, post('1730.72'))).status).toBe(201)
    expect([await balance(LOAN), await balance(INTEREST), await balance(ESCROW)]).toEqual([-90000000 + 173072, 468750, 100000])
    expect(await call(`/accounts/${bankId}/post`, post('1730.72'))).toMatchObject({ status: 409, error: expect.stringContaining('already matched') })
    expect(await call(`/accounts/${bankId}/post`, { transaction_id: await lineId(-1500), memo: 'x', lines: [{ account_id: AR, amount: '15.00' }] })).toMatchObject({ status: 422, error: expect.stringContaining('kept by its own page') })
  })

  it('reconciles to the cent, lists the outstanding check, freezes, and passes the close check', async () => {
    const path = `/accounts/${bankId}/reconciliation`
    expect((await call(`${path}?statement_date=2026-07-31`)).data).toMatchObject({ saved: null, file_balance_cents: 890328 })
    const { data: rec } = await call(path, { statement_date: '2026-07-31', closing_balance: '8903.28' })
    expect(await call(`/reconciliations/${rec.id}/freeze`, { closing_balance_cents: 890328 })).toMatchObject({ status: 422, error: expect.stringContaining('2 bank lines') })
    expect((await call(`/month-end?entity_id=${E}&month_end=2026-07-31`)).data.check).toMatchObject({ ok: false })
    for (let i = 0; i < 2; i++) {
      const s = await call(`/accounts/${bankId}/suggestions`)
      expect((await call(`/accounts/${bankId}/post`, { transaction_id: s.data.lines[0].id, memo: 'Bank fee', lines: [{ account_id: FEES, amount: '15' }] })).status).toBe(201)
    }
    const now = await call(`${path}?statement_date=2026-07-31`)
    expect(now.data.summary).toMatchObject({ opening_balance_cents: 1000000, computed_closing_cents: 890328, unmatched_count: 0, unexplained_cents: 0, outstanding_checks_cents: -9900 })
    expect(now.data.items).toMatchObject([{ kind: 'outstanding_check', description: 'Check 1003 Volt', amount_cents: -9900 }])
    expect(await call(`/reconciliations/${rec.id}/freeze`, { closing_balance_cents: 1 })).toMatchObject({ status: 409 })
    expect((await call(`/reconciliations/${rec.id}/freeze`, { closing_balance_cents: 890328 })).status).toBe(200)
    expect((await call(`/month-end?entity_id=${E}&month_end=2026-07-31`)).data).toMatchObject({ check: { ok: true, difference_cents: 0 }, accounts: [{ reconciled: true, unexplained_cents: 0, book_balance_cents: 880428 }] })
  })

  it('a finished statement holds until it is reopened with a reason; undoing a deposit puts the payments back', async () => {
    const lines = await call(`/accounts/${bankId}/lines?month=2026-07`)
    const dep = lines.data.find((l: { amount_cents: number }) => l.amount_cents === 560150)
    expect(dep).toMatchObject({ match_kind: 'deposit', automatic: false, matched_to: 'Elm Coffee; Harbor Tile' })
    expect(lines.data.find((l: { amount_cents: number }) => l.amount_cents === -741822).matched_to).toBe('Interest Expense; Tax Escrow; Mortgage')
    expect(await call(`/matches/${dep.match_id}/undo`, { reason: 'wrong payments' })).toMatchObject({ status: 422, error: expect.stringContaining('reopen that reconciliation') })
    const rec = (await call(`/accounts/${bankId}`)).data.reconciliations[0]
    expect((await call(`/reconciliations/${rec.id}/reopen`, { reason: '' })).status).toBe(422)
    expect((await call(`/reconciliations/${rec.id}/reopen`, { reason: 'wrong payments in a deposit' })).status).toBe(200)
    expect((await call(`/matches/${dep.match_id}/undo`, { reason: 'wrong payments' })).status).toBe(200)
    expect(await balance(UF)).toBe(560150)
    const s = await call(`/accounts/${bankId}/suggestions`)
    const items = s.data.open_items.filter((i: { source: string }) => i.source === 'undeposited')
    expect(items.map((i: { party: string; check_number: string }) => [i.party, i.check_number])).toEqual([['Harbor Tile', '88'], ['Elm Coffee', '412']])
    // By hand, one payment and the difference to an account: the same total, confirmed by a person.
    expect(await call(`/accounts/${bankId}/matches`, { transaction_ids: [dep.id], item_ids: [items[0].id] })).toMatchObject({ status: 422, error: expect.stringContaining('off by 3101.50') })
    expect((await call(`/accounts/${bankId}/matches`, { transaction_ids: [dep.id], item_ids: items.map((i: { id: string }) => i.id) })).status).toBe(201)
    expect(await balance(UF)).toBe(0)
  })

  it('a payout that arrives short of a fee posts the fee with the deposit', async () => {
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES ('54000000-0000-4000-8000-000000000009', '44000000-0000-4000-8000-000000000001', '2026-08-03', 1000.00, 'ach_stripe', 'succeeded');
      SELECT gl_post_ar_batch('${E}', '2026-08-31', '[{"kind":"payment","source_id":"54000000-0000-4000-8000-000000000009"}]', 't');`)
    const text = 'Date,Description,Debit,Credit\n08/05/2026,STRIPE TRANSFER,,995.00'
    const ask = await call(`/accounts/${bankId}/import`, { text, file_name: 'aug.csv' })
    expect(ask.data.questions).toEqual(['Dates like 08/05/2026 could be month first or day first.'])
    expect(await call(`/accounts/${bankId}/import`, { text, file_name: 'aug.csv', apply: true, expected_plan_hash: ask.data.plan_hash })).toMatchObject({ status: 422, error: 'Confirm the columns first' })
    const sure = { text, file_name: 'aug.csv', mapping: ask.data.csv.mapping }
    const p = await call(`/accounts/${bankId}/import`, sure)
    expect((await call(`/accounts/${bankId}/import`, { ...sure, apply: true, expected_plan_hash: p.data.plan_hash })).status).toBe(201)
    expect((await call(`/accounts/${bankId}/import`, { text, file_name: 'aug.csv' })).data).toMatchObject({ questions: [], already_count: 1 }) // the layout is remembered
    const s = (await call(`/accounts/${bankId}/suggestions`)).data
    const item = s.open_items.find((i: { source: string }) => i.source === 'undeposited')
    expect((await call(`/accounts/${bankId}/matches`, { transaction_ids: [await lineId(99500)], item_ids: [item.id], adjustments: [{ account_id: FEES, amount: '5.00' }] })).status).toBe(201)
    expect(Number((await sb.pg.query<{ b: string }>(`SELECT gl_account_balance('${E}', '${UF}', '2026-08-31') AS b`)).rows[0].b)).toBe(0)
  })

  it('a security deposit applied to rent is never offered as a bank receipt, and the deposits account cannot be posted to from here', async () => {
    const P = '54000000-0000-4000-8000-00000000000a'
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, idempotency_key) VALUES ('${P}', '44000000-0000-4000-8000-000000000001', '2026-08-10', 321.00, 'other', 'deposit-apply:64000000-0000-4000-8000-000000000001');
      SELECT gl_post_ar_batch('${E}', '2026-08-31', '[{"kind":"payment","source_id":"${P}"}]', 't');
      INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('${acct(20)}', '${E}', 'Security Deposits Held', 'liability');
      INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ('${E}', 'deposits_held', '${acct(20)}', 't');`)
    const text = 'Date,Description,Debit,Credit\n08/20/2026,DEPOSIT,,321.00'
    const p = await call(`/accounts/${bankId}/import`, { text, file_name: 'aug20.csv' })
    await call(`/accounts/${bankId}/import`, { text, file_name: 'aug20.csv', apply: true, expected_plan_hash: p.data.plan_hash })
    const s = await call(`/accounts/${bankId}/suggestions`)
    expect(s.data.open_items.filter((i: { source: string }) => i.source === 'undeposited')).toEqual([])
    const line = await lineId(32100)
    expect(s.data.lines).toMatchObject([{ id: line, suggestion: null }])
    const uf = (await sb.pg.query<{ id: string }>(`SELECT l.id FROM gl_journal_lines l JOIN gl_ar_postings x ON x.entry_id = l.entry_id WHERE x.source_id = '${P}' AND l.account_id = '${UF}'`)).rows[0].id
    await expect(sb.pg.query(`SELECT bank_apply_matches('${bankId}', '[{"transaction_ids":["${line}"],"sources":[{"journal_line_id":"${uf}","amount_cents":32100}]}]', false, 't')`)).rejects.toThrow('undeposited payments can go in a deposit')
    expect(await call(`/accounts/${bankId}/post`, { transaction_id: line, memo: 'x', lines: [{ account_id: acct(20), amount: '321.00' }] }))
      .toMatchObject({ status: 422, error: 'Security Deposits Held is kept by its own page. Record this under Books, Security deposits, then match the bank line to it' })
  })

  it('needs an identified admin and never shows database text', async () => {
    expect((await sb.request('/api/banking/accounts', { admin: null })).status).toBe(401)
    expect((await call('/accounts/not-a-uuid')).status).toBe(422)
    expect((await call('/accounts/e4000000-0000-4000-8000-0000000000ff')).status).toBe(404)
  })
})
