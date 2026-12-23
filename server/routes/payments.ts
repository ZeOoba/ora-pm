import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { OweBackSchema, PaymentInsertSchema, PaymentReturnSchema } from '../lib/schemas'
import { dbError } from '../lib/api-error'
import { parseListQuery, listErrorResponse } from '../lib/list-query'
import { glRuleMessage, isUuid } from '../lib/gl'
import { POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const paymentsRouter = new Hono<{ Bindings: Env }>()

paymentsRouter.get('/', async (c) => {
  const db = getDb(c.env)
  const leaseId = c.req.query('lease_id')
  const lq = parseListQuery(c, {
    sortable: ['payment_date', 'amount'],
    defaultSort: 'payment_date',
    defaultDir: 'desc',
  })
  const base = db.from('payments').select('*, leases(tenant_id, tenants(name))', { count: 'exact' })
  const { data, error, count, status: httpStatus } = await (leaseId ? base.eq('lease_id', leaseId) : base)
    .order(lq.sort, { ascending: lq.ascending })
    .order('id')
    .range(...lq.range!)
  if (error) {
    return listErrorResponse(c, error, httpStatus, 'Failed to load payments', () => {
      const head = db.from('payments').select('id', { count: 'exact', head: true })
      return leaseId ? head.eq('lease_id', leaseId) : head
    })
  }
  return c.json({ data, total: count ?? 0 })
})

// Record manual payment (check/wire/other only — ACH handled via Stripe in Phase 2)
//
// OI-082: migration 0015 made payments.idempotency_key NOT NULL + UNIQUE
// (payments_idempotency_key_uniq). Mirrors charges.ts's OI-046 pattern: a
// client-supplied key (PaymentsList.tsx sends one stable manual:<uuid> per
// form session, so a double-submit / retry after a network timeout resends
// the same value) passes through unchanged; otherwise default to a fresh
// manual:<uuid> so the insert still satisfies NOT NULL. `manual:` (not
// `legacy:`, which 0015's backfill reserved, nor `auto:`, the DB default for
// the stripe.ts/cron.ts paths) keeps this generation obviously distinct.
paymentsRouter.post('/', async (c) => {
  const db = getDb(c.env)
  const raw = await c.req.json()
  const parsed = PaymentInsertSchema.safeParse(raw)
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const idempotencyKey = parsed.data.idempotency_key ?? `manual:${crypto.randomUUID()}`
  const { data, error } = await db
    .from('payments')
    .insert({ ...parsed.data, idempotency_key: idempotencyKey })
    .select()
    .single()
  if (error) {
    // Scoped to payments_idempotency_key_uniq specifically, not any 23505 —
    // same constraint-name check as stripe.ts's payments_stripe_pi_uniq
    // branch. This insert never sets stripe_payment_intent_id or
    // autopay_period (the schema is .strict() and rejects both), so the two
    // 0011 partial indexes can't fire on it today; but a 23505 from either
    // would be an unrelated, uninvestigated collision that must surface as
    // a real failure, not be misreported as "already recorded".
    if (error.code === '23505' && error.message?.includes('payments_idempotency_key_uniq')) {
      // The same form session / retry already landed this payment. The row
      // is recorded exactly once — tell the client that plainly instead of
      // a generic failure, and insert nothing.
      return c.json({ error: 'Payment already recorded — this entry was submitted previously', deduped: true }, 409)
    }
    return dbError(c, error, 'Failed to create payment')
  }
  return c.json({ data }, 201)
})

// ── Returned by the bank (0053) ─────────────────────────────────────────────────────────────────
// FINANCIAL-DECISION CODE (refute-gated). One deliberate action per payment; the database function
// decides whether it is allowed, records it with its fee in one transaction and refuses a second time.
type Ctx = Context<{ Bindings: Env }>
type DbErr = { message: string; code?: string }
type Preview = {
  payment_id: string; lease: string; payment_date: string; amount_cents: number; method: string; check_number: string | null; status: string | null; returned_on: string | null
  entity_id: string | null; company: string | null; accounting_basis: 'accrual' | 'cash' | null; earliest: string; earliest_why: string | null; today: string; problem: string | null
  locked_through: string | null; deposit_paid_out_cents: number; deposit_short_cents: number; deposit_used_cents: number; owed_back_recorded: boolean; owed_back_account_id: string | null
}

async function body(c: Ctx): Promise<unknown> {
  try { return await c.req.json() } catch { return undefined }
}
function writeError(c: Ctx, err: DbErr, publicMsg: string) {
  const rule = glRuleMessage(err)
  return rule ? c.json({ error: rule }, err.code === 'P0002' ? 404 : err.code === '23505' ? 409 : 422) : dbError(c, err, publicMsg)
}

/** Payments one bank line could be the return of: same company and amount, received by then, not returned yet. */
paymentsRouter.get('/returnable', async (c) => {
  const lineId = c.req.query('bank_transaction_id') ?? ''
  if (!isUuid(lineId)) return c.json({ error: 'bank_transaction_id must be a uuid' }, 422)
  const db = getDb(c.env)
  const line = await db.from('bank_transactions').select('id, entity_id, posted_date, amount_cents').eq('id', lineId).is('removed_at', null).maybeSingle()
  if (line.error) return dbError(c, line.error, 'Failed to load the bank line')
  if (!line.data) return c.json({ error: 'Bank line not found' }, 404)
  const cents = Number(line.data.amount_cents)
  if (cents >= 0) return c.json({ data: { returned_on: line.data.posted_date, payments: [] } })
  const { data, error } = await db.from('payments')
    .select('id, payment_date, amount, method, check_number, leases!inner(tenants(name), units!inner(suite, properties!inner(name, gl_entity_id)))')
    .eq('leases.units.properties.gl_entity_id', line.data.entity_id).in('method', ['check', 'wire', 'other']).is('stripe_status', null)
    .eq('amount', -cents / 100).lte('payment_date', line.data.posted_date).not('idempotency_key', 'like', 'deposit-apply:%')
    .order('payment_date', { ascending: false }).order('id').limit(50)
  if (error) return dbError(c, error, 'Failed to look for the payment')
  type Row = { id: string; payment_date: string; amount: number | string; method: string; check_number: string | null; leases: { tenants: { name: string } | null; units: { suite: string | null; properties: { name: string } } } }
  return c.json({ data: { returned_on: line.data.posted_date, payments: (data as unknown as Row[]).map((p) => ({
    id: p.id, payment_date: p.payment_date, amount_cents: -cents, method: p.method, check_number: p.check_number,
    tenant: p.leases.tenants?.name ?? 'No tenant', property: p.leases.units.properties.name, suite: p.leases.units.suite,
  })) } })
})

/** Everything the page shows before someone records a return, or decides about a refunded deposit. */
paymentsRouter.get('/:id/return', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const res = await db.rpc('payment_return_preview', { p_payment_id: id })
  if (res.error) return dbError(c, res.error, 'Failed to load the payment')
  const p = res.data as Preview | null
  if (!p) return c.json({ error: 'Payment not found' }, 404)
  // Where a refunded deposit the tenant owes back can be kept: an asset nothing else is kept in.
  let accounts: { id: string; number: string | null; qb_name: string }[] = []
  if (p.entity_id && p.deposit_paid_out_cents > 0) {
    const [all, ar, roles, banks] = await Promise.all([
      db.from('gl_accounts').select('id, number, qb_name').eq('entity_id', p.entity_id).eq('account_type', 'asset').eq('is_active', true).order('qb_name').limit(POSTGREST_MAX_ROWS),
      db.from('gl_ar_accounts').select('account_id').eq('entity_id', p.entity_id).in('role', ['ar', 'undeposited_funds']),
      db.from('gl_account_roles').select('account_id').eq('entity_id', p.entity_id),
      db.from('bank_accounts').select('account_id').eq('entity_id', p.entity_id),
    ])
    for (const r of [all, ar, roles, banks]) if (r.error) return dbError(c, r.error, 'Failed to load the accounts')
    const taken = new Set([...(ar.data ?? []), ...(roles.data ?? []), ...(banks.data ?? [])].map((x) => x.account_id as string))
    accounts = (all.data ?? []).filter((a) => !taken.has(a.id as string)) as typeof accounts
  }
  return c.json({ data: { ...p, accounts } })
})

/** The bank returned this payment: { returned_on, reason, fee?, owe_back_account_id? }. Final. */
paymentsRouter.post('/:id/return', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = PaymentReturnSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Recording a returned payment needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).rpc('record_payment_return', {
    p_payment_id: id, p_returned_on: parsed.data.returned_on, p_reason: parsed.data.reason, p_fee_cents: parsed.data.fee ?? null,
    p_owe_back_account_id: parsed.data.owe_back_account_id ?? null, p_by: by,
  })
  if (error) return writeError(c, error, 'Failed to record the returned payment')
  return c.json({ data }, 201)
})

/** The tenant owes a refunded deposit back, for a payment already returned or failed (an online one). */
paymentsRouter.post('/:id/owe-back', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = OweBackSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { error } = await getDb(c.env).rpc('deposit_owe_back', { p_payment_id: id, p_account_id: parsed.data.account_id, p_by: by })
  if (error) return writeError(c, error, 'Failed to save the decision')
  return c.json({ data: { recorded: true } }, 201)
})
