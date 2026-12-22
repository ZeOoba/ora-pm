// An invented company: 20 companies, 25 properties, 150 leases, written the way papers spell them, and an app that
// already holds 14 of those properties under other spellings. Every name, number and address here is made up.
import type { PgliteSupabase } from './pglite-supabase'

const pad = (n: number, w = 12) => String(n).padStart(w, '0')
export const uid = (kind: number, n: number) => `${pad(kind, 8)}-0000-4000-8000-${pad(n)}`

/** Today by the calendar billing uses, and dates relative to it. */
export const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
const [Y, M] = TODAY.split('-').map(Number)
export const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10)
/** First day of the month `n` months from this one. */
export const monthStart = (n: number) => iso(Y, M + n, 1)
export const monthEnd = (n: number) => iso(Y, M + n + 1, 0)
export const NEXT = monthStart(1)

const STREETS = ['Alder', 'Birchwood', 'Cypress', 'Dogwood', 'Elderberry', 'Foxglove', 'Gingko', 'Hawthorn', 'Ironwood', 'Juniper', 'Kestrel', 'Larkspur', 'Magnolia', 'Nettle', 'Oleander', 'Primrose', 'Quince', 'Redbud', 'Sycamore', 'Tamarack', 'Umbrella', 'Viburnum', 'Wisteria', 'Yarrow', 'Zinnia']
const FIRST = ['Cobalt', 'Marigold', 'Thunder', 'Velvet', 'Quartz', 'Cinder', 'Jigsaw', 'Pewter', 'Saffron', 'Walnut', 'Glacier', 'Bramble', 'Nimbus', 'Opal', 'Fiddle']
const SECOND = ['Anvil Works', 'Biscuits', 'Cabinetry', 'Drones', 'Electric Motors', 'Flooring', 'Gymnastics', 'Hydraulics', 'Ink and Paper', 'Joinery']
export const PROPERTIES = STREETS.map((s, i) => ({
  // As papers write it, and as the app has it.
  paper: `${100 + i * 40} N ${s} St`, app: `${100 + i * 40} North ${s} Street`, city: ['Sampleton', 'Testville', 'Mocksburg'][i % 3], state: ['OH', 'KY', 'IN'][i % 3], zip: `${43000 + i}`, company: `Sample ${s} Holdings LLC`,
}))
export const tenantName = (n: number) => `${FIRST[n % 15]} ${SECOND[Math.floor(n / 15)]}`
/** 6 units a property, one lease each. */
export const LEASES = Array.from({ length: 150 }, (_, n) => ({
  n, property: Math.floor(n / 6), unit: String(101 + (n % 6)), tenant: tenantName(n), rent: 1500 + (n * 37) % 900, cam: 300 + (n % 5) * 10, start: iso(Y - 2, 1 + (n % 12), 1), end: iso(Y + 2 + (n % 3), 1 + (n % 12), 0),
  // Two already past their end date in the papers.
  ...(n === 10 || n === 100 ? { end: monthEnd(-3) } : {}),
}))
/** The app already has the first 14 properties, with 70 of their 84 leases. */
export const IN_APP = LEASES.filter((l) => l.property < 14 && l.n % 6 !== 5)

type Cell = string | number | null | undefined
export type Table = Record<string, Cell>[]
export type Files = Record<string, Table>
export const csv = (rows: Table): string => {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))]
  const q = (v: Cell) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  return [cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n')
}
export const upload = (files: Files) => Object.entries(files).map(([name, rows]) => ({ name: `${name}.csv`, text: csv(rows) }))
const src = (name: string, place = 'p. 1', quote = '') => ({ source_uri: `file:///papers/${encodeURIComponent(name)}`, source_name: name, source_place: place, quote, confidence: 'high' })
export const leaseKey = (n: number) => { const l = LEASES[n]; return `${PROPERTIES[l.property].paper}-${l.unit}-${l.tenant}`.toLowerCase().replace(/[^a-z0-9]+/g, '-') }

/** The papers. Unless a test changes them they agree with the app on everything billed. */
export function paperFiles(): Files {
  const props = PROPERTIES.map((p, i) => ({ property: p.paper, company: p.company, address: p.paper, city: p.city, state: p.state, zip: p.zip, kind: 'flex industrial', building_sf: 30000, year_built: 1980 + i, parcel: `0${i}-123-${pad(i, 3)}`, manager: 'Example Managers', bought_on: '2019-05-01', sold_on: '', status: 'owned', ...src('Deed') }))
  return {
    companies: PROPERTIES.slice(0, 20).map((p) => ({ company: p.company, state: p.state, type: 'LLC', basis: 'cash', members_note: 'Pat Example 60%, Lee Sample 40%', active: 'yes', ...src('Operating agreement') })),
    properties: props,
    units: LEASES.map((l) => ({ property: PROPERTIES[l.property].paper, unit: l.unit, sf: 5000, use: 'flex', status: 'occupied', ...src('Rent roll') })),
    tenants: LEASES.map((l) => ({ tenant: `${l.tenant}, LLC`, legal_name: '', contact: 'Sam Example', email: `t${l.n}@example.com`, phone: '555-555-0100', billing_address: '', ...src('Lease') })),
    leases: LEASES.map((l) => ({
      lease_key: leaseKey(l.n), property: PROPERTIES[l.property].paper, unit: l.unit, tenant: `${l.tenant}, LLC`, signed_on: l.start, start: l.start, end: l.end, base_rent_monthly: `${l.rent}.00`, cam_monthly: `${l.cam}.00`, tax_monthly: '', insurance_monthly: '', other_monthly: '',
      lease_type: 'NNN', pro_rata_pct: '16.67', deposit: `${l.rent}.00`, late_fee: '100', late_fee_grace_days: 5, due_day: 1, status: l.end < TODAY ? 'holdover' : 'active', guarantor: '', ...src(`Lease ${l.n}`, 'p. 3', 'Tenant shall pay'),
    })),
    rent_steps: [], options: [], amendments: [],
    vendors: [{ vendor: 'Example Roofing, Inc.', trade: 'Roofing', email: 'roof@example.com', phone: '555-555-0111', address: '', used_at: 'Alder', ...src('Invoice') }],
    loans: [{ company: PROPERTIES[0].company, property: PROPERTIES[0].paper, lender: 'First Example Bank', original_amount: '1000000.00', rate: '6.125', start: '2020-03-01', maturity: monthStart(4), payment: '6500.00', kind: 'mortgage', prepayment: '5-4-3-2-1', balance: '900000.00', balance_on: '2025-12-31', ...src('Note') }],
    insurance: [{ company: PROPERTIES[0].company, property: PROPERTIES[0].paper, carrier: 'Example Mutual', policy_last4: '77AB', kind: 'property', starts: monthStart(-10), ends: monthStart(2), premium: '12000.00', limits: '$5,000,000', deductible: '$10,000', ...src('Policy') }],
    property_tax: [{ property: PROPERTIES[0].paper, parcel: '00-123-000', year: Y, assessed_value: '1500000.00', tax: '21000.50', due_on: monthStart(1), ...src('Tax bill') }],
    conflicts: [],
  }
}

/** What the live app looks like today: other spellings, charges posted, late fees voided, no payments. */
export async function seedApp(sb: PgliteSupabase): Promise<void> {
  const v = (s: Cell) => (s === null || s === undefined ? 'NULL' : typeof s === 'number' ? String(s) : `'${s.replace(/'/g, "''")}'`)
  const insert = (table: string, rows: Table) => (rows.length ? `INSERT INTO ${table} (${Object.keys(rows[0]).join(', ')}) VALUES ${rows.map((r) => `(${Object.values(r).map(v).join(', ')})`).join(',\n')};\n` : '')
  const props = PROPERTIES.slice(0, 14)
  const charges = IN_APP.filter((l) => l.end > monthEnd(0)).flatMap((l) => [-1, 0].flatMap((m) => (['rent', 'cam_estimate'] as const).map((type) => ({
    lease_id: uid(5, l.n), charge_date: monthStart(m), due_date: monthStart(m).slice(0, 8) + '05', period_start: monthStart(m), period_end: monthEnd(m), type, amount: type === 'rent' ? l.rent : l.cam, description: type, source: 'auto', idempotency_key: `auto:${uid(5, l.n)}:${monthStart(m)}:${type}`,
  }))))
  await sb.pg.exec([
    insert('gl_entities', props.slice(0, 5).map((p, i) => ({ id: uid(1, i), name: p.company.replace(' LLC', ', L.L.C.'), accounting_basis: 'cash' }))),
    insert('properties', props.map((p, i) => ({ id: uid(2, i), name: p.app, address: p.app, city: p.city, state: p.state, zip: p.zip, total_sf: 30000, property_type: 'industrial', entity_llc: p.company, gl_entity_id: i < 5 ? uid(1, i) : null }))),
    insert('units', props.flatMap((_, i) => Array.from({ length: 6 }, (__, k) => ({ id: uid(3, i * 6 + k), property_id: uid(2, i), suite: `Suite ${101 + k}`, sf: 5000, status: k === 5 ? 'vacant' : 'occupied' })))),
    insert('tenants', IN_APP.map((l) => ({ id: uid(4, l.n), name: l.tenant.toUpperCase() }))),
    insert('leases', IN_APP.map((l) => ({ id: uid(5, l.n), tenant_id: uid(4, l.n), unit_id: uid(3, l.n), start_date: l.start, end_date: l.end, status: 'active', rent_type: 'nnn', base_rent_monthly: l.rent, cam_estimate_monthly: l.cam, security_deposit: 0 }))),
    insert('charges', charges),
    insert('charges', IN_APP.slice(0, 20).map((l) => ({ lease_id: uid(5, l.n), charge_date: monthStart(-1), due_date: monthStart(-1), period_start: monthStart(-1), period_end: monthEnd(-1), type: 'late_fee', amount: 50, description: 'Late fee', source: 'auto', idempotency_key: `late_fee_${uid(5, l.n)}`, voided_at: `${monthStart(0)}T00:00:00Z`, void_reason: 'Posted by mistake' }))),
    insert('vendors', [{ id: uid(6, 1), name: 'EXAMPLE ROOFING INC', trade: 'Roofing' }]),
  ].join(''))
}
