import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { fetchChunked, fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import {
  parseReportRange, parsePropertyIds, fiscalYearStart, trailingMonths, monthRange,
  buildIncomeStatement, buildCashFlow, buildCashActivity, buildMonthlyIncomeStatement,
  type StmtCharge, type StmtPayment, type ActivityPayment, type ActivityExpense, type LeaseMeta,
} from '../lib/financial-report'
import { buildAgingReport } from '../lib/ar-aging-report'
import { findBillingGaps, gapPeriods, type GapCharge, type GapLease } from '../lib/billing-gaps'
import {
  CONCESSION_COLUMNS, groupSchedules, RECURRING_COLUMNS, RENT_SCHEDULE_COLUMNS,
  type DbConcessionRow, type DbRecurringRow, type DbRentRow,
} from '../lib/billing-run'

// Ids per `.in()` call — keeps the request URL bounded however many units/leases a property has.
const BULK_QUERY_CHUNK_SIZE = 100

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const reportsRouter = new Hono<{ Bindings: Env }>()

// AR aging (rows + buckets + totals). Logic lives in server/lib/ar-aging-report.ts (shared with the
// tenant portal and the admin "View as tenant" preview, B13); read its header for the rules.
reportsRouter.get('/ar-aging', async (c) => {
  const result = await buildAgingReport(getDb(c.env), { propertyId: c.req.query('property_id') })
  if (!result.ok) return dbError(c, result.error, result.publicMsg)
  return c.json(result.report)
})

// ---------------------------------------------------------------- financial reports (AppFolio-style)
//
// Read-only. Math lives in server/lib/financial-report.ts (billed/cash basis, NOT a GL — see its
// header). Every read is keyset-paged (fetchAllPages) and every `.in()` list is chunked, the same
// fail-closed pattern as /actuals: a truncated read would silently under-report.

type Db = ReturnType<typeof getDb>
type ReadErr = { message: string; code?: string }
type Read<T> = { data: T[]; error: ReadErr | null }

const PAYMENT_COLS = 'id, lease_id, payment_date, method, stripe_status, returned_on, amount, check_number, notes'
const EXPENSE_COLS = 'id, property_id, expense_date, category, amount, vendor, description, bill_line_id, properties(name)'
const BILL_CASH_COLS = 'id, property_id, property_name, paid_on, category, amount, vendor, description'
const CHARGE_COLS = 'id, lease_id, charge_date, type, amount'

/** Lease ids on the selected properties (every lease, any status — an ended lease still billed/paid). */
async function leaseIdsFor(db: Db, propertyIds: string[]): Promise<Read<string>> {
  const { data: units, error: uErr } = await fetchChunked(propertyIds, BULK_QUERY_CHUNK_SIZE, (chunk) =>
    fetchAllPages<{ id: string }>((after) => {
      let q = db.from('units').select('id').in('property_id', chunk)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (u) => u.id), { maxRows: Infinity })
  if (uErr) return { data: [], error: uErr }
  const { data: leases, error: lErr } = await fetchChunked(units.map((u) => u.id), BULK_QUERY_CHUNK_SIZE, (chunk) =>
    fetchAllPages<{ id: string }>((after) => {
      let q = db.from('leases').select('id').in('unit_id', chunk)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (l) => l.id), { maxRows: Infinity })
  return { data: leases.map((l) => l.id), error: lErr }
}

/** Rows of a lease-keyed table (charges/payments) in a date window, for all leases or a lease list. */
async function readLeaseRows<T extends { id: string }>(
  db: Db, table: 'charges' | 'payments', cols: string, dateCol: string, leaseIds: string[] | null, from: string, to: string,
): Promise<Read<T>> {
  const page = (chunk: string[] | null) => fetchAllPages<T>((after) => {
    let q = db.from(table).select(cols).gte(dateCol, from).lte(dateCol, to)
    if (table === 'charges') q = q.is('voided_at', null)
    if (chunk) q = q.in('lease_id', chunk)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: T[] | null; error: ReadErr | null }>
  }, (r) => r.id)
  if (leaseIds === null) return page(null)
  return fetchChunked(leaseIds, BULK_QUERY_CHUNK_SIZE, page, { maxRows: Infinity })
}

/** Payments received in a window, and earlier ones the bank returned in it (0052). Each once. */
async function readPayments<T extends { id: string; payment_date: string }>(db: Db, leaseIds: string[] | null, from: string, to: string): Promise<Read<T>> {
  const received = await readLeaseRows<T>(db, 'payments', PAYMENT_COLS, 'payment_date', leaseIds, from, to)
  if (received.error) return received
  const returned = await readLeaseRows<T>(db, 'payments', PAYMENT_COLS, 'returned_on', leaseIds, from, to)
  if (returned.error) return returned
  return { data: [...received.data, ...returned.data.filter((p) => p.payment_date < from || p.payment_date > to)], error: null }
}

async function readExpenses(db: Db, propertyIds: string[] | null, from: string, to: string): Promise<Read<ActivityExpense>> {
  const page = (chunk: string[] | null) => fetchAllPages<ActivityExpense>((after) => {
    let q = db.from('expenses').select(EXPENSE_COLS).gte('expense_date', from).lte('expense_date', to)
    if (chunk) q = q.in('property_id', chunk)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: ActivityExpense[] | null; error: ReadErr | null }>
  }, (r) => r.id)
  if (propertyIds === null) return page(null)
  return fetchChunked(propertyIds, BULK_QUERY_CHUNK_SIZE, page, { maxRows: Infinity })
}

/** Cash paid out: expenses typed by hand on their date, and bills on the date they were paid (0044), never on the bill date. */
async function readCashOut(db: Db, expenses: readonly ActivityExpense[], propertyIds: string[] | null, from: string, to: string): Promise<Read<ActivityExpense>> {
  type Row = { id: string; property_id: string; property_name: string | null; paid_on: string; category: string; amount: unknown; vendor: string | null; description: string | null }
  const page = (chunk: string[] | null) => fetchAllPages<Row>((after) => {
    let q = db.from('bill_cash_paid').select(BILL_CASH_COLS).gte('paid_on', from).lte('paid_on', to)
    if (chunk) q = q.in('property_id', chunk)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: Row[] | null; error: ReadErr | null }>
  }, (r) => r.id)
  const paid = propertyIds === null ? await page(null) : await fetchChunked(propertyIds, BULK_QUERY_CHUNK_SIZE, page, { maxRows: Infinity })
  if (paid.error) return { data: [], error: paid.error }
  return {
    data: [...expenses.filter((e) => !e.bill_line_id), ...paid.data.map(({ property_name, paid_on, ...r }) => ({ ...r, expense_date: paid_on, properties: { name: property_name } }))],
    error: null,
  }
}

type LeaseMetaRow = { id: string; tenants: { name: string | null } | null; units: { suite: string | null; property_id: string; properties: { name: string | null } | null } | null }

async function readLeaseMeta(db: Db, leaseIds: string[]): Promise<{ data: Map<string, LeaseMeta>; error: ReadErr | null }> {
  const { data, error } = await fetchChunked(leaseIds, BULK_QUERY_CHUNK_SIZE, (chunk) =>
    db.from('leases').select('id, tenants(name), units(suite, property_id, properties(name))').in('id', chunk)
      .limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: LeaseMetaRow[] | null; error: ReadErr | null }>,
  { maxRows: POSTGREST_MAX_ROWS })
  const map = new Map<string, LeaseMeta>()
  for (const l of data) {
    if (!l.units) continue // unresolvable lease → buildCashActivity fails closed on it
    map.set(l.id, { tenant_name: l.tenants?.name ?? null, property_id: l.units.property_id, property_name: l.units.properties?.name ?? null, suite: l.units.suite })
  }
  return { data: map, error }
}

/** Shared query parsing for the financial endpoints; returns a Response on bad input. */
function parseFilters(c: Context<{ Bindings: Env }>) {
  const ids = parsePropertyIds(c.req.query('property_ids'))
  if (!ids.ok) return { error: c.json({ error: ids.error }, 422) }
  return { propertyIds: ids.ids }
}

// Cash in / cash out feed for the Transactions page and the dashboard's recent-activity tables.
reportsRouter.get('/cash-activity', async (c) => {
  const f = parseFilters(c)
  if ('error' in f) return f.error
  const range = parseReportRange(c.req.query('from'), c.req.query('to'))
  if (!range.ok) return c.json({ error: range.error }, 422)
  const db = getDb(c.env)

  let leaseIds: string[] | null = null
  if (f.propertyIds) {
    const l = await leaseIdsFor(db, f.propertyIds)
    if (l.error) return dbError(c, l.error, 'Failed to load cash activity')
    leaseIds = l.data
  }
  const payments = await readPayments<ActivityPayment>(db, leaseIds, range.from, range.to)
  if (payments.error) return dbError(c, payments.error, 'Failed to load cash activity')
  const expenses = await readExpenses(db, f.propertyIds, range.from, range.to)
  if (expenses.error) return dbError(c, expenses.error, 'Failed to load cash activity')
  const cashOut = await readCashOut(db, expenses.data, f.propertyIds, range.from, range.to)
  if (cashOut.error) return dbError(c, cashOut.error, 'Failed to load cash activity')
  const meta = await readLeaseMeta(db, [...new Set(payments.data.map((p) => p.lease_id))])
  if (meta.error) return dbError(c, meta.error, 'Failed to load cash activity')

  try {
    const { rows, totals } = buildCashActivity(payments.data, cashOut.data, meta.data, range)
    return c.json({ data: rows, totals, range: { from: range.from, to: range.to } })
  } catch (e) {
    return dbError(c, { message: (e as Error).message }, 'Failed to load cash activity')
  }
})

// Income statement + cash flow for the selected period and fiscal year to date.
reportsRouter.get('/financials', async (c) => {
  const f = parseFilters(c)
  if ('error' in f) return f.error
  const range = parseReportRange(c.req.query('from'), c.req.query('to'))
  if (!range.ok) return c.json({ error: range.error }, 422)
  const fytd = { from: fiscalYearStart(range.to), to: range.to }
  const readFrom = range.from < fytd.from ? range.from : fytd.from
  const db = getDb(c.env)

  let leaseIds: string[] | null = null
  if (f.propertyIds) {
    const l = await leaseIdsFor(db, f.propertyIds)
    if (l.error) return dbError(c, l.error, 'Failed to load financial report')
    leaseIds = l.data
  }
  const charges = await readLeaseRows<StmtCharge>(db, 'charges', CHARGE_COLS, 'charge_date', leaseIds, readFrom, range.to)
  if (charges.error) return dbError(c, charges.error, 'Failed to load financial report')
  const payments = await readPayments<StmtPayment>(db, leaseIds, readFrom, range.to)
  if (payments.error) return dbError(c, payments.error, 'Failed to load financial report')
  const expenses = await readExpenses(db, f.propertyIds, readFrom, range.to)
  if (expenses.error) return dbError(c, expenses.error, 'Failed to load financial report')
  const cashOut = await readCashOut(db, expenses.data, f.propertyIds, readFrom, range.to)
  if (cashOut.error) return dbError(c, cashOut.error, 'Failed to load financial report')

  try {
    return c.json({
      range: { from: range.from, to: range.to },
      fytd_range: fytd,
      income_statement: { period: buildIncomeStatement(charges.data, expenses.data, range), fytd: buildIncomeStatement(charges.data, expenses.data, fytd) },
      cash_flow: { period: buildCashFlow(payments.data, cashOut.data, range), fytd: buildCashFlow(payments.data, cashOut.data, fytd) },
    })
  } catch (e) {
    return dbError(c, { message: (e as Error).message }, 'Failed to load financial report')
  }
})

// Trailing 12-month income statement ending at `through` (YYYY-MM).
reportsRouter.get('/income-statement-12mo', async (c) => {
  const f = parseFilters(c)
  if ('error' in f) return f.error
  const through = c.req.query('through') ?? ''
  let months: string[]
  try {
    months = trailingMonths(through, 12)
  } catch {
    return c.json({ error: 'through must be YYYY-MM' }, 422)
  }
  const from = monthRange(months[0]).from
  const to = monthRange(months[11]).to
  const db = getDb(c.env)

  let leaseIds: string[] | null = null
  if (f.propertyIds) {
    const l = await leaseIdsFor(db, f.propertyIds)
    if (l.error) return dbError(c, l.error, 'Failed to load income statement')
    leaseIds = l.data
  }
  const charges = await readLeaseRows<StmtCharge>(db, 'charges', CHARGE_COLS, 'charge_date', leaseIds, from, to)
  if (charges.error) return dbError(c, charges.error, 'Failed to load income statement')
  const expenses = await readExpenses(db, f.propertyIds, from, to)
  if (expenses.error) return dbError(c, expenses.error, 'Failed to load income statement')

  try {
    return c.json(buildMonthlyIncomeStatement(charges.data, expenses.data, months))
  } catch (e) {
    return dbError(c, { message: (e as Error).message }, 'Failed to load income statement')
  }
})

// Rent roll from the rent_roll view
reportsRouter.get('/rent-roll', async (c) => {
  const db = getDb(c.env)
  const propertyId = c.req.query('property_id')
  let q = db.from('rent_roll').select('*').order('property_name').order('suite')
  if (propertyId) q = q.eq('property_id', propertyId)
  const { data, error } = await q
  if (error) return dbError(c, error, 'Failed to load rent roll')
  return c.json({ data })
})

// Critical dates from the critical_dates view
reportsRouter.get('/critical-dates', async (c) => {
  const db = getDb(c.env)
  const { data, error } = await db.from('critical_dates').select('*').order('days_until')
  if (error) return dbError(c, error, 'Failed to load critical dates')
  return c.json({ data })
})

// Charges the leases call for that were never posted (current month once its run window closes, plus the
// twelve before it). Read-only; the rules are in server/lib/billing-gaps.ts. Every read is keyset-paged and any
// failed read is a 500: a partial read would report missing charges that exist, or hide real ones.
reportsRouter.get('/billing-gaps', async (c) => {
  const db = getDb(c.env)
  const now = new Date()
  const periods = gapPeriods(now)
  const start = (p: { year: number; month: number }) => `${p.year}-${String(p.month).padStart(2, '0')}-01`
  const newest = periods[0]
  const from = start(periods[periods.length - 1])
  // Exclusive: the first day of the month after the newest one checked.
  const before = start(newest.month === 12 ? { year: newest.year + 1, month: 1 } : { year: newest.year, month: newest.month + 1 })

  const pages = <T extends { id: string }>(table: string, cols: string, narrow: (q: any) => any = (q) => q) => // eslint-disable-line @typescript-eslint/no-explicit-any
    fetchAllPages<T>((after) => {
      let q = narrow(db.from(table).select(cols))
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id)
  const LEASE_COLS = 'id, status, unit_id, created_at, start_date, end_date, base_rent_monthly, cam_estimate_monthly, tenants(name), units(suite, properties(name))'
  const [open, closed, rent, recurring, concessions, charges, cutoffs] = await Promise.all([
    pages<GapLease>('leases', LEASE_COLS, (q) => q.in('status', ['active', 'pending'])),
    // A lease closed out since still owes the days it was in term.
    pages<GapLease>('leases', LEASE_COLS, (q) => q.in('status', ['expired', 'terminated']).gte('end_date', from)),
    pages<DbRentRow & { id: string }>('lease_rent_schedule', `id, ${RENT_SCHEDULE_COLUMNS}`),
    pages<DbRecurringRow>('lease_recurring_charges', `id, ${RECURRING_COLUMNS}`),
    pages<DbConcessionRow & { id: string }>('lease_concessions', `id, ${CONCESSION_COLUMNS}`),
    pages<GapCharge & { id: string }>('charges', 'id, lease_id, type, amount, idempotency_key, period_start, voided_at', (q) => q.gte('period_start', from).lt('period_start', before)),
    pages<{ id: string; lease_id: string; as_of: string }>('balance_forwards', 'id, lease_id, as_of', (q) => q.is('voided_at', null)),
  ])
  const failed = [open, closed, rent, recurring, concessions, charges, cutoffs].find((r) => r.error)
  if (failed?.error) return dbError(c, failed.error, 'Failed to check for unbilled leases')

  return c.json(findBillingGaps({
    now,
    leases: [...open.data, ...closed.data],
    schedules: groupSchedules(rent.data, recurring.data, concessions.data),
    charges: charges.data,
    cutoffs: new Map(cutoffs.data.map((b) => [b.lease_id, b.as_of])),
  }))
})

// Actuals per budget category for a property+year (for budget vs actual).
reportsRouter.get('/actuals', async (c) => {
  const db = getDb(c.env)
  const propertyId = c.req.query('property_id')
  const year = c.req.query('year')
  if (!propertyId || !year) return c.json({ error: 'property_id and year are required' }, 400)
  const start = `${year}-01-01`
  const end = `${year}-12-31`

  // Row cap: PostgREST cuts every response at POSTGREST_MAX_ROWS with no error, and a cut here
  // silently under-reports Budget vs Actual. A year of one property's expenses or charges passes
  // 1000 rows at ordinary portfolio size, so every read below is keyset-paged on its uuid PK
  // (fetchAllPages) — complete, not capped — and each `.in()` id list is chunked (fetchChunked) to
  // bound the URL; `maxRows: Infinity` because a paged chunk is legitimately unbounded. Every
  // error is checked: an unread one reported $0 actuals with a 200.

  // Expense actuals by category (expenses.category aligns with budget expense categories)
  const { data: expenses, error: exErr } = await fetchAllPages<{ id: string; category: string; amount: number }>((after) => {
    let q = db.from('expenses').select('id, category, amount')
      .eq('property_id', propertyId)
      .gte('expense_date', start).lte('expense_date', end)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (e) => e.id)
  if (exErr) return dbError(c, exErr, 'Failed to load expense actuals')

  // Income actuals from charges on this property's leases, mapped to income budget categories.
  // Every lease on the property, not only active ones: a lease that ended mid-year billed in it.
  const { data: unitRows, error: unitErr } = await fetchAllPages<{ id: string }>((after) => {
    let q = db.from('units').select('id').eq('property_id', propertyId)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (u) => u.id)
  if (unitErr) return dbError(c, unitErr, 'Failed to load unit actuals')

  const { data: leaseRows, error: leaseErr } = await fetchChunked(unitRows.map(u => u.id), BULK_QUERY_CHUNK_SIZE, (chunk) =>
    fetchAllPages<{ id: string }>((after) => {
      let q = db.from('leases').select('id').in('unit_id', chunk)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (l) => l.id),
    { maxRows: Infinity })
  if (leaseErr) return dbError(c, leaseErr, 'Failed to load lease actuals')

  // OI-278 / migration 0016: voided charges are not income — excluded from actuals.
  const { data: charges, error: chargeErr } = await fetchChunked(leaseRows.map(l => l.id), BULK_QUERY_CHUNK_SIZE, (chunk) =>
    fetchAllPages<{ id: string; type: string; amount: number }>((after) => {
      let q = db.from('charges').select('id, type, amount')
        .in('lease_id', chunk)
        .is('voided_at', null)
        .gte('charge_date', start).lte('charge_date', end)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (ch) => ch.id),
    { maxRows: Infinity })
  if (chargeErr) return dbError(c, chargeErr, 'Failed to load charge actuals')

  const actuals: Record<string, number> = {}
  const add = (cat: string, amt: number) => { actuals[cat] = (actuals[cat] ?? 0) + amt }

  for (const e of expenses) add(e.category, e.amount)
  for (const ch of charges) {
    if (ch.type === 'rent') add('rental_income', ch.amount)
    else if (ch.type === 'cam_estimate' || ch.type === 'cam_true_up') add('cam_income', ch.amount)
    else add('other_income', ch.amount)
  }

  // round
  for (const k of Object.keys(actuals)) actuals[k] = Math.round(actuals[k] * 100) / 100
  return c.json({ data: actuals })
})
