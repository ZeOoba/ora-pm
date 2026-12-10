/// <reference types="node" />
// tests/db/autopay-rent-only-0038.test.ts
//
// Migration 0038 (audit 2026-12-10, ora-pm #1, HIGH): reserve_autopay_payment() counts ONLY this period's
// monthly auto lines -- the lines the cron's variance check reviews (MONTHLY_AUTO_TYPES, server/routes/cron.ts).
// Manual charges, CAM true-ups, late fees and other periods' lines stay on the ledger for manual collection.
// Real PostgreSQL (PGlite), every migration applied in order, each test inside BEGIN ... ROLLBACK -- the same
// harness as tests/db/autopay-reservation-0031.test.ts, whose outcome tests also run against 0038's body.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { MONTHLY_AUTO_TYPES } from '../../server/routes/cron'

const DIR = join(__dirname, '../../supabase/migrations')
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
const FILE = '0038_autopay_rent_only.sql'

const STUBS = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
`

const PROP = '10000000-0000-0000-0000-000000000001'
const UNIT = '20000000-0000-0000-0000-000000000001'
const TENANT = '30000000-0000-0000-0000-000000000001'
const LEASE = '40000000-0000-0000-0000-000000000001'
const START = '2026-06-01'
const END = '2026-06-30'
const TODAY = '2026-06-03'

let db: PGlite

beforeAll(async () => {
  db = new PGlite({ extensions: { btree_gist } })
  await db.exec(STUBS)
  for (const f of FILES) await db.exec(readFileSync(join(DIR, f), 'utf8'))
}, 120_000)

afterAll(async () => { await db?.close() })

beforeEach(async () => {
  await db.exec('BEGIN')
  await db.exec(`
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('${PROP}', 'P', '1 Main', 'Columbus', 'OH', '43215');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${UNIT}', '${PROP}', '100', 1000);
    INSERT INTO tenants (id, name) VALUES ('${TENANT}', 'Acme');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly) VALUES
      ('${LEASE}', '${TENANT}', '${UNIT}', '2020-01-01', '2030-12-31', 5000);
  `)
})

afterEach(async () => { await db.exec('ROLLBACK') })

let keySeq = 0

type Outcome = Record<string, unknown> & { outcome: string }
async function reserve(): Promise<Outcome> {
  const r = await db.query<{ r: Outcome }>('SELECT reserve_autopay_payment($1, $2, $3, $4, $5) AS r', [LEASE, START, END, TODAY, `Autopay — ${START}`])
  return r.rows[0].r
}
async function line(amount: string, type: string, source: 'auto' | 'manual', periodStart = START, due = '2026-06-05') {
  keySeq++
  await db.query(
    `INSERT INTO charges (lease_id, charge_date, due_date, period_start, period_end, type, amount, source, idempotency_key)
     VALUES ($1, $2, $3, $2, $2, $4, $5, $6, $7)`,
    [LEASE, periodStart, due, type, amount, source, `l-${keySeq}`],
  )
}
async function autopayRowCount() {
  return (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM payments WHERE lease_id = '${LEASE}' AND autopay_period IS NOT NULL`)).rows[0].n
}

describe('migration 0038 — shape', () => {
  const sql = readFileSync(join(DIR, FILE), 'utf8')
  const fn = (text: string) => text.slice(text.indexOf('CREATE OR REPLACE FUNCTION reserve_autopay_payment('), text.indexOf('GRANT EXECUTE ON FUNCTION reserve_autopay_payment'))

  it('lists exactly MONTHLY_AUTO_TYPES — the set the cron\'s variance check reviews', () => {
    const m = fn(sql).match(/c\.type IN \(([^)]*)\)/)
    expect(m).toBeTruthy()
    const types = new Set([...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]))
    expect(types).toEqual(MONTHLY_AUTO_TYPES)
  })

  it('changes only section (c) of 0031: every other line of the function body is identical', () => {
    const strip = (t: string) => t.replace(/--[^\n]*/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '')
    const before = strip(fn(readFileSync(join(DIR, '0031_autopay_reservation.sql'), 'utf8')))
    const after = strip(fn(sql))
    const added = after.filter((l) => !before.includes(l))
    expect(added.map((l) => l.trim())).toEqual([
      "AND c.source = 'auto'",
      "AND c.type IN ('rent', 'cam_estimate', 'utility_water', 'utility_gas', 'utility_electric', 'utility_other', 'other')",
      'AND c.period_start = p_period_start',
    ])
    expect(before.filter((l) => !after.includes(l))).toEqual([])
  })

  it('is still service_role only', async () => {
    const r = await db.query<{ anon: boolean; authn: boolean; svc: boolean }>(`
      SELECT has_function_privilege('anon', 'reserve_autopay_payment(uuid, date, date, date, text)', 'EXECUTE') AS anon,
             has_function_privilege('authenticated', 'reserve_autopay_payment(uuid, date, date, date, text)', 'EXECUTE') AS authn,
             has_function_privilege('service_role', 'reserve_autopay_payment(uuid, date, date, date, text)', 'EXECUTE') AS svc`)
    expect(r.rows[0]).toEqual({ anon: false, authn: false, svc: true })
  })
})

describe('reserve_autopay_payment() after 0038 — debits the reviewed monthly lines only', () => {
  it('the audit case: $5,000 rent + a mis-keyed $40,000 manual charge due in the period reserves $5,000', async () => {
    await line('5000.00', 'rent', 'auto')
    await line('40000.00', 'other', 'manual')
    expect(await reserve()).toMatchObject({ outcome: 'reserved', amount_cents: 500000, period_charges_cents: 500000 })
  })

  it.each([
    ['an approved CAM true-up (manual)', 'cam_true_up', 'manual', START],
    ['an auto late fee', 'late_fee', 'auto', START],
    ['a manual rent line', 'rent', 'manual', START],
    ['a manual percentage rent line', 'percentage_rent', 'manual', START],
    ['a security deposit', 'security_deposit', 'manual', START],
    ['another period\'s auto rent line due in this period', 'rent', 'auto', '2026-05-01'],
  ])('%s is not counted', async (_label, type, source, periodStart) => {
    await line('5000.00', 'rent', 'auto')
    await line('1800.00', type, source as 'auto' | 'manual', periodStart)
    expect(await reserve()).toMatchObject({ outcome: 'reserved', amount_cents: 500000, period_charges_cents: 500000 })
  })

  it('counts every monthly auto type for the period', async () => {
    await line('5000.00', 'rent', 'auto')
    await line('400.00', 'cam_estimate', 'auto')
    await line('60.00', 'utility_water', 'auto')
    await line('25.50', 'other', 'auto')
    expect(await reserve()).toMatchObject({ outcome: 'reserved', amount_cents: 548550, period_charges_cents: 548550 })
  })

  it('only extras due in the period: nothing_due, and nothing is written', async () => {
    await line('40000.00', 'other', 'manual')
    await line('50.00', 'late_fee', 'auto')
    expect(await reserve()).toMatchObject({ outcome: 'nothing_due', period_charges_cents: 0 })
    expect(await autopayRowCount()).toBe(0)
  })

  it('a monthly line due outside the period is not counted even when stamped for it', async () => {
    await line('5000.00', 'rent', 'auto', START, '2026-07-02')
    expect(await reserve()).toMatchObject({ outcome: 'nothing_due', period_charges_cents: 0 })
  })

  it('KNOWN GAP (fails safe): a check dated in the period for an extra still lowers the rent debit', async () => {
    await line('5000.00', 'rent', 'auto')
    await line('700.00', 'other', 'manual')
    await db.query(`INSERT INTO payments (lease_id, payment_date, amount, method) VALUES ($1, '2026-06-02', 700, 'check')`, [LEASE])
    expect(await reserve()).toMatchObject({ outcome: 'reserved', amount_cents: 430000 })
  })
})
