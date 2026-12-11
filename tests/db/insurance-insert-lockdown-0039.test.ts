/// <reference types="node" />
// tests/db/insurance-insert-lockdown-0039.test.ts
//
// Migration 0039 (OI-083 follow-up, post-merge REFUTE of #127): tenants write COIs only through
// POST /api/portal/insurance (service role, path pinned to the caller's own folder). The direct
// PostgREST path -- anon key + tenant JWT, INSERT straight into insurance_certificates under
// "tenant_own_insurance_insert" (0004) -- bypassed that pin and let a tenant pick its own status.
//
// Today that policy is inert in production only because tenants has RLS on with no policies (0013), so
// the policy's EXISTS (SELECT ... FROM tenants) sees no rows. The first "tenant reads own row" policy
// on tenants would make it live. These tests reproduce Supabase's default table grants and add exactly
// such a policy, so they exercise the hole 0039 closes, not the accident that currently hides it.
//
// Real PostgreSQL (PGlite), every migration applied in order, each test inside BEGIN ... ROLLBACK.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'

const DIR = join(__dirname, '../../supabase/migrations')
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
const FILE = '0039_insurance_insert_lockdown.sql'

// Same stubs as the other PGlite migration tests, plus the grants Supabase gives anon/authenticated on
// every public table by default (ALTER DEFAULT PRIVILEGES), so table privileges match production.
const STUBS = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
`

const USER = '50000000-0000-0000-0000-000000000001'
const OWN = '30000000-0000-0000-0000-000000000001'
const OTHER = '30000000-0000-0000-0000-000000000002'
const OWN_CERT = '60000000-0000-0000-0000-000000000001'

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
    INSERT INTO auth.users (id) VALUES ('${USER}');
    INSERT INTO tenants (id, name, auth_user_id) VALUES ('${OWN}', 'Own Co', '${USER}'), ('${OTHER}', 'Other Co', NULL);
    INSERT INTO insurance_certificates (id, tenant_id, policy_type, effective_date, expiration_date, document_path, status)
      VALUES ('${OWN_CERT}', '${OWN}', 'property', '2026-01-01', '2027-01-01', '${OWN}/coi.pdf', 'active');
    -- The policy that would make 0004's insert policy live: a tenant may read its own tenants row.
    CREATE POLICY tenant_read_self ON tenants FOR SELECT USING (auth_user_id = auth.uid());
  `)
})

afterEach(async () => { await db.exec('ROLLBACK') })

/** Runs `sql` as the logged-in tenant (role authenticated, JWT sub = USER), inside a savepoint. */
async function asTenant(sql: string): Promise<{ ok: true; rows: unknown[] } | { ok: false; error: string }> {
  await db.exec('SAVEPOINT t')
  try {
    await db.exec(`SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${USER}', true);`)
    const r = await db.query(sql)
    await db.exec('RESET ROLE; RELEASE SAVEPOINT t')
    return { ok: true, rows: r.rows }
  } catch (e) {
    await db.exec('ROLLBACK TO SAVEPOINT t; RESET ROLE')
    return { ok: false, error: (e as Error).message }
  }
}

const FOREIGN_INSERT = `
  INSERT INTO insurance_certificates (tenant_id, policy_type, effective_date, expiration_date, document_path, status)
  VALUES ('${OWN}', 'other', '2026-01-01', '2099-01-01', '${OTHER}/coi.pdf', 'active')`

describe(`${FILE}: no direct tenant writes to insurance_certificates`, () => {
  it('the migration file exists and is applied in order', () => {
    expect(FILES).toContain(FILE)
  })

  it('drops tenant_own_insurance_insert and leaves tenant_own_insurance_select', async () => {
    const r = await db.query<{ policyname: string }>(
      `SELECT policyname FROM pg_policies WHERE tablename = 'insurance_certificates' ORDER BY policyname`)
    expect(r.rows.map((x) => x.policyname)).toEqual(['tenant_own_insurance_select'])
  })

  it('a tenant cannot INSERT a row pointing at another tenant\'s folder, even with a tenants self-read policy', async () => {
    const r = await asTenant(FOREIGN_INSERT)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/permission denied/i)
  })

  it('a tenant cannot UPDATE or DELETE its own certificate directly', async () => {
    const u = await asTenant(`UPDATE insurance_certificates SET document_path = '${OTHER}/coi.pdf', status = 'active' WHERE id = '${OWN_CERT}'`)
    expect(u.ok).toBe(false)
    if (!u.ok) expect(u.error).toMatch(/permission denied/i)
    const d = await asTenant(`DELETE FROM insurance_certificates WHERE id = '${OWN_CERT}'`)
    expect(d.ok).toBe(false)
    if (!d.ok) expect(d.error).toMatch(/permission denied/i)
    const row = await db.query<{ document_path: string }>(`SELECT document_path FROM insurance_certificates WHERE id = '${OWN_CERT}'`)
    expect(row.rows[0].document_path).toBe(`${OWN}/coi.pdf`)
  })

  it('anon cannot write either', async () => {
    await db.exec('SAVEPOINT a')
    let error = ''
    try {
      await db.exec('SET LOCAL ROLE anon')
      await db.query(FOREIGN_INSERT)
    } catch (e) {
      error = (e as Error).message
    }
    await db.exec('ROLLBACK TO SAVEPOINT a; RESET ROLE')
    expect(error).toMatch(/permission denied/i)
  })

  it('a tenant can still SELECT its own certificate (read policy kept) and not another tenant\'s', async () => {
    await db.exec(`INSERT INTO insurance_certificates (tenant_id, policy_type, effective_date, expiration_date)
      VALUES ('${OTHER}', 'property', '2026-01-01', '2027-01-01')`)
    const r = await asTenant('SELECT tenant_id FROM insurance_certificates')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.rows).toEqual([{ tenant_id: OWN }])
  })

  it('the service role (the API) can still insert', async () => {
    await db.exec('SAVEPOINT s')
    await db.exec('SET LOCAL ROLE service_role')
    await db.query(`INSERT INTO insurance_certificates (tenant_id, policy_type, effective_date, expiration_date, document_path)
      VALUES ('${OWN}', 'umbrella', '2026-01-01', '2027-01-01', '${OWN}/umbrella.pdf')`)
    await db.exec('RESET ROLE; RELEASE SAVEPOINT s')
    const r = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM insurance_certificates WHERE policy_type = 'umbrella'`)
    expect(r.rows[0].n).toBe(1)
  })

  it('leaves anon/authenticated with SELECT and REFERENCES only (no TRIGGER, no MAINTAIN, no PUBLIC grant)', async () => {
    const r = await db.query<{ acl: string[] }>(`SELECT relacl::text[] AS acl FROM pg_class WHERE relname = 'insurance_certificates'`)
    const acl = r.rows[0].acl
    for (const role of ['anon', 'authenticated']) {
      const entry = acl.find((a) => a.startsWith(`${role}=`))
      expect(entry, `${role} acl`).toBeDefined()
      const privs = entry!.slice(role.length + 1).split('/')[0]
      expect(privs.split('').sort().join('')).toBe('rx')
    }
    expect(acl.some((a) => a.startsWith('='))).toBe(false)
  })

  it('is re-runnable', async () => {
    await db.exec(readFileSync(join(DIR, FILE), 'utf8'))
    const r = await asTenant(FOREIGN_INSERT)
    expect(r.ok).toBe(false)
  })
})
