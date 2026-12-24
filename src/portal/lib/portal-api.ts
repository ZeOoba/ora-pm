import { portalSupabase } from './supabase-portal'
import type { Charge as DBCharge, Lease as DBLease } from '../../types'

// OI-064 follow-up: a bare Error discarded the HTTP status, so a caller
// couldn't tell a deterministic 4xx rejection (rate limit, balance cap,
// validation — the charge never reached Stripe) from a network drop or a
// server 5xx (genuinely unknown whether it went through). pay-attempt.ts's
// retry-softening relies on this distinction — see runPayAttempt.
export class PortalApiError extends Error {
  readonly status: number
  /** The server says this payment try is over and took nothing (`failed`): the next one is a new payment. */
  readonly ended: boolean
  /** The server knows of this try and cannot say yet how it ended. */
  readonly inDoubt: boolean
  /** Another payment on the lease is on its way, and this one was not started. */
  readonly second: boolean
  constructor(message: string, status: number, body: { failed?: boolean; in_progress?: boolean; needs_reconciliation?: boolean; second_payment?: boolean } = {}) {
    super(message)
    this.name = 'PortalApiError'
    this.status = status
    this.ended = body.failed === true
    this.inDoubt = body.in_progress === true || body.needs_reconciliation === true
    this.second = body.second_payment === true
  }
}

/**
 * A payment call that gets no answer stops waiting, so the page can say so. The server gives Stripe up to about 160
 * seconds; past `ms` the outcome is unknown, never "failed" (isIndeterminateFailure: this is not a PortalApiError).
 */
async function fetchWithin(ms: number, url: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), ms)
  try {
    const res = await fetch(url, { ...init, signal: stop.signal })
    // Read inside the limit: an answer that starts and never ends is no answer.
    const text = await res.text()
    let body: unknown = {}
    try { body = JSON.parse(text) } catch { if (res.ok) throw new Error('The answer could not be read') }
    return { ok: res.ok, status: res.status, body }
  } catch (err) {
    throw stop.signal.aborted ? new Error('No answer in time') : err
  } finally { clearTimeout(timer) }
}

async function portalFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const { data: { session } } = await portalSupabase.auth.getSession()
  const jwt = session?.access_token
  if (!jwt) throw new Error('Not authenticated')

  const res = await fetch(`/api/portal${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${jwt}`,
      ...init?.headers,
    },
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new PortalApiError(body.error ?? `HTTP ${res.status}`, res.status)
  }
  return res.json() as Promise<T>
}

async function stripeFetch<T>(path: string, init: RequestInit, ms: number): Promise<T> {
  const { data: { session } } = await portalSupabase.auth.getSession()
  const jwt = session?.access_token
  if (!jwt) throw new PortalApiError('Not authenticated', 401) // nothing was sent

  const res = await fetchWithin(ms, `/api/stripe${path}`, { ...init, headers: { Authorization: `Bearer ${jwt}`, ...init.headers } })
  if (!res.ok) {
    const body = (res.body ?? {}) as { error?: string; failed?: boolean; in_progress?: boolean; needs_reconciliation?: boolean; second_payment?: boolean }
    throw new PortalApiError(typeof body.error === 'string' ? body.error : `HTTP ${res.status}`, res.status, body)
  }
  return res.body as T
}
const SHORT_MS = 30_000
const PAYMENT_MS = 100_000

export interface TenantMe {
  tenant: {
    id: string
    name: string
    contact_email: string
    stripe_customer_id: string | null
    auth_user_id: string
  }
  total_balance: number
  /** Part of total_balance brought over from the prior system (QuickBooks), across the tenant's leases. */
  balance_forward?: { amount: number; as_of: string } | null
}

// Mirrors PORTAL_CHARGE_SELECT in server/lib/portal-data.ts.
export interface Charge extends Pick<DBCharge, 'id' | 'lease_id' | 'type' | 'amount' | 'due_date' | 'description'> {
  leases?: { units?: { properties?: { name: string; address: string } } }
}

// Mirrors PORTAL_PAYMENT_SELECT in server/lib/portal-data.ts. No notes: those are the admin's own.
export interface Payment {
  id: string
  lease_id: string
  amount: number
  payment_date: string
  /** NULL for check/wire/other payments recorded by the admin (0002); only ACH rows carry one. */
  stripe_status: string | null
  /** The day the bank returned a check, wire or other payment (0053). */
  returned_on?: string | null
}

// Mirrors PORTAL_LEASE_SELECT in server/routes/portal.ts (M8): the tenant endpoint returns only
// these lease columns, so the type does not promise internal fields the server never sends.
export interface Lease extends Pick<DBLease,
  | 'id' | 'start_date' | 'end_date' | 'status' | 'rent_type' | 'base_rent_monthly'
  | 'cam_estimate_monthly' | 'autopay_enabled' | 'autopay_payment_method_id'> {
  units?: { suite: string; sf: number; properties?: { name: string; address: string; city: string; state: string } }
  lease_amendments?: Array<{ id: string; effective_date: string; description: string }>
}

// GET /api/portal/aging (B13): the tenant's own aging, same allocator as the admin AR report.
// Positive-balance leases only; the gap to TenantMe.total_balance is credit on account.
export interface PortalAgingBuckets {
  current: number; d1_30: number; d31_60: number; d61_90: number; d90_plus: number; unallocated: number
}
export interface PortalAging {
  data: { lease_id: string; property_name: string; suite: string; balance: number | string; buckets: PortalAgingBuckets }[]
  totals: PortalAgingBuckets & { balance: number }
}

export interface Document {
  id: string
  lease_id: string
  type: string
  name: string
  uploaded_at: string
}

export const portalApi = {
  getMe: () => portalFetch<TenantMe>('/me'),

  getCharges: () => portalFetch<{ data: Charge[] }>('/charges'),

  getPayments: () => portalFetch<{ data: Payment[] }>('/payments'),

  getLease: () => portalFetch<{ data: Lease[] }>('/lease'),

  getDocuments: () => portalFetch<{ data: Document[] }>('/documents'),

  getAging: () => portalFetch<PortalAging>('/aging'),

  /** The server picks the folder and the stored name; the answer goes into the certificate as storage_path. */
  uploadCoi: (file: File) => {
    const body = new FormData()
    body.append('file', file)
    return portalFetch<{ storage_path: string }>('/insurance/file', { method: 'POST', body })
  },

  setAutopay: (lease_id: string, enabled: boolean, payment_method_id?: string) =>
    portalFetch<{ autopay_enabled: boolean }>('/autopay', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lease_id, enabled, payment_method_id }),
    }),

  createSetupIntent: (tenant_id: string) =>
    stripeFetch<{ client_secret: string }>('/setup-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id }),
    }, SHORT_MS),

  createPaymentIntent: (body: {
    tenant_id: string
    lease_id: string
    amount_cents: number
    payment_method_id: string
    description?: string
    client_request_id: string
    confirm_second?: boolean
  }) =>
    stripeFetch<{ payment_intent_id: string; status: string; deduped?: boolean }>('/payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, PAYMENT_MS),

  // OI-077: email/name are read server-side from the tenant's own record; not sent.
  ensureStripeCustomer: (tenant_id: string) =>
    stripeFetch<{ customer_id: string }>('/customer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id }),
    }, SHORT_MS),
}
