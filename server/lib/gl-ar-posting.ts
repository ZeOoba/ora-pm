// B8 slice 3: plan an LLC's AR posting run ("post through <date>") for an accrual-basis LLC.
// FINANCIAL-DECISION CODE (refute-gated). The plan decides WHAT posts and when; migration 0028's
// gl_post_ar_batch builds every journal entry itself from the source rows and the account roles,
// and a deferred check verifies each posting against its source, so this file cannot post a
// wrong amount or account. Its job is to choose exactly the items the rules call for, in order,
// and to show the person running it what will happen before it does.
//
// Rules (mirroring 0028):
//   charge          dated charge_date ≥ start date, ≤ through; skipped if voided on or before
//                   through without ever having posted (no entry for something never billed)
//   charge_void     a posted charge, voided; dated max(void date, charge date) ≤ through
//   charge_void_pre a pre-start charge counted at the tie-out, voided; dated max(void date, start)
//   payment         received (ACH succeeded; check/wire/other), dated payment_date ≥ start; or a
//                   pre-start payment the tie-out did NOT count (cleared later), dated the start date
//   payment_return  a posted payment now failed/returned; dated by the status change (else through), or for a
//                   check, wire or other payment by the bank's date (returned_on, 0053). Such a payment did come
//                   in, so when neither has posted yet both do, each on its own day
//   payment_return_pre  a pre-start payment counted at the tie-out, now failed/returned
// Any of these dated in a locked month posts on the first day of the next open month.
// Anything the rules cannot place (a pre-start charge or payment created after the tie-out, a
// counted payment now back in a pending state) is listed under `attention` and never posted.

// ── Does a payment count? One place for every reader (the SQL twins are in migration 0053) ───────
// A check, wire or other manual payment has no status until the bank returns it: then stripe_status is
// 'returned' and returned_on is the bank's date. It counted until that day, so earlier months do not change.
// An online (ACH) payment counts only while it reads 'succeeded', as always.
export type PaymentState = { method: string; stripe_status: string | null; returned_on?: string | null }

const MANUAL = new Set(['check', 'wire', 'other'])
export const isManualPayment = (p: { method: string }) => MANUAL.has(p.method)

/** A manual payment the bank sent back. Never true for ACH. */
export const isReturnedManual = (p: PaymentState) => isManualPayment(p) && p.stripe_status === 'returned'

/** Counts as paid today: ar_ledger's rule. */
export const paymentCounts = (p: PaymentState) => (p.method === 'ach_stripe' ? p.stripe_status === 'succeeded' : isManualPayment(p) && p.stripe_status !== 'returned')

/** Counted at the end of a day (gl_payment_counts_on): a returned manual payment counts until its return. */
export const paymentCountsOn = (p: PaymentState, asOf: string) => paymentCounts(p) || (isReturnedManual(p) && !!p.returned_on && p.returned_on > asOf)

/** The date of a returned manual payment, or an error: without it nothing can say which month changes. */
export function returnDate(p: PaymentState & { id: string }): string | null {
  if (!isReturnedManual(p)) return null
  if (!p.returned_on) throw new Error(`malformed returned_on date on payment ${p.id}`)
  return p.returned_on
}

/** PostgREST filter for "counts today" (ar_ledger's rule), for queries that only need to know one exists. */
export const COUNTS_FILTER = 'and(method.in.(check,wire,other),or(stripe_status.is.null,stripe_status.neq.returned)),and(method.eq.ach_stripe,stripe_status.eq.succeeded)'

export const CHARGE_TYPES = ['rent', 'cam_estimate', 'cam_true_up', 'late_fee', 'security_deposit', 'utility_water', 'utility_gas', 'utility_electric', 'utility_other', 'percentage_rent', 'other'] as const
// 'balance_forward' (0032): income when cash pays a balance forward from QuickBooks on a cash-basis
// LLC; unmapped, it falls back to 'rent' (arRoleAccount, mirroring gl_ar_account).
export const AR_ROLES = ['ar', 'undeposited_funds', 'prepaid_rent', ...CHARGE_TYPES, 'balance_forward'] as const
export type ArRole = (typeof AR_ROLES)[number]

/** The account a role posts to: its own mapping, or for 'balance_forward' the rent mapping (0032 BF2). */
export function arRoleAccount(roles: Partial<Record<ArRole, string>>, role: ArRole): string | undefined {
  return roles[role] ?? (role === 'balance_forward' ? roles.rent : undefined)
}

/** The planners' message for an unmapped role. */
export function unmappedRoleMessage(role: ArRole): string {
  return role === 'balance_forward'
    ? 'map an account to "balance forward" (or "rent", its default) before posting (Books › AR posting › Accounts)'
    : `map an account to "${role.replace(/_/g, ' ')}" before posting (Books › AR posting › Accounts)`
}

/** A live balance forward from QuickBooks (0030) as the planners see it. */
export type LiveBalanceForward = { id: string; lease_id: string; as_of: string; amount: number | string }

/** Attention for a live balance forward the tie-out did not count (the database prevents this; defensive). */
export function uncountedForwardMessage(bf: LiveBalanceForward, startDate: string): string {
  return `balance forward from QuickBooks dated ${bf.as_of} is not in the AR tie-out (ledger start ${startDate}): it is in the app balance but not in the ledger. `
    + 'It can no longer be re-imported for this LLC: void it, or post a manual journal entry for the same amount.'
}
export type ArKind = 'charge' | 'charge_void' | 'charge_void_pre' | 'payment' | 'payment_return' | 'payment_return_pre'

export type ArCharge = { id: string; lease_id: string; charge_date: string; type: string; amount: number | string; description?: string | null; voided_at: string | null }
export type ArPayment = { id: string; lease_id: string; payment_date: string; amount: number | string; method: string; stripe_status: string | null; status_changed_at: string | null; returned_on?: string | null }
export type ArPlanInput = {
  startDate: string
  through: string
  charges: ArCharge[]
  payments: ArPayment[]
  postings: { kind: ArKind; source_id: string }[]
  tieoutItems: { kind: 'charge' | 'payment' | 'balance_forward'; source_id: string; counted: boolean; cents?: number }[]
  roles: Partial<Record<ArRole, string>>
  /** Locked periods (first of month, YYYY-MM-01); their activity posts in the next open month. */
  lockedMonths?: string[]
  /** Live balance forwards the tie-out did NOT count (0032: inside the opening AR when counted; nothing posts for them). */
  liveBalanceForwards?: LiveBalanceForward[]
}
export type ArItem = { kind: ArKind; source_id: string; lease_id: string; date: string; cents: number; label: string; debit_role: ArRole; credit_role: ArRole }
export type ArPlan = {
  items: ArItem[]
  attention: { source_id: string; kind: 'charge' | 'payment' | 'balance_forward'; message: string }[]
  skipped: number
  errors: string[]
  /** Net change per role across the run, in cents (debits positive). */
  by_role: Partial<Record<ArRole, number>>
}

/** US Central calendar day of a timestamp (matches 0028's gl_central_date / gl_today). */
export function centralDate(ts: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts))
}

/** Exact cents for a NUMERIC dollar amount as PostgREST returns it; null if not whole cents. */
export function exactCents(amount: number | string): number | null {
  const s = typeof amount === 'number' ? String(amount) : amount.trim()
  const m = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(s)
  if (!m) return null
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
  return Number.isSafeInteger(cents) ? cents : null
}

export const counts = (p: ArPayment) => (p.method === 'ach_stripe' ? p.stripe_status === 'succeeded' : !isReturnedManual(p))
export const failed = (p: ArPayment) => (p.method === 'ach_stripe' && (p.stripe_status === 'failed' || p.stripe_status === 'returned')) || isReturnedManual(p)
/** The day a payment failed or came back (gl_payment_ended_on). */
export const endedOn = (p: ArPayment) => p.returned_on ?? (p.status_changed_at ? centralDate(p.status_changed_at) : null)
const max = (a: string, b: string) => (a > b ? a : b)
const RANK: Record<ArKind, number> = { charge: 0, payment: 1, charge_void: 2, charge_void_pre: 2, payment_return: 3, payment_return_pre: 3 }

/** First day of the month after `d` (YYYY-MM-DD). */
function nextMonth(d: string): string {
  const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7))
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
}

export function planArRun(input: ArPlanInput): ArPlan {
  const { startDate: start, through } = input
  const plan: ArPlan = { items: [], attention: [], skipped: 0, errors: [], by_role: {} }
  const posted = new Set(input.postings.map((p) => `${p.kind}:${p.source_id}`))
  const snap = new Map(input.tieoutItems.map((i) => [`${i.kind}:${i.source_id}`, i.counted]))
  const locked = new Set(input.lockedMonths ?? [])
  // Matches 0028's gl_first_open_date: activity dated in a locked month posts on the first day of
  // the next open month (REFUTE-6 H3).
  const firstOpen = (d: string) => { let v = d; while (locked.has(`${v.slice(0, 7)}-01`)) v = nextMonth(v); return v }
  const add = (item: Omit<ArItem, 'cents'> & { cents: number | null }, what: string, amount: number | string) => {
    if (item.date > through) return
    if (item.cents === null) { plan.errors.push(`${what}: amount ${String(amount)} is not a whole number of cents`); return }
    const full = item as ArItem
    plan.items.push(full)
    plan.by_role[full.debit_role] = (plan.by_role[full.debit_role] ?? 0) + full.cents
    plan.by_role[full.credit_role] = (plan.by_role[full.credit_role] ?? 0) - full.cents
  }

  for (const c of input.charges) {
    const cents = exactCents(c.amount)
    const what = `charge ${c.id} (${c.type}, ${c.charge_date})`
    const type = c.type as ArRole
    const label = `${c.type.replace(/_/g, ' ')} ${c.charge_date}${c.description ? ` — ${c.description}` : ''}`
    const voidDate = c.voided_at ? centralDate(c.voided_at) : null
    if (c.charge_date >= start) {
      const isPosted = posted.has(`charge:${c.id}`)
      let postsNow = false
      if (!isPosted) {
        if (cents === 0) { plan.skipped++; continue }
        if (voidDate && voidDate <= through) { plan.skipped++; continue } // voided before it ever posted: nothing to book
        const d = firstOpen(c.charge_date)
        if (d <= through) {
          add({ kind: 'charge', source_id: c.id, lease_id: c.lease_id, date: d, cents, label, debit_role: 'ar', credit_role: type }, what, c.amount)
          postsNow = cents !== null
        }
      }
      if (voidDate && (isPosted || postsNow) && !posted.has(`charge_void:${c.id}`)) {
        add({ kind: 'charge_void', source_id: c.id, lease_id: c.lease_id, date: firstOpen(max(voidDate, c.charge_date)), cents, label: `void of ${label}`, debit_role: type, credit_role: 'ar' }, what, c.amount)
      }
      continue
    }
    // Pre-start: its AR came in with the opening balance (if the tie-out counted it).
    const counted = snap.get(`charge:${c.id}`)
    if (counted === undefined) {
      plan.attention.push({ source_id: c.id, kind: 'charge', message: `${label}: dated before the ledger start date but added after the AR tie-out, so it is in neither QuickBooks' opening balance nor the ledger. Enter it in QuickBooks for that period, or post a manual journal entry.` })
      continue
    }
    if (counted && voidDate && !posted.has(`charge_void_pre:${c.id}`)) {
      add({ kind: 'charge_void_pre', source_id: c.id, lease_id: c.lease_id, date: firstOpen(max(voidDate, start)), cents, label: `void of ${label} (opening AR)`, debit_role: type, credit_role: 'ar' }, what, c.amount)
    }
  }

  for (const p of input.payments) {
    const cents = exactCents(p.amount)
    const what = `payment ${p.id} (${p.payment_date})`
    const label = `${p.method === 'ach_stripe' ? 'ACH' : p.method} payment ${p.payment_date}`
    const statusDate = endedOn(p)
    const counted = p.payment_date < start ? snap.get(`payment:${p.id}`) : undefined
    if (p.payment_date < start && counted === undefined) {
      plan.attention.push({ source_id: p.id, kind: 'payment', message: `${label}: dated before the ledger start date but added after the AR tie-out. Record it in QuickBooks for that period, or post a manual journal entry.` })
      continue
    }
    const isPosted = posted.has(`payment:${p.id}`)
    if (counts(p)) {
      if (isPosted) continue
      if (p.payment_date >= start) {
        add({ kind: 'payment', source_id: p.id, lease_id: p.lease_id, date: firstOpen(p.payment_date), cents, label, debit_role: 'undeposited_funds', credit_role: 'ar' }, what, p.amount)
      } else if (counted === false) {
        add({ kind: 'payment', source_id: p.id, lease_id: p.lease_id, date: firstOpen(start), cents, label: `${label} (cleared after the tie-out)`, debit_role: 'undeposited_funds', credit_role: 'ar' }, what, p.amount)
      }
      continue
    }
    if (!failed(p)) {
      // Disputed, canceled or back in flight: nothing posts until it settles (REFUTE-6 L2).
      if ((isPosted && !posted.has(`payment_return:${p.id}`)) || counted === true) {
        plan.attention.push({ source_id: p.id, kind: 'payment', message: `${label}: in the ledger as received but now "${p.stripe_status ?? 'unknown'}". Nothing posts until Stripe settles it (succeeded again, or failed/returned). Check it in Stripe.` })
      }
      continue
    }
    let postsNow = false
    if (!isPosted && isReturnedManual(p) && p.payment_date >= start) {
      add({ kind: 'payment', source_id: p.id, lease_id: p.lease_id, date: firstOpen(p.payment_date), cents, label, debit_role: 'undeposited_funds', credit_role: 'ar' }, what, p.amount)
      postsNow = true // its return is dated the same day or later, so it never posts without the payment
    }
    if ((isPosted || postsNow) && !posted.has(`payment_return:${p.id}`)) {
      add({ kind: 'payment_return', source_id: p.id, lease_id: p.lease_id, date: firstOpen(max(statusDate ?? through, max(p.payment_date, start))), cents, label: `${label} ${p.stripe_status}`, debit_role: 'ar', credit_role: 'undeposited_funds' }, what, p.amount)
    } else if (counted === true && !posted.has(`payment_return_pre:${p.id}`)) {
      add({ kind: 'payment_return_pre', source_id: p.id, lease_id: p.lease_id, date: firstOpen(max(statusDate ?? start, start)), cents, label: `${label} ${p.stripe_status} (opening AR)`, debit_role: 'ar', credit_role: 'undeposited_funds' }, what, p.amount)
    }
  }

  plan.items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : RANK[a.kind] - RANK[b.kind] || (a.source_id < b.source_id ? -1 : 1)))
  const needed = new Set<ArRole>()
  for (const i of plan.items) { needed.add(i.debit_role); needed.add(i.credit_role) }
  for (const bf of input.liveBalanceForwards ?? []) {
    plan.attention.push({ source_id: bf.id, kind: 'balance_forward', message: uncountedForwardMessage(bf, input.startDate) })
  }
  for (const r of needed) if (!arRoleAccount(input.roles, r)) plan.errors.push(unmappedRoleMessage(r))
  return plan
}
