/// <reference types="node" />
// tests/db/cam-prior-estimates-migration-0040.test.ts: the 0040 columns and CHECKs on real PostgreSQL (PGlite).
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'


const FILE = '0040_cam_prior_system_estimates.sql'
const DIR = join(__dirname, '../../supabase/migrations')
const LEASE = `'40000000-0000-0000-0000-0000000000a1'`

const STUBS = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
`

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite({ extensions: { btree_gist } })
  await pg.exec(STUBS)
  // The row below is inserted BEFORE 0040 runs: it stands for the drafts already in production.
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.sql') && x < FILE).sort()) await pg.exec(readFileSync(join(DIR, f), 'utf8'))
  await pg.exec(`
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('10000000-0000-0000-0000-0000000000a1', 'P', '1 Main', 'Easton', 'MD', '21601');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('20000000-0000-0000-0000-0000000000a1', '10000000-0000-0000-0000-0000000000a1', '507', 6000);
    INSERT INTO tenants (id, name) VALUES ('30000000-0000-0000-0000-0000000000a1', 'T');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly)
      VALUES (${LEASE}, '30000000-0000-0000-0000-0000000000a1', '20000000-0000-0000-0000-0000000000a1', '2024-07-01', '2029-06-30', 1000);
  `)
  await pg.exec(`INSERT INTO cam_reconciliations ${YEAR_ROW}`)
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.sql') && x >= FILE).sort()) await pg.exec(readFileSync(join(DIR, f), 'utf8'))
}, 120_000)

afterAll(async () => { await pg?.close() })

const YEAR_ROW = `(lease_id, reconciliation_year, total_property_recoverable_expenses, tenant_pro_rata_share_pct, estimated_cam_paid, actual_cam_owed, true_up_amount)
  VALUES (${LEASE}, 2025, 25000, 0.02, 0, 500, 500)`
const FULL = { prior_system_estimates: '0', prior_system_estimate_months: `'{1,2}'`, prior_system_app_billed: '35', prior_system_estimates_by: `'a@example.test'`, prior_system_estimates_at: 'now()', prior_system_estimates_note: `'ledger'` }
const set = (v: Record<string, string>) => pg.exec(`UPDATE cam_reconciliations SET ${Object.entries(v).map(([k, x]) => `${k} = ${x}`).join(', ')}`)

describe('migration 0040 on real Postgres', () => {
  beforeEach(async () => { await pg.exec('BEGIN') })
  afterEach(async () => { await pg.exec('ROLLBACK') })

  it('leaves an existing draft unanswered and its figures alone', async () => {
    const r = await pg.query<Record<string, unknown>>('SELECT status, true_up_amount::text AS t, estimate_months_unbilled AS m, prior_system_estimates AS p FROM cam_reconciliations')
    expect(r.rows).toEqual([{ status: 'draft', t: '500.00', m: null, p: null }])
  })
  it('stores a complete answer and the month list', async () => {
    await set({ ...FULL, estimate_months_unbilled: `'{1,2}'` })
    const r = await pg.query<Record<string, unknown>>('SELECT estimate_months_unbilled AS m, prior_system_estimate_months AS a FROM cam_reconciliations')
    expect(r.rows).toEqual([{ m: [1, 2], a: [1, 2] }])
  })
  it('refuses a negative amount', async () => {
    await expect(set({ ...FULL, prior_system_estimates: '-0.01' })).rejects.toThrow(/prior_estimates_check/)
  })
  it.each(Object.keys(FULL))('refuses an answer missing %s', async (k) => {
    await expect(set({ ...FULL, [k]: 'NULL' })).rejects.toThrow(/prior_estimates_complete_check/)
  })
  it('is re-runnable', async () => {
    await expect(pg.exec(readFileSync(join(DIR, FILE), 'utf8'))).resolves.not.toThrow()
  })
})
