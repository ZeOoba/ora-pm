// Rebuilds the books from facts read off source papers, and looks for errors in imported books.
//
//   npx tsx scripts/rebuild/run.ts rebuild --data <dir> --out <dir>
//   npx tsx scripts/rebuild/run.ts detect  --data <dir> --out <dir> [--books <dir>]
//   npx tsx scripts/rebuild/run.ts sample  --out <dir> [--seed 1]     (invented companies, to try it)
//
// Both folders must be outside this repository. What goes in the data folder: docs/rebuild.md.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  PaperSchema, ResolutionsSchema, SetupSchema, bookCompany, checkSetup, coverage, coverageMarkdown, detect, gaps, monthRange, parseQbJournal, rebuild,
  type RebuildResult, type Books, type Proof, type Finding, type Paper, type Resolution, type Setup, type TbRow,
} from '../../server/lib/rebuild'
import { isInside, option, realLocation, requireOutsideRepository } from './private-paths'

const readJson = (path: string): unknown => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch (e) { throw new Error(`${path} is not valid JSON: ${(e as Error).message}`) } }

export function loadSetup(data: string): Setup {
  const parsed = SetupSchema.safeParse(readJson(join(data, 'companies.json')))
  if (!parsed.success) throw new Error(`companies.json has problems:\n${parsed.error.issues.slice(0, 20).map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`)
  const bad = checkSetup(parsed.data)
  if (bad.length) throw new Error(`companies.json has problems:\n${bad.map((b) => `  ${b}`).join('\n')}`)
  return parsed.data
}

/** Reads every facts file. When the paper itself is in <data>/papers, its hash must match. */
export function loadPapers(data: string): { papers: Paper[]; refused: { file: string; problems: string[] }[]; refusedPapers: RebuildResult['rejected'] } {
  const refusedPapers: RebuildResult['rejected'] = []
  /** Even a refused file usually says whose paper it is, so the month it belongs to is not called complete. */
  const about = (raw: unknown, problems: string[]) => { const p = PaperSchema.pick({ id: true, company: true, kind: true, subject: true, document: true, period_start: true, period_end: true }).strip().safeParse(raw); if (p.success) refusedPapers.push({ ...p.data, paper: p.data.id, subject: p.data.subject ?? null, problems }) }
  const refuse = (file: string, raw: unknown, problems: string[]) => { refused.push({ file, problems }); about(raw, problems) }
  const dir = join(data, 'facts')
  const papers: Paper[] = []
  const refused: { file: string; problems: string[] }[] = []
  for (const file of readdirSync(dir, { recursive: true }).map(String).sort()) {
    if (basename(file).startsWith('.') || statSync(join(dir, file)).isDirectory()) continue
    if (!file.endsWith('.json')) { refused.push({ file, problems: ['its name does not end in .json, so it was not read'] }); continue }
    let raw: unknown
    try { raw = readJson(join(dir, file)) } catch (e) { refused.push({ file, problems: [(e as Error).message] }); continue }
    const parsed = PaperSchema.safeParse(raw)
    if (!parsed.success) { refuse(file, raw, parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.message}`)); continue }
    const p = parsed.data
    const original = realLocation(join(data, 'papers', p.document))
    if (!isInside(original, realLocation(join(data, 'papers')))) { refuse(file, raw, ['the document name points outside the papers folder']); continue }
    if (existsSync(original) && p.sha256 && createHash('sha256').update(readFileSync(original)).digest('hex') !== p.sha256) { refuse(file, raw, [`the hash does not match papers/${p.document}`]); continue }
    papers.push(p)
  }
  return { papers, refused, refusedPapers }
}

const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
const amount = (c: number) => (c > 0 ? `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}` : '')
/** The same shape the app and the scorer read: Account, Debit, Credit and a TOTAL row. */
export function trialBalanceCsv(rows: TbRow[]): string {
  const total = rows.reduce((s, r) => s + Math.max(r.net_cents, 0), 0)
  return `${['Account,Debit,Credit', ...rows.map((r) => `${cell(r.account)},${amount(r.net_cents)},${amount(-r.net_cents)}`), `TOTAL,${amount(total)},${amount(total)}`].join('\n')}\n`
}
/** The rebuilt trial balance, with what checked each balance printed beside it. */
export function provedTrialBalanceCsv(rows: Proof[]): string {
  const total = rows.reduce((s, r) => s + Math.max(r.net_cents, 0), 0)
  const open = rows.filter((r) => r.grade === 'not_proved').length
  return `${['Account,Debit,Credit,Proof', ...rows.map((r) => `${cell(r.account)},${amount(r.net_cents)},${amount(-r.net_cents)},${cell(r.why)}`), `TOTAL,${amount(total)},${amount(total)},${open ? `${open} of ${rows.length} accounts NOT PROVED` : 'every account checked'}`].join('\n')}\n`
}

/** A link left in the output folder could lead back into the repository, so every file is checked where it really lands. */
const write = (out: string, name: string, content: unknown) => writeFileSync(requireOutsideRepository(join(out, name), 'output'), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)

export function runRebuild(data: string, out: string): string[] {
  const setup = loadSetup(data)
  const { papers, refused, refusedPapers } = loadPapers(data)
  let resolutions: Resolution[] = []
  if (existsSync(join(data, 'resolutions.json'))) {
    const parsed = ResolutionsSchema.safeParse(readJson(join(data, 'resolutions.json')))
    if (!parsed.success) throw new Error('resolutions.json has problems: each entry needs conflict, reason (10 or more characters) and decided_by')
    resolutions = parsed.data
  }
  const r = rebuild(setup, papers, resolutions, undefined, refusedPapers)
  const months = coverage(setup, r)
  mkdirSync(out, { recursive: true })
  write(out, 'ledger.json', r.entries)
  write(out, 'not-posted.json', r.unposted.map((u) => ({ ...u, source: r.facts.get(u.fact)?.source })))
  write(out, 'conflicts.json', r.conflicts)
  write(out, 'balance-checks.json', r.tieouts)
  write(out, 'papers-refused.json', [...refused, ...r.rejected.slice(refusedPapers.length)])
  write(out, 'duplicate-papers.json', r.duplicates)
  write(out, 'not-used.json', r.notUsed.map((u) => ({ ...u, source: r.facts.get(u.fact)?.source })))
  write(out, 'coverage.json', months)
  write(out, 'controls.json', r.controls)
  write(out, 'payments-not-seen-at-bank.json', r.clearing.map((x) => ({ ...x, source: r.facts.get(x.fact)?.source })))
  write(out, 'commissions-part-months.json', r.partMonths.map((x) => ({ ...x, source: r.facts.get(x.fact)?.source })))
  write(out, 'commissions-waiting.json', r.commissions.map((x) => ({ ...x, source: r.facts.get(x.fact)?.source })))
  const sheets = r.papers.filter((p) => p.amounts === 'spreadsheet')
  write(out, 'spreadsheet-papers.json', sheets.map((p) => ({ paper: p.id, company: p.company, document: p.document, kind: p.kind, period_start: p.period_start, period_end: p.period_end })))
  const assumed = r.clearing.filter((x) => x.assumed).length
  const loose = r.papers.filter((p) => !p.sha256)
  write(out, 'not-hashed.json', loose.map((p) => ({ paper: p.id, document: p.document, source_uri: p.source_uri })))
  write(out, 'gaps.json', { gaps: gaps(setup, r, months).gaps, months: months.map(({ company, month, state, grade, corrections, unplaced, accounts }) => ({ company, month, state, grade, corrections, unplaced, accounts: accounts.map((a) => ({ account: a.account, grade: a.grade })), rounding: accounts.filter((a) => a.rounding_cents).map((a) => ({ account: a.account, cents: a.rounding_cents })) })) })
  write(out, 'coverage.md', coverageMarkdown(setup, r, months) + (refused.length ? `\n## Facts files refused\n\n${refused.map((x) => `- ${x.file}: ${x.problems.join('; ')}`).join('\n')}\n` : ''))
  const written = new Set<string>()
  for (const c of setup.companies) {
    mkdirSync(join(out, 'trial-balances', c.id), { recursive: true })
    for (const m of monthRange(c.books_from, setup.through)) { write(join(out, 'trial-balances', c.id), `${m}.csv`, provedTrialBalanceCsv(months.find((x) => x.company === c.id && x.month === m)!.accounts)); written.add(join(c.id, `${m}.csv`)) }
  }
  const stale = readdirSync(join(out, 'trial-balances'), { recursive: true }).map(String).filter((f) => f.endsWith('.csv') && !written.has(f)).length
  const grade = (g: string) => months.filter((m) => m.grade === g).length
  const unseen = new Set(papers.filter((p) => p.sha256 && !existsSync(join(data, 'papers', p.document))).map((p) => p.document)).size
  return [
    `${papers.length} papers read, ${refused.length + r.rejected.length - refusedPapers.length} refused, ${r.duplicates.length} copies set aside`,
    `${r.entries.length} entries posted; ${r.unposted.length} amounts not posted; ${r.conflicts.filter((c) => !c.resolved).length} open conflicts`,
    `${months.filter((m) => m.state === 'complete').length} of ${months.length} company-months complete; ${months.filter((m) => m.state === 'carried').length} more lack only what an earlier month lacks`,
    `Tied to the cent: ${grade('cent')}. Tied to the dollar: ${grade('dollar')}. Not proved: ${grade('not_proved')}`,
    ...(sheets.length ? [`${sheets.length} papers are taken as exact only because they are marked "spreadsheet"; check the list in ${join(out, 'coverage.md')}`] : []),
    ...(assumed ? [`${assumed} manager payments are assumed to have gone to the company's bank: the report does not say who was paid`] : []),
    ...(r.partMonths.length ? [`${r.partMonths.length} leasing commissions count a part-month as a full one, an assumption for the CPA to confirm`] : []),
    ...(loose.length ? [`${loose.length} papers are known only by their address and were not hashed`] : []),
    ...(unseen ? [`${unseen} papers are not in the papers folder, so their hashes were not checked`] : []),
    ...(stale ? [`${stale} trial balances in the output folder are from an earlier run; use an empty folder before scoring`] : []),
    `Start with ${join(out, 'coverage.md')}`,
  ]
}

export function runDetect(data: string, out: string, booksDir: string): string[] {
  const setup = loadSetup(data)
  const books: Books = { companies: [], entries: [] }
  for (const c of setup.companies) {
    const file = join(booksDir, `${c.id}.csv`)
    if (!existsSync(file)) continue
    const { entries, errors } = parseQbJournal(readFileSync(file, 'utf8'), c)
    if (errors.length) throw new Error(`${file} cannot be used:\n${errors.slice(0, 20).map((e) => `  ${e}`).join('\n')}`)
    // The books end where the journal ends: a month nobody has kept yet is not a missing item.
    const last = entries.reduce((m, e) => (e.date.slice(0, 7) > m ? e.date.slice(0, 7) : m), c.books_from)
    books.companies.push(bookCompany(c, last < setup.through ? last : setup.through))
    books.entries.push(...entries)
  }
  if (!books.companies.length) throw new Error(`${booksDir} has no <company id>.csv journal`)
  const papers = existsSync(join(data, 'facts')) ? loadPapers(data).papers : []
  const found = detect(books, { papers, companies: setup.companies })
  mkdirSync(out, { recursive: true })
  write(out, 'findings.json', found)
  write(out, 'findings.md', findingsMarkdown(found, setup))
  return [`${books.entries.length} entries examined for ${books.companies.length} companies; ${found.length} findings`, `Start with ${join(out, 'findings.md')}`]
}

const usd = (c: number) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`
function findingsMarkdown(found: Finding[], setup: Setup): string {
  const name = new Map(setup.companies.map((c) => [c.id, c.name]))
  const out = ['# Possible errors in the books', '', 'Each one is a question for a person. Nothing has been changed.', '']
  for (const f of [...found].sort((a, b) => b.confidence - a.confidence)) {
    out.push(`## ${name.get(f.company)}, ${f.month}: ${f.detector.replace(/_/g, ' ')}, ${usd(f.amount_cents)}`, '', f.explanation, '', `Entries: ${f.entries.join(', ') || 'none (something is absent)'}. Confidence: ${Math.round(f.confidence * 100)}%.`)
    if (f.needs) out.push(`Needs: ${f.needs}.`)
    if (f.proposed) out.push('', `Proposed entry for approval, ${name.get(f.proposed.company)}, ${f.proposed.date}: ${f.proposed.memo}`, '', '| Account | Debit | Credit |', '|---|---|---|', ...f.proposed.lines.map((l) => `| ${l.account} | ${l.debit_cents ? usd(l.debit_cents) : ''} | ${l.credit_cents ? usd(l.credit_cents) : ''} |`))
    out.push('')
  }
  return `${out.join('\n')}\n`
}

/** Writes an invented data folder, its closed books, and (apart from them) the answers. */
export async function writeSample(out: string, seed: number): Promise<string[]> {
  const { generateWorld } = await import('./generator')
  const w = generateWorld(seed)
  for (const d of ['data/facts', 'books', 'answers']) mkdirSync(join(out, d), { recursive: true })
  write(join(out, 'data'), 'companies.json', w.setup)
  for (const p of w.papers) write(join(out, 'data/facts'), `${p.id}.json`, p)
  for (const c of w.setup.companies) {
    const rows = w.closedBooks.entries.filter((e) => e.company === c.id).flatMap((e) => e.lines.map((l, i) => [
      i ? '' : e.id.split('#')[1], i ? '' : e.type ?? '', i ? '' : e.date, i ? '' : e.num ?? '', e.name ?? '', l.memo ?? e.memo, l.account, amount(l.debit_cents), amount(l.credit_cents)].map(cell).join(',')))
    write(join(out, 'books'), `${c.id}.csv`, `${['Trans #,Type,Date,Num,Name,Memo,Account,Debit,Credit', ...rows].join('\n')}\n`)
    mkdirSync(join(out, 'answers', c.id), { recursive: true })
    for (const [m, b] of w.truth.get(c.id)!) write(join(out, 'answers', c.id), `${m}.csv`, trialBalanceCsv([...b].map(([account, net_cents]) => ({ account, net_cents }))))
  }
  write(join(out, 'answers'), 'errors.json', w.planted)
  write(join(out, 'answers'), 'look-alikes.json', w.lookAlikes)
  return [`Wrote ${w.setup.companies.length} invented companies to ${out}: data, books and answers`]
}

export async function main(args: string[]): Promise<string[]> {
  const need = (n: string) => { const v = option(args, n); if (!v) throw new Error(`--${n} is required`); return v }
  const out = requireOutsideRepository(need('out'), 'output')
  requireOutsideRepository(join(out, 'trial-balances'), 'output')
  if (args[0] === 'sample') return writeSample(out, Number(option(args, 'seed') ?? 1))
  const data = requireOutsideRepository(need('data'), 'data')
  for (const d of ['facts', 'papers']) requireOutsideRepository(join(data, d), d)
  if (isInside(out, data) || isInside(data, out)) throw new Error('the output folder and the data folder must be separate')
  if (args[0] === 'rebuild') return runRebuild(data, out)
  if (args[0] === 'detect') return runDetect(data, out, requireOutsideRepository(option(args, 'books') ?? join(data, 'books'), 'books'))
  throw new Error('usage: run.ts rebuild|detect --data <dir> --out <dir>, or run.ts sample --out <dir>')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((l) => console.log(l.join('\n')), (e: Error) => { console.error(`rebuild: ${e.message}`); process.exitCode = 1 })
}
