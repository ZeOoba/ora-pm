// What this browser remembers of a payment that is not finished. The request id is what makes a second try the SAME
// payment to the server and to Stripe, so losing it is what turns a retry into a second debit. It used to live only
// in the Pay page, and that page can be rebuilt under the tenant: a reload, or switching to the bank's tab and back.
export interface PaySelection { tenantId: string; leaseId: string; chargeIds: string[]; amountCents: number }
export interface PayAttempt {
  requestId: string
  paymentMethodId: string | null
  /** When the payment was handed to the server and no clear answer came back. Null: it was never sent, or was refused. */
  sentAt: number | null
  startedAt: number
  amountCents: number
}
type Kept = Record<string, PayAttempt>

const KEEP_MS = 30 * 86_400_000
/** Bank payments show in the history long before this. */
const WARN_MS = 3 * 86_400_000

/** Used when the browser refuses to store anything: still survives the page being rebuilt, though not a reload. */
const inMemory = new Map<string, string>()
const store = {
  get: (k: string) => { try { return localStorage.getItem(k) ?? inMemory.get(k) ?? null } catch { return inMemory.get(k) ?? null } },
  set: (k: string, v: string) => { inMemory.set(k, v); try { localStorage.setItem(k, v) } catch { /* inMemory has it */ } },
}
const keyOf = (tenantId: string) => `ora-portal-payment:${tenantId}`
/** The same charges for the same money on the same lease is the same payment; anything else is another one. */
const nameOf = (s: PaySelection) => [s.leaseId, s.amountCents, ...[...s.chargeIds].sort()].join('|')

function isAttempt(a: unknown): a is PayAttempt {
  const x = a as PayAttempt | null
  return !!x && typeof x.requestId === 'string' && typeof x.startedAt === 'number' && typeof x.amountCents === 'number'
    && (x.paymentMethodId === null || typeof x.paymentMethodId === 'string') && (x.sentAt === null || typeof x.sentAt === 'number')
}
function read(tenantId: string, now: number): Kept {
  try {
    const all = JSON.parse(store.get(keyOf(tenantId)) ?? '{}') as Record<string, unknown>
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, PayAttempt] => isAttempt(e[1]) && now - Math.max(e[1].startedAt, e[1].sentAt ?? 0) < KEEP_MS))
  } catch { return {} }
}
const write = (tenantId: string, all: Kept) => store.set(keyOf(tenantId), JSON.stringify(all))

export const payMemory = {
  /** The unfinished try of this payment, or a new one. Kept at once, so a second tab finds it. */
  open(s: PaySelection, now = Date.now()): PayAttempt {
    const all = read(s.tenantId, now)
    const found = all[nameOf(s)]
    if (found) return found
    const made: PayAttempt = { requestId: crypto.randomUUID(), paymentMethodId: null, sentAt: null, startedAt: now, amountCents: s.amountCents }
    write(s.tenantId, { ...all, [nameOf(s)]: made })
    return made
  },
  save(s: PaySelection, a: PayAttempt, now = Date.now()): void {
    write(s.tenantId, { ...read(s.tenantId, now), [nameOf(s)]: a })
  },
  /** The payment went through, or the server says this try is dead: the next one is a new payment. */
  close(s: PaySelection, now = Date.now()): void {
    const all = read(s.tenantId, now)
    delete all[nameOf(s)]
    write(s.tenantId, all)
  },
  /** Payments sent in the last days whose answer never came, newest first. */
  unanswered(tenantId: string, now = Date.now()): { amountCents: number; sentAt: number }[] {
    return Object.values(read(tenantId, now)).flatMap((a) => (a.sentAt !== null && now - a.sentAt < WARN_MS ? [{ amountCents: a.amountCents, sentAt: a.sentAt }] : []))
      .sort((a, b) => b.sentAt - a.sentAt)
  },
}
export type PayMemory = Pick<typeof payMemory, 'open' | 'save' | 'close'>
