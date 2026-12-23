// Load company data: reads the files, shows everything a load would do, and does it once a person confirms.
// Admin only (/api/company-data is not in ADMIN_EXEMPT). FINANCIAL-DECISION CODE (refute-gated): it changes the rent
// schedules billing reads. It posts no charge, payment or ledger entry and sends nothing; see migration 0056.
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { Env } from '../index'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { containsConfidentialTerm, parseTerms } from '../lib/confidentiality'
import { isUuid } from '../lib/gl'
import { forbiddenNumber, MAX_CHARS, MAX_FILES, readFiles } from '../lib/company-data/files'
import { BY, planCompanyData, type EndingFacts, type Plan } from '../lib/company-data/plan'
import { readState } from '../lib/company-data/state'
import { withRealIds } from '../lib/company-data/writer'

type Ctx = Context<{ Bindings: Env; Variables: { adminEmail?: string } }>
export const companyDataRouter = new Hono<{ Bindings: Env; Variables: { adminEmail?: string } }>()

const DecisionSchema = z.object({
  basis: z.enum(['accrual', 'cash']).optional(),
  as: z.string().max(40).refine((s) => s === 'new' || s === 'skip' || isUuid(s), 'Must be new, skip or a record').optional(),
  load: z.boolean().optional(),
  picks: z.record(z.string().max(40), z.number().int().min(0).max(50)).optional(),
  fields: z.record(z.string().max(40), z.enum(['file', 'keep'])).optional(),
}).strict()
const FilesSchema = z.array(z.object({ name: z.string().trim().min(1).max(300), text: z.string() }).strict()).min(1).max(MAX_FILES)
const PreviewSchema = z.object({ files: FilesSchema, decisions: z.record(z.string().max(500), DecisionSchema).default({}) }).strict()
const LoadSchema = PreviewSchema.extend({ plan_hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict()

const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('')
/** The day billing counts by (billing-period.ts). */
const easternToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())

type Prepared = { plan: Plan; hash: string; state: string; files: { name: string; sha256: string; rows: number }[] }

/** Preview and load run exactly this, so what was shown is what is written. */
async function prepare(c: Ctx, body: z.infer<typeof PreviewSchema>): Promise<Prepared | Response> {
  const terms = parseTerms(c.env.CONFIDENTIAL_TERMS)
  // As lease intake does: with no list to check against, nothing is taken in.
  if (terms.length === 0) return c.json({ error: 'Loading is off: the confidentiality guard is not configured.' }, 503)
  if (body.files.reduce((n, f) => n + f.text.length, 0) > MAX_CHARS) return c.json({ error: `These files are too large to load at once (over ${MAX_CHARS / 1_000_000} MB). Load one property’s files at a time.` }, 413)
  const parsed = readFiles(body.files, terms)
  const read = await readState(getDb(c.env))
  if ('error' in read) return dbError(c, read.error, 'Could not read what the app has. Nothing was loaded.')
  const plan = planCompanyData(parsed, read.state, body.decisions, easternToday())
  const ending = plan.records.flatMap((r) => r.ending ?? [])
  if (ending.length) {
    const facts = await getDb(c.env).rpc('company_lease_endings', { p: ending.map(({ lease_id, last_day }) => ({ lease_id, last_day })) })
    if (facts.error) return dbError(c, facts.error, 'Could not read what these tenants owe. Nothing was loaded.')
    for (const e of ending) e.facts = (facts.data as Record<string, EndingFacts>)[e.lease_id] ?? null
  }
  const files = await Promise.all(body.files.map(async (f) => ({ name: f.name, sha256: await sha256(f.text), rows: parsed.files.find((x) => x.name === f.name)?.rows ?? 0 })))
  // Everything that would be written, every bill it was shown to change, and what an answer that a lease ended was given on.
  const hash = await sha256(JSON.stringify([plan.ops, plan.items, plan.records.map((r) => [r.key, r.bill, r.ending?.answered ? r.ending : null]), plan.totals, plan.other_effects, files]))
  return { plan, hash, state: read.state.fingerprint, files }
}

/** `ops` and `items` stay here: the page shows records, not writes. */
const view = ({ plan, hash }: Prepared) => {
  const { ops, items: _items, ...rest } = plan
  return { ...rest, plan_hash: hash, writes: ops.length }
}

companyDataRouter.post('/preview', async (c) => {
  const parsed = PreviewSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const p = await prepare(c, parsed.data)
  return p instanceof Response ? p : c.json({ data: view(p) })
})

companyDataRouter.post('/load', async (c) => {
  const parsed = LoadSchema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const by = c.get('adminEmail')
  if (!by) return c.json({ error: 'Sign in again to load data.' }, 403)
  const p = await prepare(c, parsed.data)
  if (p instanceof Response) return p
  if (p.plan.blocking.length) return c.json({ error: 'These files cannot be loaded yet. See the problems at the top.', data: view(p) }, 422)
  if (p.hash !== parsed.data.plan_hash) return c.json({ error: 'Something changed since you checked the preview. Nothing was loaded. Check it again.', data: view(p) }, 409)
  if (!p.plan.ops.length) return c.json({ data: { ...view(p), loaded: null } })
  const { ops, items } = withRealIds({ ops: p.plan.ops, items: p.plan.items }, () => crypto.randomUUID(), { [BY]: by })
  const { data, error } = await getDb(c.env).rpc('apply_company_load', { p: { state: p.state, loaded_by: by, plan_hash: p.hash, files: p.files, ops, items } })
  if (error) {
    const rule = /^(?:company data|bf|gl): (.*)$/s.exec(error.message)
    if (rule) return c.json({ error: rule[1] }, error.code === '23505' ? 409 : 422)
    return dbError(c, error, 'The load failed and nothing was saved.')
  }
  return c.json({ data: { ...view(p), loaded: data } })
})

const QUESTION_COLUMNS = 'id, record_table, record_id, field, label, question, value_used, choices, why_used, money_at_stake, key_date, created_at'
/** Figures loaded while the papers disagree, still to be confirmed. All of them, or one record's. */
companyDataRouter.get('/questions', async (c) => {
  const { table, id } = c.req.query()
  if (id !== undefined && !isUuid(id)) return c.json({ error: 'Not found' }, 404)
  let q = getDb(c.env).from('record_questions').select(QUESTION_COLUMNS, { count: 'exact' }).is('confirmed_at', null)
  if (id !== undefined) q = q.eq('record_id', id)
  if (table !== undefined) q = q.eq('record_table', table)
  const { data, error, count } = await q.order('created_at').order('id').limit(500)
  return error ? dbError(c, error, 'Failed to load the questions') : c.json({ data, total: count ?? 0 })
})

companyDataRouter.post('/questions/:id/confirm', async (c) => {
  const id = c.req.param('id')
  const by = c.get('adminEmail')
  if (!isUuid(id) || !by) return c.json({ error: 'Not found' }, 404)
  const parsed = z.object({ answer: z.string().trim().max(500).refine((s) => forbiddenNumber(s, 'text') === null, 'This looks like an account or taxpayer number. Leave it out.').optional() }).strict().safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  if (parsed.data.answer && containsConfidentialTerm(parsed.data.answer, parseTerms(c.env.CONFIDENTIAL_TERMS))) return c.json({ error: 'This appears to name a confidential matter. Leave it out.' }, 422)
  const { data, error } = await getDb(c.env).from('record_questions').update({ confirmed_at: new Date().toISOString(), confirmed_by: by, answer: parsed.data.answer || null }).eq('id', id).is('confirmed_at', null).select('id').maybeSingle()
  if (error) return dbError(c, error, 'Failed to save the answer')
  return data ? c.json({ data }) : c.json({ error: 'This was already confirmed. Reload the page.' }, 409)
})

/** Where a record's loaded values came from, newest first. */
companyDataRouter.get('/sources/:table/:id', async (c) => {
  const { table, id } = c.req.param()
  if (!isUuid(id) || !/^[a-z_]{1,40}$/.test(table)) return c.json({ error: 'Not found' }, 404)
  const { data, error } = await getDb(c.env).from('company_load_items')
    .select('id, action, changes, details, source_file, source_row, source_uri, source_name, source_place, quote, confidence, company_loads(loaded_by, loaded_at)')
    .eq('record_table', table).eq('record_id', id).order('id').limit(200)
  if (error) return dbError(c, error, 'Failed to load where these values came from')
  const at = (r: unknown) => (r as { company_loads?: { loaded_at?: string } | null }).company_loads?.loaded_at ?? ''
  return c.json({ data: [...(data ?? [])].sort((a, b) => at(b).localeCompare(at(a))) })
})
