import { describe, expect, it } from 'vitest'
import { matchBank } from '../../server/lib/bank-match'
import { bankYear, scoreYear, type YearOptions } from '../fixtures/bank-year'

// Matching quality on generated years with known truth (tests/fixtures/bank-year.ts). BANK_MATCH_SEEDS=250
// runs the large measurement; each profile's totals are printed with BANK_MATCH_REPORT=1.
const SEEDS = Number(process.env.BANK_MATCH_SEEDS ?? 12)
const FIRST = Number(process.env.BANK_MATCH_FIRST ?? 1)
const PROFILES: [string, Omit<YearOptions, 'seed'>, number, number][] = [
  // name, options, least recall of the automatic matches (whole year at once, month by month)
  ['usual errors (2%)', {}, 0.6, 0.65],
  ['careless books (8%)', { errorRate: 0.08 }, 0.55, 0.6],
  ['every tenant pays the same rent', { sameRents: true }, 0.55, 0.55],
  ['same rents and careless books', { sameRents: true, errorRate: 0.08 }, 0.55, 0.55],
]

describe('matching a generated year', () => {
  for (const [name, options, once, monthly] of PROFILES) {
    it.each([['once', once], ['monthly', monthly]] as const)(`${name}, %s: automatic matches are right`, (mode, least) => {
      const t = { lines: 0, matchable: 0, auto: 0, right: 0, suggested: 0, suggestedRight: 0 }
      const wrong: string[] = []
      for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
        const s = scoreYear(bankYear({ seed, ...options }), matchBank, mode)
        t.lines += s.lines; t.matchable += s.matchable; t.auto += s.auto; t.right += s.autoRight; t.suggested += s.suggested; t.suggestedRight += s.suggestedRight
        wrong.push(...s.autoWrong.map((w) => `seed ${seed}: ${w}`))
      }
      if (process.env.BANK_MATCH_REPORT) {
        process.stderr.write(`${name} | ${mode} | ${t.lines} lines, ${t.matchable} with an entry | automatic ${t.auto}, wrong ${wrong.length}, precision ${(t.right / t.auto).toFixed(5)}, recall ${(t.right / t.matchable).toFixed(3)} | suggestions right ${(t.suggestedRight / t.suggested).toFixed(3)}, recall with them ${((t.right + t.suggestedRight) / t.matchable).toFixed(3)}\n${wrong.join('\n')}${wrong.length ? '\n' : ''}`)
      }
      // The two errors known to slip through need two mistakes that cancel to the cent (1 in tens of thousands).
      if (SEEDS <= 12) expect(wrong.filter((w) => !KNOWN.some((k) => w.startsWith(k)))).toEqual([])
      expect(t.right / t.auto).toBeGreaterThan(0.999)
      expect(t.right / t.matchable).toBeGreaterThan(least)
    }, 600_000)
  }

  it('the scorer does catch wrong matches', () => {
    const y = bankYear({ seed: 1 })
    const naive = scoreYear(y, (lines, items) => ({ suggestions: [], certain: lines.flatMap((l) => { const i = items.find((x) => x.amount_cents === l.amount_cents); return i ? [{ transaction_ids: [l.id], item_ids: [i.id] }] : [] }) }), 'once')
    expect(naive.autoWrong.length).toBeGreaterThan(5)
  })
})

/** Books say 364.71 and 520.00 (hundreds) for 634.71 and 250.00: both mistyped or missing, same total. */
const KNOWN = ['seed 5: 2026-09-07 884710 STRIPE TRANSFER']
