// Rows about one thing, brought together: several people read the papers, so one tenant can be in two files.
// Where they disagree, neither figure is chosen here. PURE.
import { columnLabel, COLUMNS, readCell, type CellType, type FileKind, type FileRow, type Source, type Value } from './files'
import { compact, nameKey, placeKey, sameUnit, unitKey } from './match'

export type Decision = { /** The company's books, when no paper says. */ basis?: 'accrual' | 'cash'; as?: string; load?: boolean; picks?: Record<string, number>; fields?: Record<string, 'file' | 'keep'> }
export type Decisions = Record<string, Decision>

export type Dispute = { column: string; label: string; options: { text: string; from: string }[]; picked: number | null }
/** A disagreement somebody has already weighed. It holds nothing back; a question for the owner stays on the record until confirmed. */
export type Settled = {
  key: string; column: string | null; label: string; values: { text: string; from: string }[]; options: { text: string; from: string }[]; picked: number
  used: string; why: string | null; question: string | null; stake: string | null; key_date: string | null; state: 'new' | 'open' | 'confirmed' | null
}
export type Group = {
  settled: Settled[]; words: Record<string, string>
  key: string; kind: FileKind; rows: FileRow[]; cells: Record<string, Value>; disputes: Dispute[]; errors: string[]; sources: Source[]; notes: string[]
  /** A disagreement about something that is billed and nobody has settled. */
  unsettled: boolean
}

/** Read by billing: a person settles these before anything loads. */
const BILLED = new Set(['start', 'end', 'base_rent_monthly', 'cam_monthly', 'tax_monthly', 'insurance_monthly', 'other_monthly', 'unit', 'tenant', 'property'])

const same = (type: CellType | undefined, a: Value, b: Value) => a === b || (typeof a === 'string' && typeof b === 'string' && type !== 'date' && compact(a) === compact(b))
const from = (s: Source) => [s.name ?? s.file, s.place].filter(Boolean).join(', ')

/** Billed on top of rent. Blank, they are simply not billed. */
const CHARGES = new Set(['cam_monthly', 'tax_monthly', 'insurance_monthly', 'other_monthly'])
/** An answer that says there is no such charge. */
const NOTHING = /^(?:none|nothing|zero|nil|n\/a|no(?:t)? (?:separate )?(?:charges?|charged|billed|due|cam|tax|insurance))\b/i

/** Columns whose spelling is the thing matched on: differences in it are never a disagreement. */
const SPELLED: Partial<Record<FileKind, string[]>> = {
  companies: ['company'], properties: ['property', 'company'], units: ['property', 'unit'], tenants: ['tenant'], leases: ['lease_key', 'property', 'unit', 'tenant'], vendors: ['vendor'],
  loans: ['company', 'property', 'lender'], insurance: ['company', 'property', 'carrier'], property_tax: ['property'],
}
const spelledKey = (column: string, v: string) => column === 'unit' ? unitKey(v) : column === 'property' ? placeKey(v) : nameKey(v).core

export function group(kind: FileKind, key: string, rows: FileRow[], decision: Decision | undefined): Group {
  const g: Group = { key, kind, rows, cells: {}, disputes: [], errors: [], sources: rows.map((r) => r.source), notes: [...new Set(rows.flatMap((r) => r.notes))], unsettled: false, settled: [], words: Object.assign({}, ...rows.map((r) => r.words)) as Record<string, string> }
  for (const r of rows) for (const e of r.errors) g.errors.push(`${r.source.file} row ${r.source.row}: ${e}`)
  for (const [column, type] of Object.entries(COLUMNS[kind])) {
    const seen: { value: Value; text: string; from: string }[] = []
    const spelled = SPELLED[kind]?.includes(column) ?? false
    for (const r of rows) {
      const v = r.cells[column]
      if (v === null || v === undefined) continue
      const at = seen.find((s) => same(type, s.value, v) || (spelled && spelledKey(column, String(s.value)) === spelledKey(column, String(v))))
      if (!at) seen.push({ value: v, text: r.raw[column], from: from(r.source) })
      // The fuller spelling, so a legal ending is not lost.
      else if (spelled && String(v).length > String(at.value).length) { at.value = v; at.text = r.raw[column] }
    }
    if (seen.length <= 1) { g.cells[column] = seen[0]?.value ?? null; continue }
    const pick = decision?.picks?.[column]
    const picked = pick !== undefined && seen[pick] ? pick : null
    g.disputes.push({ column, label: columnLabel(column), options: seen.map((s) => ({ text: s.text, from: s.from })), picked })
    g.cells[column] = picked === null ? null : seen[picked].value
    if (picked === null && BILLED.has(column)) g.unsettled = true
  }
  return g
}

const ALIASES: Record<string, string> = {
  rent: 'base_rent_monthly', monthlyrent: 'base_rent_monthly', baserent: 'base_rent_monthly', currentrent: 'base_rent_monthly', cam: 'cam_monthly', camcharge: 'cam_monthly', tax: 'tax_monthly', insurance: 'insurance_monthly', startdate: 'start', leasestart: 'start', commencement: 'start',
  commencementdate: 'start', enddate: 'end', leaseend: 'end', expiration: 'end', expirationdate: 'end', securitydeposit: 'deposit', squarefeet: 'sf', squarefootage: 'sf', area: 'sf', buildingsf: 'building_sf', prorata: 'pro_rata_pct', proratashare: 'pro_rata_pct', leasetype: 'lease_type',
}
const columnFor = (kind: FileKind, field: string) => { const f = compact(field); const cols = COLUMNS[kind]; return Object.keys(cols).find((k) => compact(k) === f) ?? (ALIASES[f] && ALIASES[f] in cols ? ALIASES[f] : undefined) }

export type LooseConflict = { text: string; source: Source }

/** A row of conflicts.csv, put beside the record and the column it is about. Returns those that fit nowhere. */
export function attachConflicts(rows: FileRow[], groups: Group[], decisions: Decisions): LooseConflict[] {
  const index = new Map<string, Group[]>()
  const add = (name: Value, g: Group) => { if (typeof name === 'string' && name) { const k = compact(name); const l = index.get(k) ?? []; if (!l.includes(g)) index.set(k, [...l, g]) } }
  for (const g of groups) {
    const c = g.cells
    switch (g.kind) {
      case 'leases': add(c.lease_key, g); add([c.property, c.unit, c.tenant].filter(Boolean).join(' '), g); break
      case 'units': add([c.property, c.unit].filter(Boolean).join(' '), g); break
      case 'companies': add(c.company, g); break
      case 'properties': add(c.property, g); add(c.address, g); break
      case 'tenants': add(c.tenant, g); break
      case 'vendors': add(c.vendor, g); break
      default: break
    }
  }
  const loose: LooseConflict[] = []
  const weighed: { g: Group; column: string | null; rows: FileRow[] }[] = []
  /** Leases on the unit a row spells out. */
  const placedOn = (c: FileRow['cells']) => groups.filter((g) => g.kind === 'leases' && c.unit && g.cells.unit && sameUnit(String(c.unit), String(g.cells.unit)) && c.property && placeKey(String(c.property)) === placeKey(String(g.cells.property ?? ''))
    && (!c.tenant || nameKey(String(c.tenant)).core === nameKey(String(g.cells.tenant ?? '')).core))
  const lookup = (r: FileRow): Group[] => {
    const c = r.cells
    const at = (...parts: Value[]) => (parts.every((x) => x !== null && x !== undefined && x !== '') ? index.get(compact(parts.join(' '))) ?? [] : [])
    // The record as named; else the lease, unit, tenant or property the row spells out.
    const placed = placedOn(c)
    // A unit can have two leases, one after the other: with no tenant named, neither is guessed.
    return [...new Set([...at(c.record), ...(placed.length === 1 ? placed : []), ...at(c.property, c.unit), ...at(c.tenant), ...(c.unit || c.tenant ? [] : at(c.property))])]
  }
  for (const r of rows) {
    const c = r.cells
    const say = (v: Value, s: Value) => `${v ?? 'blank'}${s ? ` (${s})` : ''}`
    const text = `${c.record ?? 'A record'}, ${c.field ?? 'a figure'}: ${say(c.value_a, c.source_a)} or ${say(c.value_b, c.source_b)}${c.note ? `. ${c.note}` : ''}`
    const near = lookup(r)
    const target = near.find((g) => columnFor(g.kind, String(c.field ?? ''))) ?? near[0]
    if (!target) { loose.push({ text: `${text}${c.question ? ` ${c.question}` : ''}`, source: r.source }); continue }
    if (target.kind !== 'leases' && columnFor('leases', String(c.field ?? ''))) {
      const either = placedOn(c)
      if (either.length > 1) for (const g of either) g.notes.push(`The papers disagree about something on this unit, and the list does not say which of its ${either.length} leases it is about: ${text}`)
    }
    const column = columnFor(target.kind, String(c.field ?? ''))
    const type = column ? COLUMNS[target.kind][column] : null
    const spelled = column ? SPELLED[target.kind]?.includes(column) : false
    if ('owner_must_answer' in r.raw) {
      const about = column && type && !spelled ? column : null
      const with0 = about ? weighed.find((x) => x.g === target && x.column === about) : undefined
      if (with0) with0.rows.push(r); else weighed.push({ g: target, column: about, rows: [r] })
      continue
    }
    if (!column || !type || spelled) {
      target.notes.push(`The papers disagree: ${text}`)
      target.disputes.push({ column: `note${target.disputes.length}`, label: String(c.field ?? 'a figure'), options: [{ text: String(c.value_a ?? 'blank'), from: String(c.source_a ?? '') }, { text: String(c.value_b ?? 'blank'), from: String(c.source_b ?? '') }], picked: null })
      if (column && BILLED.has(column)) target.unsettled ||= decisions[target.key]?.load !== true
      continue
    }
    const options: { value: Value; text: string; from: string }[] = []
    const now = target.disputes.find((d) => d.column === column)
    if (now) for (const o of now.options) { const v = readCell(o.text, type); if ('value' in v) options.push({ value: v.value, ...o }) }
    else if (target.cells[column] !== null) options.push({ value: target.cells[column], text: target.rows.map((x) => x.raw[column]).find(Boolean) ?? '', from: from(target.sources[0]) })
    let unreadable = false
    for (const [v, s] of [[c.value_a, c.source_a], [c.value_b, c.source_b]]) {
      if (v === null) continue
      const read = readCell(String(v), type)
      if (!('value' in read) || read.value === null) { unreadable = true; continue }
      const at = options.find((o) => same(type, o.value, read.value))
      if (!at) options.push({ value: read.value, text: String(v), from: String(s ?? '') })
      else if (s && !at.from) at.from = String(s)
    }
    if (unreadable || c.note) target.notes.push(`The papers disagree: ${text}`)
    if (options.length < 2) continue
    const pick = decisions[target.key]?.picks?.[column]
    const picked = pick !== undefined && options[pick] ? pick : null
    const d: Dispute = { column, label: columnLabel(column), options: options.map(({ text: x, from: f }) => ({ text: x, from: f })), picked }
    if (now) target.disputes.splice(target.disputes.indexOf(now), 1, d); else target.disputes.push(d)
    if (picked !== null) target.cells[column] = options[picked].value
    // Unsettled: the first paper's figure is shown, and a billed figure waits for a person.
    target.unsettled = target.disputes.some((x) => x.picked === null && BILLED.has(x.column))
  }
  for (const x of weighed) settle(x.g, x.rows, x.column, decisions)
  return loose
}

/**
 * A short name for what a question is about, from its content: a list made again may number its rows, spell its figures or
 * word its question differently. Only the question says what it is about where the app has no such column.
 */
function questionKey(c: Record<string, Value>, column: string | null, read: (v: Value) => Value): string {
  const values = [c.value_a, c.value_b].map((v) => String(read(v) ?? compact(String(v ?? '')))).sort()
  const s = [column ?? compact(String(c.field ?? '')), ...values, ...(column ? [] : [compact(String(c.question ?? ''))])].join('|')
  if (s.length <= 200) return s
  let h = 0
  for (const ch of s) h = (Math.imul(h, 31) + ch.codePointAt(0)!) | 0
  return `${s.slice(0, 200)}|${s.length}|${h >>> 0}`
}

/**
 * The combined list has weighed these, all about one column of one record: use its figure or the row's, and say so. Only a
 * question for the owner is left open. Where the list gives two answers, or none that can be read while the rows
 * themselves differ, it has settled nothing: a person picks.
 */
function settle(g: Group, rows: FileRow[], column: string | null, decisions: Decisions): void {
  const type = column ? COLUMNS[g.kind][column] : null
  const read = (v: Value): Value => { if (v === null || !type) return null; const x = readCell(String(v), type); return 'value' in x ? x.value : null }
  const valuesOf = (c: FileRow['cells']) => [[c.value_a, c.source_a], [c.value_b, c.source_b]].filter(([v]) => v !== null).map(([v, s]) => ({ text: String(v), from: String(s ?? '') }))
  const options: { value: Value; text: string; from: string }[] = []
  const offer = (v: Value, text: string, source: string) => { if (v !== null && type && !options.some((o) => same(type, o.value, v))) options.push({ value: v, text, from: source }) }
  for (const r of rows) for (const v of valuesOf(r.cells)) offer(read(v.text), v.text, v.from)
  const dispute = column ? g.disputes.find((d) => d.column === column) : undefined
  for (const o of dispute?.options ?? []) offer(read(o.text), o.text, o.from)
  const row = column && !dispute ? g.cells[column] : null
  const rowText = column ? g.rows.map((x) => x.raw[column]).find(Boolean) ?? '' : ''
  if (column) offer(row, rowText, 'the row')
  for (const r of rows) offer(read(r.cells.value_used), String(r.cells.value_used ?? ''), 'the list')
  const asks = (c: FileRow['cells']) => /^y(es)?$|^true$|^1$/i.test(String(c.owner_must_answer ?? ''))
  // Settled: the row's own figure, unless the rows themselves differ. For the owner: the figure the list used.
  const starts: Value[] = []
  for (const r of rows) { const used = read(r.cells.value_used); const v = !asks(r.cells) && row !== null ? row : used ?? row; if (v !== null && type && !starts.some((x) => same(type, x, v))) starts.push(v) }
  const given = column ? decisions[g.key]?.picks?.[column] : undefined
  const picked = given !== undefined && options[given] ? given : null
  // A charge left blank where two papers each give one is not billed: that needs an answer, unless the answer is "none".
  const unanswered = column !== null && CHARGES.has(column) && row === null && options.length > 1 && !rows.some((r) => NOTHING.test(String(r.cells.value_used ?? '').trim()))
  const open = starts.length > 1 || (starts.length === 0 && (!!dispute || unanswered))
  const at = picked ?? (open || !type ? -1 : options.findIndex((o) => same(type, o.value, starts[0] ?? null)))
  if (column) {
    if (dispute) g.disputes.splice(g.disputes.indexOf(dispute), 1)
    if (open) g.disputes.push({ column, label: columnLabel(column), options: options.map(({ text: t, from: f }) => ({ text: t, from: f })), picked })
    if (at >= 0) g.cells[column] = options[at].value
    g.unsettled = g.disputes.some((x) => x.picked === null && BILLED.has(x.column))
  }
  for (const r of rows) {
    const c = r.cells
    const used = read(c.value_used)
    const question = asks(c) ? String(c.question ?? '') || `Which is right for the ${column ? columnLabel(column) : String(c.field ?? 'value')}?` : null
    if (question === null && !open && used !== null && row !== null && type && !same(type, used, row)) g.notes.push(`The list of disagreements used ${String(c.value_used)} for the ${columnLabel(column!)}, but the row says ${rowText}. The row is used.`)
    if (question === null && !open && used === null && c.value_used !== null && row !== null && type && options.length > 1) g.notes.push(`The list of disagreements says “${String(c.value_used)}” was used for the ${columnLabel(column!)}. The row's own figure, ${rowText}, is used. Check that it is the one meant.`)
    const text = (k: string) => (c[k] === null ? null : String(c[k]))
    g.settled.push({
      key: questionKey(c, column, read), column, label: column ? columnLabel(column) : String(c.field ?? 'a figure'), values: valuesOf(c),
      options: question !== null && !open && options.length > 1 ? options.map(({ text: t, from: f }) => ({ text: t, from: f })) : [], picked: at,
      used: at >= 0 ? options[at].text : String(c.value_used ?? row ?? ''), why: text('why_used'), question, stake: text('money_at_stake'), key_date: text('key_date'), state: question === null ? null : picked !== null ? 'confirmed' : 'new',
    })
  }
}
