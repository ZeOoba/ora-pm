// QuickBooks comparison API (admin-only). FINANCIAL-DECISION CODE (refute-gated). Nothing here
// writes to the journal: it stores QuickBooks trial balances and explanations of differences.
//
//   GET  /status?from&to                 unexplained cents per company per month (null = not imported)
//   GET  /findings?from&to               possible errors in the ledger, for approval; read-only
//   GET  /:entityId?month                one month, account by account, with its explanations
//   POST /:entityId/trial-balance        import a month's trial balance: preview, then apply
//   POST /:entityId/explanations         explain differences with a document and a reason
//   POST /:entityId/carry-forward        repeat last month's explanations that still hold
//   POST /explanations/:id/withdraw
import { Hono, type Context } from 'hono'
import type { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import {
  CarryForwardSchema, ExplainSchema, MonthSchema, TrialBalanceImportSchema, addMonths, compareRows, monthEnd, parseSignedCents, planCarryForward, planComparisonImport, sha256Hex,
  type CompareCents, type Explanation,
} from '../lib/compare'
import { glRuleMessage, isUuid } from '../lib/gl'
import { MAX_TB_CHARS, type ChartAccount } from '../lib/gl-opening-balance'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { appFindings, loadAppRecords } from '../lib/compare-findings'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type Db = ReturnType<typeof getDb>

export const compareRouter = new Hono<{ Bindings: Env }>()

/** The parsed body, or the response that refuses it. */
async function parse<S extends z.ZodTypeAny>(c: Ctx, schema: S): Promise<{ body: z.output<S> } | { res: Response }> {
  const raw: unknown = await c.req.json().catch(() => undefined)
  const p = schema.safeParse(raw)
  if (p.success) return { body: p.data }
  const f = p.error.flatten()
  return { res: c.json({ error: f.formErrors[0] ?? f.fieldErrors }, 422) }
}

function writeError(c: Ctx, err: { message: string; code?: string }, publicMsg: string) {
  const rule = glRuleMessage(err)
  return rule ? c.json({ error: rule }, 422) : dbError(c, err, publicMsg)
}

const loadChart = (db: Db, entityId: string) => fetchAllPages<ChartAccount>((after) => {
  let q = db.from('gl_accounts').select('id, number, qb_name, account_type, is_active').eq('entity_id', entityId)
  if (after !== null) q = q.gt('id', after)
  return q.order('id').limit(POSTGREST_MAX_ROWS)
}, (r) => r.id)

async function loadEntity(db: Db, id: string) {
  return db.from('gl_entities').select('id, name, accounting_basis').eq('id', id).maybeSingle()
}

/** The import a month is compared with: the last one, in the order qb_compare_rows uses. */
const latestImport = (db: Db, entityId: string, month: string, cols: 'id, file_name, imported_by, imported_at' | 'month, file_sha256') =>
  db.from('qb_trial_balances').select(cols).eq('entity_id', entityId).eq('month', month).order('imported_at', { ascending: false }).order('import_no', { ascending: false }).limit(1)

/** The month as the page shows it. Fails closed: any unreadable part is an error, not a gap. */
async function loadMonth(db: Db, entityId: string, month: string, chart: ChartAccount[]) {
  const [cents, imports, expl] = await Promise.all([
    db.rpc('qb_compare_month', { p_entity_id: entityId, p_month: month }),
    latestImport(db, entityId, month, 'id, file_name, imported_by, imported_at'),
    fetchAllPages<Explanation & { created_by: string; created_at: string }>((after) => {
      let q = db.from('qb_difference_explanations').select('id, account_id, amount_cents, document_name, document_page, reason, created_by, created_at')
        .eq('entity_id', entityId).eq('month', month).is('withdrawn_at', null)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
  ])
  const error = cents.error ?? imports.error ?? expl.error
  if (error) return { error }
  try {
    const trialBalance = imports.data?.[0] ?? null
    const cmp = compareRows(cents.data as CompareCents[], chart)
    return { data: { trial_balance: trialBalance, ...cmp, tied: trialBalance !== null && cmp.unexplained_cents === 0, explanations: expl.data.map((x) => ({ ...x, amount_cents: Number(x.amount_cents) })) } }
  } catch (e) {
    return { error: e instanceof Error ? e : new Error('comparison failed') } // callers log it through dbError and show a plain message
  }
}

compareRouter.get('/status', async (c) => {
  const [from, to] = [MonthSchema.safeParse(c.req.query('from')), MonthSchema.safeParse(c.req.query('to'))]
  if (!from.success || !to.success) return c.json({ error: 'from and to must be the first day of a month (YYYY-MM-01)' }, 422)
  const db = getDb(c.env)
  const [entities, status] = await Promise.all([db.from('gl_entities').select('id, name, accounting_basis').order('name'), db.rpc('qb_compare_status', { p_from: from.data, p_to: to.data })])
  if (entities.error) return dbError(c, entities.error, 'Failed to load companies')
  if (status.error) return writeError(c, status.error, 'Failed to load the comparison')
  const rows = status.data as { entity_id: string; month: string; unexplained_cents: number | null }[]
  return c.json({ data: (entities.data ?? []).map((e) => ({ ...e, months: rows.filter((r) => r.entity_id === e.id).map(({ month, unexplained_cents }) => ({ month, unexplained_cents })) })) })
})

/**
 * Possible errors in the ledger, across every company (transfers need both sides). Read-only. Vendors,
 * bills and leases come from their own records (server/lib/compare-findings.ts). Manager statements are not in the
 * app; scripts/rebuild/run.ts checks those.
 */
compareRouter.get('/findings', async (c) => {
  const [from, to] = [MonthSchema.safeParse(c.req.query('from')), MonthSchema.safeParse(c.req.query('to'))]
  if (!from.success || !to.success || to.data < from.data || to.data > addMonths(from.data, 11)) return c.json({ error: 'Choose a range of at most 12 months' }, 422)
  const db = getDb(c.env)
  const r = await loadAppRecords(db, from.data, to.data)
  if ('error' in r) return dbError(c, r.error, 'Failed to load the books')
  const ref = new Map(r.data.entries.map((e) => [e.id, { id: e.id, entry_date: e.entry_date, memo: e.memo }]))
  // A bill's first entry can be from before the range; the explanation still names it.
  return c.json({ data: appFindings(r.data).map((f) => ({ ...f, entries: f.entries.flatMap((id) => ref.get(id) ?? []) })) })
})

compareRouter.post('/explanations/:id/withdraw', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'This needs an identified admin' }, 403)
  const { data, error } = await getDb(c.env).from('qb_difference_explanations').update({ withdrawn_by: by, withdrawn_at: new Date().toISOString() }).eq('id', id).select('id').maybeSingle()
  if (error) return writeError(c, error, 'Failed to withdraw the explanation')
  return data ? c.json({ data }) : c.json({ error: 'Explanation not found' }, 404)
})

compareRouter.get('/:entityId', async (c) => {
  const id = c.req.param('entityId')
  const month = MonthSchema.safeParse(c.req.query('month'))
  if (!isUuid(id)) return c.json({ error: 'Company not found' }, 404)
  if (!month.success) return c.json({ error: 'month must be the first day of a month (YYYY-MM-01)' }, 422)
  const db = getDb(c.env)
  const entity = await loadEntity(db, id)
  if (entity.error) return dbError(c, entity.error, 'Failed to load the company')
  if (!entity.data) return c.json({ error: 'Company not found' }, 404)
  const chart = await loadChart(db, id)
  if (chart.error) return dbError(c, chart.error, 'Failed to load accounts')
  const m = await loadMonth(db, id, month.data, chart.data)
  if (m.error) return dbError(c, m.error, 'Failed to load the comparison')
  return c.json({ data: { entity: entity.data, month: month.data, ...m.data } })
})

compareRouter.post('/:entityId/trial-balance', async (c) => {
  const id = c.req.param('entityId')
  if (!isUuid(id)) return c.json({ error: 'Company not found' }, 404)
  if (Number(c.req.header('content-length') ?? '0') > MAX_TB_CHARS * 6 + 4096) return c.json({ error: 'The trial balance file is too large' }, 413)
  const p = await parse(c, TrialBalanceImportSchema)
  if ('res' in p) return p.res
  const b = p.body
  if (b.apply && !b.expected_plan_hash) return c.json({ error: 'Importing needs expected_plan_hash from a preview' }, 422)
  const db = getDb(c.env)
  const entity = await loadEntity(db, id)
  if (entity.error) return dbError(c, entity.error, 'Failed to load the company')
  if (!entity.data) return c.json({ error: 'Company not found' }, 404)
  const chart = await loadChart(db, id)
  if (chart.error) return dbError(c, chart.error, 'Failed to load accounts')
  // The same file for two months means one of them is the wrong date, which a file without its title rows cannot show.
  // Only a month still compared with that file counts: one put in the wrong month and since replaced is not in the way.
  const hash = await sha256Hex(b.csv)
  const same = await fetchAllPages<{ id: string; month: string }>((after) => {
    let q = db.from('qb_trial_balances').select('id, month').eq('entity_id', id).eq('file_sha256', hash).neq('month', b.month)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (same.error) return dbError(c, same.error, 'Failed to check earlier imports')
  const inUse = await Promise.all([...new Set(same.data.map((r) => String(r.month)))].map((month) => latestImport(db, id, month, 'month, file_sha256')))
  const failed = inUse.find((r) => r.error)
  if (failed?.error) return dbError(c, failed.error, 'Failed to check earlier imports')
  const reused = (inUse.flatMap((r) => r.data ?? []) as unknown as { month: string; file_sha256: string }[]).find((r) => r.file_sha256 === hash)
  const plan = planComparisonImport(b.csv, chart.data, b.month, entity.data.accounting_basis as 'accrual' | 'cash')
  if (reused) plan.errors.push(`this same file was already imported for ${reused.month.slice(0, 7)}; export the trial balance as of ${monthEnd(b.month)}`)
  const lines = plan.lines.map((l) => ({ account_id: l.account_id, debit_cents: l.debit_cents, credit_cents: l.credit_cents }))
  const data = { ...plan, month: b.month, plan_hash: await sha256Hex(JSON.stringify([id, b.month, lines.map((l) => [l.account_id, l.debit_cents, l.credit_cents])])), applied: false, trial_balance_id: null as string | null }
  if (plan.errors.length) return c.json({ error: 'The trial balance cannot be used', data }, 422)
  if (!b.apply) return c.json({ data })
  if (b.expected_plan_hash !== data.plan_hash) return c.json({ error: 'The file or the chart changed since the preview; preview again', data }, 409)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Importing needs an identified admin' }, 403)
  const res = await db.rpc('qb_import_trial_balance', { p_entity_id: id, p_month: b.month, p_file_name: b.file_name, p_file_sha256: hash, p_imported_by: by, p_lines: lines })
  if (res.error) return writeError(c, res.error, 'Failed to import the trial balance')
  return c.json({ data: { ...data, applied: true, trial_balance_id: res.data as string } }, 201)
})

/** One document and reason can explain several accounts. One INSERT, so all of them or none. */
compareRouter.post('/:entityId/explanations', async (c) => {
  const id = c.req.param('entityId')
  if (!isUuid(id)) return c.json({ error: 'Company not found' }, 404)
  const p = await parse(c, ExplainSchema)
  if ('res' in p) return p.res
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Explaining a difference needs an identified admin' }, 403)
  const { lines, month, document_name, document_page, reason } = p.body
  const { data, error } = await getDb(c.env).from('qb_difference_explanations').insert(lines.map((l) => ({
    entity_id: id, month, account_id: l.account_id, amount_cents: parseSignedCents(l.amount), document_name, document_page: document_page ?? null, reason, created_by: by,
  }))).select('id')
  if (error?.code === '23503') return c.json({ error: 'That account is not in this company\'s chart' }, 422)
  if (error) return writeError(c, error, 'Failed to save the explanation')
  return c.json({ data }, 201)
})

compareRouter.post('/:entityId/carry-forward', async (c) => {
  const id = c.req.param('entityId')
  if (!isUuid(id)) return c.json({ error: 'Company not found' }, 404)
  const p = await parse(c, CarryForwardSchema)
  if ('res' in p) return p.res
  const b = p.body
  if (b.apply && !b.expected_plan_hash) return c.json({ error: 'Applying needs expected_plan_hash from a preview' }, 422)
  const db = getDb(c.env)
  const chart = await loadChart(db, id)
  if (chart.error) return dbError(c, chart.error, 'Failed to load accounts')
  const [prev, now] = await Promise.all([loadMonth(db, id, addMonths(b.month, -1), chart.data), loadMonth(db, id, b.month, chart.data)])
  if (prev.error || now.error) return dbError(c, (prev.error ?? now.error)!, 'Failed to load the comparison')
  if (!now.data!.trial_balance) return c.json({ error: 'Import the QuickBooks trial balance for this month first' }, 422)
  const carry = planCarryForward(prev.data!.rows, prev.data!.explanations, now.data!.rows)
    .map((x) => ({ account_id: x.account_id, amount_cents: x.amount_cents, document_name: x.document_name, document_page: x.document_page, reason: x.reason }))
  const data = { month: b.month, explanations: carry, plan_hash: await sha256Hex(JSON.stringify([id, b.month, carry])), applied: false }
  if (!b.apply) return c.json({ data })
  if (b.expected_plan_hash !== data.plan_hash) return c.json({ error: 'The differences changed since the preview; preview again', data }, 409)
  if (!carry.length) return c.json({ error: 'There is nothing to carry forward' }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Explaining a difference needs an identified admin' }, 403)
  const res = await db.from('qb_difference_explanations').insert(carry.map((x) => ({ ...x, entity_id: id, month: b.month, created_by: by }))).select('id')
  if (res.error) return writeError(c, res.error, 'Failed to save the explanations')
  return c.json({ data: { ...data, applied: true } }, 201)
})
