// npm run demo:build → demo/dist: trial.html (a complete document) and the scripts beside it.
// The published folder's index.html is a separate cover page, which trial.html links back to.
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { createClient } from '@supabase/supabase-js'
import { createApp } from '../server/index'
import { applyMigrations, createLocalSupabase } from './adapter/supabase'
import { SAMPLE_ADMIN, type SampleFile } from './seed/context'
import { seed } from './seed'
import config from './vite.config'

const demo = dirname(fileURLToPath(import.meta.url))
const root = dirname(demo)
const out = join(demo, 'dist')
const MAX_FILE = 32 * 1024 * 1024

async function sampleDatabase(): Promise<{ database: Buffer; samples: SampleFile[] }> {
  const migrations = join(root, 'supabase/migrations')
  const pg = new PGlite({ extensions: { btree_gist } })
  await applyMigrations(pg, readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort().map((name) => ({ name, sql: readFileSync(join(migrations, name), 'utf8') })))
  const local = createLocalSupabase(pg)
  const realFetch = globalThis.fetch
  globalThis.fetch = local.fetch
  let samples: SampleFile[]
  try {
    ({ files: samples } = await seed(createApp(), {
      SUPABASE_URL: local.url, SUPABASE_SERVICE_ROLE_KEY: 'trial', ADMIN_EMAILS: SAMPLE_ADMIN.email, GL_PERIOD_LOCK_EMAILS: SAMPLE_ADMIN.email,
      CRON_SECRET: 'build', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '',
    } as { CRON_SECRET: string }, createClient(local.url, 'trial', { auth: { persistSession: false } }), console.log))
  } finally {
    globalThis.fetch = realFetch
  }
  for (const sql of ['VACUUM FULL', 'ANALYZE', 'SELECT pg_switch_wal()', 'CHECKPOINT', 'CHECKPOINT']) await pg.exec(sql)
  const dump = Buffer.from(await (await pg.dumpDataDir('none')).arrayBuffer())
  const { rows } = await pg.query<{ file: string; used: number }>(
    'SELECT pg_walfile_name(l) AS file, (pg_walfile_name_offset(l)).file_offset AS used FROM pg_current_wal_insert_lsn() l')
  await pg.close()
  clearSpentWal(dump, rows[0].file, rows[0].used)
  return { database: dump, samples }
}

// The dump carries two 16 MB log segments, mostly records of the seeding that Postgres has already checkpointed
// and would overwrite. Zeroed, they compress to nothing; that halves the download. Bytes before the current
// position in the current segment are kept: Postgres reads its last checkpoint from there.
function clearSpentWal(tar: Buffer, current: string, used: number) {
  let found = false
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const name = tar.toString('utf8', at, at + 100).replace(/\0.*$/s, '')
    const size = parseInt(tar.toString('utf8', at + 124, at + 136), 8)
    const wal = /\/pg_wal\/([0-9A-F]{24})$/.exec(name)
    if (wal) {
      const keep = wal[1] === current ? Math.ceil(used / 8192) * 8192 : wal[1] < current ? size : 0
      if (wal[1] === current) { found = true; tar.fill(0, at + 512 + Math.min(used, size), at + 512 + Math.min(keep, size)) }
      tar.fill(0, at + 512 + Math.min(keep, size), at + 512 + size)
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  if (!found) throw new Error(`the database dump has no log segment ${current}`)
}

async function main() {
  const { database, samples } = await sampleDatabase()
  await build({ ...config, configFile: false })

  const pglite = join(root, 'node_modules/@electric-sql/pglite/dist')
  const files: [name: string, script: string, data: Buffer][] = [
    ['pglite.wasm', 'engine.js', gzipSync(readFileSync(join(pglite, 'pglite.wasm')), { level: 9 })],
    ['pglite.data', 'engine-files.js', gzipSync(readFileSync(join(pglite, 'pglite.data')), { level: 9 })],
    ['btree_gist', 'engine-extension.js', readFileSync(join(pglite, 'btree_gist.tar.gz'))],
    ['database', 'sample-company.js', gzipSync(database, { level: 9 })],
  ]
  for (const [name, script, data] of files) writeFileSync(join(out, script), `window.__trialData(${JSON.stringify(name)},"${data.toString('base64')}")\n`)

  const css = readFileSync(join(out, 'app.css'), 'utf8')
  rmSync(join(out, 'app.css'))
  if (/<\/style/i.test(css)) throw new Error('the stylesheet would end its own <style> tag')
  const page = readFileSync(join(demo, 'page.html'), 'utf8')
    .replace('/*APP_CSS*/', () => css)
    .replace('/*TRIAL_SAMPLES*/[]', () => JSON.stringify(samples).replace(/</g, '\\u003c'))
    .replace('/*TRIAL_FILES*/[]', () => JSON.stringify(files.map(([name, script]) => ({ name, script }))))
  writeFileSync(join(out, 'trial.html'), page)

  for (const f of readdirSync(out)) {
    const { size } = statSync(join(out, f))
    console.log(`${f.padEnd(24)} ${(size / 1024 / 1024).toFixed(2)} MB`)
    if (size > MAX_FILE) throw new Error(`${f} is over the 32 MB file limit`)
  }
  if (readdirSync(out).some((f) => !/\.(html|js)$/.test(f))) throw new Error('unexpected file in the build: fonts and images must be inlined')
}

main().catch((e: unknown) => { console.error(e); process.exit(1) })
