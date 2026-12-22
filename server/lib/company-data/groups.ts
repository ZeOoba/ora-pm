// Rows about one thing, brought together: several people read the papers, so one tenant can be in two files.
// Where they disagree, neither figure is chosen here. PURE.
import { columnLabel, COLUMNS, readCell, type CellType, type FileKind, type FileRow, type Source, type Value } from './files'
import { compact, nameKey, placeKey, unitKey } from './match'

export type Decision = { as?: string; load?: boolean; picks?: Record<string, number>; fields?: Record<string, 'file' | 'keep'> }
export type Decisions = Record<string, Decision>

export type Dispute = { column: string; label: string; options: { text: string; from: string }[]; picked: number | null }
export type Group = {
  key: string; kind: FileKind; rows: FileRow[]; cells: Record<string, Value>; disputes: Dispute[]; errors: string[]; sources: Source[]; notes: string[]
  /** A disagreement about something that is billed and nobody has settled. */
  unsettled: boolean
}

/** Read by billing: a person settles these before anything loads. */
const BILLED = new Set(['start', 'end', 'base_rent_monthly', 'cam_monthly', 'tax_monthly', 'insurance_monthly', 'other_monthly', 'unit', 'tenant', 'property'])

const same = (type: CellType | undefined, a: Value, b: Value) => a === b || (typeof a === 'string' && typeof b === 'string' && type !== 'date' && compact(a) === compact(b))
const from = (s: Source) => [s.name ?? s.file, s.place].filter(Boolean).join(', ')

/** Columns whose spelling is the thing matched on: differences in it are never a disagreement. */
const SPELLED: Partial<Record<FileKind, string[]>> = {
  companies: ['company'], properties: ['property', 'company'], units: ['property', 'unit'], tenants: ['tenant'], leases: ['lease_key', 'property', 'unit', 'tenant'], vendors: ['vendor'],
  loans: ['company', 'property', 'lender'], insurance: ['company', 'property', 'carrier'], property_tax: ['property'],
}
const spelledKey = (column: string, v: string) => column === 'unit' ? unitKey(v) : column === 'property' ? placeKey(v) : nameKey(v).core

export function group(kind: FileKind, key: string, rows: FileRow[], decision: Decision | undefined): Group {
  const g: Group = { key, kind, rows, cells: {}, disputes: [], errors: [], sources: rows.map((r) => r.source), notes: [], unsettled: false }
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
  for (const r of rows) {
    const c = r.cells
    const say = (v: Value, s: Value) => `${v ?? 'blank'}${s ? ` (${s})` : ''}`
    const text = `${c.record ?? 'A record'}, ${c.field ?? 'a figure'}: ${say(c.value_a, c.source_a)} or ${say(c.value_b, c.source_b)}${c.note ? `. ${c.note}` : ''}`
    const field = compact(String(c.field ?? ''))
    const near = index.get(compact(String(c.record ?? ''))) ?? []
    const target = near.find((g) => Object.keys(COLUMNS[g.kind]).some((k) => compact(k) === field)) ?? near[0]
    if (!target) { loose.push({ text, source: r.source }); continue }
    const column = Object.keys(COLUMNS[target.kind]).find((k) => compact(k) === field)
    const type = column ? COLUMNS[target.kind][column] : null
    const spelled = column ? SPELLED[target.kind]?.includes(column) : false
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
  return loose
}
