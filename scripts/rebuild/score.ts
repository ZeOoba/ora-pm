// Scores a rebuild against hidden closed books, and detector findings against a hidden list.
//
//   npx tsx scripts/rebuild/score.ts tb --rebuilt <dir> --hidden <dir> [--gaps <gaps.json>] [--reveal]
//   npx tsx scripts/rebuild/score.ts findings --found <findings.json> --hidden <dir> [--min-confidence 0.5] [--reveal]
//
// Run it as a different agent from the one that builds or tunes the engine. It shares no code with
// the engine: it reads both sides itself. Without --reveal it prints counts and percentages only.
// No hidden amount, account name, entry or file content is printed, not even in an error.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isInside, option, requireOutsideRepository } from './private-paths'

export type Balances = Map<string, number> // account → debit-positive cents

function csvRows(text: string): string[][] {
  const rows: string[][] = [[]]
  let cell = ''
  let quoted = false
  const s = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  for (let i = 0; i < s.length; i++) {
    if (quoted) { if (s[i] === '"' && s[i + 1] === '"') { cell += '"'; i++ } else if (s[i] === '"') quoted = false; else cell += s[i] }
    else if (s[i] === '"') quoted = true
    else if (s[i] === ',' || s[i] === '\n') { rows[rows.length - 1].push(cell.trim()); cell = ''; if (s[i] === '\n') rows.push([]) }
    else cell += s[i]
  }
  rows[rows.length - 1].push(cell.trim())
  return rows
}

/** A trial balance CSV with Account, Debit and Credit columns. Throws without quoting the file. */
export function readTrialBalance(text: string): Balances {
  const rows = csvRows(text)
  const h = rows.findIndex((r) => ['account', 'debit', 'credit'].every((k) => r.some((c) => c.toLowerCase() === k)))
  if (h < 0) throw new Error('no Account, Debit and Credit header')
  const at = (k: string) => rows[h].findIndex((c) => c.toLowerCase() === k)
  const [a, d, c] = [at('account'), at('debit'), at('credit')]
  const cents = (s: string) => {
    const t = (s ?? '').replace(/[$,]/g, '')
    if (t === '' || t === '-') return 0
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t)
    if (!m) throw new Error('an amount cannot be read')
    return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
  }
  const out: Balances = new Map()
  let total = 0
  for (const r of rows.slice(h + 1)) {
    const label = r[a] ?? ''
    if (!label || /^total$/i.test(label)) continue
    const name = accountName(label)
    const v = cents(r[d]) - cents(r[c])
    if (out.has(name)) throw new Error('an account appears twice')
    if (v) out.set(name, v)
    total += v
  }
  if (total !== 0) throw new Error('it does not balance')
  return out
}

/** An account as this file compares it: no number, no capitals, whichever side wrote it. */
const accountName = (label: string) => label.split(':').map((x) => x.replace(/^\S+ · /, '').trim()).join(':').toLowerCase()

export type TbScore = {
  months: number; tied: number; missing: number
  accounts: number; accountsRight: number
  byCompany: { company: string; known: boolean; months: number; tied: number; accounts: number; accountsRight: number }[]
  /** Printed only with --reveal. */
  differences: { company: string; month: string; account: string; rebuilt: number; hidden: number }[]
}

/** Keys are "company/YYYY-MM". An account either side has is one account to get right, to the cent. */
export function scoreTrialBalances(rebuilt: Map<string, Balances>, hidden: Map<string, Balances>): TbScore {
  const s: TbScore = { months: 0, tied: 0, missing: 0, accounts: 0, accountsRight: 0, byCompany: [], differences: [] }
  for (const [k, want] of [...hidden].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const [company, month] = k.split('/')
    let c = s.byCompany.find((x) => x.company === company)
    if (!c) s.byCompany.push(c = { company, known: [...rebuilt.keys()].some((x) => x.startsWith(`${company}/`)), months: 0, tied: 0, accounts: 0, accountsRight: 0 })
    const got = rebuilt.get(k)
    const names = [...new Set([...want.keys(), ...(got?.keys() ?? [])])]
    const wrong = names.filter((n) => !got || (got.get(n) ?? 0) !== (want.get(n) ?? 0))
    s.months++; c.months++
    if (!got) s.missing++
    if (got && !wrong.length) { s.tied++; c.tied++ }
    s.accounts += names.length; c.accounts += names.length
    s.accountsRight += names.length - wrong.length; c.accountsRight += names.length - wrong.length
    for (const n of wrong) s.differences.push({ company, month, account: n, rebuilt: got?.get(n) ?? 0, hidden: want.get(n) ?? 0 })
  }
  return s
}

/** One month of gaps.json: what the rebuild says is missing from its own balances. Cents are what to add, debit positive. */
export type StatedGaps = { company: string; month: string; corrections: { account: string; amount_cents: number | null; gaps: string[] }[]; unplaced: { amount_cents: number; gap: string; rounding_cents?: number }[]; grade?: string; /** The grade the rebuild gives each balance. */ accounts?: { account: string; grade: string }[]; /** What the rebuild says rounding in whole-dollar papers can do to an account. */ rounding?: { account: string; cents: number }[] }
export type ExplainedScore = {
  months: number; tied: number
  /** Not to the cent, but every difference is within the rounding the rebuild states for that account, and never more than MOST_ROUNDING. */
  toTheDollar: number
  /** Months the rebuild calls tied to the cent, or to the dollar, that are not. */
  claimedWrongly: number
  /** Balances marked proved, in any month, and those of them that differ by more than their grade allows. */
  balancesProved: number; balancesProvedWrongly: number
  /** Not tied, and the stated corrections bring every balance to the cent. */
  toTheCent: number
  /** Not tied, every wrong account is stated with a named paper, some amounts "not known". */
  named: number
  unexplained: number
  /** Not tied only because of an earlier month: this month's own activity is right to the cent. */
  carried: number
  /** Accounts stated as affected in the untied months, and how many of those really differ. */
  accountsStated: number; accountsStatedWrong: number
  /** Dollars of difference, and the part whose exact amount is stated. */
  centsOff: number; centsStated: number
  /** Months that are right but said to have something missing in them. */
  doubted: number
  /** Printed only with --reveal. */
  open: { company: string; month: string; accounts: string[] }[]
}

/** A rebuild cannot excuse a real difference by claiming more rounding than this on one account. */
export const MOST_ROUNDING = 5_000

/** Can the listed amounts, each used once, add up to this difference? */
function takes(pool: number[], want: number, slack = 0): number[] | null {
  const at = pool.findIndex((n) => Math.abs(n - want) <= slack)
  if (at >= 0) return pool.filter((_, i) => i !== at)
  for (let i = 0; i < pool.length && pool.length <= 60; i++) for (let j = i + 1; j < pool.length; j++) if (Math.abs(pool[i] + pool[j] - want) <= slack) return pool.filter((_, k) => k !== i && k !== j)
  return null
}

/**
 * Tied, explained and unexplained, apart. A stated amount must be exactly right; an account stated with no
 * amount must be named; and a difference on an account that is not named counts only when it equals an
 * amount the rebuild quotes from a paper as "account not known".
 */
export function scoreExplained(rebuilt: Map<string, Balances>, hidden: Map<string, Balances>, stated: StatedGaps[]): ExplainedScore {
  const s: ExplainedScore = { months: 0, tied: 0, toTheDollar: 0, claimedWrongly: 0, balancesProved: 0, balancesProvedWrongly: 0, toTheCent: 0, named: 0, unexplained: 0, carried: 0, accountsStated: 0, accountsStatedWrong: 0, centsOff: 0, centsStated: 0, doubted: 0, open: [] }
  const by = new Map(stated.map((g) => [`${g.company}/${g.month}`, g]))
  let last = null as { company: string; off: Map<string, number> } | null
  for (const [k, want] of [...hidden].sort(([a], [b]) => (a < b ? -1 : 1))) {
    s.months++
    const got: Balances = rebuilt.get(k) ?? new Map()
    const g = by.get(k)
    const off = new Map([...new Set([...want.keys(), ...got.keys()])].map((n) => [n, (want.get(n) ?? 0) - (got.get(n) ?? 0)] as const).filter(([, n]) => n !== 0))
    const company = k.split('/')[0]
    // In January earlier income and expense move into retained earnings, so only the total can be compared then.
    const total = (m: Map<string, number>) => [...m.values()].reduce((x, n) => x + Math.abs(n), 0)
    if (off.size && last?.company === company && !k.endsWith('-01') && total(last.off) > 0 && last.off.size === off.size && [...off].every(([n, v]) => last!.off.get(n) === v)) s.carried++
    last = { company, off }
    const slack = new Map((g?.rounding ?? []).map((x) => [accountName(x.account), Math.min(x.cents, MOST_ROUNDING)]))
    const dollar = off.size > 0 && [...off].every(([n, v]) => Math.abs(v) <= (slack.get(n) ?? 0))
    if (off.size && (g?.grade === 'cent' || (g?.grade === 'dollar' && !dollar))) s.claimedWrongly++
    for (const a of g?.accounts ?? []) if (a.grade !== 'not_proved') {
      const [n, v] = [accountName(a.account), Math.abs(off.get(accountName(a.account)) ?? 0)]
      s.balancesProved++
      if (v > (a.grade === 'dollar' ? slack.get(n) ?? 0 : 0)) s.balancesProvedWrongly++
    }
    // A month that rests on whole-dollar papers is tied to the dollar at best, even when the cents happen to agree.
    if (dollar || (!off.size && g?.grade === 'dollar')) { s.toTheDollar++; if (!off.size && (g?.corrections.length || g?.unplaced.length)) s.doubted++; continue }
    if (!off.size) { s.tied++; if (g?.corrections.length || g?.unplaced.length) s.doubted++; continue }
    let near = false
    for (const [n, v] of off) if (Math.abs(v) <= (slack.get(n) ?? 0)) { off.delete(n); near = true } // rounding, not a gap, and not a cent explained either
    const named = new Map((g?.corrections ?? []).filter((c) => c.gaps.length).map((c) => [accountName(c.account), c.amount_cents]))
    s.accountsStated += named.size
    s.accountsStatedWrong += [...named.keys()].filter((n) => off.has(n)).length
    for (const [n, cents] of off) { s.centsOff += Math.abs(cents); if (named.get(n) === cents) s.centsStated += Math.abs(cents) }
    let exact = !near && [...named].every(([n, cents]) => cents !== null && (off.get(n) ?? 0) === cents)
    let pool: number[] | null = (g?.unplaced ?? []).map((u) => u.amount_cents)
    const open: string[] = []
    for (const [n, cents] of off) {
      if (named.has(n)) { const c = named.get(n)!; if (c !== null && c !== cents) open.push(n); continue }
      exact = false
      const left: number[] | null = takes(pool, cents, Math.min(MOST_ROUNDING, (slack.get(n) ?? 0) + Math.max(0, ...(g?.unplaced ?? []).map((u) => u.rounding_cents ?? 0))))
      if (left) pool = left
      else open.push(n)
    }
    if (exact) s.toTheCent++
    else if (!open.length) s.named++
    else { s.unexplained++; const [company, month] = k.split('/'); s.open.push({ company, month, accounts: open }) }
  }
  return s
}

type Found = { id: string; detector: string; company: string; month: string; entries: string[]; amount_cents: number; confidence: number }
type Hidden = { detector: string; company: string; month: string; entries: string[]; amount_cents: number; what?: string; also?: string[] }
type Look = { company: string; entries: string[]; resembles: string; what?: string }
export type FindingScore = {
  byDetector: { detector: string; planted: number; hits: number; amountRight: number; falseAlarms: number }[]
  planted: number; hits: number; amountRight: number; falseAlarms: number
  /** Hits whose hidden entry states an amount (0 means none stated). */
  amountStated: number
  /** Findings that point at the trace a real error left in another rule. Not a hit, not a false alarm. */
  related: number
  /** A second finding about an error already found. */
  repeats: number
  lookAlikes: number; lookAlikesFlagged: number
  missed: Hidden[]; wrong: Found[]
}

export function scoreFindings(found: Found[], hidden: Hidden[], lookAlikes: Look[] = [], minConfidence = 0): FindingScore {
  const s: FindingScore = { byDetector: [], planted: hidden.length, hits: 0, amountRight: 0, amountStated: 0, falseAlarms: 0, related: 0, repeats: 0, lookAlikes: lookAlikes.length, lookAlikesFlagged: 0, missed: [], wrong: [] }
  const row = (d: string) => { let r = s.byDetector.find((x) => x.detector === d); if (!r) s.byDetector.push(r = { detector: d, planted: 0, hits: 0, amountRight: 0, falseAlarms: 0 }); return r }
  const same = (f: Found, h: Hidden) => f.detector === h.detector && (h.entries.length && f.entries.length ? f.entries.some((e) => h.entries.includes(e)) : f.company === h.company && f.month === h.month)
  const pool = found.filter((f) => f.confidence >= minConfidence).sort((a, b) => b.confidence - a.confidence)
  const used = new Set<Found>()
  for (const h of hidden) {
    const r = row(h.detector)
    r.planted++
    const options = pool.filter((f) => !used.has(f) && same(f, h))
    const hit = options.find((f) => f.amount_cents === h.amount_cents) ?? options[0]
    if (!hit) { s.missed.push(h); continue }
    used.add(hit)
    r.hits++; s.hits++
    if (h.amount_cents) s.amountStated++
    if (h.amount_cents && hit.amount_cents === h.amount_cents) { r.amountRight++; s.amountRight++ }
  }
  for (const f of pool) {
    if (used.has(f)) continue
    if (hidden.some((h) => same(f, h))) { s.repeats++; continue }
    if (hidden.some((h) => h.also?.includes(f.detector) && h.company === f.company && (h.month === f.month || f.entries.some((e) => h.entries.includes(e))))) { s.related++; continue }
    row(f.detector).falseAlarms++
    s.falseAlarms++
    s.wrong.push(f)
  }
  s.lookAlikesFlagged = lookAlikes.filter((l) => s.wrong.some((f) => f.detector === l.resembles && f.entries.some((e) => l.entries.includes(e)))).length
  s.byDetector.sort((a, b) => (a.detector < b.detector ? -1 : 1))
  return s
}

/** Rounded down, so 100.0% means every one. */
const pct = (a: number, b: number) => (b ? `${(Math.floor((1000 * a) / b) / 10).toFixed(1)}%` : 'n/a')

export function printTb(s: TbScore, reveal: boolean): string[] {
  const out = [
    `company-months tied to the cent: ${s.tied} of ${s.months} (${pct(s.tied, s.months)})`,
    `company-months with no rebuilt trial balance: ${s.missing}`,
    `account balances right to the cent: ${pct(s.accountsRight, s.accounts)}`,
    ...s.byCompany.map((c, i) => `  ${reveal || c.known ? c.company : `hidden company ${i + 1}, not rebuilt`}: ${c.tied} of ${c.months} months tied, ${pct(c.accountsRight, c.accounts)} of balances right`),
  ]
  if (reveal) out.push('', 'Differences (hidden values shown because of --reveal):', ...s.differences.map((d) => `  ${d.company} ${d.month} ${d.account}: rebuilt ${(d.rebuilt / 100).toFixed(2)}, closed ${(d.hidden / 100).toFixed(2)}`))
  return out
}

export function printExplained(s: ExplainedScore, reveal: boolean): string[] {
  const untied = s.months - s.tied - s.toTheDollar
  const out = [
    `tied to the cent: ${s.tied} of ${s.months}; tied to the dollar, within the rounding of whole-dollar papers: ${s.toTheDollar}; not tied: ${untied}`,
    `months called tied that are not: ${s.claimedWrongly}`,
    ...(s.balancesProved ? [`balances marked proved: ${s.balancesProved}; of those, not right: ${s.balancesProvedWrongly}`] : []),
    `not tied, the stated amounts explain every cent: ${s.toTheCent} of ${untied} (${pct(s.toTheCent, untied)})`,
    `not tied, every wrong account has a named paper but not every amount is known: ${s.named} of ${untied} (${pct(s.named, untied)})`,
    `not tied and not explained: ${s.unexplained} of ${untied} (${pct(s.unexplained, untied)})`,
    `not tied only because of an earlier month, own activity right to the cent: ${s.carried} of ${untied} (${pct(s.carried, untied)})`,
    `accounts named as affected that really are: ${pct(s.accountsStatedWrong, s.accountsStated)}; dollars of difference whose exact amount is stated: ${pct(s.centsStated, s.centsOff)}; tied months that were doubted: ${s.doubted}`,
  ]
  if (reveal) out.push('', 'Not explained (--reveal):', ...s.open.map((o) => `  ${o.company} ${o.month}: ${o.accounts.join(', ')}`))
  return out
}

export function printFindings(s: FindingScore, reveal: boolean): string[] {
  const out = [
    `errors found: ${s.hits} of ${s.planted} (${pct(s.hits, s.planted)}); amount right on ${s.amountRight} of ${s.amountStated} with a stated amount`,
    `false alarms: ${s.falseAlarms} (${pct(s.hits, s.hits + s.falseAlarms)} of findings are real)`,
    `traces of a known error seen by another rule: ${s.related}; repeats: ${s.repeats}`,
    `look-alikes wrongly flagged: ${s.lookAlikesFlagged} of ${s.lookAlikes}`,
    ...s.byDetector.map((d) => `  ${d.detector}: ${d.hits} of ${d.planted} found, ${d.falseAlarms} false alarms`),
  ]
  if (reveal) out.push('', 'Missed (--reveal):', ...s.missed.map((h) => `  ${h.detector} ${h.company} ${h.month} ${h.entries.join(' ')} ${h.what ?? ''}`), 'False alarms (--reveal):', ...s.wrong.map((f) => `  ${f.id}`))
  return out
}

/** <dir>/<company>/<YYYY-MM>.csv. A file that cannot be read is an error naming only its place in the folder. */
export function loadTrialBalances(dir: string, what: string): Map<string, Balances> {
  const out = new Map<string, Balances>()
  let n = 0
  for (const company of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const files = readdirSync(join(dir, company)).filter((x) => /\.csv$/i.test(x)).sort()
    // A month under another name would be left out of the score without anyone knowing.
    if (files.some((x) => !/^\d{4}-(0[1-9]|1[0-2])\.csv$/.test(x))) throw new Error(`the ${what} folder has a file that is not named <YYYY-MM>.csv`)
    for (const f of files) {
      n++
      try { out.set(`${company}/${f.slice(0, 7)}`, readTrialBalance(readFileSync(join(dir, company, f), 'utf8'))) } catch (e) { throw new Error(`${what} trial balance number ${n} cannot be used: ${(e as Error).message}`) }
    }
  }
  if (!n) throw new Error(`the ${what} folder has no <company>/<YYYY-MM>.csv files`)
  return out
}

function readJson(path: string, what: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error(`the ${what} file cannot be read as JSON`) }
}

export function main(args: string[]): string[] {
  const reveal = args.includes('--reveal')
  const need = (n: string) => { const v = option(args, n); if (!v) throw new Error(`--${n} is required`); return v }
  const hidden = requireOutsideRepository(need('hidden'), 'hidden answers')
  const apart = (path: string) => { if (isInside(path, hidden) || isInside(hidden, path)) throw new Error('keep the hidden answers in a folder of their own, away from the engine\'s input and output'); return path }
  if (args[0] === 'tb') {
    const rebuilt = loadTrialBalances(apart(requireOutsideRepository(need('rebuilt'), 'rebuilt')), 'rebuilt')
    const closed = loadTrialBalances(hidden, 'hidden')
    const out = printTb(scoreTrialBalances(rebuilt, closed), reveal)
    const file = option(args, 'gaps')
    if (!file) return out
    const stated = (readJson(apart(requireOutsideRepository(file, 'gaps')), 'gaps') as { months?: StatedGaps[] }).months
    if (!Array.isArray(stated)) throw new Error('the gaps file has no list of months')
    return [...out, ...printExplained(scoreExplained(rebuilt, closed, stated), reveal)]
  }
  if (args[0] === 'findings') {
    const found = readJson(apart(requireOutsideRepository(need('found'), 'findings')), 'findings') as Found[]
    const least = Number(option(args, 'min-confidence') ?? 0)
    if (!(least >= 0 && least <= 1)) throw new Error('--min-confidence must be between 0 and 1')
    const truth = readJson(join(hidden, 'errors.json'), 'hidden errors') as Hidden[]
    const looks = existsSync(join(hidden, 'look-alikes.json')) ? readJson(join(hidden, 'look-alikes.json'), 'hidden look-alikes') as Look[] : []
    return printFindings(scoreFindings(found, truth, looks, least), reveal)
  }
  throw new Error('usage: score.ts tb --rebuilt <dir> --hidden <dir> [--gaps <file>] | findings --found <file> --hidden <dir>  [--reveal]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(main(process.argv.slice(2)).join('\n')) } catch (e) { console.error(`score: ${(e as Error).message}`); process.exitCode = 1 }
}
