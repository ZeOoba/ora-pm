// Security deposits API (0045, admin-only). FINANCIAL-DECISION CODE (refute-gated). Every write is one
// database function, which records and posts in one transaction and enforces every rule; these routes
// validate the request and report. Nothing here moves money: a record says what a person did at the bank.
import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { toCents } from '../lib/ar-aging'
import {
  compareToLeases, ConfirmSeparateSchema, DepositAccountSchema, DepositEventSchema, OpeningSchema, openingHash, OpeningVoidSchema, planOpening, VoidSchema, withRunning,
  type LeaseBalance, type LeaseInfo,
} from '../lib/deposits'
import { glRuleMessage, isRealIsoDate, isUuid, ledgerToday } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { voidDates } from '../lib/void-dates'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type Db = ReturnType<typeof getDb>
type DbErr = { message: string; code?: string }

export const depositsRouter = new Hono<{ Bindings: Env }>()

async function body(c: Ctx): Promise<unknown> {
  try { return await c.req.json() } catch { return undefined }
}

function writeError(c: Ctx, err: DbErr, publicMsg: string) {
  const rule = glRuleMessage(err)
  if (rule) return c.json({ error: rule }, err.code === 'P0002' ? 404 : err.code === '23505' ? 409 : 422)
  if (err.code === '23503') return c.json({ error: 'That account or lease does not belong to this company' }, 422)
  return dbError(c, err, publicMsg)
}

/** A function's rows. PostgREST cuts at 1,000 without saying so, so a full page is an error, never data. */
async function rpcRows<T>(db: Db, fn: string, args: Record<string, unknown>): Promise<{ data: T[]; error: DbErr | null }> {
  const { data, error } = await db.rpc(fn, args)
  if (error) return { data: [], error }
  const rows = (data ?? []) as T[]
  return rows.length >= POSTGREST_MAX_ROWS ? { data: [], error: { message: `${fn} returned ${rows.length} rows: at the row cap, result may be cut` } } : { data: rows, error: null }
}

type LeaseRow = { id: string; status: string; security_deposit: number | string | null; tenants: { name: string } | null; units: { suite: string | null; properties: { name: string; gl_entity_id: string | null } | null } | null }
const LEASE_COLUMNS = 'id, status, security_deposit, tenants(name), units!inner(suite, properties!inner(name, gl_entity_id))'

function leaseInfo(r: LeaseRow): LeaseInfo {
  const stated = toCents(r.security_deposit ?? 0)
  if (stated === null) throw new Error(`lease ${r.id} has an unreadable security_deposit`)
  return { lease_id: r.id, tenant: r.tenants?.name ?? 'No tenant', suite: r.units?.suite ?? '', property: r.units?.properties?.name ?? '', status: r.status, stated_cents: stated }
}

async function entityLeases(db: Db, entityId: string) {
  const res = await fetchAllPages<LeaseRow>((after) => {
    let q = db.from('leases').select(LEASE_COLUMNS).eq('units.properties.gl_entity_id', entityId)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: LeaseRow[] | null; error: { message: string } | null }>
  }, (r) => r.id)
  return res.error ? { data: [], error: res.error } : { data: res.data.map(leaseInfo), error: null }
}

type Tie = { account_id: string | null; register_cents: number; ledger_cents: number; difference_cents: number }
const num = (v: unknown) => Number(v ?? 0)
const tieOf = (t: Tie | undefined): Tie => ({ account_id: t?.account_id ?? null, register_cents: num(t?.register_cents), ledger_cents: num(t?.ledger_cents), difference_cents: num(t?.difference_cents) })

function asOfParam(c: Ctx): string | null {
  const v = c.req.query('as_of') ?? ledgerToday()
  return isRealIsoDate(v) ? v : null
}

/** Every company: held per lease against the deposits account. */
depositsRouter.get('/summary', async (c) => {
  const asOf = asOfParam(c)
  if (!asOf) return c.json({ error: 'as_of must be a date (YYYY-MM-DD)' }, 422)
  const db = getDb(c.env)
  const entities = await db.from('gl_entities').select('id, name, accounting_basis').order('name')
  if (entities.error) return dbError(c, entities.error, 'Failed to load companies')
  const ties = await Promise.all((entities.data ?? []).map((e) => rpcRows<Tie>(db, 'deposit_tieout', { p_entity_id: e.id, p_as_of: asOf })))
  const bad = ties.find((t) => t.error)
  if (bad?.error) return dbError(c, bad.error, 'Failed to total deposits')
  return c.json({ data: { as_of: asOf, companies: (entities.data ?? []).map((e, i) => ({ ...e, ...tieOf(ties[i].data[0]) })) } })
})

/** One company: every lease's deposit, the tie to the ledger, and differences from what the leases state. */
depositsRouter.get('/', async (c) => {
  const entityId = c.req.query('entity_id') ?? ''
  if (!isUuid(entityId)) return c.json({ error: 'entity_id must be a uuid' }, 422)
  const asOf = asOfParam(c)
  if (!asOf) return c.json({ error: 'as_of must be a date (YYYY-MM-DD)' }, 422)
  const db = getDb(c.env)
  const entity = await db.from('gl_entities').select('id, name, accounting_basis, ledger_start_date').eq('id', entityId).maybeSingle()
  if (entity.error) return dbError(c, entity.error, 'Failed to load the company')
  if (!entity.data) return c.json({ error: 'Company not found' }, 404)
  const [leases, balances, tie, openingLedger, openings, unconfirmed] = await Promise.all([
    entityLeases(db, entityId),
    rpcRows<LeaseBalance>(db, 'deposit_balances', { p_entity_id: entityId, p_as_of: asOf }),
    rpcRows<Tie>(db, 'deposit_tieout', { p_entity_id: entityId, p_as_of: asOf }),
    db.rpc('deposit_opening_ledger', { p_entity_id: entityId }),
    db.from('deposit_events').select('id', { count: 'exact', head: true }).eq('entity_id', entityId).eq('kind', 'opening').is('voided_on', null),
    db.from('deposit_events').select('id, lease_id, event_date, cents').eq('entity_id', entityId).eq('kind', 'received').is('voided_on', null).is('separate_reason', null).order('id').limit(POSTGREST_MAX_ROWS),
  ])
  for (const r of [leases, balances, tie, openingLedger, openings, unconfirmed]) if (r.error) return dbError(c, r.error, 'Failed to load deposits')
  // A deposit recorded here whose lease also has a billed one: the tenant-activity run will stop on it.
  const ids = [...new Set((unconfirmed.data ?? []).map((e) => e.lease_id as string))]
  const alsoBilled = new Set<string>()
  for (let i = 0; i < ids.length; i += 100) {
    const billed = await db.from('charges').select('lease_id').in('lease_id', ids.slice(i, i + 100)).eq('type', 'security_deposit').is('voided_at', null).limit(POSTGREST_MAX_ROWS)
    if (billed.error) return dbError(c, billed.error, 'Failed to load billed deposits')
    for (const b of billed.data ?? []) alsoBilled.add(b.lease_id as string)
  }
  const rows = compareToLeases(leases.data, balances.data.map((b) => ({ lease_id: b.lease_id, held_cents: num(b.held_cents), uncollected_cents: num(b.uncollected_cents), available_cents: num(b.available_cents) })))
  return c.json({
    data: {
      company: entity.data, as_of: asOf, ...tieOf(tie.data[0]),
      rows,
      leases: leases.data,
      opening: { ledger_cents: openingLedger.data === null ? null : num(openingLedger.data), listed: (openings.count ?? 0) > 0 },
      possible_double_counts: (unconfirmed.data ?? []).filter((e) => alsoBilled.has(e.lease_id as string)).map((e) => ({ ...e, cents: num(e.cents) })),
    },
  })
})

/** One lease: every movement with a running balance, and the records that can be voided. */
depositsRouter.get('/leases/:leaseId', async (c) => {
  const leaseId = c.req.param('leaseId')
  if (!isUuid(leaseId)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const lease = await db.from('leases').select(LEASE_COLUMNS).eq('id', leaseId).maybeSingle()
  if (lease.error) return dbError(c, lease.error, 'Failed to load the lease')
  if (!lease.data) return c.json({ error: 'Lease not found' }, 404)
  const row = lease.data as unknown as LeaseRow
  const entityId = row.units?.properties?.gl_entity_id
  if (!entityId) return c.json({ error: 'This lease\'s property has no company in Books yet' }, 422)
  const [movements, events, owes] = await Promise.all([
    rpcRows<{ lease_id: string; moved_on: string; what: string; cents: number; source_id: string; entry_id: string | null }>(db, 'deposit_movements', { p_entity_id: entityId, p_lease_id: leaseId }),
    db.from('deposit_events').select('*').or(`lease_id.eq.${leaseId},to_lease_id.eq.${leaseId}`).order('event_date').order('id').limit(POSTGREST_MAX_ROWS),
    db.rpc('deposit_tenant_owes', { p_lease_id: leaseId, p_as_of: null }),
  ])
  for (const r of [movements, events, owes]) if (r.error) return dbError(c, r.error, 'Failed to load the deposit')
  return c.json({ data: { lease: leaseInfo(row), entity_id: entityId, tenant_owes_cents: num(owes.data), movements: withRunning(movements.data.map((m) => ({ ...m, cents: num(m.cents) }))), events: events.data } })
})

depositsRouter.put('/account', async (c) => {
  const parsed = DepositAccountSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { error } = await getDb(c.env).from('gl_account_roles')
    .upsert({ entity_id: parsed.data.entity_id, role: 'deposits_held', account_id: parsed.data.account_id, updated_by: by }, { onConflict: 'entity_id,role' })
  if (error) return writeError(c, error, 'Failed to save the account')
  return c.json({ data: { saved: true } })
})

depositsRouter.post('/events', async (c) => {
  const parsed = DepositEventSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Recording a deposit needs an identified admin' }, 403)
  const e = parsed.data
  const { data, error } = await getDb(c.env).rpc('deposit_record', {
    p_id: e.id, p_lease_id: e.lease_id, p_kind: e.kind, p_event_date: e.event_date, p_cents: e.amount,
    p_account_id: 'account_id' in e ? e.account_id : null, p_to_lease_id: 'to_lease_id' in e ? e.to_lease_id : null,
    p_reference: e.reference, p_memo: e.memo, p_separate_reason: 'separate_reason' in e ? e.separate_reason : null, p_by: by,
  })
  if (error) return writeError(c, error, 'Failed to record the deposit')
  return c.json({ data: { id: data as string } }, 201)
})

depositsRouter.get('/events/:id/void-dates', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const { data, error } = await db.from('deposit_events').select('entity_id, event_date').eq('id', id).maybeSingle()
  if (error) return dbError(c, error, 'Failed to load the record')
  if (!data) return c.json({ error: 'Not found' }, 404)
  return voidDates(c, db, [data.entity_id], data.event_date)
})
depositsRouter.post('/events/:id/void', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = VoidSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Voiding needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).rpc('deposit_void', { p_id: id, p_void_date: parsed.data.void_date, p_reason: parsed.data.reason, p_by: by })
  if (error) return writeError(c, error, 'Failed to void the record')
  return c.json({ data: { entry_id: data as string } })
})

depositsRouter.post('/events/:id/confirm-separate', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = ConfirmSeparateSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Confirming needs an identified admin' }, 403)
  const { error } = await getDb(c.env).rpc('deposit_confirm_separate', { p_id: id, p_reason: `${parsed.data.reason} (${by})` })
  if (error) return writeError(c, error, 'Failed to save the confirmation')
  return c.json({ data: { confirmed: true } })
})

/** The opening list, whole. Without apply: the plan. With apply: refused unless it is the plan that was shown. */
depositsRouter.post('/opening', async (c) => {
  const parsed = OpeningSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { entity_id: entityId, rows, apply, expected_plan_hash: expected } = parsed.data
  if (apply && !expected) return c.json({ error: 'Preview the list first' }, 422)
  const db = getDb(c.env)
  const entity = await db.from('gl_entities').select('id, accounting_basis').eq('id', entityId).maybeSingle()
  if (entity.error) return dbError(c, entity.error, 'Failed to load the company')
  if (!entity.data) return c.json({ error: 'Company not found' }, 404)
  const [leases, opening, tieout, existing, matched] = await Promise.all([
    entityLeases(db, entityId),
    db.rpc('deposit_opening_ledger', { p_entity_id: entityId }),
    db.from('gl_ar_tieouts').select('entity_id').eq('entity_id', entityId).maybeSingle(),
    db.from('deposit_events').select('id', { count: 'exact', head: true }).eq('entity_id', entityId).eq('kind', 'opening').is('voided_on', null),
    rpcRows<{ cents: number }>(db, 'deposit_billed_before_start', { p_entity_id: entityId }),
  ])
  for (const r of [leases, opening, tieout, existing, matched]) if (r.error) return dbError(c, r.error, 'Failed to load the opening balance')
  const plan = planOpening(rows.map((r) => ({ lease_id: r.lease_id, cents: r.amount })), new Map(leases.data.map((l) => [l.lease_id, l])), {
    openingCents: opening.data === null ? null : num(opening.data),
    alreadyMatchedCents: matched.data.reduce((s, m) => s + num(m.cents), 0),
    exact: entity.data.accounting_basis === 'accrual' || !!tieout.data,
    hasList: (existing.count ?? 0) > 0,
  })
  const result = { ...plan, plan_hash: await openingHash(entityId, plan), applied: false }
  if (!apply) return c.json({ data: result }, plan.errors.length ? 422 : 200)
  if (plan.errors.length) return c.json({ error: plan.errors[0], data: result }, 422)
  if (expected !== result.plan_hash) return c.json({ error: 'The list or the opening balance changed since the preview. Preview again', data: result }, 409)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Recording deposits needs an identified admin' }, 403)
  const { error } = await db.rpc('deposit_set_opening', { p_entity_id: entityId, p_rows: plan.rows.map((r) => ({ lease_id: r.lease_id, cents: r.cents })), p_by: by })
  if (error) return writeError(c, error, 'Failed to record the opening list')
  return c.json({ data: { ...result, applied: true } }, 201)
})

depositsRouter.post('/opening/void', async (c) => {
  const parsed = OpeningVoidSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Voiding needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).rpc('deposit_void_opening', { p_entity_id: parsed.data.entity_id, p_reason: parsed.data.reason, p_by: by })
  if (error) return writeError(c, error, 'Failed to void the opening list')
  return c.json({ data: { voided: num(data) } })
})
