/// <reference types="node" />
// 0041 on real PostgreSQL: which stored lease dates reach the critical_dates view, and when.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'

const DIR = join(__dirname, '../../supabase/migrations')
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
const L = '40000000-0000-0000-0000-000000000001'
type Row = { date_type: string; reference_id: string; days_until: number; urgency: string; description: string | null; lease_id: string | null }
let db: PGlite

beforeAll(async () => {
  db = new PGlite({ extensions: { btree_gist } })
  await db.exec(STUBS)
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(DIR, f), 'utf8'))
  await db.exec(`
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('10000000-0000-0000-0000-000000000001', 'P', '1 Main', 'Columbus', 'OH', '43215');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '100', 5000);
    INSERT INTO tenants (id, name) VALUES ('30000000-0000-0000-0000-000000000001', 'Acme');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly, status) VALUES
      ('${L}', '30000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', CURRENT_DATE - 1000, CURRENT_DATE + 2000, 5000, 'active');`)
}, 120_000)
afterAll(async () => { await db?.close() })

/** Rows of the view after `sql`, inside a rolled-back transaction. */
async function view(sql: string): Promise<Row[]> {
  await db.exec('BEGIN')
  try {
    await db.exec(sql)
    return (await db.query<Row>('SELECT * FROM critical_dates')).rows
  } finally { await db.exec('ROLLBACK') }
}
const stored = (kind: string, days: number) =>
  `INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source) VALUES ('${L}', CURRENT_DATE + (${days}), '${kind}', 'd', 'abstract');`
const cpi = (first: string, cadence = 12, extra = '') =>
  `INSERT INTO lease_escalation_rules (lease_id, kind, cadence_months, first_adjustment_date, applies_until, cpi_floor, cpi_cap, source${extra && ', superseded_at'})
   VALUES ('${L}', 'cpi', ${cadence}, ${first}, CURRENT_DATE + 2000, 0.02, 0.05, 'manual'${extra});
   UPDATE lease_escalation_rules SET created_at = now() - INTERVAL '1200 days';`

describe('critical_dates (0041)', () => {
  it.each<[string, number, boolean]>([
    ['option_notice', 180, true], ['option_notice', 181, false], ['option_notice', -30, true], ['option_notice', -31, false],
    ['termination_notice', 180, true], ['rent_step', 90, true], ['rent_step', 91, false], ['rent_step', 0, true], ['rent_step', -1, false],
    ['concession_end', -1, false], ['other', 90, true], ['other', 91, false], ['expiration', 10, false],
  ])('%s %i days out → listed %s', async (kind, days, listed) => {
    const rows = await view(stored(kind, days))
    expect(rows.map((r) => r.date_type)).toEqual(listed ? [kind] : [])
    if (listed) expect(rows[0]).toMatchObject({ days_until: days, description: 'd', lease_id: L })
  })

  it('covers pending leases and drops ended ones', async () => {
    expect(await view(stored('option_notice', 10) + `UPDATE leases SET status = 'pending';`)).toHaveLength(1)
    expect(await view(stored('option_notice', 10) + `UPDATE leases SET status = 'terminated';`)).toHaveLength(0)
  })

  it('treats a date taken from a lease provision as a notice', async () => {
    const at = (days: number) => `INSERT INTO lease_provisions (id, lease_id, category, summary, source) VALUES ('70000000-0000-0000-0000-000000000001', '${L}', 'relocation', 's', 'manual');
      INSERT INTO lease_critical_dates (lease_id, provision_id, critical_date, kind, description, source) VALUES ('${L}', '70000000-0000-0000-0000-000000000001', CURRENT_DATE + ${days}, 'other', 'Notice deadline: s', 'abstract');`
    expect((await view(at(150))).map((r) => r.date_type)).toEqual(['notice_deadline'])
    expect(await view(at(181))).toHaveLength(0)
  })

  it('leaves out CPI adjustments from before the rule was entered', async () => {
    const entered = (days: number) => `UPDATE lease_escalation_rules SET created_at = now() - INTERVAL '${days} days';`
    expect(await view(cpi('CURRENT_DATE - 100') + entered(0))).toHaveLength(0)
    expect(await view(cpi('CURRENT_DATE - 100') + entered(150))).toHaveLength(1)
  })

  it('lists the current CPI adjustment, with floor and cap, and keeps a passed one overdue', async () => {
    const soon = await view(cpi('CURRENT_DATE + 45'))
    expect(soon).toHaveLength(1)
    expect(soon[0]).toMatchObject({ date_type: 'cpi_adjustment', days_until: 45, urgency: 'warning', lease_id: L })
    expect(soon[0].description).toContain('floor 2.00%; cap 5.00%')
    const passed = await view(cpi('CURRENT_DATE - 100'))
    expect(passed.map((r) => [r.days_until, r.urgency])).toEqual([[-100, 'overdue']])
  })

  it('shows only the latest passed adjustment, plus the next when it is near', async () => {
    const rows = await view(cpi(`(CURRENT_DATE - INTERVAL '25 months')::date`))
    expect(rows).toHaveLength(1)
    expect(rows[0].days_until).toBeLessThan(0)
    const two = await view(cpi(`(CURRENT_DATE - INTERVAL '11 months')::date`))
    expect(two).toHaveLength(2)
    expect(new Set(two.map((r) => r.reference_id)).size).toBe(2)
  })

  it('gives a CPI date the same id on every read (the alert log is keyed on it)', async () => {
    const sql = `INSERT INTO lease_escalation_rules (id, lease_id, kind, cadence_months, first_adjustment_date, source) VALUES ('60000000-0000-0000-0000-000000000001', '${L}', 'cpi', 12, '2020-01-31', 'manual');`
    expect((await view(sql)).map((r) => r.reference_id)).toEqual((await view(sql)).map((r) => r.reference_id))
  })

  it('clears once a rent row for the adjustment exists, and ignores superseded and fixed rules', async () => {
    const row = `INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) VALUES ('${L}', CURRENT_DATE - 100, CURRENT_DATE + 2000, 5200, 'manual');`
    expect(await view(cpi('CURRENT_DATE - 100') + row)).toHaveLength(0)
    expect(await view(cpi('CURRENT_DATE - 100', 12, ', now()'))).toHaveLength(0)
    expect(await view(`INSERT INTO lease_escalation_rules (lease_id, kind, value, first_adjustment_date, source) VALUES ('${L}', 'fixed_pct', 0.03, CURRENT_DATE + 10, 'manual');`)).toHaveLength(0)
  })

  it('stops at the end of the lease, and leaves lease expirations and COIs as they were', async () => {
    expect((await view(cpi('CURRENT_DATE + 45') + `UPDATE leases SET end_date = CURRENT_DATE + 40;`)).map((r) => r.date_type)).toEqual(['lease_expiration'])
    const coi = await view(`INSERT INTO insurance_certificates (tenant_id, policy_type, effective_date, expiration_date) VALUES ('30000000-0000-0000-0000-000000000001', 'general_liability', CURRENT_DATE - 360, CURRENT_DATE + 5);`)
    expect(coi).toHaveLength(1)
    expect(coi[0]).toMatchObject({ date_type: 'insurance_expiry', days_until: 5, urgency: 'urgent', lease_id: null })
  })

  it('keeps security_invoker', async () => {
    const r = await db.query<{ o: string[] }>(`SELECT reloptions AS o FROM pg_class WHERE relname = 'critical_dates'`)
    expect(r.rows[0].o).toContain('security_invoker=true')
  })
})
