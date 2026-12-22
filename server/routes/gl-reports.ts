// Financial statements API (admin-only: /api/gl-reports is not in ADMIN_EXEMPT). FINANCIAL-DECISION
// CODE (refute-gated). Read-only: it loads each company's chart, roles, opening balance and monthly
// totals, and server/lib/gl-statements.ts builds and checks the statement. A read that fails or
// comes back incomplete is an error, never a smaller number.
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { isRealIsoDate, isUuid, ledgerToday } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import {
  LEDGER_EPOCH, accountLedger, addDays, addMonths, balanceSheet, cashFlow, incomePeriods, incomeStatement, incomeStatementMonths,
  monthEnd, monthStart, readCents, trialBalanceReport,
  type AccountLedger, type Book, type Bucket, type LedgerLine, type StAccount, type StEntity, type Statement,
} from '../lib/gl-statements'
import { ledgerSheets, statementSheets, toCsvFile, toXlsxFile, type Sheet } from '../lib/gl-statements-export'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type Db = ReturnType<typeof getDb>
type DbErr = { message: string; code?: string }
type Res<T> = { data: T; error?: undefined } | { data?: undefined; error: DbErr }

export const glReportsRouter = new Hono<{ Bindings: Env }>()

const MAX_COMPANIES = 60
/** Entries one account-detail request may list; more is refused with a message, not cut off. */
const MAX_LEDGER_LINES = 20_000

const date = z.string().refine(isRealIsoDate, 'Use a real date, YYYY-MM-DD').refine((d) => d >= LEDGER_EPOCH && d <= '2100-12-31', 'Use a date from 2000 to 2100')
const uuid = z.string().refine(isUuid, 'Must be a uuid').transform((s) => s.toLowerCase())
const entityIds = z.string().transform((s) => [...new Set(s.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))])
  .refine((ids) => ids.length > 0 && ids.length <= MAX_COMPANIES && ids.every(isUuid), `Choose 1 to ${MAX_COMPANIES} companies`)
const format = z.enum(['json', 'csv', 'xlsx']).default('json')
const view = z.enum(['companies', 'total']).optional()
const inOrder = (o: { from: string; to: string }) => o.from <= o.to
const orderMsg = { message: 'The start date is after the end date', path: ['from'] }

const BalanceSheetQuery = z.object({ entity_ids: entityIds, as_of: date, compare_as_of: date.optional(), view, format }).strict()
const compare = z.string().optional().transform((s) => (s ? s.split(',') : [])).pipe(z.array(z.enum(['prior_period', 'prior_year'])).max(2))
const IncomeQuery = z.object({ entity_ids: entityIds, from: date, to: date, compare, view, format }).strict().refine(inOrder, orderMsg)
const MonthsQuery = z.object({ entity_ids: entityIds, through: date, format }).strict()
const CashFlowQuery = z.object({ entity_ids: entityIds, from: date, to: date, view, format }).strict().refine(inOrder, orderMsg)
const TrialBalanceQuery = z.object({ entity_ids: entityIds, as_of: date, format }).strict()
const LedgerQuery = z.object({ entity_id: uuid, account_id: uuid, from: date, to: date, format }).strict().refine(inOrder, orderMsg)

function query<S extends z.ZodTypeAny>(c: Ctx, schema: S): { data: z.output<S>; error?: undefined } | { data?: undefined; error: Response } {
  const p = schema.safeParse(c.req.query())
  if (p.success) return { data: p.data as z.output<S> }
  const { fieldErrors, formErrors } = p.error.flatten()
  return { error: c.json({ error: Object.keys(fieldErrors).length ? fieldErrors : formErrors.join('. ') }, 422) }
}

// ── Loading ──────────────────────────────────────────────────────────────────────────────────────
/** Every row of gl_account_months, in pages. A full page's last account is re-read whole on the next. */
async function accountMonths(db: Db, entityId: string, from: string, to: string): Promise<Res<Bucket[]>> {
  type R = { account_id: string; month: string; debit_cents: unknown; credit_cents: unknown }
  const out: Bucket[] = []
  let after: string | null = null
  for (;;) {
    let q = db.rpc('gl_account_months', { p_entity_id: entityId, p_from: from, p_to: to })
    if (after !== null) q = q.gt('account_id', after)
    const res = await q.order('account_id').order('month').limit(POSTGREST_MAX_ROWS)
    if (res.error) return { error: res.error }
    let rows = (res.data ?? []) as R[]
    const full = rows.length >= POSTGREST_MAX_ROWS
    if (full) {
      const last = rows[rows.length - 1].account_id
      rows = rows.filter((r) => r.account_id !== last)
    }
    if (rows.some((r) => after !== null && r.account_id <= after) || (full && !rows.length)) return { error: { message: 'gl_account_months paging did not advance; the result may be incomplete' } }
    for (const r of rows) {
      const m = r.month.slice(0, 10)
      const end = monthEnd(m)
      out.push({ account_id: r.account_id, start: m < from ? from : m, end: end > to ? to : end, debit_cents: readCents(r.debit_cents), credit_cents: readCents(r.credit_cents) })
    }
    if (!full) return { data: out }
    after = rows[rows.length - 1].account_id
  }
}

/** Activity over [lo, hi], split so that no bucket crosses any date in `starts` (first day of a period). */
async function activity(db: Db, entityId: string, lo: string, hi: string, starts: string[]): Promise<Res<Bucket[]>> {
  const cuts = [...new Set(starts.filter((d) => d > lo && d <= hi && !d.endsWith('-01')))].sort()
  const load = async (): Promise<Res<Bucket[]>> => {
    const out: Bucket[] = []
    let from = lo
    for (const next of [...cuts, addDays(hi, 1)]) {
      const r = await accountMonths(db, entityId, from, addDays(next, -1))
      if (r.error) return r
      out.push(...r.data)
      from = next
    }
    return { data: out }
  }
  const first = await load()
  // Pages are separate reads. An entry posted between two of them shows up on one side only: read
  // again once. If it is still uneven the statement's own check reports it.
  if (first.data && first.data.reduce((s, b) => s + b.debit_cents - b.credit_cents, 0) !== 0) return load()
  return first
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += limit) out.push(...await Promise.all(items.slice(i, i + limit).map(fn)))
  return out
}

/** Date of each company's live (not reversed) opening balance. */
async function openingDates(db: Db, ids: string[]): Promise<Res<Map<string, string>>> {
  const obs = await fetchAllPages<{ id: string; entity_id: string; entry_date: string }>((after) => {
    let q = db.from('gl_journal_entries').select('id, entity_id, entry_date').eq('source', 'opening_balance').in('entity_id', ids)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (obs.error) return { error: obs.error }
  const reversed = new Set<string>()
  for (let i = 0; i < obs.data.length; i += 100) {
    // At most one reversal per entry (UNIQUE), so 100 ids return at most 100 rows.
    const { data, error } = await db.from('gl_journal_entries').select('reverses_entry_id').in('reverses_entry_id', obs.data.slice(i, i + 100).map((o) => o.id))
    if (error) return { error }
    for (const r of data ?? []) reversed.add(r.reverses_entry_id as string)
  }
  return { data: new Map(obs.data.filter((o) => !reversed.has(o.id)).map((o) => [o.entity_id, o.entry_date])) }
}

type Loaded = { books: Book[]; response?: undefined } | { books?: undefined; response: Response }
async function loadBooks(c: Ctx, db: Db, ids: string[], lo: string, hi: string, starts: string[]): Promise<Loaded> {
  const fail = (e: DbErr, what: string): Loaded => ({ response: dbError(c, e, `Failed to load ${what}`) })
  const ents = await db.from('gl_entities').select('id, name, accounting_basis, ledger_start_date').in('id', ids).order('name')
  if (ents.error) return fail(ents.error, 'companies')
  const entities = (ents.data ?? []) as StEntity[]
  if (entities.length !== ids.length) return { response: c.json({ error: 'Company not found' }, 404) }
  const accounts = await fetchAllPages<StAccount>((after) => {
    let q = db.from('gl_accounts').select('id, entity_id, number, qb_name, account_type, qb_account_type').in('entity_id', ids)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (accounts.error) return fail(accounts.error, 'accounts')
  // At most 9 and 3 roles per company: far below the row cap for MAX_COMPANIES.
  const roles = await db.from('gl_account_roles').select('entity_id, role, account_id').in('entity_id', ids).limit(POSTGREST_MAX_ROWS)
  if (roles.error) return fail(roles.error, 'account roles')
  const arRoles = await db.from('gl_ar_accounts').select('entity_id, role, account_id').in('entity_id', ids).in('role', ['ar', 'undeposited_funds', 'prepaid_rent']).limit(POSTGREST_MAX_ROWS)
  if (arRoles.error) return fail(arRoles.error, 'account roles')
  const opened = await openingDates(db, ids)
  if (opened.error) return fail(opened.error, 'opening balances')
  const buckets = await mapLimit(entities, 5, (e) => activity(db, e.id, lo, hi, starts))
  const bad = buckets.find((b) => b.error)
  if (bad?.error) return fail(bad.error, 'ledger activity')
  return {
    books: entities.map((entity, i): Book => ({
      entity,
      accounts: accounts.data.filter((a) => a.entity_id === entity.id),
      roles: Object.fromEntries([...(roles.data ?? []), ...(arRoles.data ?? [])].filter((r) => r.entity_id === entity.id).map((r) => [r.role as string, r.account_id as string])),
      openingDate: opened.data.get(entity.id) ?? null,
      buckets: buckets[i].data ?? [],
    })),
  }
}

// ── Output ───────────────────────────────────────────────────────────────────────────────────────
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
function send(c: Ctx, fmt: 'json' | 'csv' | 'xlsx', data: Statement | AccountLedger, name: string, sheets: () => Sheet[]) {
  if (fmt === 'json') return c.json({ data })
  // A statement that does not prove itself is never written to a file.
  if (!data.ok) return c.json({ error: `Nothing was exported. ${data.problems.join(' ')}` }, 409)
  const safeName = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const headers = { 'Content-Disposition': `attachment; filename="${safeName}.${fmt}"`, 'Cache-Control': 'no-store' }
  return fmt === 'csv'
    ? c.body(toCsvFile(sheets()), 200, { ...headers, 'Content-Type': 'text/csv; charset=utf-8' })
    : c.body(toXlsxFile(sheets()), 200, { ...headers, 'Content-Type': XLSX })
}
const sendStatement = (c: Ctx, fmt: 'json' | 'csv' | 'xlsx', s: Statement) =>
  send(c, fmt, s, `${s.title} ${s.companies.length === 1 ? s.companies[0].name : `${s.companies.length} companies`} ${s.period}`, () => statementSheets(s))

// ── Routes ───────────────────────────────────────────────────────────────────────────────────────
/** Companies to choose from, and where each one's ledger begins. */
glReportsRouter.get('/entities', async (c) => {
  const db = getDb(c.env)
  const ents = await fetchAllPages<StEntity>((after) => {
    let q = db.from('gl_entities').select('id, name, accounting_basis, ledger_start_date')
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (ents.error) return dbError(c, ents.error, 'Failed to load companies')
  const opened = ents.data.length ? await openingDates(db, ents.data.map((e) => e.id)) : { data: new Map<string, string>() }
  if (opened.error) return dbError(c, opened.error, 'Failed to load opening balances')
  // A company with neither date has a ledger once any month exists for it (every posting creates one).
  const unsure = ents.data.filter((e) => !e.ledger_start_date && !opened.data.has(e.id))
  const months = await mapLimit(unsure, 5, async (e) => ({ id: e.id, res: await db.from('gl_periods').select('period_start').eq('entity_id', e.id).limit(1) }))
  const bad = months.find((m) => m.res.error)
  if (bad?.res.error) return dbError(c, bad.res.error, 'Failed to load companies')
  const active = new Set(months.filter((m) => m.res.data?.length).map((m) => m.id))
  return c.json({
    data: ents.data.sort((a, b) => a.name.localeCompare(b.name)).map((e) => ({
      ...e, opening_balance_date: opened.data.get(e.id) ?? null, has_ledger: !!e.ledger_start_date || opened.data.has(e.id) || active.has(e.id),
    })),
    today: ledgerToday(),
  })
})

glReportsRouter.get('/balance-sheet', async (c) => {
  const q = query(c, BalanceSheetQuery)
  if (q.error) return q.error
  const { entity_ids, as_of, compare_as_of, view: v, format: fmt } = q.data
  if (compare_as_of && v === 'companies' && entity_ids.length > 1) return c.json({ error: 'Compare dates on the combined view, or leave the second date out to see companies side by side' }, 422)
  const dates = [as_of, ...(compare_as_of ? [compare_as_of] : [])]
  const l = await loadBooks(c, getDb(c.env), entity_ids, LEDGER_EPOCH, dates.reduce((a, b) => (a > b ? a : b)), dates.map((d) => addDays(d, 1)))
  if (l.response) return l.response
  return sendStatement(c, fmt, balanceSheet(l.books, { asOf: as_of, compareAsOf: compare_as_of, view: v }))
})

glReportsRouter.get('/income-statement', async (c) => {
  const q = query(c, IncomeQuery)
  if (q.error) return q.error
  const { entity_ids, from, to, compare: cmp, view: v, format: fmt } = q.data
  if (cmp.length && v === 'companies' && entity_ids.length > 1) return c.json({ error: 'Compare periods on the combined view, or turn comparison off to see companies side by side' }, 422)
  const ps = incomePeriods(from, to, cmp)
  const lo = ps.map((p) => p.from!).reduce((a, b) => (a < b ? a : b))
  const l = await loadBooks(c, getDb(c.env), entity_ids, lo, to, ps.flatMap((p) => [p.from!, addDays(p.to, 1)]))
  if (l.response) return l.response
  return sendStatement(c, fmt, incomeStatement(l.books, { from, to, compare: cmp, view: v }))
})

glReportsRouter.get('/income-statement-months', async (c) => {
  const q = query(c, MonthsQuery)
  if (q.error) return q.error
  const { entity_ids, through, format: fmt } = q.data
  const l = await loadBooks(c, getDb(c.env), entity_ids, addMonths(monthStart(through), -11), monthEnd(through), [])
  if (l.response) return l.response
  return sendStatement(c, fmt, incomeStatementMonths(l.books, { through }))
})

glReportsRouter.get('/cash-flow', async (c) => {
  const q = query(c, CashFlowQuery)
  if (q.error) return q.error
  const { entity_ids, from, to, view: v, format: fmt } = q.data
  const l = await loadBooks(c, getDb(c.env), entity_ids, LEDGER_EPOCH, to, [from])
  if (l.response) return l.response
  return sendStatement(c, fmt, cashFlow(l.books, { from, to, view: v }))
})

glReportsRouter.get('/trial-balance', async (c) => {
  const q = query(c, TrialBalanceQuery)
  if (q.error) return q.error
  const { entity_ids, as_of, format: fmt } = q.data
  const l = await loadBooks(c, getDb(c.env), entity_ids, LEDGER_EPOCH, as_of, [])
  if (l.response) return l.response
  return sendStatement(c, fmt, trialBalanceReport(l.books, as_of))
})

/** One account's entries with a running balance. */
glReportsRouter.get('/account-ledger', async (c) => {
  const q = query(c, LedgerQuery)
  if (q.error) return q.error
  const { entity_id, account_id, from, to, format: fmt } = q.data
  const db = getDb(c.env)
  type R = { id: string; entry_id: string; line_no: number; debit_cents: unknown; credit_cents: unknown; memo: string | null; gl_journal_entries: { entry_date: string; posted_at: string; source: string; memo: string } }
  const readLines = async (): Promise<{ lines: LedgerLine[]; tooMany: boolean } | { error: DbErr }> => {
    const lines: LedgerLine[] = []
    let after: string | null = null
    for (;;) {
      let s = db.from('gl_journal_lines')
        .select('id, entry_id, line_no, debit_cents, credit_cents, memo, gl_journal_entries!gl_journal_lines_entry_fk!inner(entry_date, posted_at, source, memo)')
        .eq('entity_id', entity_id).eq('account_id', account_id).gte('gl_journal_entries.entry_date', from).lte('gl_journal_entries.entry_date', to)
      if (after !== null) s = s.gt('id', after)
      const { data, error } = await s.order('id').limit(POSTGREST_MAX_ROWS)
      if (error) return { error }
      const rows = (data ?? []) as unknown as R[]
      for (const r of rows) {
        if (after !== null && r.id <= after) return { error: { message: 'account ledger paging did not advance; the result may be incomplete' } }
        after = r.id
        lines.push({ id: r.id, entry_id: r.entry_id, line_no: r.line_no, memo: r.memo, entry_memo: r.gl_journal_entries.memo, entry_date: r.gl_journal_entries.entry_date, posted_at: r.gl_journal_entries.posted_at, source: r.gl_journal_entries.source, debit_cents: readCents(r.debit_cents), credit_cents: readCents(r.credit_cents) })
      }
      if (rows.length < POSTGREST_MAX_ROWS) return { lines, tooMany: false }
      if (lines.length >= MAX_LEDGER_LINES) return { lines: [], tooMany: true }
    }
  }
  const build = async (): Promise<{ ledger: AccountLedger } | { response: Response }> => {
    const l = await loadBooks(c, db, [entity_id], LEDGER_EPOCH, to, [from])
    if (l.response) return { response: l.response }
    const account = l.books[0].accounts.find((a) => a.id === account_id)
    if (!account) return { response: c.json({ error: 'Account not found in this company' }, 404) }
    const r = await readLines()
    if ('error' in r) return { response: dbError(c, r.error, 'Failed to load entries') }
    if (r.tooMany) return { response: c.json({ error: `This account has more than ${MAX_LEDGER_LINES.toLocaleString('en-US')} entries in that period. Choose a shorter one.` }, 422) }
    return { ledger: accountLedger(l.books[0], account, from, to, r.lines) }
  }
  let built = await build()
  // An entry posted between the two reads makes them disagree; one fresh read settles it.
  if ('ledger' in built && !built.ledger.ok) built = await build()
  if ('response' in built) return built.response
  const { ledger } = built
  return send(c, fmt, ledger, `Account detail ${ledger.company.name} ${ledger.account.name} ${from} ${to}`, () => ledgerSheets(ledger))
})

/** One journal entry with every line: the end of the drill-down. */
glReportsRouter.get('/entries/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const db = getDb(c.env)
  const entry = await db.from('gl_journal_entries').select('id, entity_id, entry_date, memo, source, reverses_entry_id, posted_by, posted_at').eq('id', id).maybeSingle()
  if (entry.error) return dbError(c, entry.error, 'Failed to load the entry')
  if (!entry.data) return c.json({ error: 'Entry not found' }, 404)
  const lines = await fetchAllPages<{ id: string; line_no: number; account_id: string; debit_cents: unknown; credit_cents: unknown; memo: string | null }>((after) => {
    let q = db.from('gl_journal_lines').select('id, line_no, account_id, debit_cents, credit_cents, memo').eq('entry_id', id)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (lines.error) return dbError(c, lines.error, 'Failed to load the entry')
  const accounts = await fetchAllPages<{ id: string; number: string | null; qb_name: string }>((after) => {
    let q = db.from('gl_accounts').select('id, number, qb_name').eq('entity_id', entry.data!.entity_id as string)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (accounts.error) return dbError(c, accounts.error, 'Failed to load accounts')
  const doc = await db.from('gl_document_postings').select('doc_type, doc_id, event').eq('entry_id', id).maybeSingle()
  if (doc.error) return dbError(c, doc.error, 'Failed to load the entry')
  const reversal = await db.from('gl_journal_entries').select('id, entry_date').eq('reverses_entry_id', id).maybeSingle()
  if (reversal.error) return dbError(c, reversal.error, 'Failed to load the entry')
  const byId = new Map(accounts.data.map((a) => [a.id, a]))
  return c.json({
    data: {
      ...entry.data, document: doc.data ?? null, reversed_by: reversal.data ?? null,
      lines: lines.data.sort((a, b) => a.line_no - b.line_no).map((l) => ({
        line_no: l.line_no, account_id: l.account_id, account: byId.get(l.account_id)?.qb_name ?? 'Unknown account', number: byId.get(l.account_id)?.number ?? null,
        memo: l.memo, debit_cents: readCents(l.debit_cents), credit_cents: readCents(l.credit_cents),
      })),
    },
  })
})
