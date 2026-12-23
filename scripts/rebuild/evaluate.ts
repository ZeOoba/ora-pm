// Runs the engine and the detectors on invented companies and scores them with score.ts.
//
//   npx tsx scripts/rebuild/evaluate.ts --seeds 1-20                        (wording used for tuning)
//   npx tsx scripts/rebuild/evaluate.ts --seeds 1001-1040 --held-out        (wording never tuned on)
//   add --reports to hand the engine the reports managers really send: whole dollars, no payee, no dates (reports.ts)
//   add --plain to leave out escrow histories, leasing commissions and lost opening sheets (extras.ts), as in runs before they were made
//   add --detail to list misses and false alarms; do that only on tuning seeds
import { pathToFileURL } from 'node:url'
import { PaperSchema, SetupSchema, checkSetup, coverage, detect, ledgerLines, monthRange, rebuild, trialBalanceAt, type Paper, type Setup } from '../../server/lib/rebuild'
import { generateWorld, type World } from './generator'
import { loseOpening, withExtras } from './extras'
import { asReports } from './reports'
import { option } from './private-paths'
import { printExplained, printFindings, scoreExplained, scoreFindings, scoreTrialBalances, type Balances, type ExplainedScore, type FindingScore, type StatedGaps } from './score'

export function rebuiltBalances(setup: Setup, papers: Paper[]): { balances: Map<string, Balances>; stated: (StatedGaps & { state: string; grade: 'cent' | 'dollar' | 'not_proved' })[] } {
  const r = rebuild(setup, papers)
  const balances = new Map<string, Balances>()
  for (const c of setup.companies) {
    const lines = ledgerLines(r.entries, c.id)
    for (const m of monthRange(c.books_from, setup.through)) balances.set(`${c.id}/${m}`, new Map(trialBalanceAt(lines, c, m).map((x) => [x.account, x.net_cents])))
  }
  const months = coverage(setup, r)
  return { balances, stated: months.map((m) => ({ ...m, rounding: m.accounts.map((a) => ({ account: a.account, cents: a.rounding_cents })) })) }
}

export function parseWorld(w: World): { setup: Setup; papers: Paper[] } {
  const setup = SetupSchema.parse(w.setup)
  const bad = checkSetup(setup)
  if (bad.length) throw new Error(bad.join('\n'))
  return { setup, papers: w.papers.map((p) => PaperSchema.parse(p)) }
}

export const truthBalances = (w: World) => new Map([...w.truth].flatMap(([c, ms]) => [...ms].map(([m, b]) => [`${c}/${m}`, b] as [string, Balances])))

/** Removes, blanks or alters papers, the way a real folder is short. */
export function damage(papers: Paper[], seed: number): Paper[] {
  let x = seed * 2654435761 % 4294967296
  const roll = () => (x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296
  return papers.flatMap((p): Paper[] => {
    const n = roll()
    if (n < 0.02) return []
    if (n < 0.03) return [{ ...p, status: 'unreadable', facts: [], note: 'the scan is black' }]
    if (n < 0.04 && p.facts.length > 2) return [{ ...p, facts: p.facts.filter((_, i) => i !== 1) }] // a line skipped while reading
    if (n < 0.05 && p.kind === 'invoice') { // a second copy of the invoice with another amount
      const f = p.facts[0]
      if (f.type !== 'bill') return [p]
      const amount_cents = f.amount_cents + 1000
      const sha256 = p.sha256!.replace(/^./, (c) => (c === '0' ? '1' : '0'))
      return [p, { ...p, id: `${p.id}-b`, sha256, facts: [{ ...f, amount_cents, source: { ...f.source, sha256, quote: `amount $${(amount_cents / 100).toFixed(2)}` } }] }]
    }
    return [p]
  })
}

/** In one company of three, a run of bank statements nobody has: 6 to 17 months in a row. */
export function loseBankRun(papers: Paper[], seed: number): Paper[] {
  return [...new Set(papers.map((p) => p.company))].reduce((left, c, i) => {
    if ((seed + i) % 3) return left
    const months = left.filter((p) => p.company === c && p.kind === 'bank_statement').map((p) => p.id).sort()
    const from = (seed * 5 + i * 7) % Math.max(1, months.length - 6)
    const lost = new Set(months.slice(from, from + 6 + ((seed + i * 3) % 12)))
    return left.filter((p) => !lost.has(p.id))
  }, papers)
}

/** What is left of the folder: papers damaged, and in the harder runs a stretch of bank statements or an opening sheet lost. */
export function leftOver(papers: Paper[], seed: number, reports: boolean, extras: boolean): Paper[] {
  const hit = damage(papers, seed)
  const short = extras ? loseOpening(hit, seed) : hit
  return reports ? loseBankRun(short, seed) : short
}

export type Evaluation = { worlds: number; months: number; tied: number; damagedMonths: number; damagedTied: number; silentlyWrong: string[]; explained: ExplainedScore; fullDoubted: number; findings: FindingScore; cleanFalseAlarms: number
  /** Every paper present, by the three grades: what is true, and what the engine says. */
  whole: ExplainedScore; claimed: { cent: number; dollar: number; not_proved: number } }

const KEYS = ['months', 'tied', 'toTheDollar', 'claimedWrongly', 'balancesProved', 'balancesProvedWrongly', 'toTheCent', 'named', 'unexplained', 'carried', 'accountsStated', 'accountsStatedWrong', 'centsOff', 'centsStated', 'doubted'] as const
const lower = (m: Map<string, Balances>) => new Map([...m].map(([k, b]) => [k, new Map([...b].map(([a, n]) => [a.toLowerCase(), n]))]))

export function evaluate(seeds: number[], heldOut: boolean, reports = false, extras = true): Evaluation {
  const out: Evaluation = { worlds: seeds.length, months: 0, tied: 0, damagedMonths: 0, damagedTied: 0, silentlyWrong: [], explained: { months: 0, tied: 0, toTheDollar: 0, claimedWrongly: 0, balancesProved: 0, balancesProvedWrongly: 0, toTheCent: 0, named: 0, unexplained: 0, carried: 0, accountsStated: 0, accountsStatedWrong: 0, centsOff: 0, centsStated: 0, doubted: 0, open: [] }, fullDoubted: 0, whole: { months: 0, tied: 0, toTheDollar: 0, claimedWrongly: 0, balancesProved: 0, balancesProvedWrongly: 0, toTheCent: 0, named: 0, unexplained: 0, carried: 0, accountsStated: 0, accountsStatedWrong: 0, centsOff: 0, centsStated: 0, doubted: 0, open: [] }, claimed: { cent: 0, dollar: 0, not_proved: 0 }, cleanFalseAlarms: 0, findings: null as unknown as FindingScore }
  const all = { found: [] as Parameters<typeof scoreFindings>[0], planted: [] as Parameters<typeof scoreFindings>[1], looks: [] as NonNullable<Parameters<typeof scoreFindings>[2]> }
  for (const seed of seeds) {
    const made = generateWorld(seed, { wording: heldOut ? 'held-out' : 'tuning' })
    // The books the detectors read stay as they were made; only the papers and the closed balances grow.
    const plain = reports ? asReports(made, seed).world : made
    const w = extras ? withExtras(plain) : plain
    const { setup, papers } = parseWorld(w)
    const hidden = truthBalances(w)
    const whole = rebuiltBalances(setup, papers)
    const full = scoreTrialBalances(whole.balances, hidden)
    const f = scoreExplained(lower(whole.balances), lower(hidden), whole.stated)
    out.fullDoubted += f.doubted
    for (const k of KEYS) out.whole[k] += f[k]
    out.whole.open.push(...f.open.map((o) => ({ ...o, company: `${seed}/${o.company}` })))
    for (const m of whole.stated) out.claimed[m.grade]++
    out.months += full.months; out.tied += full.tied
    const broken = rebuiltBalances(setup, leftOver(papers, seed, reports, extras))
    const part = scoreTrialBalances(broken.balances, hidden)
    out.damagedMonths += part.months; out.damagedTied += part.tied
    const x = scoreExplained(lower(broken.balances), lower(hidden), broken.stated)
    for (const k of KEYS) out.explained[k] += x[k]
    out.explained.open.push(...x.open.map((o) => ({ ...o, company: `${seed}/${o.company}` })))
    // Wrong is acceptable only when that very month is not called complete. Rounding is judged by the scorer's own rule.
    const sure = new Set(broken.stated.filter((m) => m.state === 'complete' && m.grade === 'cent').map((m) => `${m.company}/${m.month}`))
    for (const d of part.differences) if (sure.has(`${d.company}/${d.month}`)) out.silentlyWrong.push(`seed ${seed} ${d.company} ${d.month} ${d.account}`)
    // Ids are unique only inside one world.
    const tag = <T extends { company: string; entries: string[] }>(x: T): T => ({ ...x, company: `${seed}/${x.company}`, entries: x.entries.map((e) => `${seed}/${e}`) })
    const evidence = extras ? (({ setup: s, papers: ps }) => ({ papers: ps, companies: s.companies }))(parseWorld(plain)) : { papers, companies: setup.companies }
    all.found.push(...detect(w.closedBooks, evidence).map((f) => ({ ...tag(f), id: `${seed}/${f.id}` })))
    all.planted.push(...w.planted.map(tag))
    all.looks.push(...w.lookAlikes.map(tag))
    out.cleanFalseAlarms += detect(w.trueBooks, evidence).length
  }
  out.findings = scoreFindings(all.found, all.planted, all.looks)
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const [a, b] = (option(args, 'seeds') ?? '1-10').split('-').map(Number)
  const heldOut = args.includes('--held-out')
  const e = evaluate(Array.from({ length: (b || a) - a + 1 }, (_, i) => a + i), heldOut, args.includes('--reports'), !args.includes('--plain'))
  console.log(`${e.worlds} worlds, ${heldOut ? 'held-out' : 'tuning'} wording`)
  console.log(`rebuild with every paper: ${e.whole.tied} of ${e.months} company-months tied to the cent, ${e.whole.toTheDollar} more to the dollar, ${e.months - e.whole.tied - e.whole.toTheDollar} not tied`)
  console.log(`the engine itself says: ${e.claimed.cent} to the cent, ${e.claimed.dollar} to the dollar, ${e.claimed.not_proved} not proved; ${e.whole.claimedWrongly} of its claims are wrong; balances marked proved: ${e.whole.balancesProved}, not right: ${e.whole.balancesProvedWrongly}`)
  if (args.includes('--detail')) console.log(e.whole.open.slice(0, 12).map((o) => `  ${o.company} ${o.month} ${o.accounts.join(', ')}`).join('\n'))
  console.log(`rebuild with papers missing or damaged: ${e.explained.tied} of ${e.damagedMonths} tied; wrong without a warning: ${e.silentlyWrong.length}`)
  console.log(printExplained(e.explained, args.includes('--detail')).join('\n'))
  console.log(`every paper present, tied, but said to have a gap: ${e.fullDoubted}`)
  if (args.includes('--detail')) console.log(e.silentlyWrong.slice(0, 30).join('\n'))
  console.log(`findings on books with no errors: ${e.cleanFalseAlarms}`)
  console.log(printFindings(e.findings, args.includes('--detail')).join('\n'))
}
