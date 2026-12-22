// Real schema for route tests: every migration on PGlite, with a PostgREST stand-in so the unmodified routes,
// getDb() and supabase-js run against it. See demo/adapter/postgrest.ts for what is and is not mirrored.
//
//   let sb: PgliteSupabase
//   beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
//   afterAll(() => sb.stop())
//   beforeEach(() => sb.reset())                       // optional: empties every table that migrations left empty
//
//   const res = await sb.request('/api/properties', { method: 'POST', body: {...} })   // as an admin, through createApp()
//   const { data } = await sb.client.from('charges').select('*')                       // the same client the routes use
//   await sb.pg.exec('...')                                                             // as the database owner
//
// startPgliteSupabase() replaces globalThis.fetch until stop(); any other address is refused, so a test can never
// reach the network. Do not vi.mock server/db/client in the same file: getDb() is meant to run for real.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createApp, type Env } from '../../server/index'
import { applyMigrations, createLocalSupabase, localToken, type LocalSupabase } from '../../demo/adapter/supabase'

const MIGRATIONS = join(__dirname, '../../supabase/migrations')

export function readMigrations(): { name: string; sql: string }[] {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS, name), 'utf8') }))
}

export const TEST_ADMIN = { id: 'a0000000-0000-4000-8000-000000000001', email: 'admin@example.com' }

export type PgliteSupabase = {
  pg: PGlite
  local: LocalSupabase
  client: SupabaseClient
  env: Env
  /** Calls the real app as the test admin. `body` is sent as JSON. */
  request: (path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string>; admin?: { id: string; email: string } | null }) => Promise<Response>
  reset: () => Promise<void>
  stop: () => Promise<void>
}

export async function startPgliteSupabase(envOverrides: Partial<Env> = {}): Promise<PgliteSupabase> {
  const pg = new PGlite({ extensions: { btree_gist } })
  await applyMigrations(pg, readMigrations())
  const local = createLocalSupabase(pg)
  const realFetch = globalThis.fetch
  globalThis.fetch = local.fetch
  const env = {
    SUPABASE_URL: local.url, SUPABASE_SERVICE_ROLE_KEY: 'local-service-key', ADMIN_EMAILS: TEST_ADMIN.email,
    GL_PERIOD_LOCK_EMAILS: TEST_ADMIN.email, CRON_SECRET: 'local-cron-secret', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '',
    ...envOverrides,
  } as Env
  const app = createApp()
  // Migrations seed a few reference rows; reset() must keep those.
  const { rows } = await pg.query<{ t: string }>(`SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname IN ('public', 'auth')`)
  const empty: string[] = []
  for (const { t } of rows) if (!(await pg.query(`SELECT 1 FROM ${t} LIMIT 1`)).rows.length) empty.push(t)
  // Test files can share one rate limiter in memory, so each file starts its admin ids somewhere else.
  let calls = Math.floor(Math.random() * 600) * 100
  return {
    pg, local, env,
    client: createClient(local.url, 'local-service-key', { auth: { persistSession: false } }),
    async request(path, init = {}) {
      const admin = init.admin === undefined ? TEST_ADMIN : init.admin
      const method = init.method ?? (init.body === undefined ? 'GET' : 'POST')
      // The per-admin limit is 120 changes a minute; a long test uses several ids for one email.
      const id = admin === TEST_ADMIN ? `${TEST_ADMIN.id.slice(0, -4)}${(1 + Math.floor(calls++ / 100)).toString(16).padStart(4, '0')}` : admin?.id
      return app.request(path, {
        method,
        headers: { ...(admin ? { Authorization: `Bearer ${localToken({ id: id!, email: admin.email })}` } : {}), 'Content-Type': 'application/json', ...init.headers },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }, env)
    },
    async reset() {
      // Posted journals refuse deletion by trigger; only the database owner may set replica mode to clear them.
      await pg.transaction(async (tx) => { await tx.exec(`SET LOCAL session_replication_role = replica; ${empty.map((t) => `DELETE FROM ${t};`).join(' ')}`) })
    },
    async stop() {
      globalThis.fetch = realFetch
      await pg.close()
    },
  }
}
