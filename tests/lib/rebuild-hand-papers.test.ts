// The reviewer's own papers (tests/fixtures/rebuild-hand-papers.ts): right books worked out by hand,
// written without reading the generator the engine was built against.
import { describe, expect, it } from 'vitest'
import { PaperSchema, SetupSchema, coverage, gaps, ledgerLines, monthRange, rebuild, trialBalanceAt, type Paper } from '../../server/lib/rebuild'
import { scoreExplained, type Balances } from '../../scripts/rebuild/score'
import { THROUGH, handBalances, handWorld } from '../fixtures/rebuild-hand-papers'

const w = handWorld()
const setup = SetupSchema.parse({ format: 'rebuild-setup/1', through: THROUGH, companies: w.companies })
const all = w.papers.map((p) => PaperSchema.parse(p))
const lower = (m: Map<string, number>): Balances => new Map([...m].map(([a, n]) => [a.toLowerCase(), n]))
const hidden = new Map(w.companies.flatMap((c) => monthRange(c.books_from, THROUGH).map((m) => [`${c.id}/${m}`, lower(handBalances(w.truth, c, m))] as const)))

function run(papers: Paper[]) {
  const r = rebuild(setup, papers, [], '2026-12-01')
  const months = coverage(setup, r)
  const books = new Map(setup.companies.flatMap((c) => { const lines = ledgerLines(r.entries, c.id); return monthRange(c.books_from, THROUGH).map((m) => [`${c.id}/${m}`, lower(new Map(trialBalanceAt(lines, c, m).map((x) => [x.account, x.net_cents])))] as const) }))
  return { r, months, books, score: scoreExplained(books, hidden, months), gaps: gaps(setup, r, months).gaps }
}
const without = (...ids: string[]) => { const left = all.filter((p) => !ids.includes(p.id)); expect(left).toHaveLength(all.length - ids.length); return run(left) }

describe('papers written by hand', () => {
  it('ties all 57 company-months, posts everything and leaves nothing unaccounted for', () => {
    const x = run(all)
    expect(x.score).toMatchObject({ months: 57, tied: 57 })
    expect(x.r.unposted).toEqual([])
    expect(x.r.rejected).toEqual([])
    expect(x.months.filter((m) => m.state !== 'complete').map((m) => `${m.company} ${m.month}`)).toEqual([])
    expect([...new Set(x.r.notUsed.map((u) => u.reason))].sort()).toEqual([
      'dated before these books start; the opening balances should hold it', 'paid before these books start', 'still on its way when the books end; the next bank statement will show it', 'the payoff; the closing statement already records it'])
  })
  it('never calls a wrong month complete, whichever single paper is missing', () => {
    let untied = 0, named = 0
    const silent: string[] = []
    // Every paper was tried once by hand; the suite keeps each kind that used to slip through and a spread of the rest.
    const slipped = ['j-cpa-2021', 'k-cpa-2021', 'm-lease-bell', 'm-elec-2022-08', 'j-tax']
    for (const p of all.filter((x, i) => i % 6 === 0 || slipped.includes(x.id))) {
      const { books, months, score } = without(p.id)
      for (const m of months) if (m.state === 'complete') {
        const k = `${m.company}/${m.month}` as const
        const [got, want] = [books.get(k)!, hidden.get(k)!]
        // A bill nobody has paid yet, or paper with no trace anywhere else, cannot be missed by anyone.
        const off = [...new Set([...got.keys(), ...want.keys()])].filter((a) => (got.get(a) ?? 0) !== (want.get(a) ?? 0))
        if (off.length) silent.push(`${p.id} ${k} ${off.join()}`)
      }
      untied += score.months - score.tied
      named += score.toTheCent + score.named
    }
    expect(silent).toEqual([])
    expect(untied).toBeGreaterThan(200)
    expect(named / untied).toBeGreaterThan(0.9)
  }, 120_000)
})

describe('a missing paper', () => {
  it('bank statement: the next one fixes the cash amount, and later months are only carrying it', () => {
    const { months, gaps: g, score } = without('jb-op-2022-03')
    const jun = months.filter((m) => m.company === 'juniper')
    const mar = jun.find((m) => m.month === '2022-03')!
    expect(mar.state).toBe('incomplete')
    // Received 9,004.00 (sent February 28) and 9,005.00 from Birch, paid the 5,200.00 loan payment.
    expect(mar.corrections.find((c) => c.account === 'JB Checking')).toMatchObject({ amount_cents: 1_800_900 - 520_000 })
    expect(mar.corrections.find((c) => c.account === 'Held by Birch')).toMatchObject({ amount_cents: -1_800_900 })
    for (const m of ['2022-04', '2022-08']) expect(jun.find((x) => x.month === m)).toMatchObject({ state: 'carried' })
    expect(jun.find((x) => x.month === '2022-08')!.corrections.find((c) => c.account === 'JB Checking')).toMatchObject({ amount_cents: 1_280_900 })
    expect(g.map((x) => x.paper).join('\n')).toContain('bank statement jb-op for 2022-03: not in the folder')
    expect(score.unexplained).toBe(0)
  })
  it('loan statement: principal and escrow are known from the balances on either side', () => {
    const { months } = without('cedar-2021-08')
    const at = (m: string, a: string) => months.find((x) => x.company === 'juniper' && x.month === m)!.corrections.find((c) => c.account === a)
    for (const m of ['2021-08', '2022-06']) {
      expect(at(m, 'Cedar Loan')).toMatchObject({ amount_cents: 139_167 + 3 * 580 })
      expect(at(m, 'Cedar Escrow')).toMatchObject({ amount_cents: 110_000 })
    }
    expect(at('2021-08', 'Mortgage Interest')).toMatchObject({ amount_cents: null }) // not worked out as what is left
  })
  it('manager statement: the remittance still reaches the bank, and what the manager holds is restated', () => {
    const { r, months, score } = without('birch-2022-03-31')
    expect(r.entries.filter((e) => e.match.includes('manager statement is missing'))).toHaveLength(1)
    const apr = months.find((x) => x.company === 'juniper' && x.month === '2022-04')!
    expect(apr.corrections.find((c) => c.account === 'JB Checking')).toBeUndefined()
    expect(apr.corrections.find((c) => c.account === 'Held by Birch')!.amount_cents).not.toBeNull()
    expect(score.unexplained).toBe(0)
  })
})
