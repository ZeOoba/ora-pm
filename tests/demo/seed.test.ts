/// <reference types="node" />
// The sample data is made by the real API on the real schema. If a rule changes so that the seed breaks one, this
// fails here instead of when someone builds the trial version.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: { auth: {} } }))
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { createApp } from '../../server/index'
import { seed } from '../../demo/seed'
import { defaultVoidDate, type VoidDates } from '../../src/lib/void-dates'
import { SAMPLE_ADMIN, type SeedContext } from '../../demo/seed/context'

let sb: PgliteSupabase
let ctx: SeedContext
beforeAll(async () => {
  sb = await startPgliteSupabase({ ADMIN_EMAILS: SAMPLE_ADMIN.email, GL_PERIOD_LOCK_EMAILS: SAMPLE_ADMIN.email })
  ctx = await seed(createApp(), sb.env, sb.client)
}, 240_000)
afterAll(() => sb.stop())

type Tb = { data: { balanced: boolean; debit_cents: number; credit_cents: number; rows: { number: string; balance_cents?: number; debit_cents: number; credit_cents: number }[] } }

describe('sample data', () => {
  it('has three companies on two bases, thirteen leases and twelve months ending last month', () => {
    expect(ctx.companies.map((c) => c.basis)).toEqual(['accrual', 'accrual', 'cash'])
    expect(ctx.leases).toHaveLength(13)
    expect(ctx.months).toHaveLength(12)
    expect(ctx.months[11] < ctx.today.slice(0, 7)).toBe(true)
  })

  it('leaves receivables in the ledger equal to what tenants owe in the app (accrual companies)', async () => {
    for (const c of ctx.companies.filter((x) => x.basis === 'accrual')) {
      const { rows } = await sb.pg.query<{ gl: string; app: string }>(`
        SELECT (SELECT sum(debit_cents - credit_cents) FROM gl_journal_lines WHERE account_id IN ('${c.accounts['1200']}', '${c.accounts['2100']}'))::text AS gl,
               (SELECT round(100 * sum(balance)) FROM ar_ledger WHERE lease_id IN (SELECT l.id FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id = '${c.propertyId}'))::text AS app`)
      expect(rows[0].gl).toBe(rows[0].app)
      expect(Number(rows[0].gl)).not.toBe(0)
    }
  })

  it('balances, keeps money in the bank, and leaves undeposited only what the waiting statement will clear', async () => {
    for (const c of ctx.companies) {
      const tb = await ctx.api<Tb>('GET', `/api/gl/trial-balance?entity_id=${c.id}`)
      expect(tb.data.balanced).toBe(true)
      const bal = async (n: string) => Number((await sb.pg.query<{ b: string }>(`SELECT coalesce(sum(debit_cents - credit_cents), 0)::text AS b FROM gl_journal_lines WHERE account_id = '${c.accounts[n]}'`)).rows[0].b)
      const waiting = c === ctx.companies[0] ? 20_685_00 + 2 * 4_985_00 : 0 // three checks and two wires
      expect(await bal('1050')).toBe(waiting)
      expect(await bal('1000')).toBeGreaterThan(0)
    }
  })

  it('enters each thing on the day it happened', async () => {
    const { rows } = await sb.pg.query<{ late: number; n: number }>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE (approved_at AT TIME ZONE 'America/Chicago')::date <> bill_date)::int AS late FROM bills WHERE status = 'approved'`)
    expect(rows[0].n).toBeGreaterThan(100)
    expect(rows[0].late).toBe(0)
    expect(new Date().getFullYear()).toBe(new Date(globalThis.performance.timeOrigin).getFullYear()) // the real clock is back
  })

  type Check = { key: string; status: string; detail: string; fingerprint: string }
  const pkg = async (c: SeedContext['companies'][number], month: string) => (await ctx.api<{ data: { status: string; state_hash: string; checks: Check[] } }>('GET', `/api/close/${c.id}/${month}`)).data
  const open = (checks: Check[]) => checks.filter((k) => k.status !== 'passed' && k.status !== 'not_applicable').map((k) => [k.key, k.status])

  it('closed every earlier month with a signature, and last month is at a different stage in each company', async () => {
    const [maple, copper, heron] = ctx.companies
    const { rows } = await sb.pg.query<{ entity_id: string; n: number }>('SELECT entity_id, count(*)::int AS n FROM gl_close_signoffs GROUP BY 1')
    expect(Object.fromEntries(rows.map((r) => [r.entity_id, r.n]))).toEqual({ [maple.id]: 11, [copper.id]: 11, [heron.id]: 12 })
    const last = ctx.months[11]
    expect((await pkg(heron, last)).status).toBe('closed')
    expect(open((await pkg(copper, last)).checks)).toEqual([['quickbooks', 'failed']])
    // Undeposited funds and usual accounts settle themselves once the statement is imported and matched.
    expect(open((await pkg(maple, last)).checks)).toEqual([['bank', 'failed'], ['undeposited_funds', 'needs_reason'], ['usual_accounts', 'needs_reason'], ['account_signs', 'needs_reason']])
  })

  it('has one compared month that ties, one explained, and one real difference', async () => {
    type Month = { data: { tied: boolean; unexplained_cents: number; explanations: unknown[]; rows: { number: string; unexplained_cents: number }[] } }
    const [maple, copper, heron] = ctx.companies
    const month = async (id: string, i: number) => (await ctx.api<Month>('GET', `/api/compare/${id}?month=${ctx.months[i]}-01`)).data
    expect(await month(maple.id, 9)).toMatchObject({ tied: true, explanations: [] })
    expect(await month(heron.id, 11)).toMatchObject({ tied: true, explanations: [] })
    const explained = await month(maple.id, 10)
    expect(explained.tied).toBe(true)
    expect(explained.explanations).toHaveLength(2)
    const off = await month(copper.id, 11)
    const twice = Number((await sb.pg.query<{ total_cents: number }>(`SELECT total_cents FROM bills WHERE bill_number LIKE 'Statement %'`)).rows[0].total_cents)
    expect(off.rows.filter((r) => r.unexplained_cents !== 0).map((r) => [r.number, r.unexplained_cents])).toEqual([['2000', -twice], ['5300', twice]])
  })

  it('leaves work for the visitor: open, part-paid and unapproved bills, and work orders in every state', async () => {
    const { rows: bills } = await sb.pg.query<{ status: string; n: number }>(`SELECT CASE WHEN b.status = 'draft' THEN 'draft' WHEN ap_open_cents(b.id) = 0 THEN 'paid' WHEN ap_open_cents(b.id) < b.total_cents THEN 'part' ELSE 'open' END AS status, count(*)::int AS n FROM bills b GROUP BY 1`)
    const n = Object.fromEntries(bills.map((r) => [r.status, r.n]))
    expect(n).toMatchObject({ draft: 1, part: 1 })
    expect(n.open).toBeGreaterThan(2)
    const { rows: wo } = await sb.pg.query<{ status: string }>('SELECT DISTINCT status FROM work_orders ORDER BY 1')
    expect(wo.map((r) => r.status)).toEqual(['cancelled', 'closed', 'done', 'in_progress', 'new', 'scheduled', 'triaged'])
  })

  it('uses reserved addresses only', async () => {
    const { rows } = await sb.pg.query<{ contact_email: string }>('SELECT contact_email FROM tenants UNION ALL SELECT email FROM vendors')
    expect(rows.every((r) => r.contact_email.endsWith('@example.com'))).toBe(true)
  })

  it('dates a void the way the database would, for bills, payments, deposits, transfers and recurring entries', async () => {
    const locked = "EXISTS (SELECT 1 FROM gl_periods p WHERE p.status = 'locked' AND p.entity_id = d.co AND p.period_start = date_trunc('month', d.day)::date)"
    const docs = {
      'ap/bills': "SELECT id, entity_id AS co, posting_date AS day FROM bills b WHERE status = 'approved' AND NOT is_opening AND NOT EXISTS (SELECT 1 FROM bill_payment_applications a WHERE a.bill_id = b.id)",
      'ap/payments': "SELECT id, entity_id AS co, posting_date AS day FROM bill_payments WHERE status = 'posted' AND payer_entity_id IS NULL",
      'deposits/events': "SELECT id, entity_id AS co, event_date AS day FROM deposit_events WHERE kind <> 'opening' AND voided_on IS NULL",
      'owner-funds/transfers': 'SELECT id, coalesce(from_entity_id, to_entity_id) AS co, transfer_date AS day FROM owner_transfers WHERE from_entity_id IS NULL OR to_entity_id IS NULL',
      'close/recurring/entries': 'SELECT id, entity_id AS co, entry_date AS day FROM gl_recurring_entries WHERE void_date IS NULL',
    }
    let opened = 0, moved = 0
    for (const [path, sql] of Object.entries(docs)) {
      // The newest from an open month and from a closed one, where the sample has both.
      const { rows } = await sb.pg.query<{ id: string; day: string; first: string }>(`WITH d AS (${sql}), x AS (SELECT DISTINCT ON (${locked}) * FROM d ORDER BY ${locked}, day DESC) SELECT id, day::text, gl_first_open_date(co, day)::text AS first FROM x`)
      expect(rows.length, path).toBeGreaterThan(0)
      for (const r of rows) {
        const { data } = await ctx.api<{ data: VoidDates }>('GET', `/api/${path}/${r.id}/void-dates`)
        expect([data.from, defaultVoidDate(data)], path).toEqual([r.day, r.first])
        if (r.day === r.first) opened++; else moved++
      }
    }
    expect(opened).toBeGreaterThan(1)
    expect(moved).toBeGreaterThan(1)
  })

  it('names the payee of every uncleared check, and knows which months have a statement', async () => {
    const maple = ctx.companies[0]
    const bank = (await ctx.api<{ data: { id: string }[] }>('GET', `/api/banking/accounts?entity_id=${maple.id}`)).data[0].id
    const { data: rec } = await ctx.api<{ data: { items: { kind: string; description: string; payee: string | null }[] } }>('GET', `/api/banking/accounts/${bank}/reconciliation?statement_date=${new Date(Date.UTC(Number(ctx.months[11].slice(0, 4)), Number(ctx.months[11].slice(5)), 0)).toISOString().slice(0, 10)}`)
    const checks = rec.items.filter((i) => /^check /.test(i.description))
    expect(checks.length).toBeGreaterThan(0)
    expect(checks.map((i) => i.payee)).not.toContain(null)
    const work = (await ctx.api<{ data: { months: string[] } }>('GET', `/api/banking/accounts/${bank}/suggestions`)).data
    expect(work.months).toContain(ctx.months[10])
    expect(work.months).not.toContain(ctx.months[11])
  })

  // The visitor's way through last month, by the same calls the pages make. Last, because it changes the data.
  it('lets a visitor finish last month: import, match, reconcile, find the bill entered twice, answer and sign', async () => {
    const [maple, copper] = ctx.companies
    const last = ctx.months[11]
    const end = (await sb.pg.query<{ d: string }>(`SELECT (date '${last}-01' + interval '1 month' - interval '1 day')::date::text AS d`)).rows[0].d
    expect(ctx.files).toHaveLength(1)
    const file = { text: ctx.files[0].text, file_name: ctx.files[0].name }
    const bank = (await ctx.api<{ data: { id: string }[] }>('GET', `/api/banking/accounts?entity_id=${maple.id}`)).data[0].id
    const at = `/api/banking/accounts/${bank}`
    const plan = await ctx.api<{ data: { plan_hash: string; questions: string[]; new_count: number } }>('POST', `${at}/import`, file)
    expect(plan.data).toMatchObject({ questions: [], new_count: 9 })
    await ctx.api('POST', `${at}/import`, { ...file, apply: true, expected_plan_hash: plan.data.plan_hash })
    const auto = await ctx.api<{ data: { plan_hash: string; matches: { items: unknown[] }[] } }>('POST', `${at}/matches/auto`, {})
    await ctx.api('POST', `${at}/matches/auto`, { apply: true, expected_plan_hash: auto.data.plan_hash })
    type Work = { data: { lines: { id: string; description: string; amount_cents: number; suggestion: { item_ids: string[] } | null; rule: { memo: string; lines: { account_id: string; net_cents: number }[] } | null }[] } }
    const seen: Record<string, string> = {}
    for (let guard = 0; guard < 9; guard++) {
      const line = (await ctx.api<Work>('GET', `${at}/suggestions`)).data.lines[0]
      if (!line) break
      seen[line.description] = line.suggestion ? 'suggested' : line.rule ? 'saved split' : 'nothing'
      if (line.suggestion) await ctx.api('POST', `${at}/matches`, { transaction_ids: [line.id], item_ids: line.suggestion.item_ids })
      else {
        const lines = line.rule?.lines.map((l) => ({ account_id: l.account_id, amount: (Math.abs(l.net_cents) / 100).toFixed(2) })) ?? [{ account_id: maple.accounts['5200'], amount: (Math.abs(line.amount_cents) / 100).toFixed(2) }]
        await ctx.api('POST', `${at}/post`, { transaction_id: line.id, memo: line.rule?.memo ?? 'Door hardware', lines })
      }
    }
    expect(seen).toMatchObject({ 'WIRE IN PAPER LANTERN TEST PRINTS': 'suggested', 'EXAMPLE SAVINGS LOAN PMT': 'saved split', 'MONTHLY SERVICE CHARGE': 'saved split', 'POS PURCHASE EXAMPLE HARDWARE': 'nothing' })
    const closing = file.text.split(',').at(-1)!
    const { data: rec } = await ctx.api<{ data: { id: string } }>('POST', `${at}/reconciliation`, { statement_date: end, closing_balance: closing })
    await ctx.api('POST', `/api/banking/reconciliations/${rec.id}/freeze`, { closing_balance_cents: Math.round(Number(closing) * 100) })

    const before = await pkg(maple, last)
    expect(open(before.checks)).toEqual([['account_signs', 'needs_reason']])
    await ctx.api('POST', `/api/close/${maple.id}/${last}/acknowledge`, { check: 'account_signs', fingerprint: before.checks.find((k) => k.key === 'account_signs')!.fingerprint, reason: 'Paid ahead' })
    await ctx.api('POST', `/api/close/${maple.id}/${last}/sign`, { state_hash: (await pkg(maple, last)).state_hash })
    expect((await pkg(maple, last)).status).toBe('closed')

    const twice = (await sb.pg.query<{ id: string }>(`SELECT id FROM bills WHERE bill_number LIKE 'Statement %'`)).rows[0].id
    const dates = (await ctx.api<{ data: VoidDates }>('GET', `/api/ap/bills/${twice}/void-dates`)).data
    await ctx.api('POST', `/api/ap/bills/${twice}/void`, { reason: 'Entered twice', date: defaultVoidDate(dates) })
    expect(open((await pkg(copper, last)).checks)).toEqual([])
    await ctx.api('POST', `/api/close/${copper.id}/${last}/sign`, { state_hash: (await pkg(copper, last)).state_hash })
    expect((await pkg(copper, last)).status).toBe('closed')
  })
})
