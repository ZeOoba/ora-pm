// Bank accounts, statement import, matching and reconciliation (admin-only). FINANCIAL-DECISION CODE
// (refute-gated). Migration 0046 is the authority: every write is one RPC or one guarded row, and the
// database re-checks the arithmetic. This file reads files, plans, previews and passes the plan on.
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { fetchAllPages, fetchChunked, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { glRuleMessage, isRealIsoDate, isUuid, ledgerToday } from '../lib/gl'
import {
  MAX_STATEMENT_CHARS, hashRefs, maskNumbers, parseBankAmount, planImport, readStatement, sha256Hex,
  type ExistingLine, type SavedLayout,
} from '../lib/bank-import'
import { alreadyInBooks, applyRule, matchBank, matchingRule, type BankLine, type BankRule, type OpenItem, type PostingLine, type RuleSuggestion } from '../lib/bank-match'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type Db = ReturnType<typeof getDb>
type DbErr = { message: string; code?: string }

export const bankingRouter = new Hono<{ Bindings: Env }>()

// ── Shared ────────────────────────────────────────────────────────────────────────────────────
const uuid = z.string().refine(isUuid, 'Must be a uuid')
const isoDate = z.string().refine(isRealIsoDate, 'Must be a real date (YYYY-MM-DD)')
const reason = z.string().trim().min(3, 'Give a reason').max(300).transform(maskNumbers)
/** Dollars as text, signed, at most two decimals; to exact cents. */
const money = z.string().max(24).transform((s, ctx) => {
  const n = parseBankAmount(s)
  if (n === null) { ctx.addIssue({ code: 'custom', message: 'Enter an amount like 1234.56' }); return z.NEVER }
  return n
})
const nonzero = money.refine((n) => n !== 0, 'Cannot be zero')
const checkNumber = z.string().regex(/^[1-9]\d{0,6}$/, 'Must be a check number').nullish()

const NAMED: Record<string, string> = {
  bank_accounts_account_once: 'That ledger account already has a bank account.',
  bank_accounts_last4_check: 'Enter only the last four digits of the account number.',
  bank_accounts_name_check: 'Leave the account number out of the name.',
  bank_transactions_once: 'These lines were just imported; preview the file again.',
  bank_match_lines_txn_once: 'One of these bank lines is already matched; refresh the page.',
  bank_match_lines_ledger_once: 'One of these ledger lines is already matched; refresh the page.',
  bank_match_lines_opening_once: 'One of these starting items is already matched; refresh the page.',
  bank_opening_items_text: 'Leave account numbers out of the description.',
  bank_items_memo_nonempty: 'Leave account numbers out of the memo.',
  bank_rules_text_check: 'Use at least three characters, and leave account numbers out.',
}
/** A rule the database states in plain words is the caller's to fix; anything else is a generic 500. */
function writeError(c: Ctx, err: DbErr, publicMsg: string) {
  const named = /constraint "(bank_[a-z0-9_]+)"/.exec(err.message)?.[1]
  const rule = (named && NAMED[named]) ?? glRuleMessage(err)
  if (rule) return c.json({ error: rule }, err.code === '23505' || /preview again|refresh the page|since you looked/.test(rule) ? 409 : err.code === 'P0002' ? 404 : 422)
  return dbError(c, err, publicMsg)
}
async function body<T>(c: Ctx, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<{ data: T } | { res: Response }> {
  let raw: unknown
  try { raw = await c.req.json() } catch { return { res: c.json({ error: 'The request is not valid JSON' }, 422) } }
  const p = schema.safeParse(raw)
  if (p.success) return { data: p.data }
  const f = p.error.flatten()
  return { res: c.json({ error: Object.keys(f.fieldErrors).length ? f.fieldErrors : f.formErrors.join('; ') }, 422) }
}
function admin(c: Ctx): { by: string } | { res: Response } {
  const by = c.get('adminEmail')
  return by ? { by } : { res: c.json({ error: 'This needs an identified admin' }, 403) }
}
type Account = {
  id: string; entity_id: string; account_id: string; name: string; last4: string; opening_date: string; opening_balance_cents: number
  csv_layout: SavedLayout | null; is_active: boolean
}
async function account(c: Ctx, db: Db): Promise<{ a: Account } | { res: Response }> {
  const id = c.req.param('id') ?? ''
  if (!isUuid(id)) return { res: c.json({ error: 'id must be a uuid' }, 422) }
  const { data, error } = await db.from('bank_accounts').select('id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, csv_layout, is_active').eq('id', id).maybeSingle()
  if (error) return { res: dbError(c, error, 'Failed to load the bank account') }
  if (!data) return { res: c.json({ error: 'Bank account not found' }, 404) }
  return { a: data as Account }
}
type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>
/** Every row of a set-returning function, in id order. */
function rpcAll<T extends Record<string, unknown>>(db: Db, fn: string, args: Record<string, unknown>, key: string) {
  return fetchAllPages<T>((after) => {
    let q = db.rpc(fn, args)
    if (after !== null) q = q.gt(key, after)
    return q.order(key).limit(POSTGREST_MAX_ROWS) as unknown as Page<T>
  }, (r) => r[key] as string)
}
const sum = (n: number[]) => n.reduce((s, x) => s + x, 0)
async function entityAccountIds(db: Db, entityId: string, ids: string[]) {
  const want = [...new Set(ids)]
  const { data, error } = await db.from('gl_accounts').select('id').eq('entity_id', entityId).in('id', want)
  return { error, ok: (data ?? []).length === want.length }
}

// ── Bank accounts ─────────────────────────────────────────────────────────────────────────────
const AccountCreate = z.object({
  entity_id: uuid, account_id: uuid, name: z.string().trim().min(1).max(80), last4: z.string().regex(/^\d{4}$/, 'Enter only the last four digits'),
  opening_date: isoDate, opening_balance: money,
}).strict()
const AccountUpdate = z.object({
  name: z.string().trim().min(1).max(80), last4: z.string().regex(/^\d{4}$/, 'Enter only the last four digits'), is_active: z.boolean(),
  opening_date: isoDate, opening_balance: money,
}).partial().strict().refine((b) => Object.keys(b).length > 0, 'Nothing to change')

bankingRouter.get('/accounts', async (c) => {
  const entity = c.req.query('entity_id')
  if (entity !== undefined && !isUuid(entity)) return c.json({ error: 'entity_id must be a uuid' }, 422)
  let q = getDb(c.env).from('bank_accounts').select('id, entity_id, account_id, name, last4, opening_date, opening_balance_cents, is_active, gl_accounts!bank_accounts_account_fk(qb_name, number)')
  if (entity) q = q.eq('entity_id', entity)
  const { data, error } = await q.order('name')
  if (error) return dbError(c, error, 'Failed to load bank accounts')
  return c.json({ data })
})
bankingRouter.post('/accounts', async (c) => {
  const b = await body(c, AccountCreate); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const { opening_balance, ...row } = b.data
  const { data, error } = await getDb(c.env).from('bank_accounts').insert({ ...row, opening_balance_cents: opening_balance, created_by: who.by }).select('id').single()
  if (error) return writeError(c, error, 'Failed to add the bank account')
  return c.json({ data }, 201)
})
bankingRouter.put('/accounts/:id', async (c) => {
  const b = await body(c, AccountUpdate); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const { opening_balance, ...rest } = b.data
  const { error } = await db.from('bank_accounts').update(opening_balance === undefined ? rest : { ...rest, opening_balance_cents: opening_balance }).eq('id', acc.a.id)
  if (error) return writeError(c, error, 'Failed to change the bank account')
  return c.json({ data: { id: acc.a.id } })
})

/** Everything the page shows for one account: what is outstanding at the start, its imports and statements. */
bankingRouter.get('/accounts/:id', async (c) => {
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const id = acc.a.id
  const [items, imports, recs, start] = await Promise.all([
    db.from('bank_opening_items').select('id, item_date, description, check_number, amount_cents').eq('bank_account_id', id).order('item_date').limit(POSTGREST_MAX_ROWS),
    db.from('bank_imports').select('id, file_name, file_format, line_count, ending_balance_cents, ending_balance_date, imported_by, imported_at').eq('bank_account_id', id).order('imported_at', { ascending: false }).limit(50),
    db.from('bank_reconciliations').select('id, statement_date, closing_balance_cents, status, frozen_by, frozen_at').eq('bank_account_id', id).order('statement_date', { ascending: false }).limit(POSTGREST_MAX_ROWS),
    db.rpc('bank_statement_summary', { p_bank_account_id: id, p_as_of: ledgerToday(), p_closing_cents: null }).single(),
  ])
  const failed = items.error ?? imports.error ?? recs.error ?? start.error
  if (failed) return dbError(c, failed, 'Failed to load the bank account')
  const s = start.data as { starting_difference_cents: number; unmatched_count: number; computed_closing_cents: number }
  return c.json({ data: { ...acc.a, csv_layout: undefined, opening_items: items.data, imports: imports.data, reconciliations: recs.data,
    starting_difference_cents: s.starting_difference_cents, unmatched_count: s.unmatched_count, bank_balance_cents: s.computed_closing_cents } })
})

const OpeningItem = z.object({ item_date: isoDate, description: z.string().trim().min(1).max(200), check_number: checkNumber, amount: nonzero }).strict()
bankingRouter.post('/accounts/:id/opening-items', async (c) => {
  const b = await body(c, OpeningItem); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const { data, error } = await db.from('bank_opening_items').insert({ entity_id: acc.a.entity_id, bank_account_id: acc.a.id, item_date: b.data.item_date, description: b.data.description,
    check_number: b.data.check_number ?? null, amount_cents: b.data.amount, created_by: who.by }).select('id').single()
  if (error) return writeError(c, error, 'Failed to add the item')
  return c.json({ data }, 201)
})
bankingRouter.delete('/opening-items/:itemId', async (c) => {
  const id = c.req.param('itemId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const who = admin(c); if ('res' in who) return who.res
  const { data, error } = await getDb(c.env).from('bank_opening_items').delete().eq('id', id).select('id')
  if (error) return writeError(c, error, 'Failed to remove the item')
  if (!data?.length) return c.json({ error: 'Item not found' }, 404)
  return c.json({ data: { id } })
})

// ── Statement import ──────────────────────────────────────────────────────────────────────────
const col = z.number().int().min(0).max(199)
const Mapping = z.object({
  skip_rows: z.number().int().min(0).max(100), date: col, date_format: z.enum(['MDY', 'DMY', 'YMD']), description: z.array(col).max(6), amount: col.nullable(),
  positive_is: z.enum(['in', 'out']), debit: col.nullable(), credit: col.nullable(), direction: col.nullable(), check_number: col.nullable(), balance: col.nullable(), status: col.nullable(),
}).strict()
const Import = z.object({
  text: z.string().min(1).max(MAX_STATEMENT_CHARS), file_name: z.string().trim().min(1).max(200),
  /** The layout a person confirmed; saved for the next file with the same columns. */
  mapping: Mapping.optional(),
  /** By line index: what to do with a line that may already be here. */
  decisions: z.record(z.string().regex(/^\d{1,5}$/), z.enum(['import', 'skip'])).default({}),
  apply: z.boolean().default(false), expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict().refine((b) => !b.apply || b.expected_plan_hash !== undefined, 'Importing needs the plan_hash from a preview')

/** Preview a statement file (default) or import exactly what was previewed (apply). */
bankingRouter.post('/accounts/:id/import', async (c) => {
  if (Number(c.req.header('content-length') ?? '0') > MAX_STATEMENT_CHARS * 6 + 4096) return c.json({ error: 'The file is too large' }, 413)
  const b = await body(c, Import); if ('res' in b) return b.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const a = acc.a
  const file = readStatement(b.data.text, { last4: a.last4, mapping: b.data.mapping, saved: a.csv_layout })
  file.lines = await hashRefs(a.id, file.lines)

  const rows = await fetchAllPages<ExistingLine>((after) => {
    let q = db.from('bank_transactions').select('id, posted_date, amount_cents, description, check_number, bank_ref').eq('bank_account_id', a.id).is('removed_at', null)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  if (rows.error) return dbError(c, rows.error, 'Failed to load the bank lines')
  const frozen = await db.rpc('bank_frozen_through', { p_bank_account_id: a.id })
  if (frozen.error) return dbError(c, frozen.error, 'Failed to load reconciliations')
  const plan = planImport(file.lines, rows.data, { openingDate: a.opening_date, frozenThrough: (frozen.data as string | null) ?? null, today: ledgerToday(), decisions: b.data.decisions })

  const errors = [...file.errors, ...plan.errors]
  const layout = file.csv ? { signature: file.csv.signature, mapping: file.csv.mapping } : null
  const toImport = plan.to_import.map((l) => [l.posted_date, l.amount_cents, l.description, l.check_number, l.bank_ref])
  const plan_hash = await sha256Hex(JSON.stringify([a.id, rows.data.length, toImport, layout, file.ending_balance_cents, file.ending_balance_date]))
  const result = {
    format: file.format, errors, warnings: [...file.warnings, ...plan.warnings], questions: file.questions, undecided: plan.undecided, skipped: file.skipped, csv: file.csv,
    lines: plan.lines.map(({ bank_ref: _ref, ...l }) => l), new_count: plan.to_import.length, already_count: plan.lines.filter((l) => l.status === 'already_imported').length,
    money_in_cents: sum(plan.to_import.map((l) => Math.max(0, l.amount_cents))), money_out_cents: sum(plan.to_import.map((l) => Math.min(0, l.amount_cents))),
    ending_balance_cents: file.ending_balance_cents, ending_balance_date: file.ending_balance_date, plan_hash, applied: false, import_id: null as string | null,
  }
  if (!b.data.apply) return c.json({ data: result })
  const refuse = (error: string, status: 409 | 422) => c.json({ error, data: result }, status)
  if (errors.length) return refuse(errors[0], 422)
  if (file.questions.length) return refuse('Confirm the columns first', 422)
  if (plan.undecided) return refuse('Some lines may already be here; choose what to do with each', 422)
  if (!plan.to_import.length) return refuse('There is nothing new in this file', 422)
  if (b.data.expected_plan_hash !== plan_hash) return refuse('The lines changed since the preview; preview again', 409)
  const who = admin(c); if ('res' in who) return who.res
  const { data, error } = await db.rpc('bank_import_statement', {
    p_bank_account_id: a.id, p_file_name: maskNumbers(b.data.file_name), p_file_format: file.format, p_file_sha256: await sha256Hex(b.data.text),
    p_rows: plan.to_import.map((l) => ({ posted_date: l.posted_date, amount_cents: l.amount_cents, description: l.description, check_number: l.check_number, bank_ref: l.bank_ref })),
    p_expected_count: rows.data.length, p_ending_balance_cents: file.ending_balance_cents, p_ending_balance_date: file.ending_balance_date,
    p_csv_layout: layout, p_imported_by: who.by,
  })
  if (error) return writeError(c, error, 'Failed to import the statement')
  return c.json({ data: { ...result, applied: true, import_id: data as string } }, 201)
})
bankingRouter.post('/imports/:importId/remove', async (c) => {
  const id = c.req.param('importId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const b = await body(c, z.object({ reason }).strict()); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const { data, error } = await getDb(c.env).rpc('bank_remove_import', { p_import_id: id, p_reason: b.data.reason, p_removed_by: who.by })
  if (error) return writeError(c, error, 'Failed to remove the import')
  return c.json({ data: { removed: data as number } })
})

// ── Matching ──────────────────────────────────────────────────────────────────────────────────
type LineRow = BankLine & { import_id: string; match_id: string | null; match_kind: string | null; match_reason: string | null; automatic: boolean | null; matched_by: string | null; matched_to: string | null }
type ItemRow = { item_id: string; source: OpenItem['source']; item_date: string; amount_cents: number; description: string; party: string | null; method: string | null; check_number: string | null; can_split: boolean }

/** The unmatched lines and the open ledger entries. The database leaves out matched lines: years of them would not fit Cloudflare's Free plan. */
async function loadOpen(db: Db, accountId: string): Promise<{ lines: BankLine[]; items: OpenItem[] } | { error: DbErr }> {
  const [l, i] = await Promise.all([
    fetchAllPages<BankLine>((after) => {
      let q = db.rpc('bank_lines', { p_bank_account_id: accountId, p_from: null, p_to: null }).select('id, posted_date, amount_cents, description, check_number').is('match_id', null)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as Page<BankLine>
    }, (r) => r.id),
    rpcAll<ItemRow>(db, 'bank_open_items', { p_bank_account_id: accountId }, 'item_id'),
  ])
  const failed = l.error ?? i.error
  if (failed) return { error: failed }
  return { lines: l.data, items: i.data.map(({ item_id, item_date, ...x }) => ({ ...x, id: item_id, date: item_date })) }
}

/** Every month with a bank line, matched or not. */
async function lineMonths(db: Db, accountId: string): Promise<{ data: string[]; error: null } | { data: null; error: DbErr }> {
  const { data, error } = await fetchAllPages<{ id: string; posted_date: string }>((after) => {
    let q = db.from('bank_transactions').select('id, posted_date').eq('bank_account_id', accountId).is('removed_at', null)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS)
  }, (r) => r.id)
  return error ? { data: null, error } : { data: [...new Set(data.map((x) => x.posted_date.slice(0, 7)))].sort(), error: null }
}

/** What each loan account owed at the end of the day before a date: gl_account_balance with the sign turned, from one read instead of one per loan payment. */
async function loanBalances(db: Db, entityId: string, accountIds: string[]): Promise<{ owedBefore: (accountId: string, date: string) => number } | { error: DbErr }> {
  type Line = { id: string; account_id: string; debit_cents: number; credit_cents: number; gl_journal_entries: { entry_date: string } }
  const lines = await fetchChunked<Line>(accountIds, 100, (ids) => fetchAllPages<Line>((after) => {
    let q = db.from('gl_journal_lines').select('id, account_id, debit_cents, credit_cents, gl_journal_entries!inner(entry_date)').eq('entity_id', entityId).in('account_id', ids)
    if (after !== null) q = q.gt('id', after)
    return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as Page<Line>
  }, (r) => r.id), { maxRows: Infinity })
  if (lines.error) return { error: lines.error }
  return { owedBefore: (accountId, date) => lines.data.reduce((n, l) => (l.account_id === accountId && l.gl_journal_entries.entry_date < date ? n + l.credit_cents - l.debit_cents : n), 0) }
}

bankingRouter.get('/accounts/:id/lines', async (c) => {
  const month = c.req.query('month')
  if (!month || !isRealIsoDate(`${month}-01`)) return c.json({ error: 'month must be YYYY-MM' }, 422)
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const [y, m] = month.split('-').map(Number)
  const { data, error } = await rpcAll<LineRow & Record<string, unknown>>(db, 'bank_lines',
    { p_bank_account_id: acc.a.id, p_from: `${month}-01`, p_to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) }, 'id')
  if (error) return dbError(c, error, 'Failed to load the bank lines')
  return c.json({ data: data.map(({ bank_ref: _ref, ...l }) => l).sort((p, q) => (p.posted_date < q.posted_date ? 1 : p.posted_date > q.posted_date ? -1 : 0)) })
})

/** The work list: unmatched lines, each with its best suggestion, a saved split or a hint. `months`: those with any bank line. */
bankingRouter.get('/accounts/:id/suggestions', async (c) => {
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const [open, months, rules] = await Promise.all([
    loadOpen(db, acc.a.id), lineMonths(db, acc.a.id),
    db.from('bank_rules').select('id, name, match_text, direction, memo, lines, is_active').eq('bank_account_id', acc.a.id).order('id').limit(POSTGREST_MAX_ROWS),
  ])
  if ('error' in open) return dbError(c, open.error, 'Failed to load the bank lines')
  if (months.error) return dbError(c, months.error, 'Failed to load the bank lines')
  if (rules.error) return dbError(c, rules.error, 'Failed to load the saved splits')
  const found = matchBank(open.lines, open.items)
  const byLine = new Map([...found.suggestions, ...found.certain].flatMap((s) => s.transaction_ids.map((t) => [t, s] as const)))
  const work = [...open.lines].sort((a, b) => (a.posted_date < b.posted_date ? -1 : a.posted_date > b.posted_date ? 1 : a.id < b.id ? -1 : 1)).map((line) => {
    const suggestion = byLine.get(line.id) ?? null
    return { line, suggestion, rule: suggestion && suggestion.confidence >= 60 ? null : matchingRule(line, (rules.data ?? []) as BankRule[]) }
  })
  const loans = (rule: BankRule | null) => (rule?.lines ?? []).flatMap((r) => (r.method === 'interest' ? [r.loan_account_id] : []))
  const loanIds = [...new Set(work.flatMap((w) => loans(w.rule)))]
  const owing = await loanBalances(db, acc.a.entity_id, loanIds)
  if ('error' in owing) return dbError(c, owing.error, 'Failed to load the loan balance')
  const lines: (BankLine & { suggestion: unknown; hint: string | null; rule: RuleSuggestion | null })[] = work.map(({ line, suggestion, rule }) => ({
    ...line, suggestion, hint: found.hints[line.id] ?? null,
    rule: rule ? applyRule(rule, line, Object.fromEntries(loans(rule).map((id) => [id, owing.owedBefore(id, line.posted_date)]))) : null,
  }))
  return c.json({ data: { lines, open_items: open.items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1)), certain_count: found.certain.length, months: months.data } })
})

type MatchInput = { transaction_ids: string[]; journal_line_ids?: string[]; opening_item_ids?: string[]; sources?: { journal_line_id: string; amount_cents: number }[]; lines?: PostingLine[]; memo?: string; reason?: string; confidence?: number }
/** Turns chosen lines into the database's input. The database checks every sum again. */
function toMatch(lines: BankLine[], items: OpenItem[], adjustments: PostingLine[] = []): { m: MatchInput } | { error: string } {
  const transaction_ids = lines.map((l) => l.id)
  const cash = items.filter((i) => i.source === 'undeposited')
  if (!cash.length) {
    if (adjustments.length) return { error: 'Only a deposit of payments can have a difference posted with it' }
    return { m: { transaction_ids, journal_line_ids: items.filter((i) => i.source === 'ledger').map((i) => i.id), opening_item_ids: items.filter((i) => i.source === 'opening').map((i) => i.id) } }
  }
  if (cash.length !== items.length) return { error: 'Match payments and ledger lines separately' }
  if (lines.length !== 1) return { error: 'Match undeposited payments to one bank line at a time' }
  // The undeposited total from the opening balance gives whatever the other payments leave.
  let rest = lines[0].amount_cents + sum(adjustments.map((x) => x.net_cents)) - sum(cash.filter((i) => !i.can_split).map((i) => i.amount_cents))
  const sources = cash.map((i) => {
    if (!i.can_split) return { journal_line_id: i.id, amount_cents: i.amount_cents }
    const take = Math.max(0, Math.min(i.amount_cents, rest))
    rest -= take
    return { journal_line_id: i.id, amount_cents: take }
  }).filter((s) => s.amount_cents !== 0)
  return { m: { transaction_ids, sources, lines: adjustments, memo: `Deposit: ${lines[0].description}`.slice(0, 200) } }
}

const noteText = z.string().trim().max(200).transform(maskNumbers).nullish()
const PostLine = z.object({ account_id: uuid, amount: nonzero, memo: noteText }).strict()

/** Apply every certain match: preview first, then exactly that list. */
bankingRouter.post('/accounts/:id/matches/auto', async (c) => {
  const b = await body(c, z.object({ apply: z.boolean().default(false), expected_plan_hash: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict()
    .refine((x) => !x.apply || x.expected_plan_hash !== undefined, 'Applying needs the plan_hash from a preview'))
  if ('res' in b) return b.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const open = await loadOpen(db, acc.a.id)
  if ('error' in open) return dbError(c, open.error, 'Failed to load the bank lines')
  const lineOf = new Map(open.lines.map((l) => [l.id, l]))
  const itemOf = new Map(open.items.map((i) => [i.id, i]))
  const matches: (MatchInput & { line: BankLine; items: OpenItem[] })[] = []
  for (const s of matchBank(open.lines, open.items).certain) {
    const line = lineOf.get(s.transaction_ids[0]) as BankLine
    const items = s.item_ids.map((id) => itemOf.get(id) as OpenItem)
    const t = toMatch([line], items)
    if ('m' in t) matches.push({ ...t.m, reason: s.reason, confidence: s.confidence, line, items })
  }
  const inputs = matches.map(({ line: _l, items: _i, ...m }) => m)
  const plan_hash = await sha256Hex(JSON.stringify([acc.a.id, inputs]))
  const result = { matches: matches.map((m) => ({ line: m.line, items: m.items, reason: m.reason, confidence: m.confidence, posts_deposit: !!m.sources })), plan_hash, applied: false }
  if (!b.data.apply) return c.json({ data: result })
  if (b.data.expected_plan_hash !== plan_hash) return c.json({ error: 'The matches changed since the preview; look again', data: result }, 409)
  if (!inputs.length) return c.json({ error: 'There are no certain matches to apply', data: result }, 422)
  const who = admin(c); if ('res' in who) return who.res
  const { error } = await db.rpc('bank_apply_matches', { p_bank_account_id: acc.a.id, p_matches: inputs, p_automatic: true, p_matched_by: who.by })
  if (error) return writeError(c, error, 'Failed to apply the matches')
  return c.json({ data: { ...result, applied: true } }, 201)
})

const Match = z.object({
  transaction_ids: z.array(uuid).max(50), item_ids: z.array(uuid).min(1).max(200),
  /** For a deposit that arrived short or over: where the difference goes. Positive is a cost (a processing fee). */
  adjustments: z.array(PostLine).max(10).default([]),
}).strict()
/** A person's match. With no bank line, the ledger lines cancel each other out. */
bankingRouter.post('/accounts/:id/matches', async (c) => {
  const b = await body(c, Match); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const open = await loadOpen(db, acc.a.id)
  if ('error' in open) return dbError(c, open.error, 'Failed to load the bank lines')
  const lines = open.lines.filter((l) => b.data.transaction_ids.includes(l.id))
  const items = open.items.filter((i) => b.data.item_ids.includes(i.id))
  if (lines.length !== new Set(b.data.transaction_ids).size || items.length !== new Set(b.data.item_ids).size) return c.json({ error: 'One of these lines is already matched; refresh the page' }, 409)
  const t = toMatch(lines, items, b.data.adjustments.map((x) => ({ account_id: x.account_id, net_cents: x.amount, memo: x.memo ?? null })))
  if ('error' in t) return c.json({ error: t.error }, 422)
  const { data, error } = await db.rpc('bank_apply_matches', { p_bank_account_id: acc.a.id, p_matches: [{ ...t.m, reason: 'Chosen by a person' }], p_automatic: false, p_matched_by: who.by })
  if (error) return writeError(c, error, 'Failed to save the match')
  return c.json({ data: { match_ids: data as string[] } }, 201)
})

const Post = z.object({
  transaction_id: uuid, memo: z.string().trim().min(1).max(200).transform(maskNumbers), lines: z.array(PostLine).min(1).max(20),
  /** A person looked at the open entries of the same amount and says this is a different payment. */
  not_in_books: z.boolean().default(false),
}).strict()
/** Post a bank line the books do not have. Amounts are parts of the bank line and add up to it. */
bankingRouter.post('/accounts/:id/post', async (c) => {
  const b = await body(c, Post); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const line = await db.from('bank_transactions').select('id, posted_date, amount_cents').eq('id', b.data.transaction_id).eq('bank_account_id', acc.a.id).is('removed_at', null).maybeSingle()
  if (line.error) return dbError(c, line.error, 'Failed to load the bank line')
  if (!line.data) return c.json({ error: 'Bank line not found' }, 404)
  const total = line.data.amount_cents as number
  if (sum(b.data.lines.map((l) => l.amount)) !== Math.abs(total)) return c.json({ error: 'The amounts must add up to the bank line' }, 422)
  if (!b.data.not_in_books) {
    const open = await loadOpen(db, acc.a.id)
    if ('error' in open) return dbError(c, open.error, 'Failed to load the bank lines')
    const same = open.lines.some((l) => l.id === line.data?.id) ? alreadyInBooks({ posted_date: line.data.posted_date as string, amount_cents: total }, open.items) : []
    if (same.length) {
      return c.json({ error: `This amount is already in the books: ${same[0].party ?? same[0].description}, ${same[0].date}. Match the line to it, or say it is a different payment.`, data: { in_books: same.slice(0, 5) } }, 409)
    }
  }
  const sign = total < 0 ? 1 : -1 // money out debits the chosen accounts; money in credits them
  const { data, error } = await db.rpc('bank_apply_matches', {
    p_bank_account_id: acc.a.id, p_automatic: false, p_matched_by: who.by,
    p_matches: [{ transaction_ids: [b.data.transaction_id], memo: b.data.memo, reason: 'Posted from the bank line', lines: b.data.lines.map((l) => ({ account_id: l.account_id, net_cents: sign * l.amount, memo: l.memo ?? null })) }],
  })
  if (error) return writeError(c, error, 'Failed to post the bank line')
  return c.json({ data: { match_ids: data as string[] } }, 201)
})

bankingRouter.post('/matches/:matchId/undo', async (c) => {
  const id = c.req.param('matchId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const b = await body(c, z.object({ reason }).strict()); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const { error } = await getDb(c.env).rpc('bank_undo_match', { p_match_id: id, p_reason: b.data.reason, p_undone_by: who.by })
  if (error) return writeError(c, error, 'Failed to undo the match')
  return c.json({ data: { id } })
})

// ── Saved splits ──────────────────────────────────────────────────────────────────────────────
const RuleLineSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('fixed'), account_id: uuid, cents: z.number().int().min(1).max(1e12), memo: noteText }).strict(),
  z.object({ method: z.literal('remainder'), account_id: uuid, memo: noteText }).strict(),
  z.object({ method: z.literal('interest'), account_id: uuid, annual_rate_ppm: z.number().int().min(1).max(500_000), day_count: z.enum(['30/360', 'actual/360', 'actual/365']), loan_account_id: uuid, memo: noteText }).strict(),
])
const Rule = z.object({
  name: z.string().trim().min(1).max(80).transform(maskNumbers), match_text: z.string().trim().min(3).max(100), direction: z.enum(['in', 'out']), memo: z.string().trim().min(1).max(200).transform(maskNumbers),
  lines: z.array(RuleLineSchema).min(1).max(20), is_active: z.boolean().default(true),
}).strict().refine((r) => r.lines.filter((l) => l.method === 'remainder').length <= 1, 'Only one account can take what is left')

bankingRouter.get('/accounts/:id/rules', async (c) => {
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const { data, error } = await db.from('bank_rules').select('id, name, match_text, direction, memo, lines, is_active').eq('bank_account_id', acc.a.id).order('name').limit(POSTGREST_MAX_ROWS)
  if (error) return dbError(c, error, 'Failed to load the saved splits')
  return c.json({ data })
})
const ruleAccounts = (r: z.infer<typeof Rule>) => r.lines.flatMap((l) => (l.method === 'interest' ? [l.account_id, l.loan_account_id] : [l.account_id]))
bankingRouter.post('/accounts/:id/rules', async (c) => {
  const b = await body(c, Rule); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const own = await entityAccountIds(db, acc.a.entity_id, ruleAccounts(b.data))
  if (own.error) return dbError(c, own.error, 'Failed to load accounts')
  if (!own.ok) return c.json({ error: 'Choose accounts from this company\'s chart' }, 422)
  const { data, error } = await db.from('bank_rules').insert({ ...b.data, bank_account_id: acc.a.id, created_by: who.by }).select('id').single()
  if (error) return writeError(c, error, 'Failed to save the split')
  return c.json({ data }, 201)
})
bankingRouter.put('/rules/:ruleId', async (c) => {
  const id = c.req.param('ruleId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const b = await body(c, Rule); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const rule = await db.from('bank_rules').select('id, bank_accounts(entity_id)').eq('id', id).maybeSingle()
  if (rule.error) return dbError(c, rule.error, 'Failed to load the saved split')
  if (!rule.data) return c.json({ error: 'Saved split not found' }, 404)
  const own = await entityAccountIds(db, (rule.data.bank_accounts as unknown as { entity_id: string }).entity_id, ruleAccounts(b.data))
  if (own.error) return dbError(c, own.error, 'Failed to load accounts')
  if (!own.ok) return c.json({ error: 'Choose accounts from this company\'s chart' }, 422)
  const { error } = await db.from('bank_rules').update(b.data).eq('id', id)
  if (error) return writeError(c, error, 'Failed to change the split')
  return c.json({ data: { id } })
})
bankingRouter.delete('/rules/:ruleId', async (c) => {
  const id = c.req.param('ruleId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const who = admin(c); if ('res' in who) return who.res
  const { error } = await getDb(c.env).from('bank_rules').delete().eq('id', id)
  if (error) return writeError(c, error, 'Failed to delete the split')
  return c.json({ data: { id } })
})

// ── Reconciliation ────────────────────────────────────────────────────────────────────────────
type Outstanding = { kind: string; ref_id: string; item_date: string; description: string; amount_cents: number }

/** Who each uncleared bill payment went to: the ledger line itself says only "check 2020". Keyed by ledger line. */
async function payees(db: Db, items: Outstanding[]) {
  const chunk = <T>(ids: string[], get: (some: string[]) => PromiseLike<{ data: T[] | null; error: DbErr | null }>) => fetchChunked<T>([...new Set(ids)], 100, get, { maxRows: POSTGREST_MAX_ROWS })
  const out = new Map<string, string>()
  const lines = await chunk(items.filter((i) => i.kind === 'outstanding_check').map((i) => i.ref_id), (ids) => db.from('gl_journal_lines').select('id, entry_id').in('id', ids))
  if (lines.error) return { data: out, error: lines.error }
  const docs = await chunk(lines.data.map((l) => l.entry_id as string), (ids) => db.from('gl_document_postings').select('entry_id, doc_id').eq('doc_type', 'bill_payment').in('entry_id', ids))
  if (docs.error) return { data: out, error: docs.error }
  const paid = await chunk(docs.data.map((d) => d.doc_id as string), (ids) => db.from('bill_payments').select('id, vendor_id').in('id', ids))
  if (paid.error) return { data: out, error: paid.error }
  const vendors = await chunk(paid.data.map((p) => p.vendor_id as string), (ids) => db.from('vendors').select('id, name').in('id', ids))
  if (vendors.error) return { data: out, error: vendors.error }
  const name = new Map(vendors.data.map((v) => [v.id, v.name as string]))
  const byDoc = new Map(paid.data.map((p) => [p.id, name.get(p.vendor_id)]))
  const byEntry = new Map(docs.data.map((d) => [d.entry_id, byDoc.get(d.doc_id)]))
  for (const l of lines.data) { const n = byEntry.get(l.entry_id); if (n) out.set(l.id, n) }
  return { data: out, error: null }
}

/** One statement: the arithmetic and every outstanding item, live. */
bankingRouter.get('/accounts/:id/reconciliation', async (c) => {
  const date = c.req.query('statement_date') ?? ''
  if (!isRealIsoDate(date)) return c.json({ error: 'statement_date must be YYYY-MM-DD' }, 422)
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const id = acc.a.id
  const saved = await db.from('bank_reconciliations').select('id, statement_date, closing_balance_cents, status, saved_by, frozen_by, frozen_at, opening_balance_cents, book_balance_cents, snapshot').eq('bank_account_id', id).eq('statement_date', date).maybeSingle()
  if (saved.error) return dbError(c, saved.error, 'Failed to load the reconciliation')
  const [sm, items, said, log] = await Promise.all([
    db.rpc('bank_statement_summary', { p_bank_account_id: id, p_as_of: date, p_closing_cents: saved.data?.closing_balance_cents ?? null }).single(),
    rpcAll<Outstanding>(db, 'bank_outstanding', { p_bank_account_id: id, p_as_of: date }, 'ref_id'),
    db.from('bank_imports').select('ending_balance_cents').eq('bank_account_id', id).eq('ending_balance_date', date).order('imported_at', { ascending: false }).limit(1),
    db.from('bank_reconciliation_log').select('action, acted_by, reason, acted_at').eq('reconciliation_id', saved.data?.id ?? '00000000-0000-0000-0000-000000000000').order('acted_at').limit(100),
  ])
  const failed = sm.error ?? items.error ?? said.error ?? log.error
  if (failed) return dbError(c, failed, 'Failed to load the reconciliation')
  const to = await payees(db, items.data)
  if (to.error) return dbError(c, to.error, 'Failed to load who was paid')
  return c.json({ data: { saved: saved.data, summary: sm.data, items: items.data.map((i) => ({ ...i, payee: to.data.get(i.ref_id) ?? null })).sort((a, b) => (a.item_date < b.item_date ? -1 : a.item_date > b.item_date ? 1 : a.ref_id < b.ref_id ? -1 : 1)),
    file_balance_cents: said.data?.[0]?.ending_balance_cents ?? null, log: log.data } })
})
bankingRouter.post('/accounts/:id/reconciliation', async (c) => {
  const b = await body(c, z.object({ statement_date: isoDate, closing_balance: money }).strict()); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const db = getDb(c.env)
  const acc = await account(c, db); if ('res' in acc) return acc.res
  const { data, error } = await db.rpc('bank_save_statement', { p_bank_account_id: acc.a.id, p_statement_date: b.data.statement_date, p_closing_cents: b.data.closing_balance, p_saved_by: who.by })
  if (error) return writeError(c, error, 'Failed to save the statement balance')
  return c.json({ data: { id: data as string } }, 201)
})
bankingRouter.post('/reconciliations/:recId/freeze', async (c) => {
  const id = c.req.param('recId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const b = await body(c, z.object({ closing_balance_cents: z.number().int() }).strict()); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const { error } = await getDb(c.env).rpc('bank_freeze_reconciliation', { p_id: id, p_closing_cents: b.data.closing_balance_cents, p_frozen_by: who.by })
  if (error) return writeError(c, error, 'Failed to finish the reconciliation')
  return c.json({ data: { id, status: 'frozen' } })
})
bankingRouter.post('/reconciliations/:recId/reopen', async (c) => {
  const id = c.req.param('recId')
  if (!isUuid(id)) return c.json({ error: 'id must be a uuid' }, 422)
  const b = await body(c, z.object({ reason }).strict()); if ('res' in b) return b.res
  const who = admin(c); if ('res' in who) return who.res
  const { error } = await getDb(c.env).rpc('bank_reopen_reconciliation', { p_id: id, p_reason: b.data.reason, p_reopened_by: who.by })
  if (error) return writeError(c, error, 'Failed to reopen the reconciliation')
  return c.json({ data: { id, status: 'open' } })
})

/** Every bank account of a company at a month end, as the close reads it. */
bankingRouter.get('/month-end', async (c) => {
  const [entity, end] = [c.req.query('entity_id') ?? '', c.req.query('month_end') ?? '']
  if (!isUuid(entity) || !isRealIsoDate(end)) return c.json({ error: 'entity_id and month_end (YYYY-MM-DD) are required' }, 422)
  const db = getDb(c.env)
  const [rows, check] = await Promise.all([db.rpc('bank_month_end', { p_entity_id: entity, p_month_end: end }), db.rpc('close_check_bank', { p_entity_id: entity, p_month_end: end }).single()])
  const failed = rows.error ?? check.error
  if (failed) return dbError(c, failed, 'Failed to load the month end')
  return c.json({ data: { accounts: rows.data, check: check.data } })
})
