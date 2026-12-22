// The rest of the Supabase project the app talks to: roles, auth and storage stubs for the migrations, a
// GET /auth/v1/user for the admin check, and a fetch that routes a project URL to the adapter.
import type { PGliteInterface } from '@electric-sql/pglite'
import { PostgrestAdapter, type PostgrestOptions } from './postgrest'

/** Never resolves in DNS (.invalid is reserved), so a request that escaped the adapter could not reach a server. */
export const LOCAL_SUPABASE_URL = 'https://local-supabase.invalid'

/** Objects Supabase provides before the first migration. Default privileges matter: tables start out granted to every API role. */
export const SUPABASE_BOOTSTRAP_SQL = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`

export async function applyMigrations(pg: PGliteInterface, migrations: { name: string; sql: string }[]): Promise<void> {
  await pg.exec(SUPABASE_BOOTSTRAP_SQL)
  for (const m of migrations) {
    try {
      await pg.exec(m.sql)
    } catch (e) {
      throw new Error(`migration ${m.name} failed: ${(e as Error).message}`)
    }
  }
}

const b64url = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** An unsigned token the stand-in auth endpoint accepts. Worthless anywhere else. */
export function localToken(user: { id: string; email: string }): string {
  return `${b64url({ alg: 'none' })}.${b64url({ sub: user.id, email: user.email, aal: 'aal2', role: 'authenticated' })}.local`
}

export type LocalSupabase = {
  url: string
  adapter: PostgrestAdapter
  /** Handles a request to `url`; returns null for any other address. */
  handle: (request: Request) => Promise<Response | null>
  /** Drop-in fetch: answers `url`, passes everything else to `fallback` (default: refuse). */
  fetch: typeof fetch
}

export function createLocalSupabase(pg: PGliteInterface, opts: PostgrestOptions & { url?: string; fallback?: typeof fetch } = {}): LocalSupabase {
  const url = opts.url ?? LOCAL_SUPABASE_URL
  const adapter = new PostgrestAdapter(pg, opts)
  const handle = async (request: Request): Promise<Response | null> => {
    const u = new URL(request.url)
    if (u.origin !== url) return null
    if (u.pathname.startsWith('/rest/v1/')) return adapter.handle(u.pathname.slice('/rest/v1/'.length), u, request)
    if (u.pathname === '/auth/v1/user') return authUser(request)
    return Response.json({ message: 'Not available in the local Supabase stand-in' }, { status: 501 })
  }
  const localFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // Built by address first: a Request for another host is left untouched for the fallback.
    const address = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (address.startsWith(`${url}/`)) return (await handle(new Request(input, init)))!
    if (opts.fallback) return opts.fallback(input, init)
    throw new TypeError(`blocked: ${address} (no network in the local Supabase stand-in)`)
  }
  return { url, adapter, handle, fetch: localFetch as typeof fetch }
}

function authUser(request: Request): Response {
  try {
    const part = (request.headers.get('Authorization') ?? '').split('.')[1]
    const c = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as { sub: string; email: string }
    if (!c.sub) throw new Error('no sub')
    return Response.json({
      id: c.sub, aud: 'authenticated', role: 'authenticated', email: c.email, email_confirmed_at: '2025-01-01T00:00:00Z',
      app_metadata: {}, user_metadata: {}, identities: [], factors: [], created_at: '2025-01-01T00:00:00Z',
    })
  } catch {
    return Response.json({ code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' }, { status: 401 })
  }
}
