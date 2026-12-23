// What this browser remembers of a payment that is not finished. The request id is what makes a second try the SAME
// payment to the server and to Stripe, so losing it is what turns a retry into a second debit. It used to live only
// in the Pay page, and that page can be rebuilt under the tenant: a reload, or switching to the bank's tab and back.
export interface PaySelection { tenantId: string; leaseId: string; chargeIds: string[]; amountCents: number }
export interface PayAttempt {
  requestId: string
  paymentMethodId: string | null
  /** When the payment was handed to the server and no clear answer came back. Null: it was never sent, or was refused. */
  sentAt: number | null
  /** When the bank account was linked. A try that was never sent forgets the account soon: see LINK_MS. */
  linkedAt: number | null
  startedAt: number
  amountCents: number
}
type Kept = Record<string, PayAttempt>

const KEEP_MS = 30 * 86_400_000
/** An account linked for a payment that was never sent is not debited later without asking: it is linked again. */
const LINK_MS = 10 * 60_000
/** Bank payments show in the history long before this. */
const WARN_MS = 3 * 86_400_000

/**
 * Used when the browser refuses to store anything: still survives the page being rebuilt, though not a reload. A full
 * store can often still be read, so once a write failed this copy is the one that counts, not the old text there.
 */
const inMemory = new Map<string, string>()
const store = {
  get: (k: string) => { if (inMemory.has(k)) return inMemory.get(k)!; try { return localStorage.getItem(k) } catch { return null } },
  set: (k: string, v: string) => {
    try { localStorage.setItem(k, v); inMemory.delete(k) } catch { inMemory.set(k, v) }
  },
}
const keyOf = (tenantId: string) => `ora-portal-payment:${tenantId}`
/** The same charges for the same money on the same lease is the same payment; anything else is another one. */
const nameOf = (s: PaySelection) => [s.leaseId, s.amountCents, ...[...s.chargeIds].sort()].join('|')

function isAttempt(a: unknown): a is PayAttempt {
  const x = a as PayAttempt | null
  return !!x && typeof x.requestId === 'string' && typeof x.startedAt === 'number' && typeof x.amountCents === 'number'
    && (x.paymentMethodId === null || typeof x.paymentMethodId === 'string') && (x.sentAt === null || typeof x.sentAt === 'number') && (x.linkedAt === null || typeof x.linkedAt === 'number')
}
function read(tenantId: string, now: number): Kept {
  try {
    const all = JSON.parse(store.get(keyOf(tenantId)) ?? '{}') as Record<string, unknown>
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, PayAttempt] => isAttempt(e[1]) && now - Math.max(e[1].startedAt, e[1].sentAt ?? 0) < KEEP_MS)
      .map(([k, a]) => [k, a.sentAt === null && a.paymentMethodId !== null && now - (a.linkedAt ?? 0) > LINK_MS ? { ...a, paymentMethodId: null, linkedAt: null } : a]))
  } catch { return {} }
}
const write = (tenantId: string, all: Kept) => store.set(keyOf(tenantId), JSON.stringify(all))

export const payMemory = {
  /** The unfinished try of this payment, or a new one. Kept at once, so a second tab finds it. */
  open(s: PaySelection, now = Date.now()): PayAttempt {
    const all = read(s.tenantId, now)
    const found = all[nameOf(s)]
    if (found) return found
    const made: PayAttempt = { requestId: crypto.randomUUID(), paymentMethodId: null, sentAt: null, linkedAt: null, startedAt: now, amountCents: s.amountCents }
    write(s.tenantId, { ...all, [nameOf(s)]: made })
    return made
  },
  /**
   * Changes the kept try, if it is still this one. Another tab may have finished it and begun the next meanwhile:
   * writing over that one would lose the id of a payment that is on its way.
   */
  update(s: PaySelection, requestId: string, over: Partial<Pick<PayAttempt, 'paymentMethodId' | 'sentAt' | 'linkedAt'>>, now = Date.now()): void {
    const all = read(s.tenantId, now)
    const kept = all[nameOf(s)]
    if (kept?.requestId === requestId) write(s.tenantId, { ...all, [nameOf(s)]: { ...kept, ...over } })
  },
  /** The payment went through, or the server says this try is dead: the next one is a new payment. */
  close(s: PaySelection, requestId: string, now = Date.now()): void {
    const all = read(s.tenantId, now)
    if (all[nameOf(s)]?.requestId !== requestId) return
    delete all[nameOf(s)]
    write(s.tenantId, all)
  },
  /** Payments sent in the last days whose answer never came, newest first. */
  unanswered(tenantId: string, now = Date.now()): { amountCents: number; sentAt: number }[] {
    return Object.values(read(tenantId, now)).flatMap((a) => (a.sentAt !== null && now - a.sentAt < WARN_MS ? [{ amountCents: a.amountCents, sentAt: a.sentAt }] : []))
      .sort((a, b) => b.sentAt - a.sentAt)
  },
}
