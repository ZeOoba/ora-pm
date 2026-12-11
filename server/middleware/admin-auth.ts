import { createClient } from '@supabase/supabase-js'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Context, Next } from 'hono'
import { isAdminRole, type AdminRole, type AdminRoleSource } from '../lib/admin-roles'

type AdminEnv = {
  SUPABASE_URL: string
  SUPABASE_SERVICE_ROLE_KEY: string
  ADMIN_EMAILS?: string // comma-separated exact-match allowlist; never a domain-suffix check
  // 'true' = every admin must present an aal2 (TOTP-verified) session. Unset/anything else = only admins
  // with a verified TOTP factor must (rollout: each admin enrolls first, then this is turned on).
  ADMIN_MFA_REQUIRED?: string
}

declare module 'hono' {
  interface ContextVariableMap {
    adminUserId: string
    adminEmail: string
    // P1 T12: recorded, NOT enforced (see lookupAdminRole). null = no role (no row, or the lookup
    // failed: adminRoleSource says which); undefined on routes this middleware did not run on
    // (ADMIN_EXEMPT in server/index.ts), so every reader must handle it. Future enforcement must
    // treat null AND undefined as deny.
    adminRole: AdminRole | null | undefined
    adminEntityScope: string[] | null | undefined
    adminRoleSource: AdminRoleSource | undefined
  }
}

export async function adminAuthMiddleware(
  c: Context<{ Bindings: AdminEnv }>,
  next: Next
) {
  const authHeader = c.req.header('Authorization')
  const jwt = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
  if (!jwt) return c.json({ error: 'Missing Authorization header' }, 401)

  // OI-036: explicit allowlist replaces the old @oxfordra.net domain-suffix check — one
  // Supabase auth project serves both admin and tenant audiences, so a tenant invited
  // with an @oxfordra.net contact email would otherwise also pass. Fail-CLOSED: never
  // authorize admin access with no allowlist configured (mirrors the confidentiality
  // denylist pattern at server/routes/intake.ts:23-27).
  const adminEmails = (c.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
  if (adminEmails.length === 0) {
    return c.json({ error: 'Admin access is disabled: ADMIN_EMAILS is not configured.' }, 503)
  }

  const supabase = createClient(
    c.env.SUPABASE_URL,
    c.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )

  const { data: { user }, error } = await supabase.auth.getUser(jwt)
  if (error || !user) return c.json({ error: 'Invalid or expired token' }, 401)

  if (!user.email || !adminEmails.includes(user.email.toLowerCase())) {
    return c.json({ error: 'Forbidden: admin access requires an allowlisted email' }, 403)
  }

  // M2 (2026-11-08 audit), DEFENCE IN DEPTH ONLY: fail CLOSED on any unconfirmed, missing or
  // unparseable email_confirmed_at, before any table is read. This does NOT by itself prove the
  // caller owns the address: with email autoconfirm ON, GoTrue stamps email_confirmed_at at sign-up
  // and on an email change without proving the mailbox, and an OAuth/SSO provider stamps it from its
  // own verified-email claim. The actual control is the production auth configuration, a dashboard
  // setting this code cannot see; CI fails the deploy unless it requires email confirmation and
  // allows no other identity source (scripts/check-auth-posture.mjs, audit 2026-11-23). Admins sign in with an email OTP (AdminLogin.tsx, shouldCreateUser: false), and
  // verifying one sets email_confirmed_at, so a signed-in admin is never locked out by this check.
  const confirmedAt: unknown = (user as { email_confirmed_at?: unknown }).email_confirmed_at
  if (typeof confirmedAt !== 'string' || confirmedAt === '' || Number.isNaN(Date.parse(confirmedAt))) {
    return c.json({ error: 'Forbidden: admin access requires a confirmed email address' }, 403)
  }

  // Closes the case where an allowlisted admin email is also, somehow, a tenant's
  // contact — and more importantly closes the case where a non-allowlisted tenant
  // address would otherwise have passed a looser check.
  const { data: tenantRow, error: tenantLookupError } = await supabase
    .from('tenants')
    .select('id')
    .eq('auth_user_id', user.id)
    .maybeSingle()
  // Fail CLOSED: a query failure (network blip, RLS misconfiguration, transient
  // outage) must not silently degrade into "no tenant row found" — that would
  // skip the tenant-exclusion check entirely and let the request through.
  if (tenantLookupError) {
    return c.json({ error: 'Unable to verify account type' }, 500)
  }
  if (tenantRow) {
    return c.json({ error: 'Forbidden: tenant accounts cannot access admin routes' }, 403)
  }

  // Audit 2026-12-10 ora-pm #2 (HIGH): one email OTP was full admin access, including changing tenant
  // ACH autopay and the books. An admin with a verified TOTP factor must present an aal2 session; with
  // ADMIN_MFA_REQUIRED='true', every admin must. The token was validated by getUser() above, so its
  // aal claim is GoTrue's own (aal2 is issued only after mfa.verify). The factor list comes from that
  // same getUser() response, so this adds no round trip. Fails CLOSED: an unreadable claim is aal1.
  // Bootstrapping gap until enforcement is on: someone holding only an UNENROLLED admin's email OTP
  // could enroll their own authenticator; enroll every admin, then set ADMIN_MFA_REQUIRED=true.
  const enrolled = hasVerifiedFactor(user)
  if (readAal(jwt) !== 'aal2') {
    if (enrolled) {
      return c.json({ error: 'Multi-factor authentication required: complete the authenticator step', code: 'mfa_challenge_required' }, 403)
    }
    if (mfaRequiredForAll(c.env.ADMIN_MFA_REQUIRED)) {
      return c.json({ error: 'Multi-factor authentication is required for admin access: enroll an authenticator app', code: 'mfa_enrollment_required' }, 403)
    }
  }

  c.set('adminUserId', user.id)
  c.set('adminEmail', user.email)

  // P1 T12: admin role DATA MODEL — recorded on the context, NOT enforced (no route reads it yet).
  // It runs only after every check above has passed, and ADMIN_EMAILS stays the sole authority
  // for admin access: an admin_users row cannot admit a non-allowlisted email or a tenant, because
  // those requests were rejected above and this table is never read for them. Whatever the
  // lookup returns — and it always settles within ROLE_LOOKUP_TIMEOUT_MS — the request proceeds:
  // the access decision is unchanged in P1.
  //
  // FUTURE ROLE ENFORCEMENT MUST FAIL CLOSED:
  //   * treat adminRole null (no row, or the lookup failed) AND undefined (this middleware did not
  //     run) as DENY; never coalesce either to a role;
  //   * P3 must seed one admin_users row per ADMIN_EMAILS entry BEFORE enforcing: an allowlisted
  //     admin with no row has no role, so enforcing first would lock every admin out.
  const lookup = await lookupAdminRole(supabase, user.email.toLowerCase())
  c.set('adminRole', lookup.role)
  c.set('adminEntityScope', lookup.entityScope)
  c.set('adminRoleSource', lookup.source)
  await next()
}

// The token's `aal` claim, or null when the payload cannot be decoded. Callers treat anything but
// 'aal2' as aal1. The signature is not checked here: getUser(jwt) has already validated the token.
export function readAal(jwt: string): string | null {
  try {
    const part = jwt.split('.')[1]
    if (!part) return null
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')
    const claims: unknown = JSON.parse(atob(b64))
    const aal = claims && typeof claims === 'object' ? (claims as { aal?: unknown }).aal : undefined
    return typeof aal === 'string' ? aal : null
  } catch {
    return null
  }
}

// ADMIN_MFA_REQUIRED: unset, empty, 'false', '0', 'off' or 'no' (any case, trimmed) = off; ANY other value
// = on. Fails closed on a typo ('TRUE', 'true ', 'ture'): a value someone set means they meant to enforce,
// and a silent off would leave every unenrolled admin on the email OTP alone (REFUTE 2026-12-10).
export function mfaRequiredForAll(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase()
  return !(v === '' || v === 'false' || v === '0' || v === 'off' || v === 'no')
}

function hasVerifiedFactor(user: { factors?: unknown }): boolean {
  return Array.isArray(user.factors) && user.factors.some((f) =>
    !!f && typeof f === 'object' && (f as { status?: unknown }).status === 'verified')
}

// Upper bound on the admin_users role lookup. It runs on every admin-gated request but decides
// nothing in P1, so a stalled query (e.g. waiting on a lock held by a future ALTER TABLE) must not
// stall the request: past this bound the query is aborted and the lookup reports source 'error'.
export const ROLE_LOOKUP_TIMEOUT_MS = 1500

// Only a validated row carries a role and a scope; every other outcome carries neither.
type AdminRoleLookup =
  | { source: 'row'; role: AdminRole; entityScope: string[] | null }
  | { source: 'none' | 'error'; role: null; entityScope: null }

const TIMED_OUT = Symbol('admin_users role lookup timed out')

// row with a recognized role and a well-formed scope -> 'row': its role, entity_scope ?? null
// no row (data === null, no error)                   -> 'none': null, null; not logged
// anything else                                      -> 'error': null, null, one warning. That is
//   a PostgREST error (including admin_users not existing yet because 0018 is unapplied: 42P01 /
//   PGRST205), a thrown or rejected client call, no answer within ROLE_LOOKUP_TIMEOUT_MS (the
//   query is aborted), a malformed result, an unrecognized role, or a malformed entity_scope.
// Never throws and always settles within the bound, so the role lookup can neither grant access,
// deny it, nor hold the request. One round trip: emails are stored lower-cased and trimmed (0018
// CHECKs) and the caller passes the lower-cased auth email.
async function lookupAdminRole(supabase: SupabaseClient, email: string): Promise<AdminRoleLookup> {
  const failed = (reason: string, ...detail: string[]): AdminRoleLookup => {
    // No email, user id or token in the log line — the same hygiene as the AAL and DB error logs.
    // A PostgREST error message can echo the request URL (email=eq.<encoded email>), so every
    // detail is scrubbed of the email, raw and encoded, and capped. Plain strings only, so
    // logging cannot throw either.
    console.warn(
      `[ORA PM] admin_users role lookup failed (${reason}); adminRole=null, adminRoleSource=error, access unchanged`,
      ...detail.map((d) => redactLogDetail(d, email)),
    )
    return { source: 'error', role: null, entityScope: null }
  }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        resolve(TIMED_OUT)
        controller.abort()
      }, ROLE_LOOKUP_TIMEOUT_MS)
    })
    const query = supabase
      .from('admin_users')
      .select('role, entity_scope')
      .eq('email', email)
      .abortSignal(controller.signal)
      .maybeSingle()
    const result = await Promise.race([query, timedOut])
    if (result === TIMED_OUT) return failed(`timed out after ${ROLE_LOOKUP_TIMEOUT_MS} ms; query aborted`)
    const { data, error } = result
    if (error) return failed('query error', describeSafely(error.code ?? '-'), describeSafely(error.message))
    if (data === null) return { source: 'none', role: null, entityScope: null }
    if (typeof data !== 'object') return failed('malformed result')
    // Validate the whole row. A valid role with an unreadable scope must not be recorded as
    // unscoped — that would widen the admin's reach the day scopes are enforced.
    const entityScope: unknown = data.entity_scope ?? null
    if (!isAdminRole(data.role)) return failed('unrecognized role')
    if (!isEntityScope(entityScope)) return failed('malformed entity_scope')
    return { source: 'row', role: data.role, entityScope }
  } catch (err) {
    return failed('lookup threw', describeSafely(err))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const LOG_DETAIL_MAX = 300

// Removes the admin email from a log detail in every form a PostgREST error can carry it (raw and
// encodeURIComponent-encoded, any case), then caps the detail at LOG_DETAIL_MAX characters.
// Redaction runs before the cap so a truncated tail cannot leave a partial email behind unscanned.
function redactLogDetail(detail: string, email: string): string {
  let out = detail
  if (email) {
    for (const form of new Set([email, encodeURIComponent(email)])) {
      out = out.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[email]')
    }
  }
  return out.length > LOG_DETAIL_MAX ? `${out.slice(0, LOG_DETAIL_MAX - 1)}…` : out
}

function isEntityScope(value: unknown): value is string[] | null {
  return value === null || (Array.isArray(value) && value.every((id) => typeof id === 'string'))
}

// Renders a thrown value or an error field for the log line and never throws itself: String()
// throws on a null-prototype object or a hostile toString, and a throw escaping the catch above
// would turn a failed role lookup into a 500, i.e. deny access.
function describeSafely(value: unknown): string {
  try {
    return value instanceof Error ? `${value.name}: ${value.message}` : String(value)
  } catch {
    return '[unprintable value]'
  }
}
