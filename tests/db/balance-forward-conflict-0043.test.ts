/// <reference types="node" />
// Migration 0043 on real PostgreSQL (PGlite): a balance that moved since the preview is refused with a code
// PostgREST does not retry. Same harness as extend-lease-0042.test.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { migrationFiles, readMigration } from '../fixtures/pg-migrations'

const STUBS = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY[name] $$;
`
const LEASE = '40000000-0000-0000-0000-000000000001'
let db: PGlite

beforeAll(async () => {
  db = new PGlite({ extensions: { btree_gist } })
  await db.exec(STUBS)
  for (const f of migrationFiles()) await db.exec(readMigration(f))
  await db.exec(`
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('10000000-0000-0000-0000-000000000001', 'P', '1 Main', 'Columbus', 'OH', '43215');
    INSERT INTO units (id, property_id, suite, sf, status) VALUES ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '100', 5000, 'occupied');
    INSERT INTO tenants (id, name) VALUES ('30000000-0000-0000-0000-000000000001', 'Co');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly, cam_estimate_monthly, status)
      VALUES ('${LEASE}', '30000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '2022-01-01', '2027-12-31', 1000, 100, 'active');
  `)
}, 120_000)
afterAll(async () => { await db?.close() })

const refusal = (sql: string) => db.query(sql).then(() => null, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }))
const apply = (expected: number) => `SELECT * FROM apply_balance_forwards('2026-09-30', 'manual', NULL, 'a', '[{"lease_id":"${LEASE}","qb_balance":5,"expected_app_balance":${expected}}]')`

describe('migration 0043', () => {
  it('apply_balance_forwards refuses a moved balance with 23505, and the same words', async () => {
    expect(await refusal(apply(999))).toEqual({ code: '23505', message: expect.stringMatching(/^bf: lease .* is now 0\.0+, not 999 as previewed; preview again$/) })
  })

  it('a direct insert with a moved balance is refused the same way', async () => {
    expect(await refusal(`INSERT INTO balance_forwards (lease_id, as_of, qb_balance, app_balance, amount, source, created_by) VALUES ('${LEASE}', '2026-09-30', 5, 999, -994, 'manual', 'a')`))
      .toEqual({ code: '23505', message: expect.stringMatching(/^bf: lease .*; preview again$/) })
  })

  it('an unchanged balance still saves, and API users still cannot run the function', async () => {
    expect((await db.query(apply(0))).rows).toHaveLength(1)
    expect((await db.query(`SELECT has_function_privilege('authenticated', 'apply_balance_forwards(date,text,text,text,jsonb)', 'EXECUTE') AS a, has_function_privilege('service_role', 'apply_balance_forwards(date,text,text,text,jsonb)', 'EXECUTE') AS s`)).rows).toEqual([{ a: false, s: true }])
  })

  it('no installed function raises 40001', async () => {
    expect((await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosrc ~* '(serialization_failure|40001)'`)).rows).toEqual([])
  })

  it('changes nothing in the 0032 functions but the code', () => {
    const body = (file: string, fn: string) => {
      const sql = readMigration(file).replace(/\r\n/g, '\n')
      const from = sql.indexOf(`CREATE OR REPLACE FUNCTION ${fn}(`)
      return sql.slice(from, sql.indexOf('\nEND $$;', from))
    }
    for (const fn of ['apply_balance_forwards', 'balance_forward_insert_guard']) {
      const old = body('0032_gl_balance_forwards.sql', fn)
      expect(old).toContain("'serialization_failure'")
      expect(body('0043_balance_forward_conflict_code.sql', fn)).toBe(old.replace("'serialization_failure'", "'unique_violation'"))
    }
  })
})
