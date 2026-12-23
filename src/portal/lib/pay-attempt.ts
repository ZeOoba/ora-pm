import type { Stripe } from '@stripe/stripe-js'
import { PortalApiError, type portalApi } from './portal-api'
import { payMemory, type PaySelection } from './pay-memory'

export const PAYMENT_MAY_BE_PROCESSING_MSG =
  'This payment may already be processing — check your payment history before retrying.'

export function isIdempotencyError(err: unknown): boolean {
  return err instanceof Error && /idempoten/i.test(err.message)
}

// True when we cannot rule out that the charge actually reached Stripe: a
// network-level failure (fetch itself rejected — no HTTP response at all,
// surfaces as a bare Error/TypeError, never a PortalApiError) or a server
// 5xx (failed during or after the Stripe call; outcome unknown). A
// deterministic 4xx from the server's own PRE-Stripe gates — the rate limit
// at stripe.ts:120, the balance/amount checks at :135-168 — means the charge
// never reached Stripe at all: retrying is unambiguously safe there, and
// softening the message on one of those would be actively misleading (e.g.
// telling a rate-limited tenant their payment "may already be processing").
export function isIndeterminateFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (!(err instanceof PortalApiError)) return true
  return err.status >= 500
}

export interface PayAttemptTenant {
  id: string
  name: string
}

export interface PayAttemptInput {
  tenant: PayAttemptTenant
  leaseId: string
  amountCents: number
  description: string
  clientRequestId: string
  /** The tenant was told that another payment is still processing, and wants this one too. */
  alsoPay?: boolean
}

export interface PayAttemptDeps {
  stripe: Pick<Stripe, 'collectBankAccountForSetup' | 'confirmUsBankAccountSetup'>
  api: Pick<typeof portalApi, 'createSetupIntent' | 'createPaymentIntent'>
}

/** Long enough for a slow phone; a blocked script often never answers at all. */
const STRIPE_LOAD_MS = 20_000

/** What the tenant can do about a failed start. The raw error is never shown: it can be Stripe's own wording. */
function startAdvice(err: unknown): string {
  if (err instanceof PortalApiError && err.status === 429) return 'Too many tries. Please wait a few minutes and try again.'
  if (err instanceof PortalApiError && err.status === 401) return 'Please sign in again.'
  return 'Please try again in a minute.'
}

/**
 * What has to work before a payment is tried: the tenant's customer record and Stripe's own script. This makes no
 * charge, and a failure always comes back as an error the page can show. Before this, a failure here was caught by
 * nobody and the Pay button stayed on "Processing…" for good.
 *
 * Every message speaks of this try only and points to the payment history: a tenant who reads "no charge" about a
 * payment that did go through some other time or place would pay it again.
 */
export async function prepareToPay(
  tenant: { id: string; stripe_customer_id: string | null },
  deps: { api: Pick<typeof portalApi, 'ensureStripeCustomer'>; stripe: Promise<Stripe | null> },
): Promise<Stripe> {
  const fail = (what: string, advice: string) => new Error(`${what} This try made no charge. ${advice} If you tried before, check your payment history first.`)
  if (!tenant.stripe_customer_id) {
    try {
      await deps.api.ensureStripeCustomer(tenant.id)
    } catch (err) {
      throw fail('The payment could not be started.', startAdvice(err))
    }
  }
  const stripe = await Promise.race([deps.stripe.catch(() => null), new Promise<null>((done) => { setTimeout(() => done(null), STRIPE_LOAD_MS) })])
  if (!stripe) throw fail('The payment service did not load.', 'Reload this page and try again.')
  return stripe
}

async function linkBankAccount(deps: PayAttemptDeps, tenant: PayAttemptTenant): Promise<string> {
  const { client_secret } = await deps.api.createSetupIntent(tenant.id)

  const { setupIntent, error: setupErr } = await deps.stripe.collectBankAccountForSetup({
    clientSecret: client_secret,
    params: {
      payment_method_type: 'us_bank_account',
      payment_method_data: { billing_details: { name: tenant.name } },
    },
  })
  if (setupErr) throw new Error(setupErr.message)
  if (!setupIntent?.payment_method) throw new Error('No payment method returned')

  const { error: confirmErr } = await deps.stripe.confirmUsBankAccountSetup(client_secret)
  if (confirmErr) throw new Error(confirmErr.message)

  return typeof setupIntent.payment_method === 'string'
    ? setupIntent.payment_method
    : setupIntent.payment_method.id
}

// OI-064: links a bank account only on the FIRST attempt for a given client_request_id, then reuses
// the resulting payment_method_id on every retry (network drop, server 5xx, etc). Before this, every
// Pay click re-ran the full link sequence, minting a NEW payment_method_id each time — so a retry
// sent the same client_request_id (the server's Stripe idempotency-key input) paired with DIFFERENT
// params. Stripe's idempotency layer treats a reused key + changed params as a mismatch and throws
// IdempotencyError instead of returning the original PaymentIntent, which surfaced as a bare "payment
// failed" for a payment that may have actually succeeded server-side, with no safe way for the tenant
// to tell — an operational double-payment risk (mailing a check for a charge that already cleared).
export async function runPayAttempt(
  deps: PayAttemptDeps,
  input: PayAttemptInput,
  paymentMethodIdRef: { current: string | null }
): Promise<{ payment_intent_id?: string; status?: string; deduped?: boolean }> {
  if (!paymentMethodIdRef.current) {
    paymentMethodIdRef.current = await linkBankAccount(deps, input.tenant)
  }

  try {
    return await deps.api.createPaymentIntent({
      tenant_id: input.tenant.id,
      lease_id: input.leaseId,
      amount_cents: input.amountCents,
      payment_method_id: paymentMethodIdRef.current,
      description: input.description,
      client_request_id: input.clientRequestId,
      ...(input.alsoPay ? { confirm_second: true } : {}),
    })
  } catch (err) {
    // Soften only when we genuinely cannot tell whether the charge went through: an idempotency-
    // shaped rejection (Stripe saw this key before — note this is NOT the same as the ~24h key
    // window expiring; an EXPIRED key mints a silent second PaymentIntent instead of erroring, a
    // double-charge risk this check cannot catch), or an indeterminate network/5xx failure. A
    // deterministic 4xx (rate limit, balance cap, validation) means the charge never happened —
    // showing the raw reason is correct and never misleading there, retry or not.
    if (isIdempotencyError(err) || isIndeterminateFailure(err)) {
      throw new Error(`${PAYMENT_MAY_BE_PROCESSING_MSG} (${(err as Error).message})`)
    }
    throw err
  }
}

export interface PayInput extends PaySelection {
  tenant: { id: string; name: string; stripe_customer_id: string | null }
  description: string
}
export interface PayDeps {
  api: Pick<typeof portalApi, 'ensureStripeCustomer' | 'createSetupIntent' | 'createPaymentIntent'>
  stripe: Promise<Stripe | null>
}

/** Another payment on this lease is still on its way. Nothing was sent: the tenant decides, for the try in `about` only. */
export class SecondPaymentError extends Error {
  readonly about: string
  constructor(message: string, about: string) { super(message); this.about = about }
}

/**
 * One press of Pay, from start to answer. The try is kept in this browser (pay-memory.ts) before anything can go
 * wrong, and is dropped only when the server has said how it ended. So whatever happens in between (a reload, a
 * sign-in that refreshes, another tab), pressing Pay for the same charges again asks about the same payment.
 *
 * What a browser cannot know (another device, storage that was cleared, other charges that overlap), the server asks
 * about: while a payment on the lease is on its way, a new one needs a yes. `yesTo` is the try the tenant said yes
 * to; if another tab has finished that one meanwhile, this press is a new payment and the server asks again.
 */
export async function pay(input: PayInput, deps: PayDeps, yesTo?: string): Promise<{ payment_intent_id: string; deduped: boolean; status: string }> {
  let attempt = payMemory.open(input)
  if (!attempt.paymentMethodId) {
    const stripe = await prepareToPay(input.tenant, deps)
    const paymentMethodId = await linkBankAccount({ stripe, api: deps.api }, input.tenant)
    // The bank's window can be open for minutes. Go on with what is kept NOW: another tab may have sent this payment,
    // or finished it and begun the next one.
    attempt = payMemory.open(input)
    // The account just chosen is the one to use, unless this payment was already sent with another.
    if (attempt.sentAt === null || !attempt.paymentMethodId) {
      attempt = { ...attempt, paymentMethodId, linkedAt: Date.now() }
      payMemory.update(input, attempt.requestId, { paymentMethodId, linkedAt: attempt.linkedAt })
    }
  }
  const { requestId } = attempt
  const unsure = attempt.sentAt !== null
  // Before the call, not after it: a page that is closed while waiting must not forget that it asked.
  const sentAt = attempt.sentAt ?? Date.now()
  payMemory.update(input, requestId, { sentAt })
  /** It was not taken up, so there is no doubt about it, unless another try of it was sent meanwhile. */
  const notSent = () => { if (payMemory.open(input).sentAt === sentAt) payMemory.update(input, requestId, { sentAt: null }) }

  try {
    const result = await runPayAttempt(
      { stripe: undefined as never, api: deps.api }, // the bank account is linked: nothing of Stripe's is used here
      { tenant: input.tenant, leaseId: input.leaseId, amountCents: input.amountCents, description: input.description, clientRequestId: requestId, alsoPay: yesTo === requestId },
      { current: attempt.paymentMethodId },
    )
    if (!result.payment_intent_id) throw new Error(PAYMENT_MAY_BE_PROCESSING_MSG)
    payMemory.close(input, requestId)
    return { payment_intent_id: result.payment_intent_id, deduped: result.deduped === true, status: result.status ?? 'processing' }
  } catch (err) {
    if (!(err instanceof PortalApiError)) throw err // no clear answer: runPayAttempt has said so, and the try stays
    if (err.ended) {
      payMemory.close(input, requestId)
      throw err.status === 409 ? new Error('The earlier try of this payment did not go through. Press Pay to start again.') : err
    }
    if (err.second) { notSent(); throw new SecondPaymentError(err.message, requestId) } // the server looked: this id is not known to it
    if (err.inDoubt) throw err
    // Refused before it was taken up. If this was the first time it was sent, no payment exists.
    if (!unsure) { notSent(); throw err }
    throw new Error(`${err.message.replace(/\.$/, '')}. An earlier try of this payment may still be processing: check your payment history first.`)
  }
}
