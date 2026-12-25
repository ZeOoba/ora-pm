import { createClient } from '@supabase/supabase-js'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ACTOR_HEADER, actorOf } from '../lib/actor'

// ── OI-048: what actually enforces tenant isolation on this API ────────────
//
// This client is created with SUPABASE_SERVICE_ROLE_KEY, which bypasses
// Postgres Row Level Security entirely. Every query issued through it —
// from every route in server/routes/**, for every request this Worker ever
// handles — runs with superuser-equivalent table access. The `auth.uid()`
// RLS policies defined in supabase/migrations/0004_views_and_rls.sql and
// supabase/migrations/0008_storage_rls.sql have NO effect on any request
// that goes through this API. They cannot, because `auth.uid()` resolves
// from a Postgres session claim that a service-role connection never sets.
//
// Those RLS policies are not dead code and should not be removed: they are
// defense-in-depth for DIRECT client access to Postgres/PostgREST/Storage,
// bypassing this API entirely.
//
// The table-level policies (0004) currently have no known live caller: as of
// this task, no `supabase-js` client in src/** calls `.from(<table>)`
// directly (grep confirms it — admin and portal frontends only use
// `supabase.auth.*`). If a direct
// PostgREST client is added later, those policies are what stops it from
// reading another tenant's rows — until then they're inert-but-correct.
//
// The storage-level policies (0008) are in the same position since 2026-12-23. The
// portal used to upload COI files straight to Storage with the tenant's own JWT,
// and tenant_upload_insurance refused every one: its check reads `tenants`, which
// a tenant cannot see (RLS on, no policy: 0013). POST /api/portal/insurance/file
// (server/routes/portal-insurance.ts) now stores the file with the service role.
//
// The PRIMARY, currently-load-bearing tenant-isolation control for
// everything that goes through this API is the
// per-route guard pattern in server/routes/portal.ts and
// server/routes/stripe.ts: every handler resolves the caller's own tenant
// row via `.eq('auth_user_id', <jwt-derived userId>)` BEFORE issuing any
// other query, and every subsequent query is scoped off that resolved
// tenant/lease id rather than trusting a client-supplied one. That pattern —
// not RLS — is what prevents one tenant from reading or writing another
// tenant's data through this API. It is verified by a source-scan tripwire
// in tests/routes/portal-scoping.test.ts, and the RLS policy/table claim set
// migrations 0004/0008 make is locked down by tests/db/rls-inventory.test.ts
// and independently checkable against a live database with
// scripts/verify-rls.sql.
//
// See supabase/migrations/README.md for the same explanation aimed at
// someone reading the migrations in isolation, without this file open.

// One client per signed-in admin (their email goes with every call, for the change history), and one for everything
// else. Kept for the life of the isolate; ADMIN_EMAILS bounds how many there can be.
const clients = new Map<string | null, SupabaseClient>()

export function getDb(env: { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }): SupabaseClient {
  const actor = actorOf(env)
  let client = clients.get(actor)
  if (!client) {
    client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
      ...(actor === null ? {} : { global: { headers: { [ACTOR_HEADER]: actor } } }),
    })
    clients.set(actor, client)
  }
  return client
}

// Same client, more honest name: makes the service-role-bypasses-RLS fact
// legible at every call site without a 30-call-site rename in one task.
// `getDb` above keeps working — prefer `getServiceDb` in new code.
export const getServiceDb = getDb
