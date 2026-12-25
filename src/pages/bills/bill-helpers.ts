import { formatCurrency } from '../../lib/format'

export type Company = { id: string; name: string; accounting_basis: 'accrual' | 'cash'; ledger_start_date: string | null }
export type Account = { id: string; number: string | null; qb_name: string; account_type: string; qb_account_type: string | null; is_active: boolean }
export type Vendor = {
  id: string; name: string; legal_name: string | null; email: string | null; phone: string | null; address: string | null; trade: string | null
  tax_classification: string | null; is_attorney: boolean; tin_last4: string | null; w9_received_on: string | null; coi_expires_on: string | null
  default_tax_box: TaxBox | null; is_active: boolean; notes: string | null
}
export type Property = { id: string; name: string; gl_entity_id: string | null }
export type TaxBox = 'nec' | 'rent' | 'attorney_gross' | 'none'
export type BillRow = {
  id: string; entity_id: string; entity_name: string; vendor_id: string; vendor_name: string; kind: 'bill' | 'credit'; bill_number: string
  bill_date: string; due_date: string; total_cents: number; open_cents: number; status: 'draft' | 'approved' | 'void'; version: number; is_opening: boolean
}
export type BillLine = {
  id: string; line_no: number; account_id: string; account_name: string; amount_cents: number; memo: string | null
  property_id: string | null; property_name: string | null; category: string | null; recoverable: boolean; tax_box: TaxBox | null
}
export type BillDetailData = BillRow & {
  memo: string | null; posting_date: string | null; created_by: string; edited_by: string[]; approval_block: string | null; approved_by: string | null; voided_by: string | null; void_date: string | null; void_reason: string | null
  lines: BillLine[]; warnings: { code: string; message: string; needs_ack: boolean }[]
  payments: { payment_id: string; payment_date: string; method: string; reference: string | null; status: 'posted' | 'void'; applied_cents: number; void_date: string | null; payer_name: string | null }[]
}
export type PaymentRow = {
  id: string; entity_name: string; payer_name: string | null; vendor_name: string; payment_date: string; method: string; reference: string | null; account_name: string | null; amount_cents: number
  status: 'posted' | 'void'; void_date: string | null; bills: { bill_id: string; bill_number: string; kind: 'bill' | 'credit'; amount_cents: number }[]
}

export const CATEGORIES: [string, string][] = [['maintenance', 'Maintenance'], ['utilities', 'Utilities'], ['taxes', 'Property taxes'], ['insurance', 'Insurance'], ['management', 'Management'], ['capital', 'Capital'], ['other', 'Other']]
export const TAX_BOX_LABELS: [TaxBox, string][] = [['nec', 'Services (1099-NEC)'], ['rent', 'Rent (1099-MISC)'], ['attorney_gross', 'Attorney settlement (1099-MISC)'], ['none', 'Not reported']]
export const METHODS: [string, string][] = [['check', 'Check'], ['ach', 'ACH'], ['wire', 'Wire'], ['credit_card', 'Card'], ['payment_network', 'Payment app (PayPal, Venmo)'], ['cash', 'Cash'], ['other', 'Other']]
export const methodLabel = (m: string) => METHODS.find(([k]) => k === m)?.[1] ?? 'Credit applied'

export const money = (cents: number) => formatCurrency(cents / 100)
/** What a person types ("$1,250.5") as exact cents, or null. No floating point. */
export function typedCents(input: string): number | null {
  const m = /^(-)?\$?(\d{1,9}|\d{1,3}(?:,\d{3}){1,2})(?:\.(\d{1,2}))?$/.exec(input.trim().replace(/^\$-/, '-$'))
  if (!m) return null
  const cents = Number(m[2].replace(/,/g, '')) * 100 + Number((m[3] ?? '').padEnd(2, '0'))
  return m[1] && cents ? -cents : cents
}
/** Cents as the API's exact decimal string. */
export const exact = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`

export const accountLabel = (a: Account) => `${a.number ? `${a.number} · ` : ''}${a.qb_name}`
const byLabel = (a: Account, b: Account) => accountLabel(a).localeCompare(accountLabel(b), 'en-US', { numeric: true })
/** Accounts a bill line may use: expenses first, then assets that are not bank or receivable accounts. */
export const lineAccounts = (all: Account[]) => {
  const ok = all.filter((a) => a.is_active && (a.account_type === 'expense' || (a.account_type === 'asset' && !['BANK', 'AR'].includes(a.qb_account_type ?? ''))))
  return [...ok.filter((a) => a.account_type === 'expense').sort(byLabel), ...ok.filter((a) => a.account_type === 'asset').sort(byLabel)]
}
/** Accounts money can leave: bank accounts, plus credit cards for a card payment. */
export const payAccounts = (all: Account[], method: string) => all.filter((a) => a.is_active
  && ((a.account_type === 'asset' && (a.qb_account_type ?? 'BANK') === 'BANK') || (method === 'credit_card' && a.qb_account_type === 'CCARD'))).sort(byLabel)

/** A starting guess from the account name; the person can change it. */
export function guessCategory(a: Account | undefined): string {
  if (!a) return 'maintenance'
  if (a.account_type === 'asset') return 'capital'
  const n = a.qb_name.toLowerCase()
  if (/insur/.test(n)) return 'insurance'
  if (/\btax/.test(n)) return 'taxes'
  if (/util|water|electric|\bgas\b|sewer|storm/.test(n)) return 'utilities'
  if (/manage/.test(n)) return 'management'
  if (/repair|mainten|landscap|snow|clean|janitor|hvac|plumb|roof|paving|trash/.test(n)) return 'maintenance'
  return 'other'
}

export function billStatus(b: Pick<BillRow, 'status' | 'open_cents' | 'total_cents' | 'due_date' | 'kind'>, today: string): { label: string; tone: 'active' | 'danger' | 'neutral' | 'warning' } {
  if (b.status === 'void') return { label: 'Void', tone: 'neutral' }
  if (b.status === 'draft') return { label: 'Needs approval', tone: 'warning' }
  if (b.open_cents === 0) return { label: b.kind === 'credit' ? 'Used' : 'Paid', tone: 'active' }
  if (b.kind === 'credit') return { label: 'Credit open', tone: 'neutral' }
  if (b.due_date < today) return { label: 'Past due', tone: 'danger' }
  return b.open_cents < b.total_cents ? { label: 'Part paid', tone: 'neutral' } : { label: 'Open', tone: 'neutral' }
}

/** The ledger's calendar day (US Central), as the server uses. */
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
export const addDays = (d: string, n: number) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10) : d)
/** Last day of a "YYYY-MM" month, or null when it is not one. */
export const monthEnd = (ym: string | null) => {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(ym ?? '')
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).toISOString().slice(0, 10) : null
}
