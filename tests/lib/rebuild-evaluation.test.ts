// The whole engine on invented portfolios. Seeds 1-44 and the 'tuning' wording were used while
// writing the rules; the seeds and wording here were not. docs/rebuild.md has the larger runs.
import { describe, expect, it } from 'vitest'
import { evaluate } from '../../scripts/rebuild/evaluate'

describe('invented portfolios, wording and seeds never tuned on', () => {
  const e = evaluate([5001, 5002, 5003], true)
  it('ties every company-month to the cent when every paper is present', () => {
    expect(e.months).toBeGreaterThan(200)
    expect(e.tied).toBe(e.months)
  })
  it('is never wrong without saying so when papers are missing, unreadable or in conflict', () => {
    expect(e.damagedTied).toBeLessThan(e.damagedMonths) // the damage is real
    expect(e.silentlyWrong).toEqual([])
  })
  it('names the paper and the accounts behind nearly every month that does not tie', () => {
    const x = e.explained
    expect(x.tied + x.toTheCent + x.named + x.unexplained).toBe(x.months)
    expect((x.toTheCent + x.named) / (x.months - x.tied)).toBeGreaterThan(0.9)
    // Naming every account would explain anything, so a fair share of what is named must really be affected.
    expect(x.accountsStatedWrong / x.accountsStated).toBeGreaterThan(0.3)
  })
  it('finds nearly every planted error with few false alarms', () => {
    expect(e.findings.planted).toBeGreaterThan(60)
    expect(e.findings.hits / e.findings.planted).toBeGreaterThan(0.85)
    expect(e.findings.falseAlarms / (e.findings.hits + e.findings.falseAlarms)).toBeLessThan(0.1)
  })
}, 90_000)

describe('the same kind of portfolios with the reports managers really send', () => {
  const e = evaluate([5011, 5012], true, true)
  it('separates to the cent, to the dollar and not proved, and never claims too much', () => {
    expect(e.whole.toTheDollar).toBeGreaterThan(0)
    expect(e.claimed.cent + e.claimed.dollar + e.claimed.not_proved).toBe(e.months)
    expect(e.whole.claimedWrongly).toBe(0)
    expect(e.explained.claimedWrongly).toBe(0)
    expect(e.silentlyWrong).toEqual([])
  })
}, 90_000)
