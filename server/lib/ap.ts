// Accounts payable (migration 0044): request schemas and aged payables. FINANCIAL-DECISION CODE.
// The database decides every rule about money; this file only shapes requests and reports.
import { z } from 'zod'
import { isRealIsoDate, parseCents } from './gl'

const uuid = z.string().uuid()
const isoDate = z.string().refine(isRealIsoDate, 'Enter a real date (YYYY-MM-DD)')
const text = (max: number) => z.string().trim().max(max)

export const TAX_BOXES = ['nec', 'rent', 'attorney_gross', 'none'] as const
export const EXPENSE_CATEGORIES = ['taxes', 'insurance', 'maintenance', 'utilities', 'management', 'capital', 'other'] as const
export const PAYMENT_METHODS = ['check', 'ach', 'wire', 'cash', 'credit_card', 'payment_network', 'other', 'credit'] as const
export const TAX_CLASSES = ['individual', 'partnership', 'c_corp', 's_corp', 'llc_disregarded', 'llc_partnership', 'llc_corp', 'exempt', 'other'] as const

/** 0044 caps one document at $999,999,999.99. */
export const MAX_BILL_CENTS = 99_999_999_999
/** Exact dollars ("1234.56", optionally "-1234.56") to cents. */
export function parseSignedCents(input: string): number | null {
  const s = input.trim()
  const cents = parseCents(s.startsWith('-') ? s.slice(1) : s)
  if (cents === null || cents > MAX_BILL_CENTS) return null
  return s.startsWith('-') ? -cents || 0 : cents
}

const money = (what: string, ok: (c: number) => boolean) => z.string().transform((s, ctx) => {
  const c = parseSignedCents(s)
  if (c === null || !ok(c)) {
    ctx.addIssue({ code: 'custom', message: `${what} must be an amount like 1250.00` })
    return z.NEVER
  }
  return c
})

const LineSchema = z.object({
  account_id: uuid,
  amount: money('Line amount', (c) => c !== 0),
  memo: text(500).nullish(),
  property_id: uuid.nullish(),
  category: z.enum(EXPENSE_CATEGORIES).nullish(),
  recoverable: z.boolean().optional(),
  tax_box: z.enum(TAX_BOXES).nullish(),
}).strict()
  .refine((l) => !l.property_id === !l.category, { message: 'A line with a property needs an expense type, and only then', path: ['category'] })
  .refine((l) => !l.recoverable || !!l.property_id, { message: 'Choose the property whose tenants share this cost', path: ['recoverable'] })

export const BillSaveSchema = z.object({
  id: uuid.optional(),
  version: z.number().int().positive().optional(),
  entity_id: uuid,
  vendor_id: uuid,
  kind: z.enum(['bill', 'credit']).default('bill'),
  bill_number: text(80).regex(/[A-Za-z0-9]/, 'Enter the bill number (or the statement date if it has none)'),
  bill_date: isoDate,
  due_date: isoDate.nullish(),
  memo: text(500).nullish(),
  is_opening: z.boolean().optional(),
  lines: z.array(LineSchema).min(1).max(200),
}).strict()
  .refine((b) => !b.due_date || b.kind === 'credit' || b.due_date >= b.bill_date, { message: 'The due date is before the bill date', path: ['due_date'] })
  .refine((b) => !b.id === !b.version, { message: 'Send the version of the bill you opened', path: ['version'] })

export const BillApproveSchema = z.object({ version: z.number().int().positive(), acknowledge_warnings: z.boolean().default(false) }).strict()
export const VoidSchema = z.object({ date: isoDate.optional(), reason: text(300).min(1, 'Say why') }).strict()

export const PaymentSchema = z.object({
  entity_id: uuid,
  vendor_id: uuid,
  payment_date: isoDate,
  method: z.enum(PAYMENT_METHODS),
  reference: text(80).nullish(),
  account_id: uuid.nullish(),
  /** The company whose bank account it left, when that is not the company that owes the bill (0051). */
  payer_entity_id: uuid.nullish(),
  memo: text(500).nullish(),
  request_id: uuid.optional(),
  /** Bills less credits: what left the bank. Negative = the vendor sent money back. */
  amount: money('Payment amount', () => true),
  applications: z.array(z.object({ bill_id: uuid, amount: money('Amount', (c) => c > 0) }).strict()).min(1).max(200),
}).strict()
  .refine((p) => (p.amount === 0) === (p.method === 'credit'), { message: 'Choose how it was paid ("credit applied" only when no money moved)', path: ['method'] })
  .refine((p) => (p.amount === 0) === !p.account_id, { message: 'Choose the account it was paid from', path: ['account_id'] })
  .refine((p) => !p.payer_entity_id || p.payer_entity_id !== p.entity_id, { message: 'Leave this out when the company paid its own bill', path: ['payer_entity_id'] })
  .refine((p) => !p.payer_entity_id || p.amount > 0, { message: 'Record a refund or credit in the company that owes the bill', path: ['payer_entity_id'] })
  .refine((p) => p.method !== 'check' || !!p.reference, { message: 'Enter the check number', path: ['reference'] })
  .refine((p) => new Set(p.applications.map((a) => a.bill_id)).size === p.applications.length, { message: 'A bill is listed twice', path: ['applications'] })

export const PayableAccountSchema = z.object({ account_id: uuid }).strict()

// The app keeps only the last four digits of a taxpayer id; stop a full one from landing in a free-text field.
const TAXPAYER_ID = /(^|\D)(\d{3}-\d{2}-\d{4}|\d{2}-\d{7}|\d{9})(\D|$)/
const noTin = (max: number, min = 0) => text(max).min(min, 'Required').refine((s) => !TAXPAYER_ID.test(s), 'Do not enter a full taxpayer id here; the app keeps only its last four digits')
export const VendorSchema = z.object({
  name: noTin(200, 1),
  legal_name: noTin(200).nullish(),
  email: z.union([z.literal(''), z.string().trim().email().max(200)]).nullish(),
  phone: text(40).nullish(),
  address: noTin(400).nullish(),
  trade: noTin(100).nullish(),
  tax_classification: z.enum(TAX_CLASSES).nullish(),
  is_attorney: z.boolean().optional(),
  tin_last4: z.union([z.literal(''), z.string().regex(/^\d{4}$/, 'Enter only the last four digits')]).nullish(),
  w9_received_on: z.union([z.literal(''), isoDate]).nullish(),
  coi_expires_on: z.union([z.literal(''), isoDate]).nullish(),
  default_tax_box: z.enum(TAX_BOXES).nullish(),
  is_active: z.boolean().optional(),
  notes: noTin(2000).nullish(),
}).strict()
export const VendorUpdateSchema = VendorSchema.partial().strict()

/** Blank strings from the form are stored as NULL. */
export function blankToNull<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === '' ? null : v])) as T
}

/** Refusals by 0044's named constraints, in words; its other refusals already start with "gl: ". */
const CONSTRAINT_WORDS: Record<string, string> = {
  bills_number_once: 'This vendor already has a bill with that number',
  bills_number_nonempty: 'Enter the bill number',
  bills_due_after_date: 'The due date is before the bill date',
  bills_total_range: 'The bill total is out of range',
  bill_lines_property_pair: 'A line with a property needs an expense type, and shared costs need a property',
  bill_lines_account_fk: 'That account belongs to another company',
  bill_payments_account_fk: 'That account belongs to another company',
  bill_payments_payer_fk: 'Choose an account of the company that paid',
  bill_payments_check_once: 'That check number is already recorded for this account',
  bill_payments_check_number: 'Enter the check number',
  bill_payments_request_id_key: 'This payment was already recorded',
  vendors_name_key: 'A vendor with that name already exists',
}
export function apConstraintMessage(err: { message?: string } | null | undefined): string | null {
  const named = /constraint "([a-z0-9_]+)"/.exec(err?.message ?? '')
  return named ? CONSTRAINT_WORDS[named[1]] ?? null : null
}

// ── Aged payables ──────────────────────────────────────────────────────────────────────────────
export type AgingItem = { bill_id: string; vendor_id: string; vendor_name: string; kind: 'bill' | 'credit'; bill_number: string; bill_date: string; due_date: string; open_cents: number }
export type AgingRaw = {
  entity_id: string; entity_name: string; basis: 'accrual' | 'cash'; as_of: string; payable_account_id: string | null
  total_cents: number; ledger_cents: number | null; items: AgingItem[]
  other_entries: { entry_id: string; entry_date: string; memo: string; source: string; cents: number }[]
}
export const AGING_BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'over_90'] as const
export type AgingBucket = (typeof AGING_BUCKETS)[number]
export type AgingBuckets = Record<AgingBucket, number>

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
export function bucketOf(dueDate: string, asOf: string): AgingBucket {
  const late = daysBetween(dueDate, asOf)
  return late <= 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : late <= 90 ? 'd61_90' : 'over_90'
}

const emptyBuckets = (): AgingBuckets => ({ current: 0, d1_30: 0, d31_60: 0, d61_90: 0, over_90: 0 })

/**
 * One company's aged payables. `tie`:
 *   ties        open bills equal the accounts payable account on that date, to the cent
 *   differs     they do not (difference_cents = open bills less ledger; other_entries shows what has no bill)
 *   cash        cash basis: unpaid bills are not in the ledger, so there is nothing to tie
 *   no_account  the company has no accounts payable account chosen
 */
export function buildAging(raw: AgingRaw) {
  const vendors = new Map<string, { vendor_id: string; vendor_name: string; buckets: AgingBuckets; total_cents: number }>()
  const buckets = emptyBuckets()
  let total = 0
  const items = raw.items.map((i) => {
    const cents = Number(i.open_cents)
    if (!Number.isSafeInteger(cents)) throw new Error(`aged payables: open amount of ${i.bill_id} is not whole cents`)
    const bucket = bucketOf(i.due_date, raw.as_of)
    const v = vendors.get(i.vendor_id) ?? { vendor_id: i.vendor_id, vendor_name: i.vendor_name, buckets: emptyBuckets(), total_cents: 0 }
    v.buckets[bucket] += cents
    v.total_cents += cents
    vendors.set(i.vendor_id, v)
    buckets[bucket] += cents
    total += cents
    return { ...i, open_cents: cents, bucket, days_late: Math.max(0, daysBetween(i.due_date, raw.as_of)) }
  })
  if (total !== Number(raw.total_cents)) throw new Error('aged payables: the bills do not add up to the total')
  const ledger = raw.ledger_cents === null ? null : Number(raw.ledger_cents)
  const difference = raw.basis === 'accrual' && ledger !== null ? total - ledger : null
  const tie: 'ties' | 'differs' | 'cash' | 'no_account' = raw.basis === 'cash' ? 'cash' : ledger === null ? 'no_account' : difference === 0 ? 'ties' : 'differs'
  return {
    entity_id: raw.entity_id, entity_name: raw.entity_name, basis: raw.basis, as_of: raw.as_of, payable_account_id: raw.payable_account_id,
    total_cents: total, ledger_cents: ledger, difference_cents: difference, tie, buckets,
    vendors: [...vendors.values()].sort((a, b) => a.vendor_name.localeCompare(b.vendor_name)),
    items, other_entries: raw.other_entries,
  }
}
export type Aging = ReturnType<typeof buildAging>
