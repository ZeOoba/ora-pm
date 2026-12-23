// Collects what a load will write, and applies the same writes to a copy of the app's records in memory, so the
// preview (next bill, overlaps) is worked out from the result and not from a description of it. PURE.
import type { AppState } from './state'
import type { Source } from './files'

/** Never typed by a person: control characters are stripped from every cell. */
const MARK = '\u0001new:'
export const isNewId = (id: string) => id.startsWith(MARK)

export type Row = Record<string, unknown>
export type Op = { op: 'insert' | 'update'; table: string; id: string; row: Row }
export type LogItem = { record_table: string; record_id: string; action: 'added' | 'changed'; changes: Row; details: Row; source: Source | null }

const SHADOW: Record<string, keyof AppState> = {
  gl_entities: 'companies', company_details: 'companyDetails', properties: 'properties', property_facts: 'propertyFacts', units: 'units', tenants: 'tenants', leases: 'leases',
  lease_rent_schedule: 'rent', lease_recurring_charges: 'recurring', lease_provisions: 'provisions', lease_amendments: 'amendments', lease_critical_dates: 'criticalDates', renewals: 'renewals',
  vendors: 'vendors', property_loans: 'loans', property_insurance_policies: 'policies', property_tax_bills: 'taxBills', record_questions: 'questions', property_record_links: 'links',
}
const KEY: Record<string, string> = { company_details: 'entity_id', property_facts: 'property_id' }

export class Writer {
  readonly ops: Op[] = []
  readonly items: LogItem[] = []
  readonly after: AppState
  private n = 0

  constructor(before: AppState) {
    this.after = Object.fromEntries(Object.entries(before).map(([k, v]) => [k, Array.isArray(v) ? v.map((r) => ({ ...r })) : v])) as unknown as AppState
  }

  private rows(table: string): Row[] | null {
    const k = SHADOW[table]
    return k ? this.after[k] as unknown as Row[] : null
  }

  insert(table: string, row: Row): string {
    const key = KEY[table]
    const id = key ? String(row[key]) : `${MARK}${++this.n}`
    const full = key ? row : { id, ...row }
    this.ops.push({ op: 'insert', table, id, row: full })
    // 0035's trigger gives an 'other' charge its code; the engine only needs one to be there.
    this.rows(table)?.push(table === 'lease_recurring_charges' ? { charge_code: id, superseded_at: null, ...full } : { superseded_at: null, ...full })
    return id
  }

  update(table: string, id: string, row: Row): void {
    if (!Object.keys(row).length) return
    const key = KEY[table] ?? 'id'
    const at = this.rows(table)?.find((r) => r[key] === id)
    if (!at) throw new Error(`company data: ${table} ${id} is not a record that was read`)
    Object.assign(at, row)
    this.ops.push({ op: 'update', table, id, row })
  }

  log(table: string, id: string, action: LogItem['action'], changes: Row, sources: Source[], details: Row = {}): void {
    for (const source of sources.length ? sources : [null]) this.items.push({ record_table: table, record_id: id, action, changes, details, source })
  }
}

/** Real ids in place of the planner's stand-ins, everywhere they are used. */
export function withRealIds<T>(value: T, uuid: () => string, names: Record<string, string> = {}): T {
  const ids = new Map<string, string>()
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string' && Object.hasOwn(names, v)) return names[v]
    if (typeof v === 'string') return isNewId(v) ? ids.get(v) ?? ids.set(v, uuid()).get(v) : v
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v
  }
  return walk(value) as T
}
