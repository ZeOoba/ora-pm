// The whole server side of the trial version, in the page: the real API on the real schema on PGlite.
import { PGlite } from '@electric-sql/pglite'
import { createApp, type Env } from '../../server/index'
import { createLocalSupabase, LOCAL_SUPABASE_URL } from '../adapter/supabase'
import { SAMPLE_ADMIN } from '../seed/context'
import { loadFiles, type TrialFile } from './data'

const EXTENSION_URL = 'https://trial-files.invalid/btree_gist.tar.gz'

/** Whether anything was entered since the page opened. */
let entered = false
export const hasEntries = () => entered

export class WasmBlocked extends Error {}

/** The smallest valid module. Compiling it says whether this page may run WebAssembly at all. */
const EMPTY_WASM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])

export async function startEngine(files: TrialFile[], status: (text: string, fraction: number) => void): Promise<void> {
  let empty: WebAssembly.Module
  try {
    empty = await WebAssembly.compile(EMPTY_WASM)
  } catch (e) {
    throw new WasmBlocked(String(e))
  }
  const file = await loadFiles(files, (done, total) => status('Loading the sample company', (done / total) * 0.6))
  status('Starting the database', 0.65)
  const extension = await file('btree_gist', false)
  const realFetch = globalThis.fetch
  // PGlite fetches its extension by address; hand it the bytes that are already here.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === EXTENSION_URL ? new Response(extension) : realFetch(input, init)) as typeof fetch
  const pgliteWasmModule = await WebAssembly.compile(await file('pglite.wasm'))
  status('Opening the books', 0.85)
  const pg = await PGlite.create({
    pgliteWasmModule,
    initdbWasmModule: empty, // never used: the database comes ready-made from the build
    fsBundle: new Blob([await file('pglite.data')]),
    loadDataDir: new Blob([await file('database')]),
    extensions: { btree_gist: { name: 'btree_gist', setup: async () => ({ bundlePath: new URL(EXTENSION_URL) }) } },
  })

  const env = {
    SUPABASE_URL: LOCAL_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'trial', ADMIN_EMAILS: SAMPLE_ADMIN.email,
    GL_PERIOD_LOCK_EMAILS: SAMPLE_ADMIN.email, CRON_SECRET: crypto.randomUUID(), STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '',
  } as Env
  const supabase = createLocalSupabase(pg)
  const app = createApp()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const address = input instanceof Request ? input.url : String(input)
    if (address === '/api/intake/lease') {
      return Response.json({ error: 'Reading a lease file uses an outside service, so it is not part of the trial version. Use Add Lease instead.' }, { status: 501 })
    }
    if (address.startsWith('/api/')) {
      const res = await app.request(`https://trial.invalid${address}`, init, env)
      if (res.ok && (init?.method ?? 'GET') !== 'GET') entered = true
      return res
    }
    return supabase.fetch(input, init) // refuses every address but its own
  }) as typeof fetch

  await supabase.adapter.reloadSchema()
  status('Ready', 1)
}
