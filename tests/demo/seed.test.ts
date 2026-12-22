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
  it('has three companies on two bases, a dozen leases and twelve months ending last month', () => {
    expect(ctx.companies.map((c) => c.basis)).toEqual(['accrual', 'accrual', 'cash'])
    expect(ctx.leases).toHaveLength(12)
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

  it('uses reserved addresses only', async () => {
    const { rows } = await sb.pg.query<{ contact_email: string }>('SELECT contact_email FROM tenants UNION ALL SELECT email FROM vendors')
    expect(rows.every((r) => r.contact_email.endsWith('@example.com'))).toBe(true)
  })
})
