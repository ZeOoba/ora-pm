// One payment, whatever happens in between. The portal's own payment code against the real routes on the real schema,
// with a Stripe that keeps its idempotency rules. The only things made up are the bank and the failures.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Stripe from 'stripe'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { localToken } from '../../demo/adapter/supabase'

const USER = { id: 'c0000000-0000-4000-8000-000000000001', email: 'tenant@example.com' }
vi.mock('../../src/portal/lib/supabase-portal', () => ({ portalSupabase: { auth: { getSession: async () => ({ data: { session: signedIn ? { access_token: localToken(USER) } : null } }) } } }))
vi.mock('../../server/lib/rate-limit', () => ({ checkRateLimit: async () => (limited ? { allowed: false, retryAfterMs: 30_000 } : { allowed: true, retryAfterMs: 0 }) }))
// Its own tests: tests/middleware/aal-guard.test.ts. The local sign-in has no second factor to show.
vi.mock('../../server/middleware/aal-guard', () => ({ requireAal2: async (_c: unknown, next: () => Promise<void>) => next() }))
vi.mock('../../server/lib/stripe', () => ({ getStripe: () => bank }))

let signedIn = true
let limited = false
type Made = { params: string; result: unknown }
/** Stripe as far as this matters: a key gives its first answer again, and refuses other parameters. */
function newBank() {
  const seen = new Map<string, Made>()
  const once = async (made: unknown[], prefix: string, params: object, o: { idempotencyKey?: string } | undefined, extra: object) => {
    const p = JSON.stringify(params)
    const before = o?.idempotencyKey ? seen.get(o.idempotencyKey) : undefined
    if (before && before.params !== p) throw new Stripe.errors.StripeIdempotencyError({ message: 'Keys for idempotent requests can only be used with the same parameters', type: 'idempotency_error' } as never)
    if (before) return before.result
    const result = { id: `${prefix}_${made.length + 1}`, ...extra }
    made.push({ ...params, id: result.id })
    if (o?.idempotencyKey) seen.set(o.idempotencyKey, { params: p, result })
    return result
  }
  const b = {
    debits: [] as { amount: number; payment_method: string }[], customers_made: [] as object[], refuse: null as Error | null, afterwards: null as Error | null, slow: null as Promise<void> | null,
    customers: { create: async (p: object, o?: { idempotencyKey?: string }) => { await b.slow; return once(b.customers_made, 'cus', p, o, {}) } },
    setupIntents: { create: async () => ({ client_secret: 'seti' }) },
    paymentIntents: {
      create: async (p: object, o?: { idempotencyKey?: string }) => {
        await b.slow
        if (b.refuse) throw b.refuse
        const r = await once(b.debits, 'pi', p, o, { status: 'processing' })
        if (b.afterwards) throw b.afterwards // taken, and the answer to our server was lost
        return r
      },
    },
  }
  return b
}
let bank = newBank()
let linked = 0
/** Stripe.js in the browser: every linking gives another payment method, as the real one does. */
const browserStripe = (open?: Promise<void>) => Promise.resolve({ collectBankAccountForSetup: async () => { await open; return ({ setupIntent: { payment_method: `pm_${++linked}` } }) }, confirmUsBankAccountSetup: async () => ({}) } as never)

let sb: PgliteSupabase
/** What the wire does to the next calls of one route: 'lost before' never arrives, 'lost after' arrives and is not answered. */
let wire: { path: string; how: 'before' | 'after' | 'hang' }[] = []
const T = 'd0000000-0000-4000-8000-000000000001', L = 'd0000000-0000-4000-8000-000000000002'
const charges = ['e0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000002']
beforeAll(async () => {
  sb = await startPgliteSupabase()
  const toDatabase = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('/api/')) return toDatabase(input, init)
    const i = wire.findIndex((w) => url.endsWith(w.path))
    const fault = i < 0 ? null : wire.splice(i, 1)[0].how
    if (fault === 'before') throw new TypeError('Failed to fetch')
    if (fault === 'hang') return new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))))
    const res = await sb.request(url, { method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined, admin: null, headers: init?.headers as Record<string, string> })
    if (fault === 'after') throw new TypeError('Failed to fetch')
    return res
  }) as typeof fetch
}, 120_000)
afterAll(() => sb.stop())

/** What the browser has stored. A reload keeps it; the page's own code starts again. */
let stored: Map<string, string>
async function openPage(tenant: { stripe_customer_id?: string | null } = {}) {
  vi.resetModules()
  const { pay } = await import('../../src/portal/lib/pay-attempt')
  const { payMemory } = await import('../../src/portal/lib/pay-memory')
  const { portalApi } = await import('../../src/portal/lib/portal-api')
  const press = (ids = [charges[0]], cents = 100_000, over: { yesTo?: string; bankWindow?: Promise<void> } = {}) => pay({
    tenantId: T, tenant: { id: T, name: 'Harbor Tile', stripe_customer_id: null, ...tenant }, leaseId: L, chargeIds: ids, amountCents: cents, description: `Rent payment — ${ids.length} charge(s)`,
  }, { api: portalApi, stripe: browserStripe(over.bankWindow) }, over.yesTo).then((r) => ({ ok: true as const, ...r }), (e: Error) => ({ ok: false as const, message: e.message, asks: e.constructor.name === 'SecondPaymentError', requestId: (e as { about?: string }).about }))
  return { press, unanswered: () => payMemory.unanswered(T).length }
}
/** As if the first try were older than the few minutes in which the server only says "in progress". */
const settle = () => sb.pg.exec("UPDATE payments SET stripe_status = 'succeeded' WHERE stripe_status IN ('pending', 'processing')")
const later = (hours: number) => sb.pg.exec(`UPDATE payments SET created_at = created_at - interval '${hours} hours'`)
const rows = async () => (await sb.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM payments WHERE stripe_status <> 'failed'")).rows[0].n

beforeEach(async () => {
  await sb.reset(); wire = []; bank = newBank(); linked = 0; signedIn = true; limited = false; stored = new Map()
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v) } })
  vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {})
  await sb.pg.exec(`
    INSERT INTO auth.users (id, email) VALUES ('${USER.id}', '${USER.email}') ON CONFLICT DO NOTHING;
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('f0000000-0000-4000-8000-000000000001', 'Sample Park', '1 Sample Way', 'Sampleton', 'OH', '43001');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('f0000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000001', 'A', 1000);
    INSERT INTO tenants (id, name, auth_user_id, contact_email) VALUES ('${T}', 'Harbor Tile', '${USER.id}', 'ap@example.com');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly) VALUES ('${L}', 'f0000000-0000-4000-8000-000000000002', '${T}', 'active', '2020-01-01', '2035-12-31', 1000);
    INSERT INTO charges (id, lease_id, type, amount, charge_date, due_date, period_start, period_end, source, idempotency_key) VALUES
      ('${charges[0]}', '${L}', 'rent', 1000, '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-31', 'manual', 'a'), ('${charges[1]}', '${L}', 'rent', 3000, '2026-02-01', '2026-02-01', '2026-02-01', '2026-02-28', 'manual', 'b');`)
})

describe('a part of the balance ($1,000 of $4,000), so the server would accept it twice', () => {
  it('goes through once and is then forgotten: the same charges again are a new payment', async () => {
    const page = await openPage()
    expect(await page.press()).toMatchObject({ ok: true, deduped: false })
    expect(bank.debits).toHaveLength(1)
    expect(page.unanswered()).toBe(0)
    await settle()
    expect(await page.press()).toMatchObject({ ok: true, deduped: false })
    expect(bank.debits).toHaveLength(2)
  })
  it('the answer is lost, then the page is rebuilt or reloaded: pressing Pay again finds the first payment', async () => {
    wire = [{ path: '/payment-intent', how: 'after' }]
    const first = await openPage()
    expect(await first.press()).toMatchObject({ ok: false, message: expect.stringContaining('may already be processing') })
    const again = await openPage()
    expect(again.unanswered()).toBe(1) // the page says so before anything is pressed
    expect(await again.press()).toMatchObject({ ok: true, deduped: true })
    expect([bank.debits.length, await rows(), linked]).toEqual([1, 1, 1])
    expect(again.unanswered()).toBe(0)
  })
  it('the page is closed while the payment is on its way: it was kept before it was sent', async () => {
    let go = () => {}
    const page = await openPage({ stripe_customer_id: 'cus_1' })
    await sb.pg.exec(`UPDATE tenants SET stripe_customer_id = 'cus_1' WHERE id = '${T}'`)
    bank.slow = new Promise((r) => { go = r })
    const going = page.press()
    await vi.waitFor(async () => expect(await rows()).toBe(1))
    const back = await openPage({ stripe_customer_id: 'cus_1' })
    expect(back.unanswered()).toBe(1)
    expect(await back.press()).toMatchObject({ ok: false, message: expect.stringContaining('already in progress') })
    go()
    expect(await going).toMatchObject({ ok: true })
    expect(bank.debits).toHaveLength(1)
  })
  it('the request never arrived: the second try makes the payment, once', async () => {
    wire = [{ path: '/payment-intent', how: 'before' }]
    await (await openPage()).press()
    expect(await (await openPage()).press()).toMatchObject({ ok: true })
    expect(bank.debits).toHaveLength(1)
  })
  it('Stripe took it and our server never heard: in progress first, then the same payment', async () => {
    bank.afterwards = new Stripe.errors.StripeConnectionError({ message: 'down', type: 'api_error' } as never)
    await (await openPage()).press()
    bank.afterwards = null
    expect(await (await openPage()).press()).toMatchObject({ ok: false, message: expect.stringContaining('already in progress') })
    await later(1)
    expect(await (await openPage()).press()).toMatchObject({ ok: true })
    expect([bank.debits.length, await rows()]).toEqual([1, 1])
    await sb.pg.exec('DELETE FROM payments')
  })
  it('older than a day and still unclear: never a new payment behind the tenant’s back', async () => {
    bank.afterwards = new Stripe.errors.StripeConnectionError({ message: 'down', type: 'api_error' } as never)
    await (await openPage()).press()
    bank.afterwards = null
    await later(30)
    expect(await (await openPage()).press()).toMatchObject({ ok: false, message: expect.stringContaining('contact management') })
    expect(bank.debits).toHaveLength(1)
  })
  it('two presses at once are one payment', async () => {
    const page = await openPage()
    const both = await Promise.all([page.press(), page.press()])
    expect(bank.debits).toHaveLength(1)
    expect(both.some((r) => r.ok)).toBe(true)
  })
  it('the bank refuses: nothing was taken, and the next press is a new try with a newly linked account', async () => {
    bank.refuse = new Stripe.errors.StripeCardError({ message: 'Your bank account could not be used', type: 'card_error' } as never)
    const page = await openPage()
    expect(await page.press()).toMatchObject({ ok: false, asks: false, message: 'Your bank account could not be used' })
    expect(page.unanswered()).toBe(0)
    bank.refuse = null
    expect(await page.press()).toMatchObject({ ok: true, deduped: false })
    expect([bank.debits.length, bank.debits[0].payment_method]).toEqual([1, 'pm_2'])
  })
  it('the refusal itself is lost: the next press learns of it, and the one after starts again', async () => {
    bank.refuse = new Stripe.errors.StripeCardError({ message: 'Your bank account could not be used', type: 'card_error' } as never)
    wire = [{ path: '/payment-intent', how: 'after' }]
    await (await openPage()).press()
    bank.refuse = null
    const page = await openPage()
    expect(await page.press()).toMatchObject({ ok: false, asks: false, message: 'The earlier try of this payment did not go through. Press Pay to start again.' })
    expect(await page.press()).toMatchObject({ ok: true })
    expect(bank.debits).toHaveLength(1)
  })
  it('too many tries: says so; after a try in doubt it also keeps the doubt', async () => {
    limited = true
    const page = await openPage()
    expect(await page.press()).toMatchObject({ ok: false, asks: false, message: 'Too many payment requests — retry in 30s' })
    expect(page.unanswered()).toBe(0)
    limited = false; wire = [{ path: '/payment-intent', how: 'after' }]
    await page.press()
    limited = true
    expect(await page.press()).toMatchObject({ ok: false, message: expect.stringMatching(/retry in 30s\. An earlier try of this payment may still be processing/) })
    limited = false
    expect(await page.press()).toMatchObject({ ok: true, deduped: true })
    expect(bank.debits).toHaveLength(1)
  })
  it('signed out before it was sent: no doubt is left behind', async () => {
    const page = await openPage({ stripe_customer_id: 'cus_1' })
    signedIn = false
    expect(await page.press()).toMatchObject({ ok: false })
    expect(page.unanswered()).toBe(0)
  })
  it('a browser that stores nothing still remembers while the tab is open', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } })
    wire = [{ path: '/payment-intent', how: 'after' }]
    const page = await openPage()
    await page.press()
    expect(await page.press()).toMatchObject({ ok: true, deduped: true })
    expect(bank.debits).toHaveLength(1)
  })
  it('other charges are another payment', async () => {
    wire = [{ path: '/payment-intent', how: 'after' }]
    const page = await openPage()
    await page.press([charges[0]], 100_000)
    const asked = await page.press([charges[1]], 300_000)
    expect(asked).toMatchObject({ ok: false, asks: true })
    expect(await page.press([charges[1]], 300_000, { yesTo: asked.ok ? '' : asked.requestId })).toMatchObject({ ok: true, deduped: false })
    expect(bank.debits.map((d) => d.amount)).toEqual([100_000, 300_000])
  })
  it('any order of lost calls, reloads and waits: never more than one debit until one is confirmed', async () => {
    let seed = 7
    const pick = <X,>(xs: X[]) => { seed = (seed * 1103515245 + 12345) % 2147483648; return xs[Math.floor((seed / 2147483648) * xs.length)] }
    for (let run = 0; run < 12; run++) {
      await sb.pg.exec('DELETE FROM payments'); bank = newBank(); stored.clear()
      let page = await openPage()
      for (let step = 0; step < 6; step++) {
        const what = pick(['before', 'after', 'reload', 'bank', 'wait', 'customer', 'none'])
        if (what === 'reload') page = await openPage()
        if (what === 'wait') await later(1)
        wire = what === 'before' || what === 'after' ? [{ path: '/payment-intent', how: what }] : what === 'customer' ? [{ path: '/customer', how: 'after' }] : []
        bank.afterwards = what === 'bank' ? new Stripe.errors.StripeConnectionError({ message: 'down', type: 'api_error' } as never) : null
        const r = await page.press()
        expect(bank.debits.length, `run ${run} step ${step} ${what}`).toBeLessThanOrEqual(1)
        if (r.ok) break
      }
      expect(await rows()).toBeLessThanOrEqual(1)
    }
  }, 60_000)
})

describe('two tabs', () => {
  it('a tab that sat in the bank’s window goes on with the payment another tab has begun since', async () => {
    let done = () => {}
    const slow = await openPage(), quick = await openPage()
    const waiting = slow.press([charges[0]], 100_000, { bankWindow: new Promise((r) => { done = r }) })
    await new Promise((r) => setTimeout(r, 100))
    bank.refuse = new Stripe.errors.StripeCardError({ message: 'Refused', type: 'card_error' } as never)
    expect(await quick.press()).toMatchObject({ ok: false, message: 'Refused' })
    bank.refuse = null
    wire = [{ path: '/payment-intent', how: 'after' }]
    expect(await quick.press()).toMatchObject({ ok: false })
    expect(bank.debits).toHaveLength(1)
    done()
    expect(await waiting).toMatchObject({ ok: true, deduped: true })
    expect(await quick.press()).toMatchObject({ ok: false, asks: true }) // that payment is known now; another one is asked about
    expect(bank.debits).toHaveLength(1)
  })
  it('a late answer about an old try does not remove the new one, nor its doubt', async () => {
    const page = await openPage()
    const sel = { tenantId: T, leaseId: L, chargeIds: [charges[0]], amountCents: 100_000 }
    const { payMemory } = await import('../../src/portal/lib/pay-memory')
    const old = payMemory.open(sel).requestId
    payMemory.close(sel, old)
    const next = payMemory.open(sel).requestId
    payMemory.update(sel, next, { sentAt: Date.now() })
    payMemory.close(sel, old); payMemory.update(sel, old, { sentAt: null, paymentMethodId: 'pm_old' })
    expect(payMemory.open(sel)).toMatchObject({ requestId: next, paymentMethodId: null })
    expect(page.unanswered()).toBe(1)
  })
  it('a tab that is refused does not clear the doubt another tab left', async () => {
    const a = await openPage(), b = await openPage()
    wire = [{ path: '/payment-intent', how: 'after' }]
    await a.press()
    limited = true
    await b.press()
    expect(b.unanswered()).toBe(1)
  })
})

describe('what the browser cannot know, the server asks', () => {
  const lost = async () => { wire = [{ path: '/payment-intent', how: 'after' }]; await (await openPage()).press(); expect(bank.debits).toHaveLength(1) }
  it.each([['the browser’s storage was cleared, or it is another device', [0], 100_000], ['one more charge is ticked', [0, 1], 400_000]])('%s: no second payment unless the tenant says so', async (_n, which, cents) => {
    await lost(); stored.clear()
    const page = await openPage(), ids = which.map((i) => charges[i])
    const r = await page.press(ids, Math.min(cents, 300_000))
    expect(r).toMatchObject({ ok: false, asks: true, message: expect.stringMatching(/^A payment of \$1,000\.00 started on \w+ \d+ may still be processing$/) })
    expect([bank.debits.length, await rows(), page.unanswered()]).toEqual([1, 1, 0])
    expect(await page.press(ids, Math.min(cents, 300_000), { yesTo: r.ok ? '' : r.requestId })).toMatchObject({ ok: true, deduped: false })
    expect(bank.debits).toHaveLength(2)
  })
  it('a try older than 30 days that nobody resolved', async () => {
    bank.afterwards = new Stripe.errors.StripeConnectionError({ message: 'down', type: 'api_error' } as never)
    await (await openPage()).press()
    bank.afterwards = null
    await later(31 * 24)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86_400_000)
    const r = await (await openPage()).press()
    vi.mocked(Date.now).mockRestore()
    expect(r).toMatchObject({ ok: false, asks: true })
    expect(bank.debits).toHaveLength(1)
  })
  it('a payment that has settled is not asked about', async () => {
    const page = await openPage()
    await page.press(); await settle()
    expect(await page.press([charges[1]], 300_000)).toMatchObject({ ok: true })
  })
  it('the check itself fails: nothing is started', async () => {
    await sb.pg.exec('ALTER TABLE payments RENAME COLUMN created_at TO made_at')
    try { expect((await (await openPage()).press()).ok).toBe(false) } finally { await sb.pg.exec('ALTER TABLE payments RENAME COLUMN made_at TO created_at') }
    expect(bank.debits).toHaveLength(0)
  })
})

describe('a yes is about one payment', () => {
  it('another tab has paid the same charges meanwhile: asked again, not paid', async () => {
    wire = [{ path: '/payment-intent', how: 'after' }]
    await (await openPage()).press([charges[1]], 200_000)
    const b = await openPage()
    const asked = await b.press()
    expect(asked).toMatchObject({ ok: false, asks: true })
    const id = asked.ok ? '' : asked.requestId
    expect(await (await openPage()).press(undefined, undefined, { yesTo: id })).toMatchObject({ ok: true })
    expect(bank.debits).toHaveLength(2)
    expect(await b.press(undefined, undefined, { yesTo: id })).toMatchObject({ ok: false, asks: true })
    expect(bank.debits).toHaveLength(2)
  })
  it('what cannot fit in what is owed is refused with the reason, not asked about', async () => {
    const page = await openPage()
    await page.press([charges[1]], 300_000)
    expect(await page.press([charges[0], charges[1]], 400_000)).toMatchObject({ ok: false, asks: false, message: expect.stringContaining('exceeds outstanding balance') })
    expect(bank.debits).toHaveLength(1)
  })
  it('the page says yes only from the dialog, and only about what it asked', () => {
    const page = readFileSync(join(__dirname, '../../src/portal/pages/PortalPayNow.tsx'), 'utf8')
    expect(page).toContain('async function handlePay(yesTo?: string)')
    expect(page.match(/handlePay\([^)]*\)/g)).toEqual(['handlePay(yesTo?: string)', 'handlePay(asking?.about)', 'handlePay()'])
    expect(page).toContain('stripe: stripePromise }, yesTo)')
  })
})

describe('a try that is asked about again later (resumed)', () => {
  it.each([['our key was changed', () => new Stripe.errors.StripeAuthenticationError({ message: 'Expired API Key', type: 'authentication_error' } as never)], ['Stripe will not take the request today', () => new Stripe.errors.StripeInvalidRequestError({ message: 'No such customer', type: 'invalid_request_error' } as never)]])('%s: says nothing about the first request, which was taken', async (_n, refusal) => {
    bank.afterwards = new Stripe.errors.StripeConnectionError({ message: 'down', type: 'api_error' } as never)
    await (await openPage()).press()
    bank.afterwards = null
    await later(1)
    bank.refuse = refusal()
    expect(await (await openPage()).press()).toMatchObject({ ok: false, message: expect.stringContaining('may already be processing') })
    bank.refuse = null
    expect((await sb.pg.query('SELECT stripe_status FROM payments')).rows).toEqual([{ stripe_status: 'pending' }])
    expect(await (await openPage()).press()).toMatchObject({ ok: true })
    expect(bank.debits).toHaveLength(1)
  })
})

describe('a linked bank account', () => {
  it('the one chosen last is debited, when another tab linked one for a payment that was refused', async () => {
    let done = () => {}
    const slow = await openPage(), quick = await openPage()
    const waiting = slow.press(undefined, undefined, { bankWindow: new Promise((r) => { done = r }) })
    await new Promise((r) => setTimeout(r, 100))
    limited = true; await quick.press(); limited = false
    done()
    expect(await waiting).toMatchObject({ ok: true })
    expect(bank.debits.map((d) => d.payment_method)).toEqual(['pm_2'])
  })
  it('is used again within minutes, and asked for again after that', async () => {
    limited = true
    await (await openPage()).press()
    limited = false
    expect(linked).toBe(1)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000)
    const r = await (await openPage()).press()
    vi.mocked(Date.now).mockRestore()
    expect(r).toMatchObject({ ok: true })
    expect([linked, bank.debits[0].payment_method]).toEqual([2, 'pm_2'])
  })
})

describe('storage that can be read and not written', () => {
  it('still knows the payment on the open page', async () => {
    const page = await openPage()
    await page.press(); await settle() // leaves an empty record behind
    vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: () => { throw new DOMException('full', 'QuotaExceededError') } })
    wire = [{ path: '/payment-intent', how: 'after' }]
    await page.press()
    expect(page.unanswered()).toBe(1)
    expect(await page.press()).toMatchObject({ ok: true, deduped: true })
    expect(bank.debits).toHaveLength(2)
  })
})

describe('no answer at all', () => {
  it('stops waiting, says the payment may be processing, and the next press asks about the same one', async () => {
    const page = await openPage()
    wire = [{ path: '/payment-intent', how: 'hang' }]
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void, ms?: number) => { if (ms === 100_000) queueMicrotask(f); return 0 }) as never)
    const r = await page.press()
    timers.mockRestore()
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/may already be processing.*No answer in time/) })
    expect(page.unanswered()).toBe(1)
    expect(await page.press()).toMatchObject({ ok: true })
    expect(bank.debits).toHaveLength(1)
  })
})

describe('one Stripe customer for each tenant', () => {
  const customer = async () => (await (await sb.request('/api/stripe/customer', { body: { tenant_id: T }, admin: null, headers: { Authorization: `Bearer ${localToken(USER)}` } })).json()) as { customer_id: string }
  const kept = async () => (await sb.pg.query<{ c: string | null }>(`SELECT stripe_customer_id AS c FROM tenants WHERE id = '${T}'`)).rows[0].c
  it('two tabs at once', async () => {
    let go = () => {}
    bank.slow = new Promise((r) => { go = r })
    const both = [customer(), customer()]
    await new Promise((r) => setTimeout(r, 50)); go()
    expect(await Promise.all(both)).toEqual([{ customer_id: 'cus_1' }, { customer_id: 'cus_1' }])
    expect([bank.customers_made.length, await kept()]).toEqual([1, 'cus_1'])
  })
  it('a contact corrected between two running requests: the customer saved first stays', async () => {
    let go = () => {}
    bank.slow = new Promise((r) => { go = r })
    const first = customer()
    await new Promise((r) => setTimeout(r, 50))
    await sb.pg.exec(`UPDATE tenants SET contact_email = 'new@example.com' WHERE id = '${T}'`)
    const second = customer()
    await new Promise((r) => setTimeout(r, 50)); go()
    const [a, b] = await Promise.all([first, second])
    expect(a.customer_id).toBe(b.customer_id)
    expect(await kept()).toBe(a.customer_id)
  })
})
