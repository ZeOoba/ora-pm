/// <reference types="node" />
// Checks and loads company data files on this computer, through the same API and database functions the app uses.
//
//   npx tsx scripts/company-data/load.ts --files <folder or .zip> --db <folder> [--start-from <folder>]
//        [--terms <file>] [--decisions <file.json>] [--fill-blanks] [--report <file.json>] [--load]
//
// --db         a folder for a private database (PGlite, real Postgres inside this process). Made on first use with every
//              migration in this repository; used again after that. It cannot be an address: there is no way to point this
//              at the live database, and every network request is refused while it runs.
// --start-from rows the app already has, put in when the database is first made: <table>.json files, each a list of rows
//              as Supabase exports them (properties.json, units.json, tenants.json, leases.json, charges.json ...).
// --terms      the confidential names, separated by commas or lines, checked as the app checks them.
// --decisions  answers, as the page sends them, by the keys this prints: {"lease:...": {"fields": {"rent": "file"}}}.
//              No paper states how a company keeps its books: {"company:*": {"basis": "accrual"}} answers for every new one,
//              {"company:<name>": {"basis": "cash"}} for one. Without an answer that company is not added.
// --load       write it. Without it, only the comparison is shown.
//
// What is printed holds counts and record names. Keep it, the database and the report out of this public repository:
// a path inside it is refused.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { createApp, type Env } from '../../server/index'
import { applyMigrations, createLocalSupabase, localToken } from '../../demo/adapter/supabase'
import { unzip } from '../../src/lib/unzip'
import { decodeIif } from '../../src/pages/books/iif-file'
import { chargeLabel } from '../../server/lib/statement'
import { balanceText, depositText, fillBlanks, HOW_TO_REMOVE, needsAnswer, type LoadFile, type Preview } from '../../src/pages/company-data/company-data-helpers'
import type { Decisions } from '../../server/lib/company-data/groups'
import { isInside, option, realLocation, requireOutsideRepository } from '../rebuild/private-paths'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ADMIN = { id: 'a0000000-0000-4000-8000-000000000001', email: 'local-check@example.com' }
const KNOWN = ['files', 'db', 'start-from', 'terms', 'decisions', 'report', 'fill-blanks', 'load']

/** A folder here, never an address of a database somewhere else. */
export function requireLocalFolder(path: string, what: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path) || /^\\\\|^\/\//.test(path) || /@|\bhost=|supabase\.(co|com|in)\b/i.test(path)) {
    throw new Error(`--${what} must be a folder on this computer. This tool never connects to a database anywhere else; the live app is loaded from its own page.`)
  }
  return requireOutsideRepository(path, what)
}

export async function readInput(path: string): Promise<LoadFile[]> {
  const bytes = (p: string) => { const b = readFileSync(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer }
  if (/\.zip$/i.test(path)) return (await unzip(bytes(path), { maxBytes: 8_000_000, want: (n) => /\.csv$/i.test(n) })).map((e) => ({ name: e.name, text: decodeIif(e.bytes.slice().buffer) }))
  const walk = (dir: string): string[] => readdirSync(dir).sort().flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : /\.csv$/i.test(f) ? [p] : [] })
  return walk(path).map((p) => ({ name: relative(path, p).replace(/\\/g, '/'), text: decodeIif(bytes(p)) }))
}

async function fill(pg: PGlite, startFrom: string | null): Promise<void> {
  const migrations = join(ROOT, 'supabase/migrations')
  await applyMigrations(pg, readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort().map((name) => ({ name, sql: readFileSync(join(migrations, name), 'utf8') })))
  if (startFrom) {
    // Rows as they stand in the app: history that the triggers of today would refuse is part of it.
    await pg.transaction(async (tx) => {
      await tx.exec('SET LOCAL session_replication_role = replica')
      for (const f of readdirSync(startFrom).filter((x) => x.endsWith('.json')).sort()) {
        const table = basename(f, '.json')
        if (!/^[a-z_0-9]+$/.test(table)) throw new Error(`${f} is not named after a table`)
        const rows = JSON.parse(readFileSync(join(startFrom, f), 'utf8')) as Record<string, unknown>[]
        if (!Array.isArray(rows)) throw new Error(`${f} is not a list of rows`)
        if (!rows.length) continue
        const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].map((c) => `"${c.replace(/"/g, '""')}"`).join(', ')
        await tx.query(`INSERT INTO public."${table}" (${cols}) SELECT ${cols} FROM jsonb_populate_recordset(NULL::public."${table}", $1)`, [JSON.stringify(rows)])
      }
    })
  }
}

export async function openDatabase(dir: string, startFrom: string | null): Promise<PGlite> {
  const fresh = !existsSync(join(dir, 'PG_VERSION'))
  if (fresh && existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} holds other files. Give a new folder for the database.`)
  if (!fresh && startFrom) throw new Error('--start-from is for a new database, and this one is already made. Use a new --db folder.')
  mkdirSync(dir, { recursive: true })
  const pg = new PGlite(dir, { extensions: { btree_gist } })
  if (!fresh) return pg
  try {
    await fill(pg, startFrom)
  } catch (e) {
    // A half-made database would look like an app that holds nothing.
    await pg.close()
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return pg
}

const usd = (c: number) => (c / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })

export async function run(args: string[], print: (s: string) => void = console.log): Promise<Preview> {
  for (const a of args) if (a.startsWith('--') && !KNOWN.includes(a.slice(2))) throw new Error(`Unknown option ${a}`)
  const [filesAt, dbAt] = [option(args, 'files'), option(args, 'db')]
  if (!filesAt || !dbAt) throw new Error('Usage: npx tsx scripts/company-data/load.ts --files <folder or .zip> --db <folder> [--start-from <folder>] [--terms <file>] [--decisions <file.json>] [--fill-blanks] [--report <file.json>] [--load]')
  const dir = requireLocalFolder(dbAt, 'db')
  const input = requireOutsideRepository(filesAt, 'files')
  if (isInside(dir, input)) throw new Error('Keep the database outside the folder with the files.')
  const startFrom = option(args, 'start-from')
  const report = option(args, 'report')
  if (report) requireOutsideRepository(dirname(realLocation(report)), 'report')
  const termsAt = option(args, 'terms')
  const terms = termsAt ? readFileSync(termsAt, 'utf8').split(/[\n,]/).map((s) => s.trim()).filter(Boolean).join(',') : ''
  if (termsAt && !terms) throw new Error('The --terms file is empty.')
  if (!terms) print('No --terms file: confidential names are NOT checked in this run. The app checks its own list.')
  const files = await readInput(input)
  if (!files.length) throw new Error('No CSV files there.')
  const answersAt = option(args, 'decisions')
  let decisions = (answersAt ? JSON.parse(readFileSync(answersAt, 'utf8')) : {}) as Decisions

  const pg = await openDatabase(dir, startFrom ? requireOutsideRepository(startFrom, 'start-from') : null)
  const local = createLocalSupabase(pg)
  const realFetch = globalThis.fetch
  // Answers the local database and refuses everything else.
  globalThis.fetch = local.fetch
  try {
    const app = createApp()
    const env = {
      SUPABASE_URL: local.url, SUPABASE_SERVICE_ROLE_KEY: 'local', ADMIN_EMAILS: ADMIN.email, CRON_SECRET: 'local', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '',
      // The API takes nothing in without a list; this one can match no real text.
      CONFIDENTIAL_TERMS: terms || 'no list given to the local check 0f1e2d3c',
    } as Env
    const call = async (path: string, body: object) => {
      const res = await app.request(`/api/company-data/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${localToken(ADMIN)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env)
      const out = await res.json() as { data: Preview; error?: unknown }
      if (res.status !== 200) throw new Error(typeof out.error === 'string' ? `${out.error}${out.data?.blocking?.length ? `\n  ${out.data.blocking.join('\n  ')}` : ''}` : JSON.stringify(out.error))
      return out.data
    }
    let plan = await call('preview', { files, decisions })
    if (args.includes('--fill-blanks')) { decisions = fillBlanks(plan.records, decisions); plan = await call('preview', { files, decisions }) }
    summarize(plan, print)
    if (args.includes('--load')) {
      if (plan.writes === 0) print('Nothing to load.')
      else {
        const done = await call('load', { files, decisions, plan_hash: plan.plan_hash })
        print(`Loaded: ${done.loaded!.added} rows added, ${done.loaded!.changed} changed.`)
        const again = await call('preview', { files })
        print(`The same files again would write ${again.writes} rows.`)
      }
    } else print('Nothing was written. Add --load to write it to this local database.')
    if (report) { writeFileSync(report, JSON.stringify(plan, null, 2), { mode: 0o600 }); print(`Full report: ${resolve(report)}`) }
    return plan
  } finally {
    globalThis.fetch = realFetch
    await pg.close()
  }
}

function summarize(p: Preview, print: (s: string) => void): void {
  for (const b of p.blocking) print(`STOP: ${b}`)
  const kinds = [...new Set(p.records.map((r) => r.kind))]
  print(`${'record'.padEnd(12)}${['new', 'same', 'different', 'not matched', 'refused', 'would load'].map((s) => s.padStart(13)).join('')}`)
  for (const k of kinds) {
    const of = p.records.filter((r) => r.kind === k)
    print(`${k.padEnd(12)}${[...(['new', 'same', 'different', 'cannot_match', 'refused'] as const).map((s) => of.filter((r) => r.status === s).length), of.filter((r) => r.loads).length].map((n) => String(n).padStart(13)).join('')}`)
  }
  print(`Bills for ${p.next_bill_month}: ${usd(p.totals.before)} to ${usd(p.totals.after)}; ${p.totals.changed} leases change`)
  const list = (title: string, lines: string[]) => { if (lines.length) print(`\n${title} (${lines.length})\n${lines.map((l) => `  ${l}`).join('\n')}`) }
  list('Bill changes', p.records.filter((r) => r.bill && r.bill.before !== r.bill.after).map((r) => `${r.title}, ${r.where}: ${usd(r.bill!.before)} to ${usd(r.bill!.after)}`))
  list('Leases outside the files whose bill would change', p.other_effects.map((o) => `${o.label}: ${usd(o.before)} to ${usd(o.after)}`))
  list('New companies with no accounting basis (answer with --decisions)', p.records.filter((r) => r.needs_basis && !r.loads).map((r) => r.key))
  list('Loads, but look at it', p.records.flatMap((r) => r.warnings.map((x) => `${r.title}, ${r.where}: ${x}`)))
  list('Loads unconfirmed, for the owner', p.records.flatMap((r) => r.settled.filter((q) => q.question && q.state === 'open').map((q) => `${r.title}, ${r.where}: ${q.question} Used: ${q.used}`)))
  const ends = p.records.filter((r) => r.ending)
  list('Has this lease ended? (answer with --decisions, {"<key>": {"fields": {"status": "file"}}} for yes, "keep" for no)', ends.map(({ key, ending }) => {
    const f = ending!.facts
    return `${key}  Last day ${ending!.last_day}. ${f ? `${balanceText(f)} ${depositText(f)} Charged after that day: ${usd(f.after_cents)}${f.after.map((c) => `\n      ${c.charge_date} ${chargeLabel(c)} ${usd(c.cents)}`).join('')}` : 'What the tenant owes could not be read.'}`
  }))
  if (ends.some((r) => r.ending!.facts?.after.length)) print(`  ${HOW_TO_REMOVE}`)
  list('Needs an answer', p.records.filter((r) => needsAnswer(r) && !r.ending && !r.needs_basis).map((r) => `${r.key}  ${r.problems.join(' ')}`))
  list('Cannot load', p.records.filter((r) => r.status === 'refused').map((r) => `${r.key}  ${r.problems.join(' ')}`))
  list('Rows left out', p.refused.map((r) => `${r.file} row ${r.row}: ${r.problem}`))
  list('Papers that disagree, matched to no record', p.loose_conflicts.map((c) => c.text))
  list('In the app but not in the files', p.not_in_files.map((n) => `${n.kind}: ${n.label}`))
  list('Notes', p.notes)
  print('')
}

if (process.argv[1] && /company-data[\\/]load\.ts$/.test(process.argv[1])) {
  run(process.argv.slice(2)).catch((e: unknown) => { console.error((e as Error).message); process.exit(1) })
}
