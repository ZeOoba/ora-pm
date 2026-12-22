import { signedDollars } from '../books/ar-posting-helpers'
import type { GlAccount } from '../books/ChartOfAccounts'

export type DepositKind = 'received' | 'refunded' | 'applied_rent' | 'applied_damages' | 'interest' | 'transferred_lease' | 'transferred_owner'

/** What happened, in the bookkeeper's words, the account it needs, and what the books will show. */
export const KINDS: { kind: DepositKind; label: string; accountLabel?: string; accountTypes?: string[]; effect: string }[] = [
  { kind: 'received', label: 'Tenant paid a deposit', accountLabel: 'Bank account it went into', accountTypes: ['asset', 'liability'], effect: 'Raises the bank balance and the deposit owed back to the tenant. It is not income.' },
  { kind: 'refunded', label: 'Refunded to the tenant', accountLabel: 'Bank account it was paid from', accountTypes: ['asset', 'liability'], effect: 'Lowers the bank balance and the deposit held. Make the payment at the bank; this only records it.' },
  { kind: 'applied_rent', label: 'Used for unpaid rent or charges', effect: 'Lowers what the tenant owes and the deposit held. It appears on the tenant\'s account as a payment and reaches the ledger with the next AR posting run.' },
  { kind: 'applied_damages', label: 'Used for damages not billed', accountLabel: 'Income or repair account', accountTypes: ['income', 'expense'], effect: 'Lowers the deposit held and adds to the account you choose. Use this only if the damage was not billed to the tenant.' },
  { kind: 'interest', label: 'Interest owed on the deposit', accountLabel: 'Interest expense account', accountTypes: ['expense'], effect: 'Raises the deposit owed back to the tenant and records an expense.' },
  { kind: 'transferred_lease', label: 'Moved to another lease', effect: 'Moves the deposit to the other lease. The company total does not change.' },
  { kind: 'transferred_owner', label: 'Transferred to a new owner', accountLabel: 'Account it was credited through', accountTypes: ['asset', 'liability'], effect: 'Lowers the deposit held. Choose the bank or closing account the buyer was credited through.' },
]
export const kindOf = (k: DepositKind) => KINDS.find((x) => x.kind === k)!

const WHAT: Record<string, string> = {
  opening: 'Carried in from the old books', received: 'Received', interest: 'Interest owed', refunded: 'Refunded', applied_rent: 'Used for unpaid charges',
  owed_back: 'Owed back: refunded, then its payment was returned', owed_back_paid: 'Owed back, now settled',
  applied_damages: 'Used for damages', transferred_lease: 'Moved to another lease', transferred_owner: 'Transferred to a new owner', transferred_in: 'Moved in from another lease',
  billed_charge: 'Billed to the tenant', billed_charge_void: 'Billed deposit voided', billed_charge_void_pre: 'Earlier billed deposit voided', billed_before_start: 'Billed and paid before the ledger start',
  billed_cash_payment: 'Paid by the tenant', billed_cash_payment_return: 'Payment returned', billed_cash_charge: 'Tenant credit used', billed_cash_charge_void: 'Billed deposit voided',
}
export function whatLabel(what: string): string {
  if (WHAT[what]) return WHAT[what]
  return what.startsWith('void_') ? `Void: ${(WHAT[what.slice(5)] ?? what.slice(5)).toLowerCase()}` : what.replace(/_/g, ' ')
}

export type DepositStatus = 'match' | 'short' | 'over' | 'ended_holding' | 'closed'
export function statusView(status: DepositStatus): { label: string; tone: 'active' | 'warning' | 'danger' | 'neutral' } {
  switch (status) {
    case 'match': return { label: 'Matches lease', tone: 'active' }
    case 'short': return { label: 'Less than lease', tone: 'warning' }
    case 'over': return { label: 'More than lease', tone: 'warning' }
    case 'ended_holding': return { label: 'Lease ended, still held', tone: 'danger' }
    default: return { label: 'Closed', tone: 'neutral' }
  }
}

/** "$1,250.5" → "1250.5"; anything that is not a plain positive amount → null. Exact text, never a float. */
export function cleanAmount(input: string): string | null {
  const s = input.trim().replace(/^\$/, '').trim()
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null
  const out = s.replace(/,/g, '')
  return /[1-9]/.test(out) ? out : null
}
export const centsOf = (amount: string): number => {
  const [d, c = ''] = amount.split('.')
  return Number(d) * 100 + Number(c.padEnd(2, '0'))
}
export const toAmount = (cents: number): string => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The month-end close links here with ?entity=<id>&month=YYYY-MM: open that company as of that month end (or today if sooner). */
export function linkTarget(params: URLSearchParams, today: string): { entityId: string; asOf: string } {
  const e = params.get('entity') ?? ''
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(params.get('month') ?? '')
  const end = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).toISOString().slice(0, 10) : today
  return { entityId: UUID.test(e) ? e.toLowerCase() : '', asOf: end < today ? end : today }
}

export const accountName = (a: GlAccount) => `${a.number ? `${a.number} ` : ''}${a.qb_name}`
export function accountChoices(accounts: GlAccount[], types: string[]): GlAccount[] {
  return accounts.filter((a) => a.is_active && types.includes(a.account_type))
    .sort((a, b) => types.indexOf(a.account_type) - types.indexOf(b.account_type) || accountName(a).localeCompare(accountName(b), 'en-US', { numeric: true }))
}

export function tieMessage(t: { ledger_cents: number; register_cents: number; difference_cents: number }, opening: { ledger_cents: number | null; listed: boolean }): string {
  if (t.difference_cents === 0) return 'Deposits per lease equal the ledger account.'
  if (!opening.listed && (opening.ledger_cents ?? 0) > 0) return `${signedDollars(opening.ledger_cents ?? 0)} came in with the opening balance. Enter which leases it belongs to below.`
  return `The ledger account and the leases differ by ${signedDollars(t.difference_cents)}. Reverse any hand-made entry in that account and record it here instead.`
}
