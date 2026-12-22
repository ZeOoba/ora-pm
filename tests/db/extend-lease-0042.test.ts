/// <reference types="node" />
// extend_lease() (migration 0042) on real PostgreSQL (PGlite), fed by the real planner and checked with the real
// billing code. Same harness as activate-pending-leases-0034.test.ts.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { planLeaseExtension, type ExtensionInput, type ExtensionState } from '../../server/lib/lease-extension'
import { buildMonthlyCharges } from '../../server/lib/billing'

const DIR = join(__dirname, '../../supabase/migrations')
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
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
const T1 = '30000000-0000-0000-0000-000000000001'
const T2 = '30000000-0000-0000-0000-000000000002'
const L = '40000000-0000-0000-0000-000000000001'
const NEXT = '40000000-0000-0000-0000-000000000002'
const TODAY = '2026-12-22'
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
    INSERT INTO units (id, property_id, suite, sf, status) VALUES ('${UNIT}', '${PROP}', '100', 5000, 'occupied');
    INSERT INTO tenants (id, name) VALUES ('${T1}', 'Co'), ('${T2}', 'Next Co');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly, cam_estimate_monthly, status)
      VALUES ('${L}', '${T1}', '${UNIT}', '2022-01-01', '2026-12-31', 1000, 100, 'active');
    INSERT INTO renewals (lease_id, expiration_date, status, target_decision_date, proposed_terms, notes) VALUES ('${L}', '2026-12-31', 'declined', '2026-09-01', '{"rent": 999}', 'Old note');
  `)
})
afterEach(async () => { await db.exec('ROLLBACK') })

const rows = async <T>(sql: string) => (await db.query<T>(sql)).rows
type Rent = ExtensionState['rent'][number]
type Rec = ExtensionState['recurring'][number]
async function state(): Promise<ExtensionState> {
  const [lease] = await rows<ExtensionState['lease']>(`SELECT id, status, start_date::text, end_date::text, base_rent_monthly::float8, cam_estimate_monthly::float8 FROM leases WHERE id = '${L}'`)
  return {
    lease,
    rent: await rows<Rent>(`SELECT id, effective_start::text, effective_end::text, base_rent_monthly::float8, superseded_at::text FROM lease_rent_schedule WHERE lease_id = '${L}'`),
    recurring: await rows<Rec>(`SELECT id, type, charge_code, description, amount_monthly::float8, effective_start::text, effective_end::text, superseded_at::text FROM lease_recurring_charges WHERE lease_id = '${L}'`),
    concessions: [], others: [], openNotices: [], cpiRules: [],
  }
}
const INPUT: ExtensionInput = {
  expected_end_date: '2026-12-31', new_end_date: '2028-12-31',
  rent_steps: [{ effective_start: '2027-01-01', base_rent_monthly: 1100 }, { effective_start: '2028-01-01', base_rent_monthly: 1200 }],
}
async function payload(over: Partial<ExtensionInput> = {}) {
  const s = await state()
  const i = { ...INPUT, ...over }
  const r = planLeaseExtension(s, i, TODAY)
  if ('problem' in r) throw new Error(r.problem)
  const ids = (x: { id: string; superseded_at?: string | null }[]) => x.filter((y) => !y.superseded_at).map((y) => y.id)
  return {
    lease_id: L, expected_end_date: s.lease.end_date, expected_base_rent: s.lease.base_rent_monthly, expected_cam: s.lease.cam_estimate_monthly,
    expected_rent_ids: ids(s.rent), expected_recurring_ids: ids(s.recurring), new_end_date: i.new_end_date,
    effective_date: i.rent_steps[0].effective_start, ...r.plan,
    option_notice_date: i.option_notice_date ?? null, option_notice_description: i.option_notice_description ?? null,
  }
}
const call = async (p: unknown) => (await db.query<{ r: { outcome: string } }>('SELECT extend_lease($1::jsonb) AS r', [JSON.stringify(p)])).rows[0].r
async function bill(year: number, month: number) {
  const s = await state()
  const out = buildMonthlyCharges({ leaseId: L, baseRentMonthly: s.lease.base_rent_monthly, camEstimateMonthly: s.lease.cam_estimate_monthly,
    leaseStartDate: s.lease.start_date, leaseEndDate: s.lease.end_date, periodYear: year, periodMonth: month,
    schedule: { rent: s.rent, recurring: s.recurring, concessions: [] } })
  if (out.exception) throw new Error(out.exception.detail)
  return out.charges.map((c) => [c.idempotency_key, c.amount])
}
const SCHEDULE = `
  INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) VALUES ('${L}', '2022-01-01', '2026-12-31', 1000, 'backfill');
  INSERT INTO lease_recurring_charges (lease_id, type, description, amount_monthly, effective_start, effective_end, source) VALUES
    ('${L}', 'cam_estimate', 'CAM Estimate', 100, '2022-01-01', '2026-12-31', 'manual'),
    ('${L}', 'other', 'Tax escrow', 50, '2022-01-01', '2026-12-31', 'manual');`

describe('extend_lease (0042)', () => {
  it('extends a flat-rent lease and bills old months exactly as before', async () => {
    const before = await bill(2026, 12)
    expect(await call(await payload())).toMatchObject({ outcome: 'extended', end_date: '2028-12-31' })
    expect(await bill(2026, 12)).toEqual(before)
    expect((await bill(2027, 1)).map((c) => c[1])).toEqual([1100, 100])
    expect((await bill(2028, 6)).map((c) => c[1])).toEqual([1200, 100])
    expect(await rows(`SELECT end_date::text, base_rent_monthly::float8 AS rent, status FROM leases WHERE id = '${L}'`)).toEqual([{ end_date: '2028-12-31', rent: 1000, status: 'active' }])
  })
  it('keeps every billing key when recurring rows are continued', async () => {
    await db.exec(SCHEDULE)
    const before = await bill(2026, 12)
    await call(await payload())
    expect(await bill(2026, 12)).toEqual(before)
    const jan = await bill(2027, 1)
    expect(jan.map((c) => c[1])).toEqual([1100, 100, 50])
    expect(String(jan[2][0]).split(':').at(-1)).toBe(String(before[2][0]).split(':').at(-1))
    expect(await rows(`SELECT count(*)::int AS n FROM lease_recurring_charges WHERE superseded_at IS NOT NULL`)).toEqual([{ n: 2 }])
  })
  it('changes CAM and cuts a rent row that the new rent starts inside', async () => {
    await db.exec(SCHEDULE)
    await call(await payload({ cam_estimate_monthly: 130, rent_steps: [{ effective_start: '2026-07-01', base_rent_monthly: 1500 }] }))
    expect((await bill(2026, 6)).map((c) => c[1])).toEqual([1000, 100, 50])
    expect((await bill(2026, 7)).map((c) => c[1])).toEqual([1500, 130, 50])
    expect(await rows(`SELECT source FROM lease_rent_schedule WHERE superseded_at IS NULL ORDER BY effective_start`)).toEqual([{ source: 'backfill' }, { source: 'manual' }])
  })
  it('moves the renewal, the critical dates and the amendment log, and touches no charge', async () => {
    await db.exec(`INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source) VALUES
      ('${L}', '2026-12-31', 'expiration', 'Lease expiration', 'derived'), ('${L}', '2027-02-01', 'option_notice', 'Old option', 'abstract')`)
    await call(await payload({ option_notice_date: '2028-06-30' }))
    expect(await rows(`SELECT critical_date::text AS d, kind, description FROM lease_critical_dates ORDER BY critical_date, kind`)).toEqual([
      { d: '2027-01-01', kind: 'rent_step', description: 'Base rent steps to $1100.00/mo' },
      { d: '2027-02-01', kind: 'option_notice', description: 'Old option' },
      { d: '2028-01-01', kind: 'rent_step', description: 'Base rent steps to $1200.00/mo' },
      { d: '2028-06-30', kind: 'option_notice', description: 'Renewal option notice deadline' },
      { d: '2028-12-31', kind: 'expiration', description: 'Lease expiration' },
    ])
    expect(await rows(`SELECT expiration_date::text AS d, status, target_decision_date, proposed_terms, notes FROM renewals`)).toEqual([{ d: '2028-12-31', status: 'tracking', target_decision_date: null, proposed_terms: null, notes: null }])
    expect(await rows(`SELECT changes->'previous_renewal'->>'notes' AS n, changes->'previous_renewal'->>'status' AS s FROM lease_amendments`)).toEqual([{ n: 'Old note', s: 'declined' }])
    expect(await rows(`SELECT effective_date::text AS d, description FROM lease_amendments`)).toEqual([{ d: '2027-01-01', description: 'Lease extended to December 31, 2028' }])
    expect(await rows(`SELECT count(*)::int AS n FROM charges`)).toEqual([{ n: 0 }])
  })
  it('refuses a second save of the same request, and one made before the schedule changed', async () => {
    const p = await payload()
    expect((await call(p)).outcome).toBe('extended')
    expect((await call(p)).outcome).toBe('changed')
    expect(await rows(`SELECT count(*)::int AS n FROM lease_amendments`)).toEqual([{ n: 1 }])
  })
  it('refuses when rent rows, the flat rent or the flat CAM changed after the review', async () => {
    const p = await payload()
    await db.exec(`UPDATE leases SET cam_estimate_monthly = 120 WHERE id = '${L}'`)
    expect((await call(p)).outcome).toBe('changed')
    const p2 = await payload()
    await db.exec(SCHEDULE)
    expect((await call(p2)).outcome).toBe('changed')
  })
  it('refuses a closed lease, an unknown one, and a suite taken in the new term', async () => {
    const p = await payload()
    expect((await call({ ...p, lease_id: NEXT })).outcome).toBe('lease_not_found')
    await db.exec(`INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly, status) VALUES ('${NEXT}', '${T2}', '${UNIT}', '2028-01-01', '2030-12-31', 1, 'pending')`)
    expect((await call(p)).outcome).toBe('unit_occupied')
    await db.exec(`UPDATE leases SET status = 'terminated' WHERE id = '${L}'`)
    expect((await call(p)).outcome).toBe('not_active')
    expect(await rows(`SELECT count(*)::int AS n FROM lease_rent_schedule`)).toEqual([{ n: 0 }])
  })
  it('compares each expected value on its own, and refuses a request without them', async () => {
    const p = await payload()
    expect((await call({ ...p, expected_end_date: '2026-11-30' })).outcome).toBe('changed')
    expect((await call({ ...p, expected_base_rent: 999 })).outcome).toBe('changed')
    expect((await call({ ...p, expected_cam: 99 })).outcome).toBe('changed')
    for (const k of ['expected_base_rent', 'expected_cam', 'expected_end_date', 'base_rent_today', 'cam_today']) {
      await db.exec('SAVEPOINT s')
      await expect(call({ ...p, [k]: null })).rejects.toThrow(/missing a required field/)
      await db.exec('ROLLBACK TO SAVEPOINT s')
    }
    expect(await rows(`SELECT count(*)::int AS n FROM lease_rent_schedule`)).toEqual([{ n: 0 }])
  })
  it('shows today\'s rent and CAM on the lease, and replaces old rent-step dates', async () => {
    await db.exec(`INSERT INTO lease_critical_dates (lease_id, critical_date, kind, description, source) VALUES
      ('${L}', '2026-03-01', 'rent_step', 'Past step', 'derived'), ('${L}', '2026-11-01', 'rent_step', 'Replaced step', 'derived')`)
    await call(await payload({ cam_estimate_monthly: 130, rent_steps: [{ effective_start: '2026-10-01', base_rent_monthly: 1500 }] }))
    expect(await rows(`SELECT base_rent_monthly::float8 AS rent, cam_estimate_monthly::float8 AS cam FROM leases WHERE id = '${L}'`)).toEqual([{ rent: 1500, cam: 130 }])
    expect(await rows(`SELECT critical_date::text AS d FROM lease_critical_dates WHERE kind = 'rent_step' ORDER BY 1`)).toEqual([{ d: '2026-03-01' }, { d: '2026-10-01' }])
  })
  it('leaves the lease showing the old CAM until a future change starts', async () => {
    await call(await payload({ cam_estimate_monthly: 130 }))
    expect(await rows(`SELECT cam_estimate_monthly::float8 AS cam FROM leases WHERE id = '${L}'`)).toEqual([{ cam: 100 }])
  })
  it('refuses to retire a row of another lease', async () => {
    await db.exec(`INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly, status) VALUES ('${NEXT}', '${T2}', '${UNIT}', '2030-01-01', '2031-12-31', 1, 'pending');
      INSERT INTO lease_recurring_charges (lease_id, type, description, amount_monthly, effective_start, effective_end, source) VALUES ('${NEXT}', 'cam_estimate', 'CAM Estimate', 5, '2030-01-01', '2031-12-31', 'manual')`)
    const [other] = await rows<{ id: string }>(`SELECT id FROM lease_recurring_charges WHERE lease_id = '${NEXT}'`)
    const p = await payload()
    await expect(call({ ...p, supersede_recurring: [other.id] })).rejects.toThrow(/not an active row of this lease/)
  })
  // The planner works out which reminders disappear; the view decides. Compare the two through the real view.
  it.each([['2025-07-01', 12], ['2026-10-31', 1], ['2027-01-15', 12], ['2026-12-31', 6]])('predicts the CPI reminders the view drops (first %s, every %i months)', async (first, cadence) => {
    await db.exec(`INSERT INTO lease_escalation_rules (lease_id, kind, first_adjustment_date, cadence_months, applies_until, source, created_at)
      VALUES ('${L}', 'cpi', '${first}', ${cadence}, NULL, 'manual', '2022-01-01T12:00:00Z')`)
    await db.exec(SCHEDULE)
    const [{ d: today }] = await rows<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)
    const seen = async () => (await rows<{ d: string }>(`SELECT critical_date::text AS d FROM critical_dates WHERE date_type = 'cpi_adjustment' ORDER BY 1`)).map((r) => r.d)
    const had = await seen()
    const s = { ...(await state()), cpiRules: [{ first_adjustment_date: first, cadence_months: cadence, applies_until: null, entered: '2022-01-01' }] }
    const r = planLeaseExtension(s, INPUT, today)
    if ('problem' in r) throw new Error(r.problem)
    await call(await payload())
    const left = await seen()
    const said = r.preview.warnings.find((w) => w.includes('switches off')) ?? ''
    const starts = INPUT.rent_steps.map((x) => x.effective_start)
    for (const d of had.filter((x) => !left.includes(x) && !starts.includes(x))) {
      expect(said).toContain(new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }))
    }
  })
  it('raises when the plan leaves a day without rent', async () => {
    const p = await payload()
    await expect(call({ ...p, insert_rent: p.insert_rent.slice(0, 2) })).rejects.toThrow(/without rent/)
  })
  it('is callable by the service role only', async () => {
    expect(await rows(`SELECT has_function_privilege('anon', 'extend_lease(jsonb)', 'execute') AS a, has_function_privilege('authenticated', 'extend_lease(jsonb)', 'execute') AS b, has_function_privilege('service_role', 'extend_lease(jsonb)', 'execute') AS c`)).toEqual([{ a: false, b: false, c: true }])
  })
})
