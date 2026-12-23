// The company data plan: every row of the files beside what the app has, what a load would write, and what the next
// monthly bill becomes. PURE: the same files, records, decisions and day always give the same plan, so what was
// reviewed is what is written. FINANCIAL-DECISION CODE (refute-gated).
//
// Rules, in the order a person would ask about them:
//   - A record the app has is matched before anything is added. A close but unequal match is a question (cannot_match),
//     and until it is answered nothing under it loads.
//   - On a matched record every difference keeps the app's value unless a person accepts the file's.
//   - Papers that disagree about something billed hold the lease back until a person picks.
//   - Nothing is deleted. A lease's status is changed only when a person says an active one has ended. Nothing is dated before the first of next month.
import { isOpenEnd, OPEN_END } from '../open-end'
import { MAX_PAYMENT_CENTS } from '../schemas'
import { billsFor, type Bill } from './billing-effect'
import { columnLabel, COLUMNS, type FileKind, type FileRow, type ParsedFiles, type Source, type Value } from './files'
import { attachConflicts, group, type Decision, type Decisions, type Dispute, type Group, type LooseConflict, type Settled } from './groups'
import {
  addDays, appTerms, changeLeaseCharges, clip, EXTRA_COLUMNS, extrasFromFiles, insertNewLeaseCharges, maxDate, minDate, neverBills, rentFromFiles, sameSegs, say, sayExtras, saySegs, toCents, totalOf, unbillableMonth, usd,
  type FileRent, type FileStep, type Seg,
} from './lease-rent'
import { compact, nameKey, nearName, nearPlace, placeKey, sameName, sameUnit, unitKey, unitPart, unitWord, type NameKey } from './match'
import type { AppState, Lease, Property, Tenant, Unit } from './state'
import { Writer, type LogItem, type Op, type Row } from './writer'

export type RecordKind = 'company' | 'property' | 'unit' | 'tenant' | 'lease' | 'option' | 'amendment' | 'vendor' | 'loan' | 'policy' | 'tax_bill'
export type RecordStatus = 'new' | 'same' | 'different' | 'cannot_match' | 'refused'
export type FieldView = { field: string; label: string; app: string | null; file: string; status: 'same' | 'different' | 'new'; use: 'keep' | 'file'; /** Why it cannot be accepted here. */ blocked: string | null; note: string | null }
export type LeaseBill = { month: string; before: number; after: number; lines: { description: string; cents: number }[]; why: string | null; this_month: { month: string; before: number; after: number } | null }
export type EndingFacts = {
  /** What the tenant owes on this lease now, and what was charged after its last day. */
  balance_cents: number; after_cents: number; after: { charge_date: string; type: string; description: string | null; cents: number }[]
  /** Null: the property has no company in the books, so none can be recorded. */
  deposit_held_cents: number | null; deposit_uncollected_cents: number; stated_deposit_cents: number
}
/** `facts` are read from the tenant's account after the plan is made (routes/company-data.ts). */
export type Ending = { lease_id: string; last_day: string; answered: boolean; facts: EndingFacts | null }
export type PlanRecord = {
  key: string; kind: RecordKind; title: string; where: string; status: RecordStatus
  /** A new record that is added, or a matched one with at least one accepted change. */
  loads: boolean
  /** New, but only added when a person says so; the reason is in `problems`. */
  ask: boolean
  problems: string[]; notes: string[]; disputes: Dispute[]
  /** Loads, but a person should look. */
  warnings: string[]
  /** Disagreements already weighed, and the owner's open questions among them. */
  settled: Settled[]
  /** Something a person may say; it already has a safe answer unless `picked` is null. */
  choices: Dispute[]
  /** A new company whose books' basis no paper states. */
  needs_basis: boolean
  candidates: { id: string; label: string }[]
  can_be_new: boolean
  answer: string | null
  fields: FieldView[]; sources: Source[]; bill: LeaseBill | null
  /** The app has this lease as active and the files say it ended: what a person needs to answer that. */
  ending: Ending | null
}
export type Plan = {
  today: string; next_bill_month: string
  records: PlanRecord[]
  blocking: string[]; refused: ParsedFiles['refused']; files: ParsedFiles['files']; notes: string[]
  loose_conflicts: LooseConflict[]
  not_in_files: { kind: 'property' | 'unit' | 'lease'; label: string }[]
  totals: { before: number; after: number; changed: number }
  /** Leases outside the files whose next bill would move. Always empty unless a unit is contested; shown so it is never silent. */
  other_effects: { label: string; before: number; after: number }[]
  counts: Record<RecordStatus, number> & { loads: number }
  ops: Op[]; items: LogItem[]
}

const KINDS: Partial<Record<FileKind, RecordKind>> = {
  companies: 'company', properties: 'property', units: 'unit', tenants: 'tenant', leases: 'lease', options: 'option', amendments: 'amendment', vendors: 'vendor', loans: 'loan', insurance: 'policy', property_tax: 'tax_bill',
}
const str = (v: Value | undefined) => (v === null || v === undefined ? null : String(v))
const num = (v: Value | undefined) => (typeof v === 'number' ? v : null)
const digits = (s: string) => s.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')

type Spec = {
  field: string; label: string; file: Value; app: Value
  show?: (v: Value) => string
  same?: (app: Value, file: Value) => boolean
  blocked?: string | null; note?: string | null
}
const showText = (v: Value) => String(v)
const money = { show: (v: Value) => usd(Number(v)), same: (a: Value, b: Value) => Number(a) === Number(b) }
const cash = (v: number | string | null) => (v === null ? null : Number(v))
const day = { show: (v: Value) => say(String(v)) }

const PROPERTY_TYPES: [RegExp, string][] = [
  [/multi.?family|apartment/i, 'multifamily'], [/retail|strip|shopping/i, 'retail'], [/industrial|flex|warehouse|distribution|manufactur|shallow/i, 'industrial'], [/office/i, 'office'], [/commercial/i, 'commercial'],
]
const RENT_TYPES: [RegExp, string][] = [[/^(nnn|triple|net)/i, 'nnn'], [/^(mg|modified)/i, 'modified_gross'], [/^(gross|full)/i, 'gross']]
const RENT_WORDS: Record<string, string> = { nnn: 'NNN', gross: 'Gross', modified_gross: 'Modified gross' }
/** The field a column is compared under, where the two are not called the same. */
const FIELD: Record<string, string> = {
  start: 'start_date', end: 'end_date', base_rent_monthly: 'rent', cam_monthly: 'extras', tax_monthly: 'extras', insurance_monthly: 'extras', other_monthly: 'extras', lease_type: 'rent_type', deposit: 'security_deposit', pro_rata_pct: 'proportionate_share_pct',
  contact: 'contact_name', email: 'contact_email', phone: 'contact_phone', kind: 'property_type', building_sf: 'total_sf', type: 'company_type', basis: 'accounting_basis', active: 'is_active',
}
/** The papers say the tenancy is over. A holdover is not: that tenant is still there. */
const OVER = /^(?:ended|expired|terminated)$/i
/** Stands for the person loading until the route puts their address in. */
export const BY = '\u0001by'
const EMAIL_NOTE = 'Other emails: '
const otherEmails = (g: Group) => [...new Set(g.rows.map((r) => r.words.email).filter(Boolean).flatMap((x) => x.split(', ')))].filter((e) => e !== g.cells.email).join(', ') || null
/** The rest of a list of addresses, kept in the notes after whatever is there. */
const emailNote = (others: string, notes: string | null): Spec => ({
  field: 'other_emails', label: 'Other emails, in the notes', file: others, app: notes?.split('\n').find((l) => l.startsWith(EMAIL_NOTE))?.slice(EMAIL_NOTE.length) ?? null, same: () => others.split(', ').every((e) => (notes ?? '').toLowerCase().includes(e.toLowerCase())),
})
const withEmailNote = (take: Row, notes: string | null): Row => {
  const { other_emails: others, ...rest } = take
  if (others === undefined || others === null) return rest
  const kept = (notes ?? '').split('\n').filter((l) => l && !l.startsWith(EMAIL_NOTE))
  return { ...rest, notes: [...kept, `${EMAIL_NOTE}${String(others)}`].join('\n') }
}
/** The app has one due day and one late fee for every lease (billing.ts, cron.ts). */
const TERM_ONLY = 'Kept as a lease term to read. Billing still uses the app’s own due day and late fee.'
const PORTAL = 'The tenant in the app has a portal login. Whoever uses it will see every lease, bill and payment kept under this tenant, so match them only if they are the same tenant.'
const MONTHLY = /month.?to.?month|month.?by.?month|\bmtm\b|\bm-t-m\b|\bm2m\b/i
const mapWord = (list: [RegExp, string][], v: string | null) => (v === null ? null : list.find(([re]) => re.test(v))?.[1] ?? null)

type Notes = { stuck: Map<string, string>; /** Leases that may not be ended here, and why. */ keep: Map<string, { why: string; blocked: string }>; /** A lease that could be ended, and the current terms in the files that may be the same tenant's. */ covers: Map<string, { key: string; from: string | null; same: boolean; who: string }[]> }

export function planCompanyData(parsed: ParsedFiles, state: AppState, decisions: Decisions, today: string): Plan {
  const covers: Notes['covers'] = new Map()
  const first = planWith(parsed, state, decisions, today, new Map(), covers)
  if (covers.size === 0) return first
  // Ending one of these must leave the tenant with their current term. Tried here, before "ended" is offered.
  const ended = { ...decisions }
  for (const key of covers.keys()) ended[key] = { ...decisions[key], fields: { ...decisions[key]?.fields, status: 'file' } }
  const trial = planWith(parsed, state, ended, today, new Map(), new Map())
  const cut = `${nextMonth(today)}-01`
  const keep: Notes['keep'] = new Map()
  for (const [key, terms] of covers) {
    const failed = terms.map((t) => ({ t, r: trial.records.find((x) => x.key === t.key)! })).find(({ t, r }) => !r.bill || (t.same && r.bill.after <= 0 && !(t.from && t.from > cut)))
    if (!failed) continue
    const why = failed.r.problems[0] ?? (failed.r.bill ? 'It would bill nothing.' : 'It was left out.')
    keep.set(key, { why, blocked: failed.t.same ? `The files also have this tenant’s current term, and it would not load: ${why} Settle that first. Ending this lease now would leave the tenant without one.`
      : `The files also have a current lease on this unit, for ${failed.t.who}, and it would not load: ${why} Settle that first, or leave that one out. If that is the same tenant, ending this lease now would leave them without one.` })
  }
  return keep.size ? planWith(parsed, state, decisions, today, keep, new Map()) : first
}

function planWith(parsed: ParsedFiles, state: AppState, decisions: Decisions, today: string, keep: Notes['keep'], covers: Notes['covers']): Plan {
  const stuck = new Map<string, string>()
  const first = build(parsed, state, decisions, today, { stuck, keep, covers })
  if (stuck.size === 0) return first
  // Answers that would leave a lease billing cannot use are set aside, for the whole lease, and said so.
  const safe = { ...decisions }
  for (const key of stuck.keys()) safe[key] = { ...decisions[key], load: false, fields: {} }
  const again = new Map<string, string>()
  const plan = build(parsed, state, safe, today, { stuck: again, keep, covers: new Map() })
  if (again.size) throw new Error(`company data: ${[...again.keys()][0]} cannot be planned`)
  for (const r of plan.records) { const why = stuck.get(r.key); if (why) r.problems.push(`With these answers billing could not bill this lease (${why}), so nothing on it changes.`) }
  return plan
}

function build(parsed: ParsedFiles, state: AppState, decisions: Decisions, today: string, { stuck: stuckLeases, keep, covers }: Notes): Plan {
  const w = new Writer(state)
  const records: PlanRecord[] = []
  const notes = [...parsed.notes]
  const next = nextMonth(today)
  const cut = `${next}-01`

  // ── groups ──
  const gather = (kind: FileKind, keyOf: (r: FileRow) => string): Group[] => {
    const map = new Map<string, FileRow[]>()
    for (const r of parsed.rows[kind]) { const k = `${KINDS[kind]}:${keyOf(r)}`; const at = map.get(k); if (at) at.push(r); else map.set(k, [r]) }
    return [...map].map(([key, rows]) => group(kind, key, rows, decisions[key]))
  }
  const c = (r: FileRow, k: string) => String(r.cells[k] ?? '')
  // One name with and without its legal ending is one name, unless two different endings are both used.
  const byName = (kind: FileKind, column: string) => {
    const endings = new Map<string, Set<string>>()
    for (const r of parsed.rows[kind]) { const k = nameKey(c(r, column)); (endings.get(k.core) ?? endings.set(k.core, new Set()).get(k.core)!).add(k.suffix) }
    return (r: FileRow) => { const k = nameKey(c(r, column)); return [...endings.get(k.core)!].filter(Boolean).length > 1 ? k.full : k.core }
  }
  const companies = gather('companies', byName('companies', 'company'))
  const properties = gather('properties', (r) => placeKey(c(r, 'property')))
  // Where the files use both words for one number at a property, the word is part of the unit's name.
  const words = new Map<string, Set<string>>()
  for (const r of [...parsed.rows.units, ...parsed.rows.leases]) { const w0 = unitWord(c(r, 'unit')); const k = `${placeKey(c(r, 'property'))}|${unitKey(c(r, 'unit'))}`; if (w0) (words.get(k) ?? words.set(k, new Set()).get(k)!).add(w0) }
  const unitAt = (place: string, unit: string) => { const k = `${placeKey(place)}|${unitKey(unit)}`; return (words.get(k)?.size ?? 0) > 1 && unitWord(unit) === 'bay' ? `${k}|bay` : k }
  const units = gather('units', (r) => unitAt(c(r, 'property'), c(r, 'unit')))
  const tenants = gather('tenants', byName('tenants', 'tenant'))
  const leases = gather('leases', (r) => compact(c(r, 'lease_key')))
  const options = gather('options', (r) => [compact(c(r, 'lease_key')), c(r, 'kind').toLowerCase(), c(r, 'notice_by') || compact(c(r, 'terms')).slice(0, 60)].join('|'))
  const amendments = gather('amendments', (r) => [compact(c(r, 'lease_key')), compact(c(r, 'number')) || c(r, 'signed_on')].join('|'))
  const vendors = gather('vendors', byName('vendors', 'vendor'))
  const several = (r: FileRow) => [...new Set(c(r, 'property').split(';').map((x) => placeKey(x)).filter(Boolean))].sort().join('+')
  const loans = gather('loans', (r) => [several(r), nameKey(c(r, 'company')).core, nameKey(c(r, 'lender')).core, c(r, 'start') || c(r, 'original_amount')].join('|'))
  const policies = gather('insurance', (r) => [several(r), nameKey(c(r, 'company')).core, nameKey(c(r, 'carrier')).core, c(r, 'policy_last4').toLowerCase(), compact(c(r, 'kind')), c(r, 'starts')].join('|'))
  const taxes = gather('property_tax', (r) => [several(r), compact(c(r, 'parcel')), c(r, 'year'), c(r, 'due_on')].join('|'))
  const loose = attachConflicts(parsed.rows.conflicts, [...leases, ...units, ...tenants, ...properties, ...companies, ...vendors], decisions)

  // ── one record ──
  const claimed = new Map<string, string>()
  /** Where each group ended up, for the questions that stay on it. */
  const placed = new Map<Group, { table: string; id: string }>()
  const start = (g: Group, title: string, where: string): PlanRecord => {
    const r: PlanRecord = {
      key: g.key, kind: KINDS[g.kind]!, title, where, status: 'new', loads: false, ask: false, problems: [...g.errors], notes: [...g.notes], warnings: [], settled: g.settled, choices: [], needs_basis: false, disputes: g.disputes, candidates: [], can_be_new: true, answer: null,
      fields: [], sources: g.sources, bill: null, ending: null,
    }
    records.push(r)
    return r
  }
  const refuse = (r: PlanRecord, ...why: string[]) => { r.status = 'refused'; r.loads = false; r.problems.push(...why); return null }
  const decided = (g: Group): Decision => decisions[g.key] ?? {}

  type Match<T> = { hit: T | null; fresh: boolean }
  /** The record this row is, a new one (fresh), or neither until a person answers. */
  function resolve<T extends { id: string }>(r: PlanRecord, g: Group, found: T[], near: T[], label: (x: T) => string, why: string, opts: { forceAsk?: boolean; canBeNew?: boolean } = {}): Match<T> {
    const d = decided(g)
    if (g.errors.length) { r.status = 'refused'; return { hit: null, fresh: false } }
    const exact = found.filter((x) => !claimed.has(`${r.kind}:${x.id}`))
    if (found.length && !exact.length) { opts = { ...opts, forceAsk: true }; why = `“${claimed.get(`${r.kind}:${found[0].id}`)}” in the files already matches ${label(found[0])}. Is this another one?` }
    if (exact.length === 1 && !opts.forceAsk && d.as === undefined) { r.answer = exact[0].id; return { hit: exact[0], fresh: false } }
    const list = [...exact, ...near.filter((x) => !exact.includes(x))]
    if (list.length === 0 && !opts.forceAsk) return { hit: null, fresh: d.as !== 'skip' }
    r.candidates = list.map((x) => ({ id: x.id, label: label(x) }))
    // An exact match is never added a second time.
    r.can_be_new = (opts.canBeNew ?? true) && (exact.length !== 1 || !!opts.forceAsk)
    const hit = list.find((x) => x.id === d.as)
    if (hit) { r.answer = hit.id; return { hit, fresh: false } }
    if (d.as === 'new' && r.can_be_new) { r.answer = 'new'; return { hit: null, fresh: true } }
    if (exact.length === 1 && !opts.forceAsk && d.as !== 'skip') { r.answer = exact[0].id; return { hit: exact[0], fresh: false } }
    r.status = 'cannot_match'
    r.answer = d.as === 'skip' ? 'skip' : null
    r.problems.push(d.as === 'skip' ? 'Left out.' : why)
    return { hit: null, fresh: false }
  }

  /** Compares, shows, and returns the values a person accepted. */
  const compare = (r: PlanRecord, g: Group, specs: Spec[]): Row => {
    const d = decided(g)
    const take: Row = {}
    for (const s of specs) {
      if (s.file === null) continue
      const show = s.show ?? showText
      const equal = s.app !== null && (s.same ? s.same(s.app, s.file) : s.app === s.file || compact(String(s.app)) === compact(String(s.file)))
      const use = !equal && !s.blocked && d.fields?.[s.field] === 'file' ? 'file' : 'keep'
      r.fields.push({ field: s.field, label: s.label, app: s.app === null || s.app === '' ? null : show(s.app), file: show(s.file), status: equal ? 'same' : 'different', use, blocked: equal ? null : s.blocked ?? null, note: s.note ?? null })
      if (use === 'file') take[s.field] = s.file
    }
    if (r.status !== 'refused') r.status = r.fields.some((f) => f.status === 'different') ? 'different' : 'same'
    r.loads = Object.keys(take).length > 0
    return take
  }
  const fresh = (r: PlanRecord, specs: Spec[]) => {
    r.status = 'new'
    for (const s of specs) if (s.file !== null) r.fields.push({ field: s.field, label: s.label, app: null, file: (s.show ?? showText)(s.file), status: 'new', use: 'file', blocked: null, note: s.note ?? null })
  }
  /** Whether a new record is added: yes, unless it is one a person has to agree to, or left out. */
  const agreed = (r: PlanRecord, g: Group, ask: string[] = []): boolean => {
    const d = decided(g)
    r.problems.push(...ask)
    r.ask = ask.length > 0
    r.loads = d.load === false ? false : r.ask ? d.load === true : true
    if (d.load === false) r.notes.push('Left out.')
    return r.loads
  }
  const pickNeeded = (g: Group) => g.disputes.filter((x) => x.picked === null && (x.column in COLUMNS[g.kind]))
  const unread = (g: Group, columns: string[]): Row => Object.fromEntries(columns.filter((k) => g.cells[k] !== null && g.cells[k] !== undefined).map((k) => [k, g.cells[k]]))
  /** Two rows of the files may not both be one record of the app. */
  const claim = (r: PlanRecord, id: string): boolean => {
    const other = claimed.get(`${r.kind}:${id}`)
    if (other) { refuse(r, `“${other}” in the files already matches this record. If they are one thing, give them one name in the files.`); return false }
    claimed.set(`${r.kind}:${id}`, r.title)
    return true
  }
  const claimNear = <T extends { id: string }>(kind: RecordKind, list: T[]) => list.filter((x) => !claimed.has(`${kind}:${x.id}`))

  // ── companies ──
  type Ref = { id: string | null; record: PlanRecord | null; label: string }
  const companyKeys = state.companies.map((x) => ({ x, k: nameKey(x.name) }))
  const companyRefs: { k: NameKey; ref: Ref }[] = []
  const exactly = new Set<string>()
  for (const g of companies) { const k = nameKey(String(g.cells.company ?? '')); for (const e of companyKeys) if (sameName(e.k, k)) exactly.add(e.x.id) }
  for (const g of companies) {
    const name = String(g.cells.company ?? '')
    const k = nameKey(name)
    const r = start(g, name || `${g.sources[0].file} row ${g.sources[0].row}`, 'Company')
    const m = resolve(r, g, companyKeys.filter((e) => sameName(e.k, k)).map((e) => e.x), claimNear('company', companyKeys.filter((e) => !exactly.has(e.x.id) && nearName(e.k, k)).map((e) => e.x)), (x) => x.name, 'The app has a company with a similar name. Is it this one?')
    const ref: Ref = { id: null, record: r, label: name }
    companyRefs.push({ k, ref })
    const basisText = str(g.cells.basis) ?? decided(g).basis ?? decisions['company:*']?.basis ?? null
    const basis = basisText === null ? null : /accru/i.test(basisText) ? 'accrual' : /cash/i.test(basisText) ? 'cash' : null
    const detail = m.hit ? state.companyDetails.find((x) => x.entity_id === m.hit!.id) : undefined
    const detailSpecs: Spec[] = [
      { field: 'state', label: 'State', file: str(g.cells.state), app: detail?.state ?? null },
      { field: 'company_type', label: 'Type', file: str(g.cells.type), app: detail?.company_type ?? null },
      { field: 'members_note', label: 'Owners', file: str(g.cells.members_note), app: detail?.members_note ?? null, note: 'Kept as a note. Ownership percentages are entered under Books, Owner funds.' },
      { field: 'is_active', label: 'Active', file: g.cells.active, app: detail?.is_active ?? null, show: (v) => (v ? 'Yes' : 'No'), same: (a, b) => a === b },
    ]
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      ref.id = m.hit.id
      placed.set(g, { table: 'gl_entities', id: m.hit.id })
      const take = compare(r, g, [
        { field: 'name', label: 'Name', file: name, app: m.hit.name },
        { field: 'accounting_basis', label: 'Basis', file: str(g.cells.basis) === null ? null : basis, app: m.hit.accounting_basis, blocked: 'The basis decides how the books post. Change it in the books, not here.' },
        ...detailSpecs,
      ])
      const { name: newName, ...details } = take
      if (newName !== undefined) w.update('gl_entities', m.hit.id, { name: newName })
      if (Object.keys(details).length) { if (detail) w.update('company_details', m.hit.id, details); else w.insert('company_details', { entity_id: m.hit.id, state: null, company_type: null, members_note: null, is_active: null, ...details }) }
      if (r.loads) w.log('gl_entities', m.hit.id, 'changed', take, g.sources)
    } else if (m.fresh) {
      fresh(r, [{ field: 'name', label: 'Name', file: name, app: null }, { field: 'accounting_basis', label: 'Basis', file: basis, app: null }, ...detailSpecs])
      r.needs_basis = str(g.cells.basis) === null
      if (basis === null) { r.ask = true; r.problems.push('No paper says whether this company keeps accrual or cash books. Choose one.'); continue }
      if (!agreed(r, g)) continue
      ref.id = w.insert('gl_entities', { name, accounting_basis: basis })
      placed.set(g, { table: 'gl_entities', id: ref.id })
      const d = Object.fromEntries(detailSpecs.map((s) => [s.field, s.file]))
      if (Object.values(d).some((v) => v !== null)) w.insert('company_details', { entity_id: ref.id, ...d })
      w.log('gl_entities', ref.id, 'added', { name, accounting_basis: basis, ...d }, g.sources)
    }
  }
  /** The first list that holds anything decides; two different records in it are not chosen between. */
  const pickRef = (lists: { ref: Ref }[][]): Ref | 'several' | null => {
    const refs = new Set(lists.find((l) => l.length)?.map((e) => e.ref))
    return refs.size > 1 ? 'several' : [...refs][0] ?? null
  }
  const companyRef = (name: string | null): Ref | null => {
    if (!name) return null
    const k = nameKey(name)
    const at = pickRef([companyRefs.filter((e) => e.k.full === k.full), companyRefs.filter((e) => sameName(e.k, k))])
    if (at) return at === 'several' ? { id: null, record: null, label: name } : at
    const app = companyKeys.filter((e) => sameName(e.k, k))
    return app.length === 1 ? { id: app[0].x.id, record: null, label: app[0].x.name } : { id: null, record: null, label: name }
  }

  // ── properties ──
  const placeOf = (p: Property) => ({ name: placeKey(p.name), address: placeKey(p.address), city: placeKey(p.city), state: p.state.trim().toLowerCase() })
  const appPlaces = state.properties.map((x) => ({ x, p: placeOf(x) }))
  const findPlaces = (nameText: string, address: string | null, city: string | null, st: string | null) => {
    const n = placeKey(nameText)
    const a = address ? placeKey(address) : null
    const town = city ? placeKey(city) : null
    const hits = appPlaces.filter(({ p }) => p.name === n || p.address === n || (a !== null && (p.address === a || p.name === a)))
    const elsewhere = (p: ReturnType<typeof placeOf>) => (town !== null && p.city !== '' && p.city !== town) || (st !== null && p.state !== '' && p.state !== st.trim().toLowerCase())
    const exact = hits.filter(({ p }) => !elsewhere(p)).map((e) => e.x)
    const near = appPlaces.filter((e) => !exact.includes(e.x) && (hits.includes(e) || (!elsewhere(e.p) && [n, a].some((k) => k && (nearPlace(e.p.name, k) || nearPlace(e.p.address, k)))))).map((e) => e.x)
    return { exact, near }
  }
  const propertyRefs = new Map<string, Ref>()
  const sureProperties = new Set<string>()
  for (const g of properties) { const f = findPlaces(String(g.cells.property ?? ''), str(g.cells.address), str(g.cells.city), str(g.cells.state)); if (f.exact.length === 1) sureProperties.add(f.exact[0].id) }
  const freshPlaces: { title: string; keys: string[] }[] = []
  for (const g of properties) {
    const cells = g.cells
    const name = String(cells.property ?? '')
    const r = start(g, name || `${g.sources[0].file} row ${g.sources[0].row}`, [cells.city, cells.state].filter(Boolean).join(', '))
    const found = findPlaces(name, str(cells.address), str(cells.city), str(cells.state))
    const m = resolve(r, g, found.exact, found.near.filter((x) => !sureProperties.has(x.id)), (x) => `${x.name}, ${x.address}, ${x.city}`, 'The app has a property that looks like this one. Is it the same?')
    const ref: Ref = { id: null, record: r, label: name }
    propertyRefs.set(placeKey(name), ref)
    const company = companyRef(str(cells.company))
    const fact = m.hit ? state.propertyFacts.find((x) => x.property_id === m.hit!.id) : undefined
    const statusText = str(cells.status)
    const holding = cells.sold_on !== null || /sold/i.test(statusText ?? '') ? 'sold' : statusText && /manag/i.test(statusText) ? 'managed' : statusText && /own|active|held|current/i.test(statusText) ? 'owned' : null
    if (statusText && !holding) r.notes.push(`Status “${statusText}” is not one the app keeps (owned, managed, sold).`)
    const type = str(cells.kind) === null ? null : mapWord(PROPERTY_TYPES, str(cells.kind)) ?? 'other'
    const link = company?.id ?? null
    const facts: Spec[] = [
      { field: 'year_built', label: 'Year built', file: num(cells.year_built), app: fact?.year_built ?? null },
      { field: 'parcel', label: 'Parcel', file: str(cells.parcel), app: fact?.parcel ?? null },
      { field: 'manager', label: 'Manager', file: str(cells.manager), app: fact?.manager ?? null },
      { field: 'bought_on', label: 'Bought', file: cells.bought_on, app: fact?.bought_on ?? null, ...day },
      { field: 'sold_on', label: 'Sold', file: cells.sold_on, app: fact?.sold_on ?? null, ...day },
      { field: 'holding', label: 'Owned, managed or sold', file: holding, app: fact?.holding ?? null },
    ]
    const main = (p: Property | null): Spec[] => [
      { field: 'name', label: 'Name', file: name, app: p?.name ?? null, same: (a, b) => placeKey(String(a)) === placeKey(String(b)) },
      { field: 'address', label: 'Address', file: str(cells.address), app: p?.address ?? null, same: (a, b) => placeKey(String(a)) === placeKey(String(b)) },
      { field: 'city', label: 'City', file: str(cells.city), app: p?.city ?? null },
      { field: 'state', label: 'State', file: str(cells.state)?.toUpperCase() ?? null, app: p?.state ?? null },
      { field: 'zip', label: 'ZIP', file: str(cells.zip), app: p?.zip ?? null },
      { field: 'property_type', label: 'Type', file: type, app: p?.property_type ?? null },
      { field: 'total_sf', label: 'Building SF', file: num(cells.building_sf), app: cash(p?.total_sf ?? null), show: (v) => Number(v).toLocaleString('en-US'), same: (a, b) => Number(a) === Number(b) },
      { field: 'entity_llc', label: 'Owner company', file: company?.label ?? null, app: p?.entity_llc ?? null, same: (a, b) => sameName(nameKey(String(a)), nameKey(String(b))), note: p ? 'Shown on tenant statements.' : null },
    ]
    if (cells.state !== null && !/^[A-Za-z]{2}$/.test(String(cells.state))) { refuse(r, 'The state must be two letters.'); continue }
    if (cells.zip !== null && !/^\d{5}(-\d{4})?$/.test(String(cells.zip))) { refuse(r, 'The ZIP must be five digits. A leading zero may have been lost.'); continue }
    if (cells.bought_on !== null && cells.sold_on !== null && String(cells.sold_on) < String(cells.bought_on)) { refuse(r, 'It was sold before it was bought.'); continue }
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      ref.id = m.hit.id
      placed.set(g, { table: 'properties', id: m.hit.id })
      const p = m.hit
      const linkName = (id: string) => state.companies.find((x) => x.id === id)?.name ?? company?.label ?? 'a new company'
      const take = compare(r, g, [
        ...main(p),
        { field: 'gl_entity_id', label: 'Company in the books', file: link, app: p.gl_entity_id, show: (v) => linkName(String(v)), same: (a, b) => a === b, note: p.gl_entity_id ? null : 'Joins the property to its company. Posting still starts only when someone posts.',
          blocked: p.gl_entity_id ? 'A property is not moved from one company to another here.' : null },
        ...facts,
      ])
      const factKeys = new Set(facts.map((f) => f.field))
      const own = Object.fromEntries(Object.entries(take).filter(([k]) => !factKeys.has(k)))
      const extra = Object.fromEntries(Object.entries(take).filter(([k]) => factKeys.has(k)))
      w.update('properties', p.id, own)
      if (Object.keys(extra).length) { if (fact) w.update('property_facts', p.id, extra); else w.insert('property_facts', { property_id: p.id, year_built: null, parcel: null, manager: null, bought_on: null, sold_on: null, holding: null, ...extra }) }
      if (r.loads) w.log('properties', p.id, 'changed', take, g.sources, g.words)
    } else if (m.fresh) {
      const specs = [...main(null), ...facts]
      fresh(r, specs)
      const missing = [['address', 'address'], ['city', 'city'], ['state', 'state']].filter(([k]) => cells[k] === null).map(([, l]) => l)
      if (missing.length) { refuse(r, `The app needs the ${missing.join(', ')} to add a property.`); continue }
      if (company && !company.id) r.notes.push(`${company.label} is not in the app's books, so the property is added without that link.`)
      const ask: string[] = []
      if (holding === 'sold') ask.push('It is marked sold. The app would show it in the property list, so it is added only if you say so.')
      const keys = [placeKey(name), placeKey(String(cells.address))]
      const twin = freshPlaces.find((f) => f.keys.some((x) => keys.some((y) => x === y || nearPlace(x, y))))
      if (twin) ask.push(`“${twin.title}” in the same files looks like this property. Add both only if they are two.`)
      freshPlaces.push({ title: name, keys })
      if (!agreed(r, g, ask)) continue
      ref.id = w.insert('properties', {
        name, address: cells.address, city: cells.city, state: String(cells.state).toUpperCase(), zip: cells.zip, property_type: type ?? 'industrial', total_sf: cells.building_sf, entity_llc: company?.label ?? null, gl_entity_id: link,
      })
      const d = Object.fromEntries(facts.map((s) => [s.field, s.file]))
      if (Object.values(d).some((v) => v !== null)) w.insert('property_facts', { property_id: ref.id, ...d })
      placed.set(g, { table: 'properties', id: ref.id })
      w.log('properties', ref.id, 'added', { name }, g.sources, g.words)
    }
  }
  const propertyRef = (name: string | null): Ref | null => {
    if (!name) return null
    const at = propertyRefs.get(placeKey(name))
    if (at) return at
    const f = findPlaces(name, null, null, null)
    return f.exact.length === 1 ? { id: f.exact[0].id, record: null, label: f.exact[0].name } : null
  }
  /** The property id, or why the row has to wait. */
  const needProperty = (r: PlanRecord, name: string | null): string | null => {
    const ref = propertyRef(name)
    if (!ref) { refuse(r, `The property “${name ?? 'blank'}” is not in the files and not in the app.`); return null }
    if (!ref.id) { r.status = 'cannot_match'; r.can_be_new = false; r.problems.push(`Waits for the property “${ref.label}” above.`); return null }
    return ref.id
  }

  // ── units ──
  const unitRefs = new Map<string, Ref>()
  const namedUnits = new Map<string, Set<string>>()
  for (const g of units) { const id = propertyRef(str(g.cells.property))?.id; if (id) (namedUnits.get(id) ?? namedUnits.set(id, new Set()).get(id)!).add(unitKey(String(g.cells.unit ?? ''))) }
  for (const g of leases) { const id = propertyRef(str(g.cells.property))?.id; if (id && g.cells.unit) (namedUnits.get(id) ?? namedUnits.set(id, new Set()).get(id)!).add(unitKey(String(g.cells.unit))) }
  const leaseUnits = new Set(leases.filter((g) => !/^\s*$/.test(String(g.cells.unit ?? ''))).map((g) => unitAt(String(g.cells.property ?? ''), String(g.cells.unit ?? ''))))
  const appUnits = new Map<string, Unit[]>()
  for (const u of state.units) appUnits.set(u.property_id, [...(appUnits.get(u.property_id) ?? []), u])
  const openLease = (unitId: string) => state.leases.find((l) => l.unit_id === unitId && l.status === 'active')
  const tenantName = (id: string) => w.after.tenants.find((t) => t.id === id)?.name ?? 'a tenant'
  for (const g of units) {
    const cells = g.cells
    const [place, suite] = [String(cells.property ?? ''), String(cells.unit ?? '')]
    const r = start(g, suite || `row ${g.sources[0].row}`, place)
    const ref: Ref = { id: null, record: r, label: `${suite}, ${place}` }
    unitRefs.set(unitAt(place, suite), ref)
    if (g.errors.length) { r.status = 'refused'; continue }
    const pid = needProperty(r, place)
    if (!pid) continue
    const k = unitKey(suite)
    const here = appUnits.get(pid) ?? []
    // An app unit the files never name, that this one could be a part of (or the whole of).
    const loose = here.filter((u) => !namedUnits.get(pid)!.has(unitKey(u.suite)))
    const otherWord = here.filter((u) => unitKey(u.suite) === k && !sameUnit(u.suite, suite))
    const near = claimNear('unit', [...otherWord, ...loose.filter((u) => unitPart(unitKey(u.suite), k) || (loose.length === 1 && here.length === 1 && namedUnits.get(pid)!.size === 1))])
    const m = resolve(r, g, here.filter((u) => sameUnit(u.suite, suite)), near, (u) => `${u.suite}${u.sf ? `, ${Number(u.sf).toLocaleString('en-US')} SF` : ''}${openLease(u.id) ? `, leased to ${tenantName(openLease(u.id)!.tenant_id)}` : ''}`,
      otherWord.length ? `The app has ${otherWord[0].suite} here. Is ${suite} the same place under another word, or a second one?` : `The app has unit ${near[0]?.suite} here and the files do not. Is this that unit, or a new one (for example, after a split)?`)
    const text = str(cells.status)
    const status = text === null ? null : /^occ|leased/i.test(text) ? 'occupied' : /^vac/i.test(text) ? 'vacant' : 'unavailable'
    const sf: Spec = { field: 'sf', label: 'SF', file: num(cells.sf), app: cash(m.hit?.sf ?? null), show: (v) => Number(v).toLocaleString('en-US'), same: (a, b) => Number(a) === Number(b), note: m.hit ? 'Tenants’ shares of common costs are worked out from it.' : null }
    if (cells.use !== null) r.notes.push(`Use “${cells.use}” has no field in the app. It is kept with the source if this unit loads.`)
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      ref.id = m.hit.id
      placed.set(g, { table: 'units', id: m.hit.id })
      const held = openLease(m.hit.id)
      const take = compare(r, g, [
        { field: 'suite', label: 'Unit', file: suite, app: m.hit.suite, same: (a, b) => sameUnit(String(a), String(b)) }, sf,
        { field: 'status', label: 'Status', file: status, app: m.hit.status, blocked: held && status !== 'occupied' ? `${tenantName(held.tenant_id)} has an active lease here. End the lease first.` : null },
      ])
      w.update('units', m.hit.id, take)
      if (r.loads) w.log('units', m.hit.id, 'changed', take, g.sources, unread(g, ['use']))
    } else if (m.fresh) {
      // A lease loaded onto it below makes it occupied, as approving a lease does.
      const own = status === 'occupied' && !leaseUnits.has(unitAt(place, suite)) ? 'occupied' : status === 'occupied' ? 'vacant' : status ?? 'vacant'
      fresh(r, [{ field: 'suite', label: 'Unit', file: suite, app: null }, sf, { field: 'status', label: 'Status', file: status, app: null }])
      if (cells.sf === null) r.warnings.push('The files give no square feet for this unit. It is stored as 0 SF, so a share of common costs cannot be worked out from it until someone enters it.')
      if (!agreed(r, g)) continue
      ref.id = w.insert('units', { property_id: pid, suite, sf: cells.sf ?? 0, status: own })
      placed.set(g, { table: 'units', id: ref.id })
      w.log('units', ref.id, 'added', { suite, sf: cells.sf ?? 0 }, g.sources, unread(g, ['use']))
    }
  }
  const unitRef = (place: string, suite: string): Ref | null => {
    const at = unitRefs.get(unitAt(place, suite))
    if (at) return at
    const pid = propertyRef(place)?.id
    const hit = pid ? (appUnits.get(pid) ?? []).filter((u) => sameUnit(u.suite, suite)) : []
    return hit.length === 1 ? { id: hit[0].id, record: null, label: `${hit[0].suite}, ${place}` } : null
  }

  // ── tenants ──
  const tenantKeys = state.tenants.map((x) => ({ x, keys: [x.name, x.legal_name, x.dba].filter((n): n is string => !!n).map(nameKey) }))
  const tenantRefs: { k: NameKey; ref: Ref; legal: boolean }[] = []
  const keyOfTenant = new Map<Group, NameKey>(tenants.map((g) => [g, nameKey(String(g.cells.tenant ?? ''))]))
  const isTenant = (g: Group, t: (typeof tenantKeys)[number]) => {
    const names = [keyOfTenant.get(g)!, ...(g.cells.legal_name ? [nameKey(String(g.cells.legal_name))] : [])]
    return names.some((n) => t.keys.some((k) => sameName(k, n)))
  }
  const sureTenants = new Set<string>()
  for (const g of tenants) { const hits = tenantKeys.filter((t) => isTenant(g, t)); if (hits.length === 1) sureTenants.add(hits[0].x.id) }
  const openOn = (unitId: string) => state.leases.filter((l) => l.unit_id === unitId && (l.status === 'active' || l.status === 'pending'))
  const freshTenants: { title: string; k: NameKey }[] = []
  for (const g of tenants) {
    const cells = g.cells
    const name = String(cells.tenant ?? '')
    const k = keyOfTenant.get(g)!
    const r = start(g, name || `${g.sources[0].file} row ${g.sources[0].row}`, 'Tenant')
    const mine = leases.filter((l) => sameName(nameKey(String(l.cells.tenant ?? '')), k))
    const held = mine.flatMap((l) => { const u = unitRef(String(l.cells.property ?? ''), String(l.cells.unit ?? '')); return u?.id ? openOn(u.id).map((a) => ({ l, a })) : [] })
    let exact = tenantKeys.filter((t) => isTenant(g, t)).map((t) => t.x)
    if (exact.length > 1) { const here = exact.filter((t) => held.some((h) => h.a.tenant_id === t.id)); if (here.length === 1) exact = here }
    // The same name on leases at no property in common: perhaps two businesses, and one login must not open both.
    const at = new Set(mine.map((l) => propertyRef(str(l.cells.property))?.id))
    const theirs = exact.length === 1 ? state.leases.filter((l) => l.tenant_id === exact[0].id).map((l) => state.units.find((u) => u.id === l.unit_id)?.property_id) : []
    const apart = mine.length > 0 && theirs.length > 0 && !theirs.some((x) => at.has(x))
    // The same suite on the same dates under another name: renamed, or replaced? Only a person knows.
    const renamed = held.filter(({ l, a }) => a.start_date === l.cells.start || a.end_date === l.cells.end).map(({ a }) => state.tenants.find((t) => t.id === a.tenant_id)).filter((t): t is Tenant => !!t && !sureTenants.has(t.id))
    const near = exact.length ? [] : claimNear('tenant', [...new Set([...renamed, ...tenantKeys.filter((t) => !sureTenants.has(t.x.id) && t.keys.some((n) => nearName(n, k))).map((t) => t.x)])])
    const m = resolve(r, g, exact, near, (t) => { const l = state.leases.find((x) => x.tenant_id === t.id && x.status === 'active'); const u = l && state.units.find((x) => x.id === l.unit_id); return `${t.name}${u ? `, unit ${u.suite}, ${state.properties.find((p) => p.id === u.property_id)?.name ?? ''}` : ''}` },
      renamed.length && !exact.length ? `The app has ${renamed[0].name} in this tenant's unit on the same lease dates. Is it the same tenant under a new name?` : exact.length > 1 ? 'The app has more than one tenant with this name. Which one is it?' : apart ? 'The app has this name at another property. Is it the same tenant, or another one with the same name?' : 'The app has a tenant with a similar name. Is it this one?', { forceAsk: apart })
    if (!m.hit && r.candidates.some((x) => state.tenants.find((t) => t.id === x.id)?.auth_user_id)) r.notes.push(PORTAL)
    const ref: Ref = { id: null, record: r, label: name }
    tenantRefs.push({ k, ref, legal: false })
    if (cells.legal_name) tenantRefs.push({ k: nameKey(String(cells.legal_name)), ref, legal: true })
    const guarantors = [...new Map(mine.map((l) => str(l.cells.guarantor)).filter((x): x is string => !!x).map((x) => [compact(x), x])).values()].join('; ') || null
    const others = otherEmails(g)
    const specs = (t: Tenant | null): Spec[] => [
      { field: 'name', label: 'Name', file: name, app: t?.name ?? null, note: t ? 'Shown on statements and in the tenant portal.' : null },
      { field: 'legal_name', label: 'Legal name', file: str(cells.legal_name), app: t?.legal_name ?? null },
      { field: 'contact_name', label: 'Contact', file: str(cells.contact), app: t?.contact_name ?? null },
      { field: 'contact_email', label: 'Email', file: str(cells.email), app: t?.contact_email ?? null, same: (a, b) => String(a).toLowerCase() === String(b).toLowerCase() },
      { field: 'contact_phone', label: 'Phone', file: str(cells.phone), app: t?.contact_phone ?? null, same: (a, b) => digits(String(a)) === digits(String(b)) },
      { field: 'billing_address', label: 'Billing address', file: str(cells.billing_address), app: t?.billing_address ?? null, same: (a, b) => placeKey(String(a)) === placeKey(String(b)) },
      { field: 'guarantor_name', label: 'Guarantor', file: guarantors, app: t?.guarantor_name ?? null },
      ...(others ? [emailNote(others, t?.notes ?? null)] : []),
    ]
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      ref.id = m.hit.id
      placed.set(g, { table: 'tenants', id: m.hit.id })
      const take = compare(r, g, specs(m.hit))
      if (m.hit.auth_user_id && nameKey(m.hit.name).core !== k.core) r.notes.push(PORTAL)
      w.update('tenants', m.hit.id, withEmailNote(take, m.hit.notes))
      if (r.loads) w.log('tenants', m.hit.id, 'changed', take, g.sources)
    } else if (m.fresh) {
      const s = specs(null)
      fresh(r, s)
      const twin = freshTenants.find((f) => nearName(f.k, k))
      freshTenants.push({ title: name, k })
      if (!agreed(r, g, twin ? [`“${twin.title}” in the same files looks like this tenant. Add both only if they are two.`] : [])) continue
      const row = withEmailNote(Object.fromEntries(s.map((x) => [x.field, x.file])), null)
      ref.id = w.insert('tenants', { dba: null, ...row })
      placed.set(g, { table: 'tenants', id: ref.id })
      w.log('tenants', ref.id, 'added', row, g.sources)
    }
  }
  const tenantRef = (name: string): Ref | 'several' | null => {
    const k = nameKey(name)
    const at = pickRef([false, true].flatMap((legal) => { const l = tenantRefs.filter((e) => e.legal === legal); return [l.filter((e) => e.k.full === k.full), l.filter((e) => sameName(e.k, k))] }))
    if (at) return at
    const app = tenantKeys.filter((t) => t.keys.some((n) => sameName(n, k)))
    if (app.length > 1) return 'several'
    return app.length === 1 ? { id: app[0].x.id, record: null, label: app[0].x.name } : null
  }

  // ── leases ──
  const stepsOf = new Map<string, FileRow[]>()
  for (const s of parsed.rows.rent_steps) stepsOf.set(compact(c(s, 'lease_key')), [...(stepsOf.get(compact(c(s, 'lease_key'))) ?? []), s])
  // How each term ends. Month to month only when the papers say so or a person does: a tenant who merely stayed is not.
  const termOf = (g: Group) => {
    const [signed, pick] = [str(g.cells.end), decided(g).picks?.term]
    const over = OVER.test(String(g.cells.status ?? '').trim())
    const ended = over && signed !== null && signed < today
    if (ended) return { end: signed, signed, open: false, over, ended, choice: null }
    const monthly = MONTHLY.test(`${String(g.cells.status ?? '')} ${String(g.cells.lease_type ?? '')}`) && (signed === null || signed < today)
    const open = pick === 0 || (monthly && pick === undefined)
    const past = signed !== null && signed < today
    const choice: Dispute | null = monthly || (signed !== null && !past) || (signed === null && g.disputes.some((d) => d.column === 'end')) ? null
      : { column: 'term', label: signed === null ? 'how this lease runs' : 'the tenant after the signed end', options: [{ text: 'It runs month to month: keep billing the rent', from: '' }, ...(past ? [{ text: `The term ended ${say(signed)}: do not bill until terms are agreed`, from: '' }] : [])], picked: open ? 0 : past ? 1 : null }
    return { end: open ? OPEN_END : signed, signed, open, over, ended, choice }
  }
  const spans = leases.map((g) => ({ g, u: unitAt(String(g.cells.property ?? ''), String(g.cells.unit ?? '')), s: str(g.cells.start), e: termOf(g).end }))
  const leaseRefs = new Map<string, { id: string | null; record: PlanRecord }>()
  const leaseRecord = new Map<string, PlanRecord>()
  const matchedLeases = new Set<string>()
  const coversBoth = new Set<string>()
  // What has ended first, so that a tenant who followed finds the unit free.
  for (const g of [...leases.filter((x) => termOf(x).ended), ...leases.filter((x) => !termOf(x).ended)]) {
    const cells = g.cells
    const [place, suite, who] = [String(cells.property ?? ''), String(cells.unit ?? ''), String(cells.tenant ?? '')]
    const r = start(g, who || String(cells.lease_key ?? `row ${g.sources[0].row}`), `${suite}, ${place}`)
    const steps = stepsOf.get(compact(String(cells.lease_key ?? ''))) ?? []
    leaseRefs.set(compact(String(cells.lease_key ?? '')), { id: null, record: r })
    r.sources = [...g.sources, ...steps.map((s) => s.source)]
    for (const s of steps) for (const e of s.errors) g.errors.push(`${s.source.file} row ${s.source.row}: ${e}`)
    if (g.errors.length) { r.problems = [...g.errors]; r.status = 'refused'; continue }
    const picks = pickNeeded(g)
    if (g.unsettled && picks.length) { r.ask = true; r.problems.push(`The papers disagree about the ${picks.map((p) => p.label).join(', ')}. Choose the right one.`) } else if (g.unsettled) { r.ask = true; r.problems.push('The papers disagree about where or who this is. Read the note, then say to load it.') }
    const term = termOf(g)
    const [from, to] = [str(cells.start), term.end]
    if (term.choice) r.choices = [term.choice]
    const baseSettled = g.settled.some((x) => x.column === 'base_rent_monthly')
    if (from && to && to < from) { refuse(r, `The lease ends (${say(to)}) before it starts (${say(from)}).`); continue }
    const pid = needProperty(r, place)
    if (!pid) continue
    const unit = unitRef(place, suite)
    if (!unit) { refuse(r, `The unit “${suite}” is not in the files and not in the app at ${place}.`); continue }
    const tenant = tenantRef(who)
    if (tenant === 'several') { refuse(r, `“${who}” could be more than one tenant. Write the full name, as tenants.csv has it.`); continue }
    if (!tenant) { refuse(r, `The tenant “${who}” is not in the files and not in the app.`); continue }
    if (!unit.id || !tenant.id) { r.status = 'cannot_match'; r.can_be_new = false; r.problems.push(`Waits for the ${!unit.id ? `unit ${unit.label}` : `tenant ${tenant.label}`} above.`); continue }

    // Match: this tenant's open lease on this unit; else an open lease of theirs elsewhere here that the files never mention.
    const theirs = state.leases.filter((l) => l.tenant_id === tenant.id && (l.status === 'active' || l.status === 'pending' || (term.ended && l.unit_id === unit.id && from && to && l.start_date <= to && l.end_date >= from)) && !matchedLeases.has(l.id))
    // A term that ended is not the lease another row describes from its first day: answering that it ended would end that one.
    const current = (l: Lease) => term.ended && spans.some((x) => x.g !== g && x.u === unitAt(place, suite) && x.s === l.start_date && (x.e ?? '9999-12-31') >= today && sameName(nameKey(String(x.g.cells.tenant ?? '')), nameKey(who)))
    const onUnit = theirs.filter((l) => l.unit_id === unit.id && !current(l))
    const meets = onUnit.filter((l) => from && to ? l.start_date <= to && l.end_date >= from : true)
    const sameStart = meets.filter((l) => l.start_date === from)
    const exact = sameStart.length === 1 ? sameStart : meets
    const mineInFiles = new Set(leases.filter((o) => sameName(nameKey(String(o.cells.tenant ?? '')), nameKey(who))).map((o) => unitRef(String(o.cells.property ?? ''), String(o.cells.unit ?? ''))?.id))
    const unitIds = new Set(state.units.filter((u) => u.property_id === pid && !mineInFiles.has(u.id)).map((u) => u.id))
    const elsewhere = onUnit.length || term.ended ? [] : theirs.filter((l) => unitIds.has(l.unit_id))
    const ended = !onUnit.length && !elsewhere.length ? state.leases.find((l) => l.tenant_id === tenant.id && l.unit_id === unit.id && (l.status === 'expired' || l.status === 'terminated') && from && to && l.start_date <= to && l.end_date >= from) : undefined
    const suiteOf = (l: Lease) => state.units.find((u) => u.id === l.unit_id)?.suite ?? '?'
    const m = resolve(r, g, exact, [...onUnit.filter((l) => !exact.includes(l)), ...elsewhere], (l) => `Unit ${suiteOf(l)}, ${say(l.start_date)} to ${say(l.end_date)}, ${l.status}`,
      exact.length > 1 ? 'The app has more than one open lease for this tenant and unit. Which one is it?' : onUnit.length ? 'The app has this tenant here on other dates. Is it the same lease with new dates, or a separate one?'
        : elsewhere.length ? `The app has this tenant in unit ${suiteOf(elsewhere[0])}, and the files have no lease for them there. Is this that lease (after a move or a split)? Adding a second one would bill the tenant twice.`
          : ended ? `The app has this lease as ${ended.status} (${say(ended.start_date)} to ${say(ended.end_date)}). Add it again as a new lease only if that is wrong.` : '', { forceAsk: !!ended && !exact.length })
    if (!m.hit && !m.fresh) continue
    leaseRecord.set(g.key, r)

    const base = num(cells.base_rent_monthly)
    const extras = extrasFromFiles(cells)
    const tooBig = [...(base !== null && base > MAX_PAYMENT_CENTS ? ['rent'] : []), ...EXTRA_COLUMNS.filter((x) => Number(cells[x] ?? 0) > MAX_PAYMENT_CENTS)]
    if (tooBig.length) { refuse(r, `An amount is over the app's limit of ${usd(MAX_PAYMENT_CENTS)} a month (${tooBig.map((x) => x.replace(/_/g, ' ')).join(', ')}).`); continue }
    const fileSteps: FileStep[] = steps.map((s) => ({ from: String(s.cells.from), to: str(s.cells.to), cents: Number(s.cells.base_rent_monthly) }))
    // The rent now: today's, or the first day's if the lease starts later. Two answers to it are a person's to settle.
    const probe = from ? maxDate(from, minDate(today, to ?? today)) : today
    const settle = (end: string, begin: string): FileRent => {
      const stepped = rentFromFiles(fileSteps, base, begin, end, probe, baseSettled)
      if (!('problem' in stepped) || base === null || !fileSteps.length) return stepped
      // Always these two, in this order, so an answer never comes to mean the other one.
      const pick = decided(g).picks?.rent_source
      const bySteps = rentFromFiles(fileSteps, null, begin, end, probe)
      const usable = !('problem' in bySteps)
      const options = [{ text: `The rent steps${usable ? '' : ' (not usable as they are)'}`, from: 'rent_steps' }, { text: `${usd(base)} a month for the whole term`, from: 'leases' }]
      if (!r.disputes.some((d) => d.column === 'rent_source')) r.disputes = [...r.disputes, { column: 'rent_source', label: 'which rent to use', options, picked: pick !== undefined && options[pick] ? pick : null }]
      if (pick === 0 && usable) return bySteps
      return pick === 1 ? rentFromFiles([], base, begin, end, probe) : stepped
    }
    const nowStep = fileSteps.filter((x) => x.from <= probe).sort((a, b) => a.from.localeCompare(b.from)).at(-1)
    const shareText = num(cells.pro_rata_pct)
    const share = shareText === null ? null : shareText / 100
    if (shareText !== null && shareText > 0 && shareText < 1) r.notes.push(`The share of costs reads ${shareText}%. If it was meant as a fraction, write it as ${(shareText * 100).toFixed(2)}.`)
    const rentType = mapWord(RENT_TYPES, str(cells.lease_type))
    if (cells.lease_type !== null && !rentType) r.notes.push(`Lease type “${cells.lease_type}” is not one the app keeps (NNN, modified gross, gross).`)
    const lateText = str(cells.late_fee)
    const late = lateText === null && num(cells.late_fee_grace_days) === null ? null
      : `Late fee: ${lateText === null ? 'amount not found' : /^\$?[\d,]+(\.\d{1,2})?$/.test(lateText) ? usd(Math.round(Number(lateText.replace(/[$,]/g, '')) * 100)) : lateText}${cells.late_fee_grace_days !== null ? `, after ${cells.late_fee_grace_days} days` : ''}`
    const due = num(cells.due_day) === null ? null : `Rent is due on day ${cells.due_day}`
    const signedOn = g.words.signed_on ?? (str(cells.signed_on) ? say(String(cells.signed_on)) : null)
    const signed = signedOn ? `Lease signed ${signedOn}` : null
    const monthly = term.open ? `Month to month.${term.signed ? ` The signed term ended ${say(term.signed)}.` : ''}` : null
    const extraDetails = { ...unread(g, ['signed_on', 'status']), ...g.words }
    const statusText = str(cells.status)

    const provision = (leaseId: string, category: string, summary: string) => w.insert('lease_provisions', { lease_id: leaseId, category, summary, verbatim_excerpt: null, notice_deadline: null, source: 'manual' })

    if (m.hit) {
      const l = m.hit
      r.ask = false
      if (!claim(r, l.id)) continue
      placed.set(g, { table: 'leases', id: l.id })
      matchedLeases.add(l.id)
      leaseRefs.get(compact(String(cells.lease_key)))!.id = l.id
      const d = decided(g)
      const wants = (f: string) => d.fields?.[f] === 'file'
      const unpicked = (k: string) => (g.disputes.some((x) => x.column === k && x.picked === null) ? 'The papers disagree. Choose the right one first.' : null)
      const app = appTerms(state, l, cut)
      const others = w.after.leases.filter((o) => o.id !== l.id && o.unit_id === unit.id && (o.status === 'active' || o.status === 'pending'))
      const clashAt = (a: string, b: string) => others.find((o) => o.start_date <= b && o.end_date >= a)
      // Dates first: what the rent has to cover depends on them.
      const startOk = from !== null && wants('start_date') && !unpicked('start')
      const lastDay = to !== null && to < l.end_date ? to : l.end_date
      const closed = l.status === 'expired' || l.status === 'terminated'
      const overBlocked = !term.ended || closed ? null : l.status !== 'active' ? 'The app has not started this lease. Change it on its own page.' : lastDay >= today ? 'Its end date has not passed.' : lastDay < (startOk ? from! : l.start_date) ? 'It would end before it starts.' : unpicked('end')
        ?? keep.get(g.key)?.blocked ?? null
      // The same tenant's current term on this unit, where this one lease of the app stands for both.
      const currents = term.ended && !closed ? spans.filter((x) => x.g !== g && x.u === unitAt(place, suite) && (x.e ?? '9999-12-31') >= today && sameName(nameKey(String(x.g.cells.tenant ?? '')), nameKey(who))) : []
      if (currents.length) coversBoth.add(l.id)
      // Anyone else current there may be the same tenant under another name, unless a person left that row out. So may this
      // tenant's term on a unit written another way, when the app has no other lease for them.
      const alone = !state.leases.some((o) => o.id !== l.id && o.tenant_id === l.tenant_id && (o.status === 'active' || o.status === 'pending'))
      const next = !term.ended || closed ? [] : spans.filter((x) => x.g !== g && (x.e ?? '9999-12-31') >= today).flatMap((x) => {
        const name = String(x.g.cells.tenant ?? '')
        const same = sameName(nameKey(name), nameKey(who))
        const here = x.u === unitAt(place, suite)
        const out = decided(x.g).load === false || decided(x.g).as === 'skip'
        return (here && (same || !out)) || (same && alone && placeKey(String(x.g.cells.property ?? '')) === placeKey(place)) ? [{ key: x.g.key, from: x.s, same, who: name }] : []
      })
      if (next.length && !overBlocked) covers.set(g.key, next)
      if (term.ended && !closed && !overBlocked) r.ending = { lease_id: l.id, last_day: lastDay, answered: d.fields?.status !== undefined, facts: null }
      const isOver = term.ended && !closed && !overBlocked && wants('status')
      // Saying it ended is saying when.
      if (isOver && l.end_date >= today) decisions = { ...decisions, [g.key]: { ...d, fields: { ...d.fields, end_date: 'file' } } }
      const endWanted = to !== null && (wants('end_date') || (isOver && l.end_date >= today)) && !unpicked('end')
      const newStart = startOk ? from! : l.start_date
      const endTo = to ?? l.end_date
      const begin = maxDate(cut, newStart)
      const longer = endTo > l.end_date
      const clash = clashAt(newStart, endTo)
      let extension: Seg[] = []
      let endBlocked: string | null = unpicked('end') ?? (keep.get(g.key)?.blocked ?? null)
      if (longer && !endBlocked) {
        // The app's own schedule may already run past the lease's end; the files are needed only after it stops.
        const covered = app.scheduled ? app.live.map((x) => x.effective_end).reduce((a, b) => maxDate(a, b), l.end_date) : l.end_date
        const need = maxDate(addDays(covered, 1), begin)
        const reach: FileRent = need <= endTo ? settle(endTo, begin) : { segs: [], warnings: [] }
        if (clash) endBlocked = `It would overlap ${tenantName(clash.tenant_id)}'s lease on this unit (${say(clash.start_date)} to ${say(clash.end_date)}).`
        else if ('problem' in reach) endBlocked = `The rent after ${say(covered)} is not clear. ${reach.problem}`
        else extension = clip(reach.segs, need, endTo)
      } else if (!endBlocked && endTo < newStart) endBlocked = 'It would end before it starts.'
      const endOk = endWanted && !endBlocked && endTo !== l.end_date
      const end = endOk ? endTo : l.end_date
      // Compared over the days both have; accepted only if the files' rent reaches the end that will apply.
      const overlap = minDate(end, l.end_date, maxDate(endTo, begin))
      const open = begin <= minDate(end, l.end_date)
      const appSegs = clip(app.segs, begin, overlap)
      const read = open ? settle(overlap, begin) : null
      const fileSegs = read && !('problem' in read) ? read.segs : null
      const equalRent = fileSegs !== null && sameSegs(appSegs, fileSegs)
      const reach = open && fileSegs && !equalRent ? settle(end, begin) : null
      const rentSegs = reach && !('problem' in reach) ? reach.segs : null
      const rentGiven = base !== null || fileSteps.length > 0 || g.disputes.some((x) => x.column === 'base_rent_monthly')
      const rentSpec: Spec | null = !rentGiven ? null : open
        ? { field: 'rent', label: `Rent from ${say(begin)}`, file: fileSegs ? saySegs(fileSegs) : 'not clear', app: appSegs.length ? saySegs(appSegs) : 'none', same: () => equalRent,
          blocked: unpicked('base_rent_monthly') ?? (read && 'problem' in read ? read.problem : reach && 'problem' in reach ? reach.problem : null), note: 'Months already billed keep the amount that was billed.' }
        : base === null ? null : { field: 'rent', label: 'Rent', file: base, app: toCents(l.base_rent_monthly), ...money, blocked: unpicked('base_rent_monthly') ?? 'This lease has ended, so nothing bills. Extend it first.' }
      const extrasBlocked = EXTRA_COLUMNS.map(unpicked).find(Boolean) ?? (app.later ? 'The app already has a later change to these charges. Change them on the lease.' : !open && !endOk ? 'This lease has ended, so nothing bills. Extend it first.' : null)
      const [appTotal, fileTotal] = [totalOf(app.extras), extras ? totalOf(extras) : 0]
      const missingExtras = extras ? EXTRA_COLUMNS.filter((x) => cells[x] === null).map((x) => x.replace('_monthly', '')) : []
      const appRecs = state.provisions.filter((p) => p.lease_id === l.id)
      const lateRow = appRecs.find((p) => p.category === 'late_fee')
      const dueRow = appRecs.find((p) => p.category === 'other' && /^Rent is due on day /.test(p.summary))
      const signedRow = appRecs.find((p) => p.category === 'other' && /^Lease signed /.test(p.summary))
      const monthlyRow = appRecs.find((p) => p.category === 'holdover' && /^Month to month\./.test(p.summary))
      const before = suiteOf(l)
      const take = compare(r, g, [
        ...(l.unit_id !== unit.id ? [{ field: 'unit_id', label: 'Unit', file: suite, app: before, same: () => false, blocked: clash ? `${tenantName(clash.tenant_id)} has a lease on that unit.` : null, note: `Unit ${before} stays in the app. Mark it unavailable if it no longer exists.` } as Spec] : []),
        ...(term.ended ? [{ field: 'status', label: 'Status', file: 'ended', app: l.status, show: (v) => String(v).charAt(0).toUpperCase() + String(v).slice(1), same: () => closed, blocked: overBlocked,
          note: `If it ended, billing stops after ${say(lastDay)}${currents.length ? `, and the tenant’s current term${currents[0].s ? `, from ${say(currents[0].s)},` : ''} loads as a lease of its own` : ' and the unit becomes vacant'}.` } as Spec] : []),
        { field: 'start_date', label: 'Start', file: from, app: l.start_date, ...day, same: (a, b) => a === b, blocked: unpicked('start') ?? (from && from > end ? 'It would start after it ends.' : from && from < l.start_date && clashAt(from, end) ? 'It would overlap another lease on this unit.' : null), note: 'No earlier month is billed because of it.' },
        { field: 'end_date', label: 'End', file: to, app: l.end_date, ...day, same: (a, b) => a === b, blocked: endBlocked, note: isOpenEnd(l.end_date) && !isOpenEnd(to) && to ? 'The app has this lease month to month. An end date stops billing after it.' : longer && l.end_date < addDays(cut, -1) && !endBlocked ? `Months between ${say(l.end_date)} and ${say(cut)} are not billed by this. Post them by hand if they are owed.` : null },
        ...(rentSpec ? [rentSpec] : []),
        ...(extras ? [{ field: 'extras', label: open || endOk ? `Charges on top of rent from ${say(begin)}` : 'Charges on top of rent', file: sayExtras(extras), app: sayExtras(app.extras), same: () => appTotal === fileTotal, blocked: extrasBlocked,
          note: [appTotal === fileTotal && app.extras.length !== extras.length ? 'The totals agree; the app keeps its own split.' : '', missingExtras.length ? `Not found in the papers: ${missingExtras.join(', ')}.` : '', app.utilities.length ? 'Utility charges in the app are separate and stay.' : ''].filter(Boolean).join(' ') || null } as Spec] : []),
        { field: 'rent_type', label: 'Lease type', file: rentType, app: l.rent_type, show: (v) => RENT_WORDS[String(v)] ?? String(v), note: 'Used when common costs are reconciled.' },
        { field: 'security_deposit', label: 'Deposit', file: num(cells.deposit), app: toCents(l.security_deposit) || null, ...money, blocked: unpicked('deposit'), note: 'The amount the lease states. No money is recorded.' },
        { field: 'proportionate_share_pct', label: 'Share of costs', file: share || null, app: cash(l.proportionate_share_pct), show: (v) => `${+(Number(v) * 100).toFixed(4)}%`, same: (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6 },
        { field: 'late_fee', label: 'Late fee', file: late, app: lateRow?.summary ?? null, note: TERM_ONLY },
        { field: 'due_day', label: 'Due day', file: due, app: dueRow?.summary ?? null, note: TERM_ONLY },
        { field: 'signed_on', label: 'Signed', file: signed, app: signedRow?.summary ?? null },
      ])
      for (const x of [read, reach]) if (x && !('problem' in x)) r.warnings.push(...x.warnings)
      r.warnings = [...new Set(r.warnings)]
      if (isOver && l.autopay_enabled) r.notes.push(`This lease pays by autopay. After it ends there is no new autopay draw; one already sent to the bank still goes through.${currents.length ? ' Autopay does not carry over: the tenant has to turn it on for the new lease.' : ''}`)
      if (l.status === 'active' && l.end_date < today && !isOver) r.notes.push('Past its end date in the app, so the app does not bill it until someone sets the terms.')
      if (statusText && /future/i.test(statusText) !== (l.start_date > today)) r.notes.push(`The files call this lease “${statusText}”; the app has it as ${l.status} from ${say(l.start_date)}.`)
      if (r.loads) {
        const row: Row = {}
        if (take.unit_id !== undefined) {
          row.unit_id = unit.id
          w.insert('lease_move_events', { lease_id: l.id, event_type: 'transfer', effective_date: today, from_unit_id: l.unit_id, to_unit_id: unit.id, notes: 'Unit changed by the company data load' })
          if (l.status === 'active' && !isOver) w.update('units', unit.id, { status: 'occupied' })
        }
        if (take.status !== undefined) row.status = 'expired'
        if (take.start_date !== undefined) row.start_date = take.start_date
        if (take.end_date !== undefined) row.end_date = take.end_date
        for (const k of ['rent_type', 'proportionate_share_pct'] as const) if (take[k] !== undefined) row[k] = take[k]
        if (take.security_deposit !== undefined) row.security_deposit = Number(take.security_deposit) / 100
        const grown = endOk && longer
        const newRent = take.rent !== undefined ? rentSegs : null
        const newExtras = take.extras !== undefined ? extras : null
        const flatIsEnough = !app.scheduled && l.end_date >= addDays(cut, -1) && extension.every((s) => s.cents === toCents(l.base_rent_monthly))
        const earlier = take.start_date !== undefined && newStart < l.start_date && newStart < cut
        if (newRent || newExtras || (grown && !flatIsEnough) || earlier) changeLeaseCharges(w, state, { ...l, start_date: newStart }, cut, end, { start: l.start_date, end: l.end_date }, { rent: newRent, extension: newRent || !grown ? [] : extension, extras: newExtras })
        w.update('leases', l.id, row)
        if (take.status !== undefined) {
          const held = String(row.unit_id ?? l.unit_id)
          w.insert('lease_move_events', { lease_id: l.id, event_type: 'move_out', effective_date: end, from_unit_id: held, to_unit_id: null, notes: 'Marked ended by the company data load' })
          if (w.after.units.find((u) => u.id === held)?.status === 'occupied' && !w.after.leases.some((o) => o.unit_id === held && o.status === 'active')) w.update('units', held, { status: 'vacant' })
        }
        const stuck = (newRent || newExtras || grown || take.start_date !== undefined) ? unbillableMonth(w.after, l.id, cut) : null
        if (stuck) stuckLeases.set(g.key, stuck)
        if (take.end_date !== undefined) {
          const renewal = state.renewals.find((x) => x.lease_id === l.id)
          if (renewal) w.update('renewals', renewal.id, { expiration_date: end }); else if (!isOpenEnd(end) && !isOver) w.insert('renewals', { lease_id: l.id, expiration_date: end, status: 'tracking' })
          const expiry = state.criticalDates.find((x) => x.lease_id === l.id && x.kind === 'expiration' && x.source === 'derived')
          if (expiry) w.update('lease_critical_dates', expiry.id, { critical_date: end }); else if (!isOpenEnd(end) && !isOver) w.insert('lease_critical_dates', { lease_id: l.id, provision_id: null, critical_date: end, kind: 'expiration', description: 'Lease expiration', source: 'derived' })
        }
        // A reminder only where the rent moves, not where the same rent carries on.
        const rentBefore = (newRent ? app.segs[0] : app.segs.at(-1))?.cents ?? toCents(l.base_rent_monthly)
        stepDates(w, l.id, (newRent ?? (grown ? extension : [])).filter((x, i) => i > 0 || x.cents !== rentBefore), today)
        if (take.late_fee !== undefined) { if (lateRow) w.update('lease_provisions', lateRow.id, { summary: late }); else provision(l.id, 'late_fee', late!) }
        if (take.signed_on !== undefined) { if (signedRow) w.update('lease_provisions', signedRow.id, { summary: signed }); else provision(l.id, 'other', signed!) }
        if (take.end_date !== undefined && monthly) { if (monthlyRow) w.update('lease_provisions', monthlyRow.id, { summary: monthly }); else provision(l.id, 'holdover', monthly) }
        if (take.due_day !== undefined) { if (dueRow) w.update('lease_provisions', dueRow.id, { summary: due }); else provision(l.id, 'other', due!) }
        w.log('leases', l.id, 'changed', Object.fromEntries(r.fields.filter((f) => f.use === 'file').map((f) => [f.field, { from: f.app, to: f.file }])), r.sources, extraDetails)
      }
      continue
    }

    // New lease.
    const money0 = (label: string, v: number | null, field: string): Spec => ({ field, label, file: v, app: null, ...money })
    fresh(r, [
      { field: 'start_date', label: 'Start', file: from, app: null, ...day }, { field: 'end_date', label: 'End', file: to, app: null, ...day },
      { field: 'rent_type', label: 'Lease type', file: rentType, app: null, show: (v) => RENT_WORDS[String(v)] }, money0('Deposit', num(cells.deposit), 'security_deposit'),
      { field: 'proportionate_share_pct', label: 'Share of costs', file: share || null, app: null, show: (v) => `${+(Number(v) * 100).toFixed(4)}%` },
      { field: 'late_fee', label: 'Late fee', file: late, app: null, note: TERM_ONLY }, { field: 'due_day', label: 'Due day', file: due, app: null, note: TERM_ONLY }, { field: 'signed_on', label: 'Signed', file: signed, app: null },
    ])
    if (!from || !to) {
      if (g.unsettled) continue
      if (!from) { refuse(r, 'The files have no start date for this lease, and the app needs one.'); continue }
      // Not loaded, but the choice below can still settle it here.
      r.ask = true
      r.status = 'refused'
      r.problems.push('The files have no end date for this lease and do not say it runs month to month. Say so below, or add the date to the file.')
      continue
    }
    const twin = spans.find((x) => x.g !== g && x.u === unitAt(place, suite) && x.s && x.s <= to! && (x.e ?? '9999-12-31') >= from)
    if (twin) { refuse(r, `The files have two leases on this unit at the same time: this one and ${String(twin.g.cells.tenant)} (${say(twin.s!)} to ${twin.e ? say(twin.e) : 'no end'}).`); continue }
    const onIt = w.after.leases.filter((o) => o.unit_id === unit.id && (o.status === 'active' || o.status === 'pending'))
    const inWay = onIt.find((o) => o.start_date <= to && o.end_date >= from)
    if (inWay && inWay.tenant_id === tenant.id && coversBoth.has(inWay.id)) {
      const why = [...keep].find(([k]) => placed.get(leases.find((x) => x.key === k)!)?.id === inWay.id)?.[1].why
      refuse(r, `The app has one lease for this tenant that covers both terms (${say(inWay.start_date)} to ${say(inWay.end_date)}). ${why ? `This term could not take its place: ${why}` : 'Answer on the earlier term that it ended, and this one loads with it.'}`)
      continue
    }
    if (inWay) { refuse(r, `${tenantName(inWay.tenant_id)} already has a lease on this unit from ${say(inWay.start_date)} to ${say(inWay.end_date)}. End that lease first, then load this one.`); continue }
    // One lease is open on a unit at a time, and a later one is already it.
    const ahead = onIt.find((o) => o.start_date > to)
    if (ahead && !term.ended && (to < today || ahead.status === 'active')) { refuse(r, `The app already has the lease that follows this one: ${tenantName(ahead.tenant_id)}, from ${say(ahead.start_date)}. This one is history and is not added.`); continue }
    const begin = maxDate(cut, from)
    const bills = begin <= to
    const rent = bills ? settle(to, begin) : base === null && !nowStep ? { problem: 'No monthly rent in the files.' } as const : { segs: [], warnings: [] }
    if ('problem' in rent) { r.disputes = [...r.disputes]; if (g.unsettled) continue; refuse(r, rent.problem); if (r.disputes.some((x) => x.column === 'rent_source' && x.options.length)) { r.status = 'new'; r.ask = true } continue }
    const segs = bills ? rent.segs : []
    r.warnings.push(...rent.warnings)
    r.fields.splice(2, 0, { field: 'rent', label: bills ? `Rent from ${say(begin)}` : 'Rent', app: null, file: segs.length ? saySegs(segs) : base !== null ? usd(base) : usd(nowStep?.cents ?? 0), status: 'new', use: 'file', blocked: null, note: null },
      ...(extras ? [{ field: 'extras', label: 'Charges on top of rent', app: null, file: sayExtras(extras), status: 'new' as const, use: 'file' as const, blocked: null, note: null }] : []))
    if (from < begin && bills) r.notes.push(`Billing starts ${say(begin)}. Nothing earlier is billed.`)
    if (!bills) r.notes.push(term.ended ? `It ended ${say(to)}. It is kept as history: nothing is billed, and it does not hold the unit.` : to < today ? 'Past its end date, so the app will list it and not bill it until someone sets the terms.' : `It ends ${say(to)}, before the first bill a load can change, so nothing is billed.`)
    const later = !term.ended && onIt.some((o) => o.status === 'active')
    const status = term.ended ? 'expired' : from > today || later ? 'pending' : 'active'
    if (later) r.notes.push('The unit’s earlier lease has ended but is still open. The next billing run closes it and starts this one.')
    if (g.unsettled) { r.loads = picks.length === 0 && decided(g).load === true; if (!r.loads) continue } else if (!agreed(r, g, term.over && !term.ended ? [`The files call this lease ended, but it runs to ${say(to)}. If the tenant left, put the day it ended in the end column. Add it as it is only if it still runs: it would bill.`] : [])) continue
    const today0 = segs[0]?.cents ?? base ?? 0
    const cam = extras?.find((e) => e.type === 'cam_estimate')?.cents ?? 0
    const unknownType = rentType === null
    if (unknownType) r.notes.push('The lease type is not known, so the lease is left out of common cost reconciliation until someone sets it.')
    const id = w.insert('leases', {
      tenant_id: tenant.id, unit_id: unit.id, status, start_date: from, end_date: to, rent_type: rentType ?? 'nnn', base_rent_monthly: (base ?? nowStep?.cents ?? today0) / 100, cam_estimate_monthly: cam / 100,
      security_deposit: (num(cells.deposit) ?? 0) / 100, proportionate_share_pct: share || null, notes: statusText && !/^(active|future)$/i.test(statusText) ? `Company data: ${statusText.replace(/_/g, ' ')}` : null,
      ...(unknownType ? { cam_reconciled: false, cam_exclusion_reason: 'Lease type not known when it was loaded' } : {}),
    })
    leaseRefs.get(compact(String(cells.lease_key)))!.id = id
    placed.set(g, { table: 'leases', id })
    if (bills) insertNewLeaseCharges(w, id, segs, extras ?? [], begin, to); else neverBills(w, id, to, base ?? nowStep?.cents ?? 0)
    const stuck = unbillableMonth(w.after, id, cut)
    if (stuck) stuckLeases.set(g.key, stuck)
    if (!isOpenEnd(to) && !term.ended) {
      w.insert('renewals', { lease_id: id, expiration_date: to, status: 'tracking' })
      w.insert('lease_critical_dates', { lease_id: id, provision_id: null, critical_date: to, kind: 'expiration', description: 'Lease expiration', source: 'derived' })
    }
    stepDates(w, id, segs.slice(1), today)
    w.insert('lease_move_events', { lease_id: id, event_type: 'move_in', effective_date: from, from_unit_id: null, to_unit_id: unit.id, notes: 'Loaded from company data' })
    if (term.ended) w.insert('lease_move_events', { lease_id: id, event_type: 'move_out', effective_date: to, from_unit_id: unit.id, to_unit_id: null, notes: 'Loaded from company data' })
    if (status === 'active' && w.after.units.find((u) => u.id === unit.id)?.status !== 'occupied') w.update('units', unit.id, { status: 'occupied' })
    if (late) provision(id, 'late_fee', late)
    if (due) provision(id, 'other', due)
    if (signed) provision(id, 'other', signed)
    if (monthly) provision(id, 'holdover', monthly)
    w.log('leases', id, 'added', Object.fromEntries(r.fields.map((f) => [f.field, f.file])), r.sources, extraDetails)
  }
  for (const [k, rows] of stepsOf) if (!leaseRefs.has(k)) notes.push(`rent_steps: ${rows.length} row${rows.length === 1 ? '' : 's'} for “${rows[0].cells.lease_key}” match no lease in the files, so they were not used.`)

  const needLease = (r: PlanRecord, key: string): string | null => {
    const at = leaseRefs.get(compact(key))
    if (!at) { refuse(r, `The lease “${key}” is not in leases.csv.`); return null }
    if (!at.id) { r.status = 'cannot_match'; r.can_be_new = false; r.problems.push(`Waits for the lease of ${at.record.title} above.`); return null }
    r.title = `${r.title}: ${at.record.title}`
    r.where = at.record.where
    return at.id
  }

  // ── options ──
  const OPTION: [RegExp, { category: string; date: string; word: string }][] = [
    [/renew|exten/i, { category: 'renewal_option', date: 'option_notice', word: 'Renewal option' }], [/terminat/i, { category: 'termination', date: 'termination_notice', word: 'Termination option' }],
    [/rofr|rofo|refusal|offer/i, { category: 'rofr_rofo', date: 'option_notice', word: 'Right of first refusal' }], [/purchase|buy/i, { category: 'other', date: 'other', word: 'Purchase option' }],
  ]
  for (const g of options) {
    const kind = OPTION.find(([re]) => re.test(String(g.cells.kind ?? '')))?.[1]
    const r = start(g, kind?.word ?? String(g.cells.kind ?? 'Option'), '')
    if (g.errors.length) { r.status = 'refused'; continue }
    if (!kind) { refuse(r, 'The kind must be renewal, termination, purchase or rofr.'); continue }
    const id = needLease(r, String(g.cells.lease_key))
    if (!id) continue
    const terms = str(g.cells.terms)
    const summary = terms ? (kind.category === 'other' || kind.category === 'rofr_rofo' ? `${kind.word}: ${terms}` : terms) : kind.word
    const by = str(g.cells.notice_by)
    const here = w.after.provisions.filter((p) => p.lease_id === id && p.category === kind.category && (kind.category !== 'other' || /^purchase option/i.test(p.summary)) && !claimed.has(`option:${p.id}`))
    const exact = here.filter((p) => compact(p.summary) === compact(summary))
    const dated = exact.length ? exact : here.filter((p) => by !== null && p.notice_deadline === by)
    const m = resolve(r, g, dated.slice(0, 1), dated.length ? [] : here.filter((p) => state.provisions.some((x) => x.id === p.id)), (p) => `${p.summary}${p.notice_deadline ? `, notice by ${say(p.notice_deadline)}` : ''}`, `The app already has ${kind.word === 'Renewal option' ? 'a renewal option' : 'one like this'} on the lease. Is it the same one?`)
    const specs: Spec[] = [{ field: 'summary', label: 'Terms', file: summary, app: m.hit?.summary ?? null }, { field: 'notice_deadline', label: 'Notice by', file: by, app: m.hit?.notice_deadline ?? null, ...day }]
    const dateRow = (pid: string, text: string, on: string) => ({ lease_id: id, provision_id: pid, critical_date: on, kind: kind.date, description: `Notice deadline: ${text}`, source: 'manual' })
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      const take = compare(r, g, specs)
      w.update('lease_provisions', m.hit.id, take)
      if (r.loads) {
        const text = String(take.summary ?? m.hit.summary)
        const on = str((take.notice_deadline ?? m.hit.notice_deadline) as Value)
        const old = state.criticalDates.find((x) => x.provision_id === m.hit!.id)
        if (on && old) w.update('lease_critical_dates', old.id, { critical_date: on, description: `Notice deadline: ${text}` }); else if (on) w.insert('lease_critical_dates', dateRow(m.hit.id, text, on))
        w.log('lease_provisions', m.hit.id, 'changed', take, g.sources)
      }
    } else if (m.fresh) {
      fresh(r, specs)
      if (!agreed(r, g)) continue
      const pid = w.insert('lease_provisions', { lease_id: id, category: kind.category, summary, verbatim_excerpt: g.sources[0].quote, notice_deadline: by, source: 'manual' })
      claimed.set(`option:${pid}`, r.title)
      if (by) w.insert('lease_critical_dates', dateRow(pid, summary, by))
      w.log('lease_provisions', pid, 'added', { summary, notice_deadline: by }, g.sources)
    }
  }

  // ── amendments ──
  for (const g of amendments) {
    const n = str(g.cells.number)
    const r = start(g, n ? (/^\d+$/.test(n) ? `Amendment ${n}` : n) : 'Amendment', '')
    const title = r.title
    if (g.errors.length) { r.status = 'refused'; continue }
    const id = needLease(r, String(g.cells.lease_key))
    if (!id) continue
    const signed = str(g.cells.signed_on)
    const what = str(g.cells.what_changed)
    const here = state.amendments.filter((a) => a.lease_id === id && !claimed.has(`amendment:${a.id}`))
    const numbered = here.filter((a) => n !== null && (compact(String(a.changes?.number ?? '')) === compact(n) || compact(a.description) === compact(title)))
    const exact = numbered.length ? numbered : here.filter((a) => signed !== null && a.effective_date === signed)
    const m = resolve(r, g, exact.slice(0, 1), [], (a) => `${a.description}, ${say(a.effective_date)}`, '')
    const specs: Spec[] = [{ field: 'effective_date', label: 'Signed', file: signed, app: m.hit?.effective_date ?? null, ...day, same: (a, b) => a === b }, { field: 'what_changed', label: 'What changed', file: what, app: str((m.hit?.changes?.what_changed ?? null) as Value), note: 'Seen only by you. The tenant portal shows the amendment’s name and date.' }]
    if (!signed && !m.hit) {
      // The app's amendments need a full date, and the tenant portal lists them. Without one it is kept among the lease's terms.
      const summary = `${title}, ${g.words.signed_on ? `signed ${g.words.signed_on}` : 'signing date not found'}: ${what ?? 'what changed was not found'}`
      const kept = w.after.provisions.find((p) => p.lease_id === id && p.category === 'other' && (p.summary === summary || p.summary.startsWith(`${title}, sign`)) && !claimed.has(`note:${p.id}`))
      r.notes.push('With no full signing date it is kept under the lease’s rights and rules, not in its list of amendments.')
      if (kept) {
        claimed.set(`note:${kept.id}`, title)
        const take = compare(r, g, [{ field: 'summary', label: 'Amendment', file: summary, app: kept.summary }])
        w.update('lease_provisions', kept.id, take)
        if (r.loads) w.log('lease_provisions', kept.id, 'changed', take, g.sources)
        continue
      }
      fresh(r, [{ field: 'summary', label: 'Amendment', file: summary, app: null }])
      if (!agreed(r, g)) continue
      const pid = w.insert('lease_provisions', { lease_id: id, category: 'other', summary, verbatim_excerpt: g.sources[0].quote, notice_deadline: null, source: 'manual' })
      claimed.set(`note:${pid}`, title)
      w.log('lease_provisions', pid, 'added', { summary }, g.sources, g.words)
      continue
    }
    r.notes.push('Recorded only. Amounts and dates change through the lease row, not from here.')
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      const take = compare(r, g, specs)
      const row: Row = {}
      if (take.effective_date) row.effective_date = take.effective_date
      if (take.what_changed) row.changes = { ...(m.hit.changes ?? {}), number: n, what_changed: what }
      w.update('lease_amendments', m.hit.id, row)
      if (r.loads) w.log('lease_amendments', m.hit.id, 'changed', take, g.sources)
    } else if (m.fresh) {
      fresh(r, specs)
      if (!agreed(r, g)) continue
      const aid = w.insert('lease_amendments', { lease_id: id, effective_date: signed, description: title, changes: { kind: 'company_data', number: n, what_changed: what } })
      w.log('lease_amendments', aid, 'added', { signed_on: signed, what_changed: what }, g.sources)
    }
  }

  // ── vendors ──
  const vendorKeys = state.vendors.map((x) => ({ x, k: nameKey(x.name) }))
  const sureVendors = new Set<string>()
  for (const g of vendors) for (const e of vendorKeys) if (sameName(e.k, nameKey(String(g.cells.vendor ?? '')))) sureVendors.add(e.x.id)
  const freshVendors: { title: string; k: NameKey }[] = []
  for (const g of vendors) {
    const name = String(g.cells.vendor ?? '')
    const k = nameKey(name)
    const r = start(g, name || `${g.sources[0].file} row ${g.sources[0].row}`, str(g.cells.trade) ?? 'Vendor')
    const m = resolve(r, g, vendorKeys.filter((e) => sameName(e.k, k)).map((e) => e.x), claimNear('vendor', vendorKeys.filter((e) => !sureVendors.has(e.x.id) && nearName(e.k, k)).map((e) => e.x)), (x) => x.name, 'The app has a vendor with a similar name. Is it this one?')
    const usedAt = [...new Map(g.rows.map((x) => str(x.cells.used_at)).filter((x): x is string => !!x).map((x) => [compact(x), x])).values()].join('; ') || null
    // Used at different properties is not a disagreement.
    r.disputes = r.disputes.filter((x) => x.column !== 'used_at')
    const specs = (v: (typeof state.vendors)[number] | null): Spec[] => [
      { field: 'name', label: 'Name', file: name, app: v?.name ?? null }, { field: 'trade', label: 'Trade', file: str(g.cells.trade), app: v?.trade ?? null },
      { field: 'email', label: 'Email', file: str(g.cells.email), app: v?.email ?? null, same: (a, b) => String(a).toLowerCase() === String(b).toLowerCase() },
      { field: 'phone', label: 'Phone', file: str(g.cells.phone), app: v?.phone ?? null, same: (a, b) => digits(String(a)) === digits(String(b)) },
      { field: 'address', label: 'Address', file: str(g.cells.address), app: v?.address ?? null, same: (a, b) => placeKey(String(a)) === placeKey(String(b)) },
      ...(otherEmails(g) ? [emailNote(otherEmails(g)!, v?.notes ?? null)] : []),
    ]
    if (m.hit) {
      if (!claim(r, m.hit.id)) continue
      placed.set(g, { table: 'vendors', id: m.hit.id })
      const take = compare(r, g, specs(m.hit))
      w.update('vendors', m.hit.id, withEmailNote(take, m.hit.notes))
      if (r.loads) w.log('vendors', m.hit.id, 'changed', take, g.sources, usedAt ? { used_at: usedAt } : {})
    } else if (m.fresh) {
      const s = specs(null)
      fresh(r, [...s, { field: 'notes', label: 'Used at', file: usedAt, app: null }])
      const twin = freshVendors.find((f) => nearName(f.k, k))
      freshVendors.push({ title: name, k })
      if (!agreed(r, g, twin ? [`“${twin.title}” in the same files looks like this vendor. Add both only if they are two.`] : [])) continue
      const row = withEmailNote({ ...Object.fromEntries(s.map((x) => [x.field, x.file])) }, usedAt ? `Used at: ${usedAt}` : null)
      const id = w.insert('vendors', { notes: usedAt ? `Used at: ${usedAt}` : null, ...row })
      placed.set(g, { table: 'vendors', id })
      w.log('vendors', id, 'added', row, g.sources)
    }
  }

  // ── loans, insurance, property tax: records only ──
  type Holder = { property_id: string | null; entity_id: string | null; several: string[] }
  const namesOf = (g: Group) => [...new Map(String(g.cells.property ?? '').split(';').map((x) => x.trim()).filter(Boolean).map((x) => [placeKey(x), x])).values()]
  /** The properties and company a record names. Null: it was refused or waits. */
  const holder = (r: PlanRecord, g: Group): Holder | null => {
    const [names, co] = [namesOf(g), companyRef(str(g.cells.company))]
    const ids: string[] = []
    for (const p of names) { const id = needProperty(r, p); if (!id) return null; if (!ids.includes(id)) ids.push(id) }
    if (!ids.length && !co) { refuse(r, 'It names no property and no company.'); return null }
    if (!ids.length && !co!.id) { if (co!.record) { r.status = 'cannot_match'; r.can_be_new = false; r.problems.push(`Waits for the company ${co!.label} above.`) } else refuse(r, `The company “${co!.label}” is not in the files and not in the app.`); return null }
    if (co && !co.id) r.notes.push(`${co.label} is not in the app’s books, so only the property is linked.`)
    if (ids.length > 1) r.notes.push(`One record shown on ${ids.length} properties. Its amounts are held once.`)
    return { property_id: ids.length === 1 ? ids[0] : null, entity_id: co?.id ?? null, several: ids.length > 1 ? ids.sort() : [] }
  }
  type LinkKey = 'loan_id' | 'policy_id' | 'tax_bill_id'
  const LINK: Partial<Record<RecordKind, LinkKey>> = { loan: 'loan_id', policy: 'policy_id', tax_bill: 'tax_bill_id' }
  const linked = (key: LinkKey, id: string) => w.after.links.filter((x) => x[key] === id).map((x) => x.property_id)
  const homes = (h: Holder) => (h.several.length ? h.several : h.property_id ? [h.property_id] : [])
  const homesOf = (kind: RecordKind, x: { id: string; property_id: string | null }) => (x.property_id ? [x.property_id] : linked(LINK[kind]!, x.id))
  const placeholder = (h: Holder): Row => ({ property_id: h.property_id, entity_id: h.entity_id, covers_several: h.several.length > 0 })
  const placeText = (g: Group) => str(g.cells.property) ?? str(g.cells.company) ?? ''
  type Held = { id: string; property_id: string | null; entity_id?: string | null }
  const together = (kind: RecordKind, x: Held, h: Holder) => { const [a, b] = [homesOf(kind, x).sort(), homes(h)]; return b.length ? a.join() === b.join() : a.length === 0 && x.entity_id === h.entity_id }
  /** Not the same properties, but some of them: the same paper may have been read twice. */
  const touches = (kind: RecordKind, x: Held, h: Holder) => !together(kind, x, h) && homesOf(kind, x).some((p) => homes(h).includes(p))
  const KIND_WORD: Partial<Record<RecordKind, string>> = { loan: 'loan', policy: 'policy', tax_bill: 'tax bill' }
  function plain<T extends { id: string }>(g: Group, r: PlanRecord, table: string, exact: T[], near: T[], label: (x: T) => string, ask: string, specs: (x: T | null) => Spec[], fixed: Row, h: Holder, again?: T) {
    const inWords = Object.entries(g.words).map(([k, v]) => `${columnLabel(k)}: ${v}`).join('; ') || null
    const m = resolve(r, g, exact, near, label, ask)
    if (m.hit) {
      if (!claim(r, m.hit.id)) return
      const take = compare(r, g, specs(m.hit))
      w.update(table, m.hit.id, take)
      if (r.loads) w.log(table, m.hit.id, 'changed', take, g.sources, g.words)
    } else if (m.fresh) {
      const s = specs(null)
      fresh(r, s)
      if (!agreed(r, g, again ? [`The same ${KIND_WORD[r.kind]} is already on another property (${label(again)}). If it is one that covers both, name both in one row, with a semicolon between them. Add it here only if there are two.`] : [])) return
      const row = { ...fixed, notes: inWords ? `In the papers: ${inWords}` : null, ...Object.fromEntries(s.map((x) => [x.field, x.file])) }
      const id = w.insert(table, row)
      claimed.set(`${r.kind}:${id}`, r.title)
      for (const p of h.several) w.insert('property_record_links', { [LINK[r.kind]!]: id, property_id: p })
      w.log(table, id, 'added', row, g.sources, g.words)
    }
  }
  const reversed = (r: PlanRecord, a: Value, b: Value, what: string) => { if (a !== null && b !== null && String(b) < String(a)) { refuse(r, what); return true } return false }
  for (const g of loans) {
    const cells = g.cells
    const lender = String(cells.lender ?? '')
    const r = start(g, lender || 'Loan', placeText(g))
    if (g.errors.length) { r.status = 'refused'; continue }
    if (reversed(r, cells.start, cells.maturity, 'The loan matures before it starts.')) continue
    const h = holder(r, g)
    if (!h) continue
    const free = w.after.loans.filter((x) => !claimed.has(`loan:${x.id}`) || !state.loans.some((o) => o.id === x.id))
    const here = free.filter((x) => together('loan', x, h) && !claimed.has(`loan:${x.id}`))
    const same = here.filter((x) => sameName(nameKey(x.lender), nameKey(lender)))
    const agree = (x: (typeof same)[number]) => (cells.start === null || x.start_date === null || x.start_date === cells.start) && (cells.original_amount === null || x.original_cents === null || Number(x.original_cents) === cells.original_amount) && (cells.start !== null && x.start_date !== null || cells.original_amount !== null && x.original_cents !== null)
    const exact = same.filter(agree)
    plain(g, r, 'property_loans', exact.length ? exact : [], exact.length ? [] : [...same, ...free.filter((x) => touches('loan', x, h) && sameName(nameKey(x.lender), nameKey(lender)) && agree(x))], (x) => `${x.lender}${x.original_cents ? `, ${usd(Number(x.original_cents))}` : ''}${x.start_date ? `, from ${say(x.start_date)}` : ''}`, 'The app has a loan from this lender here. Is it the same loan?', (x) => [
      { field: 'lender', label: 'Lender', file: lender, app: x?.lender ?? null }, { field: 'kind', label: 'Kind', file: str(cells.kind), app: x?.kind ?? null },
      { field: 'original_cents', label: 'Original amount', file: num(cells.original_amount), app: cash(x?.original_cents ?? null), ...money },
      { field: 'rate_pct', label: 'Rate', file: num(cells.rate), app: cash(x?.rate_pct ?? null), show: (v) => `${Number(v)}%`, same: (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6 },
      { field: 'start_date', label: 'Start', file: cells.start, app: x?.start_date ?? null, ...day }, { field: 'maturity_date', label: 'Matures', file: cells.maturity, app: x?.maturity_date ?? null, ...day },
      { field: 'payment_cents', label: 'Payment', file: num(cells.payment), app: cash(x?.payment_cents ?? null), ...money }, { field: 'prepayment', label: 'Prepayment', file: str(cells.prepayment), app: x?.prepayment ?? null },
      { field: 'balance_cents', label: 'Balance', file: num(cells.balance), app: cash(x?.balance_cents ?? null), ...money, note: 'For reference. The books are not changed.' }, { field: 'balance_on', label: 'Balance as of', file: cells.balance_on, app: x?.balance_on ?? null, ...day },
    ], placeholder(h), h, w.after.loans.find((x) => !homesOf('loan', x).some((p) => homes(h).includes(p)) && homesOf('loan', x).length > 0 && sameName(nameKey(x.lender), nameKey(lender)) && agree(x)))
  }
  for (const g of policies) {
    const cells = g.cells
    const carrier = String(cells.carrier ?? '')
    const r = start(g, [carrier || 'Policy', str(cells.kind)].filter(Boolean).join(', '), placeText(g))
    if (g.errors.length) { r.status = 'refused'; continue }
    if (reversed(r, cells.starts, cells.ends, 'The policy ends before it starts.')) continue
    const h = holder(r, g)
    if (!h) continue
    const alike = w.after.policies.filter((x) => sameName(nameKey(x.carrier), nameKey(carrier)) && (x.kind === null || cells.kind === null || compact(x.kind) === compact(String(cells.kind))))
    const here = alike.filter((x) => together('policy', x, h) && !claimed.has(`policy:${x.id}`))
    const number = (x: (typeof here)[number]) => cells.policy_last4 === null || x.policy_last4 === null || x.policy_last4.toLowerCase() === String(cells.policy_last4).toLowerCase()
    const exact = here.filter((x) => number(x) && x.starts_on === cells.starts && (cells.starts !== null || x.ends_on === cells.ends))
    // Another year of the same policy is another policy; the same year with something else different is a question.
    const near = here.filter((x) => !exact.includes(x) && (x.starts_on === null || cells.starts === null || x.starts_on === cells.starts || (x.ends_on !== null && x.ends_on > String(cells.starts) && cells.ends !== null && x.starts_on < String(cells.ends))))
    // On another property: two of number, start and premium agree, and none of them differs.
    const twinPolicy = (x: (typeof here)[number]) => number(x) && [[cells.policy_last4, x.policy_last4], [cells.starts, x.starts_on], [cells.premium, x.premium_cents]].every(([a, b]) => a === null || b === null || compact(String(a)) === compact(String(b)))
      && [[cells.policy_last4, x.policy_last4], [cells.starts, x.starts_on], [cells.premium, x.premium_cents]].filter(([a, b]) => a !== null && b !== null).length > 1
    const again = alike.filter((x) => touches('policy', x, h) && number(x) && x.starts_on === cells.starts)
    plain(g, r, 'property_insurance_policies', exact, exact.length ? [] : [...near, ...again], (x) => [x.carrier, x.kind, x.policy_last4 ? `ending ${x.policy_last4}` : null, x.starts_on ? `from ${say(x.starts_on)}` : null].filter(Boolean).join(', '), 'The app has a policy from this carrier for the same time. Is it the same one?', (x) => [
      { field: 'carrier', label: 'Carrier', file: carrier, app: x?.carrier ?? null }, { field: 'kind', label: 'Kind', file: str(cells.kind), app: x?.kind ?? null }, { field: 'policy_last4', label: 'Policy ending', file: str(cells.policy_last4), app: x?.policy_last4 ?? null },
      { field: 'starts_on', label: 'Starts', file: cells.starts, app: x?.starts_on ?? null, ...day }, { field: 'ends_on', label: 'Ends', file: cells.ends, app: x?.ends_on ?? null, ...day },
      { field: 'premium_cents', label: 'Premium', file: num(cells.premium), app: cash(x?.premium_cents ?? null), ...money }, { field: 'limits_note', label: 'Limits', file: str(cells.limits), app: x?.limits_note ?? null }, { field: 'deductible_note', label: 'Deductible', file: str(cells.deductible), app: x?.deductible_note ?? null },
    ], placeholder(h), h, alike.find((x) => !homesOf('policy', x).some((p) => homes(h).includes(p)) && homesOf('policy', x).length > 0 && twinPolicy(x)))
  }
  const taxRowsPer = new Map<string, number>()
  const taxYear = (g: Group) => [namesOf(g).map(placeKey).sort().join('+'), compact(String(g.cells.parcel ?? '')), g.cells.year].join('|')
  for (const g of taxes) taxRowsPer.set(taxYear(g), (taxRowsPer.get(taxYear(g)) ?? 0) + 1)
  for (const g of taxes) {
    const cells = g.cells
    const r = start(g, `${cells.year ?? ''} property tax${cells.parcel ? `, parcel ${cells.parcel}` : ''}`, placeText(g))
    if (g.errors.length) { r.status = 'refused'; continue }
    if (Number(cells.year) < 1950 || Number(cells.year) > 2100) { refuse(r, 'The year is not one from 1950 to 2100.'); continue }
    const h = holder(r, g)
    if (!h) continue
    const bills = w.after.taxBills.filter((x) => x.tax_year === cells.year && compact(x.parcel ?? '') === compact(String(cells.parcel ?? '')))
    const here = bills.filter((x) => together('tax_bill', x, h) && !claimed.has(`tax_bill:${x.id}`))
    const again = bills.filter((x) => touches('tax_bill', x, h) && x.due_on === cells.due_on)
    const onDay = here.filter((x) => x.due_on === cells.due_on)
    const only = here.length === 1 && taxRowsPer.get(taxYear(g)) === 1 && (here[0].due_on === null || cells.due_on === null)
    plain(g, r, 'property_tax_bills', onDay.length ? onDay : only ? here : [], onDay.length || only ? [] : [...here, ...again], (x) => `${x.tax_year}${x.due_on ? `, due ${say(x.due_on)}` : ''}${x.tax_cents ? `, ${usd(Number(x.tax_cents))}` : ''}`, 'The app has a bill for this parcel and year with another due date. Is it the same one, or another installment?', (x) => [
      { field: 'parcel', label: 'Parcel', file: str(cells.parcel), app: x?.parcel ?? null }, { field: 'assessed_cents', label: 'Assessed value', file: num(cells.assessed_value), app: cash(x?.assessed_cents ?? null), ...money },
      { field: 'tax_cents', label: 'Tax', file: num(cells.tax), app: cash(x?.tax_cents ?? null), ...money }, { field: 'due_on', label: 'Due', file: cells.due_on, app: x?.due_on ?? null, ...day },
    ], { property_id: h.property_id, covers_several: h.several.length > 0, tax_year: cells.year }, h, cells.parcel !== null ? bills.find((x) => !homesOf('tax_bill', x).some((p) => homes(h).includes(p)) && x.due_on === cells.due_on) : undefined)
  }

  // Questions for the owner stay on the record they are about, until someone confirms the figure used.
  for (const r of records) {
    const g = [...placed.keys()].find((x) => x.key === r.key)
    const at = g && placed.get(g)
    for (const q of r.settled) {
      if (q.question === null) continue
      const held = at && state.questions.find((x) => x.record_table === at.table && x.record_id === at.id && x.conflict_key === q.key)
      if (held) { q.state = held.confirmed_at ? 'confirmed' : 'open'; q.options = []; continue }
      // Where the app keeps its own figure, that is the one in use, and picking the paper's has confirmed nothing.
      const kept = q.column === null ? undefined : r.fields.find((f) => f.field === (FIELD[q.column!] ?? q.column) && f.status === 'different' && f.use === 'keep')
      if (kept) q.used = `${kept.app ?? 'nothing'} (already in the app)`
      const answered = q.state === 'confirmed' && !kept
      if (!answered) q.state = 'open'
      if (!at || r.status === 'refused' || w.after.questions.some((x) => x.record_table === at.table && x.record_id === at.id && x.conflict_key === q.key)) continue
      w.insert('record_questions', {
        record_table: at.table, record_id: at.id, conflict_key: q.key, field: q.column, label: q.label, question: q.question, value_used: q.used, choices: q.values, why_used: q.why, money_at_stake: q.stake, key_date: q.key_date,
        ...(answered ? { confirmed_at: 'now', confirmed_by: BY, answer: `Chosen when loaded: ${q.used}` } : {}),
      })
    }
  }

  // Papers that disagree about something not billed: shown, and the app's value or a blank stands until someone picks.
  for (const r of records) if (r.disputes.some((x) => x.picked === null) && !r.ask && r.status !== 'refused') r.notes.push('The papers disagree on something here. Until you choose, a figure they disagree on is not used, or is the first paper’s.')

  // ── what the next bill becomes ──
  const [ny, nm] = next.split('-').map(Number)
  const [ty, tm] = today.split('-').map(Number)
  const [b1, a1, b0, a0] = [billsFor(state, ny, nm), billsFor(w.after, ny, nm), billsFor(state, ty, tm), billsFor(w.after, ty, tm)]
  const none: Bill = { cents: 0, lines: [], why: null }
  const shown = new Set<string>()
  for (const [k, ref] of leaseRefs) {
    if (!ref.id) continue
    shown.add(ref.id)
    void k
    const [before, after, was, is] = [b1.get(ref.id) ?? none, a1.get(ref.id) ?? none, b0.get(ref.id) ?? none, a0.get(ref.id) ?? none]
    ref.record.bill = { month: next, before: before.cents, after: after.cents, lines: after.lines, why: after.cents === 0 ? after.why : null, this_month: was.cents === is.cents ? null : { month: today.slice(0, 7), before: was.cents, after: is.cents } }
  }
  // A lease that ends has its own note.
  for (const l of state.leases) if (l.autopay_enabled && w.after.leases.find((x) => x.id === l.id)?.status !== 'expired') for (const ref of leaseRefs.values()) if (ref.id === l.id && ref.record.bill!.before !== ref.record.bill!.after) ref.record.notes.push('This tenant pays by autopay, so the next automatic draw follows the new bill. Tell them first.')
  const labelLease = (l: Lease) => { const u = w.after.units.find((x) => x.id === l.unit_id); return `${tenantName(l.tenant_id)}, unit ${u?.suite ?? '?'}, ${w.after.properties.find((p) => p.id === u?.property_id)?.name ?? ''}` }
  const other = w.after.leases.filter((l) => !shown.has(l.id) && (b1.get(l.id)?.cents ?? 0) !== (a1.get(l.id)?.cents ?? 0)).map((l) => ({ label: labelLease(l), before: b1.get(l.id)?.cents ?? 0, after: a1.get(l.id)?.cents ?? 0 }))
  const sum = (m: Map<string, Bill>) => [...m.values()].reduce((n, x) => n + x.cents, 0)

  // ── in the app, not in the files ──
  const seenIds = (kind: RecordKind) => new Set([...claimed.keys()].filter((k) => k.startsWith(`${kind}:`)).map((k) => k.slice(kind.length + 1)))
  const [seenP, seenU] = [seenIds('property'), seenIds('unit')]
  const not_in_files: Plan['not_in_files'] = []
  if (properties.length) for (const p of state.properties) if (!seenP.has(p.id)) not_in_files.push({ kind: 'property', label: p.name })
  if (units.length) for (const u of state.units) if (seenP.has(u.property_id) && !seenU.has(u.id)) not_in_files.push({ kind: 'unit', label: `${u.suite}, ${state.properties.find((p) => p.id === u.property_id)?.name}` })
  if (leases.length) for (const l of state.leases) if ((l.status === 'active' || l.status === 'pending') && !matchedLeases.has(l.id) && seenP.has(state.units.find((u) => u.id === l.unit_id)?.property_id ?? '')) not_in_files.push({ kind: 'lease', label: labelLease(l) })

  const counts = { new: 0, same: 0, different: 0, cannot_match: 0, refused: 0, loads: 0 }
  for (const r of records) { counts[r.status]++; if (r.loads) counts.loads++ }
  counts.refused += parsed.refused.length
  return {
    today, next_bill_month: next, records, blocking: parsed.blocking, refused: parsed.refused, files: parsed.files, notes, loose_conflicts: loose, not_in_files,
    totals: { before: sum(b1), after: sum(a1), changed: [...new Set([...b1.keys(), ...a1.keys()])].filter((id) => (b1.get(id)?.cents ?? 0) !== (a1.get(id)?.cents ?? 0)).length }, other_effects: other, counts, ops: w.ops, items: w.items,
  }
}

export function nextMonth(today: string): string {
  const [y, m] = today.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

/** Reminders for rent steps still to come, as approving a lease writes them. Ones already there are left. */
function stepDates(w: Writer, leaseId: string, segs: Seg[], today: string): void {
  for (const s of segs) {
    if (s.from <= today || w.after.criticalDates.some((d) => d.lease_id === leaseId && d.kind === 'rent_step' && d.critical_date === s.from)) continue
    w.insert('lease_critical_dates', { lease_id: leaseId, provision_id: null, critical_date: s.from, kind: 'rent_step', description: `Base rent steps to $${(s.cents / 100).toFixed(2)}/mo`, source: 'derived' })
  }
}
