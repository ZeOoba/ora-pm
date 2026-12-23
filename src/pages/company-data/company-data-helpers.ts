import { decodeIif } from '../books/iif-file'
import { unzip } from '../../lib/unzip'
import type { EndingFacts, Plan, PlanRecord, RecordKind } from '../../../server/lib/company-data/plan'
import type { Decision, Decisions } from '../../../server/lib/company-data/groups'

export type Preview = Omit<Plan, 'ops' | 'items'> & { plan_hash: string; writes: number; loaded?: { load_id: string; added: number; changed: number } | null }
export type LoadFile = { name: string; text: string }
export const MAX_LOAD_BYTES = 8_000_000

/** The CSV files among what was dropped, taken out of any zip. */
export async function readDropped(files: File[]): Promise<LoadFile[]> {
  const out: LoadFile[] = []
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) for (const e of await unzip(await f.arrayBuffer(), { maxBytes: MAX_LOAD_BYTES, want: (n) => /\.csv$/i.test(n) })) out.push({ name: e.name, text: decodeIif(e.bytes.slice().buffer) })
    else if (/\.csv$/i.test(f.name)) out.push({ name: f.name, text: decodeIif(await f.arrayBuffer()) })
    else throw new Error(`${f.name} is not a CSV or zip file.`)
  }
  if (!out.length) throw new Error('There are no CSV files in that zip.')
  return out
}

export const KIND_LABELS: Record<RecordKind, [string, string]> = {
  company: ['Company', 'Companies'], property: ['Property', 'Properties'], unit: ['Unit', 'Units'], tenant: ['Tenant', 'Tenants'], lease: ['Lease', 'Leases'], option: ['Lease option', 'Lease options'],
  amendment: ['Amendment', 'Amendments'], vendor: ['Vendor', 'Vendors'], loan: ['Loan', 'Loans'], policy: ['Insurance policy', 'Insurance policies'], tax_bill: ['Tax bill', 'Tax bills'],
}
export const VIEWS = [['answer', 'Needs an answer'], ['different', 'Different'], ['new', 'New'], ['refused', 'Cannot load'], ['same', 'Same'], ['all', 'All']] as const
export type ViewKey = (typeof VIEWS)[number][0]
/** Waiting on a person. A record that only waits for another one is not: answering the other settles it. */
export const needsAnswer = (r: PlanRecord) => r.answer !== 'skip' && ((r.status === 'cannot_match' && r.can_be_new) || (r.ask && !r.loads) || (r.ending !== null && !r.ending.answered) || r.choices.some((c) => c.picked === null) || (r.status === 'cannot_match' && r.candidates.length > 0))
export const inView = (r: PlanRecord, v: ViewKey) => v === 'all' || (v === 'answer' ? needsAnswer(r) : v === 'new' ? r.status === 'new' : r.status === v)

/** Takes the files' value wherever the app has none. Nothing the app already says is replaced. */
export function fillBlanks(records: PlanRecord[], d: Decisions): Decisions {
  const out = { ...d }
  for (const r of records) {
    const blank = r.status === 'different' ? r.fields.filter((f) => f.status === 'different' && f.app === null && !f.blocked && f.use === 'keep') : []
    if (blank.length) out[r.key] = { ...out[r.key], fields: { ...out[r.key]?.fields, ...Object.fromEntries(blank.map((f) => [f.field, 'file' as const])) } }
  }
  return out
}
export const blanksIn = (records: PlanRecord[]) => records.reduce((n, r) => n + (r.status === 'different' ? r.fields.filter((f) => f.status === 'different' && f.app === null && !f.blocked && f.use === 'keep').length : 0), 0)
export const change = (d: Decisions, key: string, over: Decision): Decisions => ({ ...d, [key]: { ...d[key], ...over, ...(over.fields ? { fields: { ...d[key]?.fields, ...over.fields } } : {}), ...(over.picks ? { picks: { ...d[key]?.picks, ...over.picks } } : {}) } })

export const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
export const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })

// ── whether a lease has ended: the page and the local run say the same ──
export const balanceText = (f: EndingFacts) => (f.balance_cents > 0 ? `The tenant owes ${usd(f.balance_cents)} on this lease.` : f.balance_cents < 0 ? `The tenant has ${usd(-f.balance_cents)} in credit on this lease.` : 'The tenant owes nothing on this lease.')
export const depositText = (f: EndingFacts) => {
  const stated = f.stated_deposit_cents ? ` The lease states ${usd(f.stated_deposit_cents)}.` : ''
  if (f.deposit_held_cents === null) return `Deposit held: not known, because the property has no company in the books.${stated}`
  if (f.deposit_held_cents === 0) return `Deposit held: none recorded in the books.${stated}`
  return `Deposit held: ${usd(f.deposit_held_cents)}${f.deposit_uncollected_cents ? `, of which ${usd(f.deposit_uncollected_cents)} is billed but not collected` : ''}.`
}
export const HOW_TO_REMOVE = 'Ending the lease changes none of them. They stay on the tenant’s account until someone voids or credits them. The app has no button for either yet: an administrator voids one by setting voided_at (to now) and void_reason on it in the database. The books take it off at the next receivables posting, in the first month that is not locked, and after that it cannot be undone.'
