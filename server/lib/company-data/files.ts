// Company data files: which files and columns are known, how each cell is read, and what is refused outright.
// PURE: no I/O. FINANCIAL-DECISION CODE (refute-gated): the rent, charges and dates read here reach billing.
import { parseCsv } from '../gl-opening-balance'
import { containsConfidentialTerm } from '../confidentiality'
import { isRealIsoDate } from '../gl'

export type CellType = 'text' | 'date' | 'money' | 'number' | 'int' | 'percent' | 'email' | 'last4' | 'yesno' | 'parcel'
export const FILE_KINDS = ['companies', 'properties', 'units', 'tenants', 'leases', 'rent_steps', 'options', 'amendments', 'vendors', 'loans', 'insurance', 'property_tax', 'conflicts'] as const
export type FileKind = (typeof FILE_KINDS)[number]

const t = 'text' as const
/** Columns by file. The first ones listed in REQUIRED must be in the header. */
export const COLUMNS: Record<FileKind, Record<string, CellType>> = {
  companies: { company: t, state: t, type: t, basis: t, members_note: t, active: 'yesno' },
  properties: { property: t, company: t, address: t, city: t, state: t, zip: t, kind: t, building_sf: 'number', year_built: 'int', parcel: 'parcel', manager: t, bought_on: 'date', sold_on: 'date', status: t },
  units: { property: t, unit: t, sf: 'number', use: t, status: t },
  tenants: { tenant: t, legal_name: t, contact: t, email: 'email', phone: t, billing_address: t },
  leases: {
    lease_key: t, property: t, unit: t, tenant: t, signed_on: 'date', start: 'date', end: 'date', base_rent_monthly: 'money', cam_monthly: 'money', tax_monthly: 'money',
    insurance_monthly: 'money', other_monthly: 'money', lease_type: t, pro_rata_pct: 'percent', deposit: 'money', late_fee: t, late_fee_grace_days: 'int', due_day: 'int', status: t, guarantor: t,
  },
  rent_steps: { lease_key: t, from: 'date', to: 'date', base_rent_monthly: 'money' },
  options: { lease_key: t, kind: t, notice_by: 'date', terms: t },
  amendments: { lease_key: t, number: t, signed_on: 'date', what_changed: t },
  vendors: { vendor: t, trade: t, email: 'email', phone: t, address: t, used_at: t },
  loans: { company: t, property: t, lender: t, original_amount: 'money', rate: 'percent', start: 'date', maturity: 'date', payment: 'money', kind: t, prepayment: t, balance: 'money', balance_on: 'date' },
  insurance: { company: t, property: t, carrier: t, policy_last4: 'last4', kind: t, starts: 'date', ends: 'date', premium: 'money', limits: t, deductible: t },
  property_tax: { property: t, parcel: 'parcel', year: 'int', assessed_value: 'money', tax: 'money', due_on: 'date' },
  conflicts: {
    record: t, field: t, value_a: t, source_a: t, value_b: t, source_b: t, note: t,
    // The combined list also says what was used, why, and what only the owner can answer.
    rank: t, value_used: t, why_used: t, changes: t, money_at_stake: t, key_date: t, owner_must_answer: t, question: t, property: t, unit: t, tenant: t, also_listed_by: t, id: t,
  },
}
export const SOURCE_COLUMNS = ['source_uri', 'source_name', 'source_place', 'quote', 'confidence'] as const
const REQUIRED: Record<FileKind, string[]> = {
  companies: ['company'], properties: ['property'], units: ['property', 'unit'], tenants: ['tenant'], leases: ['lease_key', 'property', 'unit', 'tenant', 'start', 'end', 'base_rent_monthly'],
  rent_steps: ['lease_key', 'from', 'base_rent_monthly'], options: ['lease_key', 'kind'], amendments: ['lease_key'], vendors: ['vendor'],
  loans: ['lender'], insurance: ['carrier'], property_tax: ['property', 'year'], conflicts: ['record', 'field'],
}
/** Identify the row: without them there is nothing to match on. */
const KEY_CELLS: Record<FileKind, string[]> = {
  companies: ['company'], properties: ['property'], units: ['property', 'unit'], tenants: ['tenant'], leases: ['lease_key', 'property', 'unit', 'tenant'], rent_steps: ['lease_key', 'from', 'base_rent_monthly'],
  options: ['lease_key', 'kind'], amendments: ['lease_key'], vendors: ['vendor'], loans: ['lender'], insurance: ['carrier'], property_tax: ['property', 'year'], conflicts: ['record'],
}

export const COLUMN_LABELS: Record<string, string> = {
  company: 'company', property: 'property', unit: 'unit', tenant: 'tenant', start: 'start date', end: 'end date', base_rent_monthly: 'monthly rent', cam_monthly: 'CAM', tax_monthly: 'property tax charge',
  insurance_monthly: 'insurance charge', other_monthly: 'other charge', pro_rata_pct: 'share of costs', building_sf: 'building SF', sf: 'SF', from: 'step start', to: 'step end', policy_last4: 'policy number (last 4)',
}
export const columnLabel = (c: string) => COLUMN_LABELS[c] ?? c.replace(/_/g, ' ')

export type Source = { file: string; row: number; uri: string | null; name: string | null; place: string | null; quote: string | null; confidence: string | null }
export type Value = string | number | boolean | null
export type FileRow = {
  kind: FileKind; cells: Record<string, Value>; raw: Record<string, string>; source: Source; errors: string[]
  /** Cells the app cannot use as they are and does not need: kept as the paper's own words. */
  words: Record<string, string>
  notes: string[]
}
/** Dates billing rests on. Any other date may be a year or a month only; it is then kept in words. */
const WHOLE_DATES = new Set(['leases:start', 'leases:end', 'rent_steps:from', 'rent_steps:to'])
const PART_DATE = /^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/
const EMAILS = /[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]+/g
/** Names of papers: often numbered, so only a taxpayer id, a Social Security number or a number said to be an account is taken out of them. */
const PAPER_NAMES = new Set(['source_uri', 'source_name', 'source_place', 'source_a', 'source_b'])
const REMOVED = '[number left out]'
/** A web address writes a space as %20, which would hide a name or a number. Decoded for the checks only. */
function decoded(s: string): string {
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(s); i++) {
    try { s = decodeURIComponent(s) } catch { return s.replace(/%[0-9a-f]{2}/gi, ' ') }
  }
  return s
}
/** A whole date, year first or last. */
const NAME_DATE = /(?<!\d)(?:(?:19|20)\d{2}[-_ .](?:0?[1-9]|1[0-2])[-_ .](?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|1[0-2])[-_ .](?:0?[1-9]|[12]\d|3[01])[-_ .](?:19|20)\d{2})(?!\d)/g
export type InputFile = { name: string; text: string }
export type ParsedFiles = {
  rows: Record<FileKind, FileRow[]>
  /** Nothing loads while one of these stands. */
  blocking: string[]
  /** Rows left out because they hold a number that must not be stored. Their content is never repeated. */
  refused: { file: string; row: number; problem: string }[]
  files: { name: string; kind: FileKind | null; rows: number }[]
  notes: string[]
}

export const MAX_FILES = 60
export const MAX_CHARS = 8_000_000
export const MAX_ROWS = 20_000
const MAX_CELL = 2000

// ── numbers that must never be stored ─────────────────────────────────────────
const EDGE_L = '(?<![\\p{L}\\p{N}-])'
const EDGE_R = '(?![\\p{L}\\p{N}]|-[\\p{L}\\p{N}])'
const DASH = '[-\\u2010-\\u2015\\u2212]'
/** One separator, with or without spaces around it. */
const GAP = `(?:\\s*(?:${DASH}|[._/])\\s*|\\s+)`
const SSN = new RegExp(`${EDGE_L}\\d{3}${GAP}\\d{2}${GAP}\\d{4}${EDGE_R}`, 'u')
const EIN = new RegExp(`${EDGE_L}\\d{2}(?:\\s*${DASH}\\s*|\\s+)\\d{7}${EDGE_R}`, 'u')
const SPACED = /(?<!\d|\d[ .-])\d(?:[ .-]\d){8,}(?![ .-]?\d)/
const NINE = new RegExp(`${EDGE_L}\\d{9}${EDGE_R}`, 'u')
const LONG = new RegExp(`${EDGE_L}\\d(?:[ -]?\\d){11,}${EDGE_R}`, 'u')
const ACCOUNT = /\b(?:acct|account|a\/c|routing|aba|iban|checking|savings|loan (?:no|num|number|id)|loan(?= ?#))\b[^\d\n]{0,25}\d(?:[ -]?\d){5,}/i
/** Written the way only those two are. */
const PERSONAL = new RegExp(`${SSN.source}|${EIN.source}`, 'u')
const TAX_WORD = /\b(?:ssn|social security|ein|tin|fein|taxpayer|tax ?id)\b[^\d\n]{0,25}\d(?:[ -]?\d){6,}/i

/**
 * Why a cell may not be stored, or null. `known` are values the same row states as its parcel number: a parcel
 * number can have the shape of a taxpayer id, so it is allowed where it is one, and in the quote that proves it.
 */
export function forbiddenNumber(text: string, column: string, known: string[] = []): string | null {
  let s = text.normalize('NFKC').replace(/[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g, '')
  // File names join words with underscores, and "account statement 2025-12-31" states a date, not a number.
  if (PAPER_NAMES.has(column)) s = decoded(s).replace(/_/g, ' ').replace(NAME_DATE, ' | ')
  if (TAX_WORD.test(s)) return 'a taxpayer id or Social Security number'
  if (PAPER_NAMES.has(column)) return PERSONAL.test(s) ? 'a taxpayer id or Social Security number' : ACCOUNT.test(s) ? 'a full account number' : null
  if (ACCOUNT.test(s)) return 'a full account number'
  if (column === 'parcel') return null
  // Only a number as long as a taxpayer id needs the exception. A shorter one ("5") would cut every other number apart.
  for (const k of known) if (k.replace(/\D/g, '').length >= 9) s = s.split(k).join(' ')
  // Dates, dollar amounts and phone numbers side by side are not one long number.
  s = s.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' | ').replace(/\$\s?\d[\d,]*(?:\.\d+)?/g, ' | ').replace(/(?<![\d-])(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\d-])/g, ' | ')
  if (SSN.test(s)) return 'a Social Security number'
  if (EIN.test(s) || NINE.test(s) || SPACED.test(s)) return 'a taxpayer id'
  if (LONG.test(s)) return 'a full account or card number'
  return null
}

// ── cells ─
/** One line of plain text: no control characters. */
// eslint-disable-next-line no-control-regex
const tidy = (s: string) => s.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
export function readCell(raw: string, type: CellType): { value: Value } | { problem: string } {
  const s = raw.trim()
  if (s === '') return { value: null }
  if (/^(unreadable|n\/a|unknown|not found)$/i.test(s)) return { value: null }
  if (s.length > MAX_CELL) return { problem: `is longer than ${MAX_CELL} characters` }
  switch (type) {
    case 'text': case 'parcel': return { value: tidy(s) }
    case 'date':
      return isRealIsoDate(s) && s >= '1900-01-01' && s <= '2199-12-31' ? { value: s } : { problem: 'is not a real date written like 2026-01-31' }
    case 'money': {
      if (/^-|^\(.*\)$/.test(s.replace('$', ''))) return { problem: 'is below zero' }
      const m = /^\$?(\d{1,3}(?:,\d{3})+|\d{1,12})(?:\.(\d+))?$/.exec(s)
      if (!m) return { problem: 'is not an amount' }
      const frac = (m[2] ?? '').replace(/0+$/, '')
      if (frac.length > 2) return { problem: 'is not in whole cents' }
      return { value: Number(m[1].replace(/,/g, '')) * 100 + Number(frac.padEnd(2, '0')) }
    }
    case 'number': {
      if (/^-/.test(s)) return { problem: 'is below zero' }
      const m = /^(\d{1,3}(?:,\d{3})+|\d{1,10})(\.\d{1,4})?$/.exec(s)
      return m && Number(m[0].replace(/,/g, '')) > 0 ? { value: Number(m[0].replace(/,/g, '')) } : { problem: 'is not a number above zero' }
    }
    case 'int': return /^\d{1,4}$/.test(s) ? { value: Number(s) } : { problem: 'is not a whole number' }
    case 'percent': {
      const m = /^(\d{1,3}(?:\.\d{1,6})?)\s*%?$/.exec(s)
      if (!m || Number(m[1]) > 100) return { problem: 'is not a percentage from 0 to 100' }
      return { value: Number(m[1]) }
    }
    case 'email': return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(s) && s.length <= 200 ? { value: s } : { problem: 'is not one email address' }
    case 'last4': return /^[A-Za-z0-9]{1,4}$/.test(s) ? { value: s } : { problem: 'must be the last four characters only' }
    case 'yesno': {
      if (/^(yes|y|true|active|1)$/i.test(s)) return { value: true }
      if (/^(no|n|false|inactive|dissolved|0)$/i.test(s)) return { value: false }
      return { problem: 'must be yes or no' }
    }
  }
}

/** A name of several words with its words in neighbouring cells ("Blue" | "Heron"). Whole words only, so two ordinary cells rarely meet to make one. */
function splitTerm(line: string[], terms: string[]): boolean {
  const words = (s: string) => ` ${s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const row = words(line.filter((c) => c.trim()).join(' '))
  return terms.some((t) => words(t).trim().includes(' ') && row.includes(words(t)))
}

const kindOf = (name: string): FileKind | null => {
  const base = name.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.csv$/, '')
  return (FILE_KINDS as readonly string[]).includes(base) ? base as FileKind : null
}

export function readFiles(files: InputFile[], terms: string[]): ParsedFiles {
  const out: ParsedFiles = {
    rows: Object.fromEntries(FILE_KINDS.map((k) => [k, []])) as unknown as Record<FileKind, FileRow[]>, blocking: [], refused: [], files: [], notes: [],
  }
  let total = 0
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    if (containsConfidentialTerm(f.name, terms)) { out.blocking.push('The name of one of the files appears to name a confidential matter. Rename it.'); continue }
    if (forbiddenNumber(f.name, 'name')) { out.blocking.push('The name of one of the files looks like it holds a Social Security, taxpayer or account number. Rename it.'); continue }
    const kind = kindOf(f.name)
    if (!kind) {
      out.files.push({ name: f.name, kind: null, rows: 0 })
      out.notes.push(`${f.name} is not one of the known files, so it was not read.`)
      continue
    }
    const table = parseCsv(f.text)
    if ((table[0] ?? []).some((c) => containsConfidentialTerm(c, terms))) { out.blocking.push(`${f.name} has a column that appears to name a confidential matter. Take it out of the file.`); continue }
    if (!table.slice(1).some((r) => r.some((c) => c.trim()))) { out.files.push({ name: f.name, kind, rows: 0 }); continue }
    const header = (table[0] ?? []).map((h) => h.trim().toLowerCase())
    const missing = REQUIRED[kind].filter((c) => !header.includes(c))
    const twice = header.filter((h, i) => h && header.indexOf(h) !== i)
    if (missing.length || twice.length) {
      out.files.push({ name: f.name, kind, rows: 0 })
      out.blocking.push(missing.length ? `${f.name} has no column named ${missing.join(', ')}.` : `${f.name} has the column ${twice[0]} twice.`)
      continue
    }
    const known = { ...COLUMNS[kind] }
    const extra = header.filter((h) => h && !(h in known) && !(SOURCE_COLUMNS as readonly string[]).includes(h))
    if (extra.length) out.notes.push(`${f.name}: nothing in the app holds the column ${extra.join(', ')}, so it was not read.`)
    let n = 0
    for (let i = 1; i < table.length; i++) {
      const line = table[i]
      if (line.every((c) => c.trim() === '')) continue
      if (++total > MAX_ROWS) { out.blocking.push(`These files hold more than ${MAX_ROWS.toLocaleString('en-US')} rows. Load fewer at a time.`); return out }
      n++
      const row = i + 1
      const at = (c: string) => { const j = header.indexOf(c); return j < 0 ? '' : line[j] ?? '' }
      if (line.length > header.length && line.slice(header.length).some((c) => c.trim())) {
        out.refused.push({ file: f.name, row, problem: 'has more cells than the header. A comma inside a value needs quotes around the value.' })
        continue
      }
      // Every cell goes through the guard, unknown columns too.
      if (line.some((c) => c.trim() && (containsConfidentialTerm(c, terms) || (c.includes('%') && containsConfidentialTerm(decoded(c), terms)))) || splitTerm(line, terms)) {
        out.blocking.push(`${f.name} row ${row} appears to name a confidential matter. Take it out of the file. Nothing loads until then.`)
        continue
      }
      const parcel = [at('parcel'), ...(kind === 'conflicts' && /parcel/i.test(at('field')) ? [at('value_a'), at('value_b')] : [])].map((x) => x.trim()).filter(Boolean)
      let bad: string | null = null
      const notes: string[] = []
      const gone = new Set<string>()
      for (const c of [...Object.keys(known), ...SOURCE_COLUMNS]) {
        const type = known[c]
        if (type === 'money' || type === 'number' || type === 'date') continue
        const why = forbiddenNumber(at(c), c, parcel)
        // The paper's name, its quote and a listed disagreement matter less than the row, or are a warning in themselves.
        // A quote that spells out a Social Security number or taxpayer id is not a document number read wrongly: that row is refused.
        if (why && (PAPER_NAMES.has(c) || (c === 'quote' && !PERSONAL.test(at(c).normalize('NFKC')) && !TAX_WORD.test(at(c))) || kind === 'conflicts')) { gone.add(c); if (c === 'quote') notes.push(`The quote was left out: it looks like it holds ${why}.`); continue }
        if (why) { bad = `The column ${c} looks like it holds ${why}. Keep only the last four digits.`; break }
      }
      if (bad) { out.refused.push({ file: f.name, row, problem: bad }); continue }
      const cells: Record<string, Value> = {}
      const raw: Record<string, string> = {}
      const errors: string[] = []
      const words: Record<string, string> = {}
      for (const [c, type] of Object.entries(known)) {
        if (!header.includes(c)) { cells[c] = null; continue }
        const cell = gone.has(c) ? REMOVED : kind === 'conflicts' ? at(c).slice(0, MAX_CELL) : at(c)
        raw[c] = cell.trim()
        if (type === 'date' && !WHOLE_DATES.has(`${kind}:${c}`) && PART_DATE.test(raw[c])) {
          cells[c] = null; words[c] = raw[c]
          if (c !== 'signed_on') notes.push(`The ${columnLabel(c)} is given only as ${raw[c]}, so it is kept in words.`)
          continue
        }
        if (type === 'email' && 'problem' in readCell(cell, type)) {
          const found = [...new Set((cell.match(EMAILS) ?? []).map((e) => e.replace(/[.;,]+$/, '')))]
          cells[c] = found[0] ?? null
          if (found.length > 1) { words[c] = found.slice(1).join(', '); notes.push(`${found.length} email addresses are listed. The first address is used and the others go in the notes.`) }
          else if (!found.length) notes.push(`The email is not an address (“${tidy(cell).slice(0, 80)}”), so it was left blank.`)
          continue
        }
        const r = readCell(cell, type)
        if ('problem' in r) { errors.push(`The ${columnLabel(c)} ${r.problem}.`); cells[c] = null } else cells[c] = r.value
      }
      for (const c of KEY_CELLS[kind]) if (cells[c] === null && !errors.some((e) => e.startsWith(`The ${columnLabel(c)} `))) errors.push(`The ${columnLabel(c)} is blank.`)
      const text = (c: string, max: number) => (gone.has(c) ? (c === 'quote' ? null : REMOVED) : tidy(at(c)).slice(0, max) || null)
      out.rows[kind].push({
        kind, cells, raw, errors, words, notes,
        source: { file: f.name, row, uri: text('source_uri', 1000), name: text('source_name', 300), place: text('source_place', 300), quote: text('quote', 500), confidence: text('confidence', 20)?.toLowerCase() ?? null },
      })
    }
    out.files.push({ name: f.name, kind, rows: n })
  }
  if (!out.files.some((f) => f.kind) && !out.blocking.length) out.blocking.push('None of these files is one of the known company data files.')
  return out
}
