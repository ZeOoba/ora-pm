/// <reference types="node" />
// The sample data is made by the real API on the real schema. If a rule changes so that the seed breaks one, this
// fails here instead of when someone builds the trial version.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { createApp } from '../../server/index'
import { seed } from '../../demo/seed'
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

  it('balances, keeps money in the bank and nothing in undeposited funds', async () => {
    for (const c of ctx.companies) {
      const tb = await ctx.api<Tb>('GET', `/api/gl/trial-balance?entity_id=${c.id}`)
      expect(tb.data.balanced).toBe(true)
      const bal = async (n: string) => Number((await sb.pg.query<{ b: string }>(`SELECT coalesce(sum(debit_cents - credit_cents), 0)::text AS b FROM gl_journal_lines WHERE account_id = '${c.accounts[n]}'`)).rows[0].b)
      expect(await bal('1050')).toBe(0)
      expect(await bal('1000')).toBeGreaterThan(0)
    }
  })

  it('enters each thing on the day it happened', async () => {
    const { rows } = await sb.pg.query<{ late: number; n: number }>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE (approved_at AT TIME ZONE 'America/Chicago')::date <> bill_date)::int AS late FROM bills WHERE status = 'approved'`)
    expect(rows[0].n).toBeGreaterThan(100)
    expect(rows[0].late).toBe(0)
    expect(new Date().getFullYear()).toBe(new Date(globalThis.performance.timeOrigin).getFullYear()) // the real clock is back
  })

  it('ties payables, deposits and affiliates, and the month-end close is held up only by what is not built', async () => {
    type Check = { key: string; status: string; detail: string }
    for (const c of ctx.companies) {
      const pkg = await ctx.api<{ data: Record<string, unknown> }>('GET', `/api/close/${c.id}/${ctx.months[11]}`)
      const checks = (pkg.data.checks ?? (pkg.data.state as { checks: Check[] }).checks) as Check[]
      const failed = checks.filter((k) => k.status === 'failed').map((k) => k.key)
      expect(failed, JSON.stringify(checks.filter((k) => k.status === 'failed'))).toEqual(['bank', 'quickbooks'])
      for (const key of ['tenant_balances', 'deposits', 'affiliates', 'trial_balance']) expect([key, checks.find((k) => k.key === key)?.status]).toEqual([key, 'passed'])
    }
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
})
