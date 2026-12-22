// Runs the engine and the detectors on invented companies and scores them with score.ts.
//
//   npx tsx scripts/rebuild/evaluate.ts --seeds 1-20                        (wording used for tuning)
//   npx tsx scripts/rebuild/evaluate.ts --seeds 1001-1040 --held-out        (wording never tuned on)
//   add --detail to list misses and false alarms; do that only on tuning seeds
import { pathToFileURL } from 'node:url'
import { PaperSchema, SetupSchema, checkSetup, coverage, detect, ledgerLines, monthRange, rebuild, trialBalanceAt, type Paper, type Setup } from '../../server/lib/rebuild'
import { generateWorld, type World } from './generator'
import { option } from './private-paths'
import { printFindings, scoreFindings, scoreTrialBalances, type Balances, type FindingScore } from './score'

export function rebuiltBalances(setup: Setup, papers: Paper[]): { balances: Map<string, Balances>; incompleteFrom: Map<string, string> } {
  const r = rebuild(setup, papers)
  const balances = new Map<string, Balances>()
  const incompleteFrom = new Map<string, string>()
  for (const c of setup.companies) {
    const lines = ledgerLines(r.entries, c.id)
    for (const m of monthRange(c.books_from, setup.through)) balances.set(`${c.id}/${m}`, new Map(trialBalanceAt(lines, c, m).map((x) => [x.account, x.net_cents])))
  }
  for (const m of coverage(setup, r)) if (m.state === 'incomplete' && !(incompleteFrom.get(m.company)! <= m.month)) incompleteFrom.set(m.company, m.month)
  return { balances, incompleteFrom }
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
      const sha256 = p.sha256.replace(/^./, (c) => (c === '0' ? '1' : '0'))
      return [p, { ...p, id: `${p.id}-b`, sha256, facts: [{ ...f, amount_cents, source: { ...f.source, sha256, quote: `amount $${(amount_cents / 100).toFixed(2)}` } }] }]
    }
    return [p]
  })
}

export type Evaluation = { worlds: number; months: number; tied: number; damagedMonths: number; damagedTied: number; silentlyWrong: string[]; findings: FindingScore; cleanFalseAlarms: number }

export function evaluate(seeds: number[], heldOut: boolean): Evaluation {
  const out: Evaluation = { worlds: seeds.length, months: 0, tied: 0, damagedMonths: 0, damagedTied: 0, silentlyWrong: [], cleanFalseAlarms: 0, findings: null as unknown as FindingScore }
  const all = { found: [] as Parameters<typeof scoreFindings>[0], planted: [] as Parameters<typeof scoreFindings>[1], looks: [] as NonNullable<Parameters<typeof scoreFindings>[2]> }
  for (const seed of seeds) {
    const w = generateWorld(seed, { wording: heldOut ? 'held-out' : 'tuning' })
    const { setup, papers } = parseWorld(w)
    const hidden = truthBalances(w)
    const full = scoreTrialBalances(rebuiltBalances(setup, papers).balances, hidden)
    out.months += full.months; out.tied += full.tied
    const broken = rebuiltBalances(setup, damage(papers, seed))
    const part = scoreTrialBalances(broken.balances, hidden)
    out.damagedMonths += part.months; out.damagedTied += part.tied
    // Wrong is acceptable only when the coverage report says something is missing by then.
    for (const d of part.differences) if (!(broken.incompleteFrom.get(d.company)! <= d.month)) out.silentlyWrong.push(`seed ${seed} ${d.company} ${d.month} ${d.account}`)
    // Ids are unique only inside one world.
    const tag = <T extends { company: string; entries: string[] }>(x: T): T => ({ ...x, company: `${seed}/${x.company}`, entries: x.entries.map((e) => `${seed}/${e}`) })
    const evidence = { papers, companies: setup.companies }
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
  const e = evaluate(Array.from({ length: (b || a) - a + 1 }, (_, i) => a + i), heldOut)
  console.log(`${e.worlds} worlds, ${heldOut ? 'held-out' : 'tuning'} wording`)
  console.log(`rebuild with every paper: ${e.tied} of ${e.months} company-months tied to the cent`)
  console.log(`rebuild with papers missing or damaged: ${e.damagedTied} of ${e.damagedMonths} tied; wrong without a warning: ${e.silentlyWrong.length}`)
  if (args.includes('--detail')) console.log(e.silentlyWrong.slice(0, 30).join('\n'))
  console.log(`findings on books with no errors: ${e.cleanFalseAlarms}`)
  console.log(printFindings(e.findings, args.includes('--detail')).join('\n'))
}
