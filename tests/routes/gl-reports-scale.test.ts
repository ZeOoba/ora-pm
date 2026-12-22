/// <reference types="node" />
// Twenty companies through the real app and schema. Cloudflare's Free plan allows 50 subrequests per
// request (developers.cloudflare.com/workers/platform/limits), so the number of reads must not grow
// with the number of companies or periods.
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
let calls = 0
let realFetch: typeof fetch
const N = 20
const ent = (i: number) => `e2000000-0000-4000-8000-${String(i).padStart(12, '0')}`
const ids = Array.from({ length: N }, (_, i) => ent(i + 1))
beforeAll(async () => {
  sb = await startPgliteSupabase()
  // 100 accounts each, an opening balance, and entries in 24 months.
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis, ledger_start_date) SELECT ('e2000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, 'Scale ' || i || ' LLC', 'accrual', '2024-01-01' FROM generate_series(1, ${N}) i;
    INSERT INTO gl_accounts (entity_id, qb_name, account_type, qb_account_type) SELECT e.id, 'Expense ' || n, 'expense', 'EXP' FROM gl_entities e, generate_series(1, 98) n;
    INSERT INTO gl_accounts (entity_id, qb_name, account_type, qb_account_type) SELECT id, 'Checking', 'asset', 'BANK' FROM gl_entities;
    INSERT INTO gl_accounts (entity_id, qb_name, account_type, qb_account_type) SELECT id, 'Contributions', 'equity', 'EQUITY' FROM gl_entities;
    SELECT gl_post_opening_balance(e.id, '2024-01-01', (SELECT jsonb_agg(CASE qb_name WHEN 'Checking' THEN jsonb_build_object('account_id', id, 'debit_cents', 100000000) ELSE jsonb_build_object('account_id', id, 'credit_cents', 100000000) END) FROM gl_accounts WHERE entity_id = e.id AND qb_name IN ('Checking', 'Contributions')), 't') FROM gl_entities e;
    SELECT gl_post_entry(e.id, (DATE '2024-01-15' + make_interval(months => m))::date, 'costs', 'manual', 't',
      (SELECT jsonb_agg(CASE qb_name WHEN 'Checking' THEN jsonb_build_object('account_id', id, 'credit_cents', 98 * (100 + m)) ELSE jsonb_build_object('account_id', id, 'debit_cents', 100 + m) END) FROM gl_accounts WHERE entity_id = e.id AND qb_name <> 'Contributions'))
      FROM gl_entities e, generate_series(0, 23) m;`)
  realFetch = globalThis.fetch
  globalThis.fetch = ((...a: Parameters<typeof fetch>) => { calls++; return realFetch(...a) }) as typeof fetch
}, 180_000)
afterAll(async () => { globalThis.fetch = realFetch; await sb.stop() })

const cost = (from: number, to: number) => { let s = 0; for (let m = from; m <= to; m++) s += 98 * (100 + m); return s }
type St = { ok: boolean; problems: string[]; rows: { label: string; values: (number | null)[] }[] }
it.each([
  ['balance sheet, two mid-month dates', '/balance-sheet?as_of=2025-12-20&compare_as_of=2024-11-20', 'Total assets', [N * (100000000 - cost(0, 23)), N * (100000000 - cost(0, 10))]],
  ['income statement, two comparisons', '/income-statement?from=2025-09-10&to=2025-10-20&compare=prior_period,prior_year', 'Net income', [-N * cost(20, 21), -N * cost(19, 19)]],
  ['by month', '/income-statement-months?through=2025-12-31', 'Net income', [-N * cost(12, 12), -N * cost(13, 13)]],
  ['cash flow', '/cash-flow?from=2025-10-10&to=2025-12-20&view=total', 'Change in cash', [-N * cost(21, 23)]],
  ['trial balance', '/trial-balance?as_of=2025-12-31', 'Checking', [100000000 - cost(0, 23)]],
] as [string, string, string, number[]][])('%s: 20 companies in one request budget', async (_n, path, label, want) => {
  calls = 0
  const res = await sb.request(`/api/gl-reports${path}&entity_ids=${ids.join(',')}`)
  const { data } = await res.json() as { data: St }
  expect(data.problems).toEqual([])
  expect(data.rows.find((r) => r.label === label && r.values[0] !== null)!.values.slice(0, want.length)).toEqual(want)
  console.log(`${_n}: ${calls} requests`)
  expect(calls).toBeLessThanOrEqual(20)
}, 120_000)
