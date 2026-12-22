// Owner funds API (0045, admin-only): ownership, transfers between companies, contributions, distributions,
// the affiliate report and the member capital report. FINANCIAL-DECISION CODE (refute-gated). Each write is one
// database function that records and posts every side in one transaction. Nothing here moves money.
import { Hono, type Context } from 'hono'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { VoidSchema } from '../lib/deposits'
import { glRuleMessage, isRealIsoDate, isUuid, ledgerToday, parseCents } from '../lib/gl'
import {
  AffiliateOpeningSchema, affiliatePairs, capitalChecks, MemberSchema, OWNER_ROLES, OwnerAccountsSchema, OwnershipSchema, TransferSchema,
  type CapitalLedgerRow, type CapitalRow, type Position,
} from '../lib/owner-funds'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { voidDates } from '../lib/void-dates'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type Db = ReturnType<typeof getDb>
type DbErr = { message: string; code?: string }

export const ownerFundsRouter = new Hono<{ Bindings: Env }>()

async function body(c: Ctx): Promise<unknown> {
  try { return await c.req.json() } catch { return undefined }
}

function writeError(c: Ctx, err: DbErr, publicMsg: string) {
  const rule = glRuleMessage(err)
  if (rule) return c.json({ error: rule }, err.code === 'P0002' ? 404 : err.code === '23505' ? 409 : 422)
  if (err.code === '23503') return c.json({ error: 'That account or member does not belong to this company' }, 422)
  return dbError(c, err, publicMsg)
}

/** A function's rows; a full page may have been cut by PostgREST, so it is an error, never data. */
async function rpcRows<T>(db: Db, fn: string, args: Record<string, unknown>): Promise<{ data: T[]; error: DbErr | null }> {
  const { data, error } = await db.rpc(fn, args)
  if (error) return { data: [], error }
  const rows = (data ?? []) as T[]
  return rows.length >= POSTGREST_MAX_ROWS ? { data: [], error: { message: `${fn} returned ${rows.length} rows: at the row cap, result may be cut` } } : { data: rows, error: null }
}
const num = (v: unknown) => Number(v ?? 0)

// ── Members and ownership ─────────────────────────────────────────────────────────────────────
ownerFundsRouter.get('/members', async (c) => {
  const { data, error } = await getDb(c.env).from('owner_members').select('id, name').order('name').limit(POSTGREST_MAX_ROWS)
  if (error) return dbError(c, error, 'Failed to load members')
  return c.json({ data })
})

ownerFundsRouter.post('/members', async (c) => {
  const parsed = MemberSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).from('owner_members').insert({ name: parsed.data.name, created_by: by }).select('id, name').single()
  if (error) return error.code === '23505' ? c.json({ error: 'A member with that name already exists' }, 409) : writeError(c, error, 'Failed to add the member')
  return c.json({ data }, 201)
})

ownerFundsRouter.put('/members/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = MemberSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await getDb(c.env).from('owner_members').update({ name: parsed.data.name }).eq('id', id).select('id, name').maybeSingle()
  if (error) return error.code === '23505' ? c.json({ error: 'A member with that name already exists' }, 409) : writeError(c, error, 'Failed to rename the member')
  if (!data) return c.json({ error: 'Member not found' }, 404)
  return c.json({ data })
})

ownerFundsRouter.get('/ownership', async (c) => {
  const entityId = c.req.query('entity_id') ?? ''
  if (!isUuid(entityId)) return c.json({ error: 'entity_id must be a uuid' }, 422)
  const { data, error } = await getDb(c.env).from('owner_ownership_sets').select('id, effective_from, owner_ownership_shares(member_id, share_units, owner_members(name))')
    .eq('entity_id', entityId).order('effective_from', { ascending: false }).limit(POSTGREST_MAX_ROWS)
  if (error) return dbError(c, error, 'Failed to load ownership')
  return c.json({ data })
})

ownerFundsRouter.post('/ownership', async (c) => {
  const parsed = OwnershipSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).rpc('owner_set_ownership', {
    p_entity_id: parsed.data.entity_id, p_effective_from: parsed.data.effective_from,
    p_shares: parsed.data.shares.map((s) => ({ member_id: s.member_id, share_units: s.percent })), p_by: by,
  })
  if (error) return writeError(c, error, 'Failed to save ownership')
  return c.json({ data: { id: data as string } }, 201)
})

ownerFundsRouter.delete('/ownership/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  if (!c.get('adminEmail')) return c.json({ error: 'This needs an identified admin' }, 403)
  const { error } = await getDb(c.env).rpc('owner_remove_ownership', { p_set_id: id })
  if (error) return writeError(c, error, 'Failed to remove the percentages')
  return c.json({ data: { removed: true } })
})

// ── Accounts ──────────────────────────────────────────────────────────────────────────────────
ownerFundsRouter.get('/accounts', async (c) => {
  const entityId = c.req.query('entity_id') ?? ''
  if (!isUuid(entityId)) return c.json({ error: 'entity_id must be a uuid' }, 422)
  const { data, error } = await getDb(c.env).from('gl_account_roles').select('role, account_id').eq('entity_id', entityId).in('role', [...OWNER_ROLES])
  if (error) return dbError(c, error, 'Failed to load accounts')
  return c.json({ data })
})

ownerFundsRouter.put('/accounts', async (c) => {
  const parsed = OwnerAccountsSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const rows = Object.entries(parsed.data.roles).filter(([, a]) => a).map(([role, account_id]) => ({ entity_id: parsed.data.entity_id, role, account_id, updated_by: by }))
  const { error } = await getDb(c.env).from('gl_account_roles').upsert(rows, { onConflict: 'entity_id,role' })
  if (error) return writeError(c, error, 'Failed to save the accounts')
  return c.json({ data: { saved: rows.length } })
})

// ── Transfers ─────────────────────────────────────────────────────────────────────────────────
/** What each member gets by the percentages in effect: the database's own split, before anything is recorded. */
ownerFundsRouter.get('/split', async (c) => {
  const { entity_id: entityId = '', date = '', amount = '' } = c.req.query()
  const cents = parseCents(amount)
  if (!isUuid(entityId) || !isRealIsoDate(date) || !cents) return c.json({ error: 'entity_id, date and a positive amount are required' }, 422)
  const db = getDb(c.env)
  const set = await db.rpc('owner_current_set', { p_entity_id: entityId, p_on: date })
  if (set.error) return dbError(c, set.error, 'Failed to load ownership')
  if (!set.data) return c.json({ error: 'Enter this company\'s ownership percentages first' }, 422)
  const split = await rpcRows<{ member_id: string; cents: number }>(db, 'owner_split', { p_cents: cents, p_set_id: set.data })
  if (split.error) return dbError(c, split.error, 'Failed to split the amount')
  const shares = await db.from('owner_ownership_shares').select('member_id, share_units, owner_members(name)').eq('set_id', set.data as string).limit(POSTGREST_MAX_ROWS)
  if (shares.error) return dbError(c, shares.error, 'Failed to load ownership')
  const by = new Map(split.data.map((s) => [s.member_id, num(s.cents)]))
  const rows = ((shares.data ?? []) as unknown as { member_id: string; share_units: number; owner_members: { name: string } | null }[])
    .map((s) => ({ member_id: s.member_id, name: s.owner_members?.name ?? '', share_units: num(s.share_units), cents: by.get(s.member_id) ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return c.json({ data: rows })
})

ownerFundsRouter.get('/transfers', async (c) => {
  const entityId = c.req.query('entity_id')
  if (entityId !== undefined && !isUuid(entityId)) return c.json({ error: 'entity_id must be a uuid' }, 422)
  const db = getDb(c.env)
  const res = await fetchAllPages<{ id: string; transfer_date: string }>((after) => {
    let q = db.from('owner_transfers').select('*, owner_transfer_splits(member_id, cents, owner_members(name))')
    if (entityId) q = q.or(`from_entity_id.eq.${entityId},to_entity_id.eq.${entityId}`)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (res.error) return dbError(c, res.error, 'Failed to load transfers')
  return c.json({ data: res.data.sort((a, b) => (a.transfer_date < b.transfer_date ? 1 : a.transfer_date > b.transfer_date ? -1 : a.id < b.id ? -1 : 1)) })
})

ownerFundsRouter.post('/transfers', async (c) => {
  const parsed = TransferSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Recording a transfer needs an identified admin' }, 403)
  const t = parsed.data
  const from = 'from' in t ? t.from : null
  const to = 'to' in t ? t.to : null
  const { data, error } = await getDb(c.env).rpc('owner_record_transfer', {
    p_id: t.id, p_kind: t.kind, p_treatment: t.kind === 'intercompany' ? t.treatment : null,
    p_from_entity_id: from?.entity_id ?? null, p_from_account_id: from?.account_id ?? null, p_to_entity_id: to?.entity_id ?? null, p_to_account_id: to?.account_id ?? null,
    p_date: t.transfer_date, p_cents: t.amount, p_reference: t.reference ?? null, p_memo: t.memo ?? null,
    p_splits: t.splits ? t.splits.map((s) => ({ member_id: s.member_id, cents: s.amount })) : null, p_split_reason: t.split_reason ?? null, p_by: by,
  })
  if (error) return writeError(c, error, 'Failed to record the transfer')
  return c.json({ data: { id: data as string } }, 201)
})

ownerFundsRouter.get('/transfers/:id/void-dates', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const { data, error } = await db.from('owner_transfers').select('from_entity_id, to_entity_id, transfer_date').eq('id', id).maybeSingle()
  if (error) return dbError(c, error, 'Failed to load the transfer')
  if (!data) return c.json({ error: 'Not found' }, 404)
  return voidDates(c, db, [data.from_entity_id, data.to_entity_id], data.transfer_date)
})
ownerFundsRouter.post('/transfers/:id/void', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const parsed = VoidSchema.safeParse(await body(c))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Voiding needs an identified admin' }, 403)
  const { error } = await getDb(c.env).rpc('owner_void_transfer', { p_id: id, p_void_date: parsed.data.void_date, p_reason: parsed.data.reason, p_by: by })
  if (error) return writeError(c, error, 'Failed to void the transfer')
  return c.json({ data: { voided: true } })
})

// ── Affiliates ────────────────────────────────────────────────────────────────────────────────
ownerFundsRouter.get('/affiliates', async (c) => {
  const asOf = c.req.query('as_of') ?? ledgerToday()
  if (!isRealIsoDate(asOf)) return c.json({ error: 'as_of must be a date (YYYY-MM-DD)' }, 422)
  const db = getDb(c.env)
  const [positions, ledger, openings] = await Promise.all([
    rpcRows<Position>(db, 'owner_affiliate_positions', { p_entity_id: null, p_as_of: asOf }),
    rpcRows<{ entity_id: string; has_accounts: boolean; due_from_ledger: number; due_from_detail: number; due_to_ledger: number; due_to_detail: number }>(db, 'owner_affiliate_ledger', { p_entity_id: null, p_as_of: asOf }),
    db.from('owner_affiliate_openings').select('entity_id, counterparty_id, due_from_cents, due_to_cents').is('voided_at', null).order('id').limit(POSTGREST_MAX_ROWS),
  ])
  for (const r of [positions, ledger, openings]) if (r.error) return dbError(c, r.error, 'Failed to load affiliate balances')
  if ((openings.data?.length ?? 0) >= POSTGREST_MAX_ROWS) return dbError(c, { message: 'affiliate openings at the row cap' }, 'Failed to load affiliate balances')
  const pairs = affiliatePairs(positions.data.map((p) => ({ ...p, due_from_cents: num(p.due_from_cents), due_to_cents: num(p.due_to_cents) })))
  const companies = ledger.data.map((l) => ({
    entity_id: l.entity_id, has_accounts: l.has_accounts, due_from_ledger: num(l.due_from_ledger), due_from_detail: num(l.due_from_detail), due_to_ledger: num(l.due_to_ledger), due_to_detail: num(l.due_to_detail),
    ties: num(l.due_from_ledger) === num(l.due_from_detail) && num(l.due_to_ledger) === num(l.due_to_detail),
  }))
  return c.json({ data: { as_of: asOf, pairs, companies, openings: openings.data, all_net_to_zero: pairs.every((p) => p.difference_cents === 0) && companies.every((x) => x.ties) } })
})

ownerFundsRouter.post('/affiliates/opening', async (c) => {
  const parsed = AffiliateOpeningSchema.safeParse(await body(c))
  if (!parsed.success) { const f = parsed.error.flatten(); return c.json({ error: f.formErrors[0] ?? f.fieldErrors }, 422) }
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).rpc('owner_set_affiliate_openings', {
    p_entity_id: parsed.data.entity_id, p_rows: parsed.data.rows.map((r) => ({ counterparty_id: r.counterparty_id, due_from_cents: r.due_from, due_to_cents: r.due_to })), p_by: by,
  })
  if (error) return writeError(c, error, 'Failed to save the opening affiliate balances')
  return c.json({ data: { rows: num(data) } }, 201)
})

// ── Capital activity for the CPA ──────────────────────────────────────────────────────────────
ownerFundsRouter.get('/capital', async (c) => {
  const thisYear = Number(ledgerToday().slice(0, 4))
  const from = Number(c.req.query('from_year') ?? thisYear)
  const to = Number(c.req.query('to_year') ?? thisYear)
  if (![from, to].every((y) => Number.isInteger(y) && y >= 2000 && y <= 2100) || from > to || to - from > 9) return c.json({ error: 'Choose up to ten years, from 2000 to 2100' }, 422)
  const db = getDb(c.env)
  // One call per year keeps each answer far below the 1,000-row cap.
  const years = Array.from({ length: to - from + 1 }, (_, i) => from + i)
  const [activity, ledger, members, entities] = await Promise.all([
    Promise.all(years.map((y) => rpcRows<CapitalRow>(db, 'owner_capital_activity', { p_from_year: y, p_to_year: y }))),
    rpcRows<CapitalLedgerRow>(db, 'owner_capital_ledger', { p_from_year: from, p_to_year: to }),
    db.from('owner_members').select('id, name').limit(POSTGREST_MAX_ROWS),
    db.from('gl_entities').select('id, name').limit(POSTGREST_MAX_ROWS),
  ])
  for (const r of [...activity, ledger, members, entities]) if (r.error) return dbError(c, r.error, 'Failed to load capital activity')
  const memberName = new Map((members.data ?? []).map((m) => [m.id as string, m.name as string]))
  const entityName = new Map((entities.data ?? []).map((e) => [e.id as string, e.name as string]))
  const rows = activity.flatMap((a) => a.data).map((r) => ({ ...r, contributions_cents: num(r.contributions_cents), distributions_cents: num(r.distributions_cents) }))
  const checks = capitalChecks(rows, ledger.data.map((l) => ({ ...l, contributions_cents: num(l.contributions_cents), distributions_cents: num(l.distributions_cents) })))
  return c.json({
    data: {
      from_year: from, to_year: to,
      rows: rows.map((r) => ({ ...r, company: entityName.get(r.entity_id) ?? '', member: memberName.get(r.member_id) ?? '', net_cents: r.contributions_cents - r.distributions_cents }))
        .sort((a, b) => b.year - a.year || a.member.localeCompare(b.member) || a.company.localeCompare(b.company)),
      checks: checks.map((x) => ({ ...x, company: entityName.get(x.entity_id) ?? '' })),
      ties: checks.every((x) => x.ties),
    },
  })
})
